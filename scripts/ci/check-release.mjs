import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

export function matches(release, tag, expected) {
  return release.tag_name === tag && !release.draft && !release.prerelease &&
    release.assets.length === expected.length && expected.every(file => release.assets.some(asset =>
      asset.name === file.name && asset.state === 'uploaded' &&
      asset.size === file.size && asset.digest === file.digest));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const tag = process.argv[2];
  const expected = [];
  for (const name of await readdir('publish')) {
    const file = `publish/${name}`;
    const hash = createHash('sha256');
    for await (const data of createReadStream(file)) hash.update(data);
    expected.push({ name, size: (await stat(file)).size, digest: `sha256:${hash.digest('hex')}` });
  }
  if (expected.length !== 4) throw new Error('Expected three installers and the checksum manifest');
  // Publishing and GitHub asset metadata can become visible at different times.
  for (const delay of [0, 3000, 6000, 12000, 24000]) {
    await sleep(delay);
    try {
      const release = JSON.parse(execFileSync('gh', ['api', `repos/{owner}/{repo}/releases/tags/${tag}`]));
      if (matches(release, tag, expected)) {
        console.log(`Verified GitHub asset sizes and SHA-256 digests for ${tag}`);
        process.exit(0);
      }
    } catch (error) {
      console.warn(error.message);
    }
  }
  throw new Error(`Check published release ${tag}: could not verify asset metadata`);
}
