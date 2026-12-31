import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync, lstatSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { digest, filesFor, json, platforms, releaseAssets, repository } from './tauri-artifacts.mjs';

export function matches(release, tag, expected, draft = false) {
  return release.tag_name === tag && release.draft === draft && !release.prerelease &&
    release.assets.length === expected.length && expected.every(file => release.assets.some(asset =>
      asset.name === file.name && asset.state === 'uploaded' &&
      asset.size === file.size && asset.digest === file.digest));
}

export function checkLocal(version, directory) {
  const assets = releaseAssets(version);
  assert.deepEqual(readdirSync(directory).sort(), assets, 'Unexpected release files');
  const manifest = json(join(directory, 'latest.json'));
  assert.equal(manifest.version, version);
  assert.deepEqual(Object.keys(manifest.platforms).sort(), platforms.map(([target]) => target).sort());
  for (const [target, platform] of platforms) {
    const { update } = filesFor(version, platform);
    const signature = readFileSync(join(directory, update + '.sig'), 'utf8').trim();
    assert(signature, 'Missing update signature');
    assert.deepEqual(manifest.platforms[target], {
      url: repository + '/releases/download/v' + version + '/' + update, signature,
    });
  }
  const expected = assets.map(name => {
    const file = join(directory, name);
    const info = lstatSync(file);
    assert(info.isFile() && info.size, 'Not a nonempty file: ' + name);
    return { name, size: info.size, digest: 'sha256:' + digest(file) };
  });
  const sums = expected.filter(item => item.name !== 'SHA256SUMS.txt')
    .map(item => item.digest.slice(7) + '  ' + item.name + '\n').join('');
  assert.equal(readFileSync(join(directory, 'SHA256SUMS.txt'), 'utf8'), sums);
  return expected;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [tag, mode] = process.argv.slice(2);
  assert.match(tag, /^v\d+\.\d+\.\d+$/);
  const expected = checkLocal(tag.slice(1), join('out/tauri-release', tag.slice(1)));
  if (mode === '--local') process.exit(0);
  const draft = mode === '--draft';
  // Published tag lookup omits drafts. Query the exact draft by its numeric release ID.
  const gh = (...args) => execFileSync('gh', args, { encoding: 'utf8' }).trim();
  for (const delay of [0, 3000, 6000, 12000, 24000]) {
    await sleep(delay);
    try {
      const id = gh('release', 'view', tag, '--json', 'databaseId', '--jq', '.databaseId');
      assert.match(id, /^\d+$/);
      const release = JSON.parse(gh('api', 'repos/{owner}/{repo}/releases/' + id));
      if (matches(release, tag, expected, draft)) {
        console.log(`Verified GitHub asset sizes and SHA-256 digests for ${tag}`);
        process.exit(0);
      }
    } catch (error) {
      console.warn(error.message);
    }
  }
  throw new Error(`Could not verify GitHub assets for ${tag}`);
}
