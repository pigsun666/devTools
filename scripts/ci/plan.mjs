import { execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export function plan(event, ref, message = '') {
  const push = event === 'push';
  const main = push && ref === 'refs/heads/main';
  const tag = push && ref.startsWith('refs/tags/v');
  const has = flag => message.toLowerCase().includes(`[${flag}]`);
  const retry = main && has('retry-release');
  const reuse = main && has('reuse-installers');
  return {
    build: !reuse && (tag || retry || event === 'workflow_dispatch'),
    publish: tag || retry,
    cross: push && has('cross-arm64'),
  };
}

export function releaseTag(version, lock, ref) {
  if (!/^\d+\.\d+\.\d+$/.test(version) || lock.version !== version || lock.packages[''].version !== version) {
    throw new Error('Expected matching release versions in package.json and package-lock.json');
  }
  const tag = `v${version}`;
  if (ref !== 'refs/heads/main' && ref !== `refs/tags/${tag}`) throw new Error(`Expected tag ${tag}`);
  return tag;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { GITHUB_EVENT_NAME, GITHUB_REF, GITHUB_EVENT_PATH, GITHUB_OUTPUT } = process.env;
  const json = file => JSON.parse(readFileSync(file, 'utf8'));
  const result = plan(GITHUB_EVENT_NAME, GITHUB_REF, json(GITHUB_EVENT_PATH).head_commit?.message);
  if (result.publish) {
    const tag = releaseTag(json('package.json').version, json('package-lock.json'), GITHUB_REF);
    if (!readFileSync(`releases/${tag}.md`, 'utf8').trim()) throw new Error('Empty release notes');
    if (GITHUB_REF === 'refs/heads/main') {
      execFileSync('git', ['diff', '--exit-code', `refs/tags/${tag}`, 'HEAD', '--', '.',
        ':(exclude).github/workflows/**', ':(exclude)README.md']);
    }
  }
  for (const [key, value] of Object.entries(result)) appendFileSync(GITHUB_OUTPUT, `${key}=${value}\n`);
}
