import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { repository } from './tauri-artifacts.mjs';

export function plan(event, ref, { publish = false, confirmation = '', message = '' } = {}) {
  const dispatch = event === 'workflow_dispatch';
  const branchTest = event === 'push' && ref === 'refs/heads/prototype/tauri-postgres' &&
    message.includes('[tauri-stable-check]');
  if (publish) {
    assert(dispatch && ref === 'refs/heads/main', 'Publication requires manual dispatch from main');
    assert.match(confirmation, /^v\d+\.\d+\.\d+$/, 'Confirm the exact existing release tag');
  }
  return { build: dispatch || branchTest, publish };
}

export function releaseTag(version, lock, config, cargo, cargoLock) {
  assert.match(version, /^\d+\.\d+\.\d+$/);
  const pkg = cargo.match(/^\[package\]([^[]*)/m)?.[1] ?? '';
  const name = pkg.match(/^name\s*=\s*"([^"]+)"/m)?.[1];
  const entry = cargoLock.split('[[package]]').find(block => block.match(/^name\s*=\s*"([^"]+)"/m)?.[1] === name);
  const rustVersion = value => value?.match(/^version\s*=\s*"([^"]+)"/m)?.[1];
  assert(name && [lock.version, lock.packages[''].version, config.version, rustVersion(pkg),
    rustVersion(entry)].every(value => value === version), 'Expected matching package, Tauri and Cargo versions');
  return 'v' + version;
}

export function authorize({ tag, confirmation, sha, main, head, tagged, notes }) {
  assert.equal(confirmation, tag, 'Confirmation must equal the package version tag');
  assert.match(sha, /^[0-9a-f]{40}$/);
  assert(sha === main && head === sha && tagged === sha, 'Tag, checkout and current main must point to the requested commit');
  assert(notes.trim(), 'Empty release notes');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { GITHUB_EVENT_NAME, GITHUB_REF, GITHUB_EVENT_PATH, GITHUB_OUTPUT, GITHUB_SHA } = process.env;
  const file = path => readFileSync(path, 'utf8');
  const json = path => JSON.parse(file(path));
  const event = json(GITHUB_EVENT_PATH);
  const confirmation = event.inputs?.confirmation ?? '';
  const result = plan(GITHUB_EVENT_NAME, GITHUB_REF, {
    publish: String(event.inputs?.publish) === 'true', confirmation, message: event.head_commit?.message,
  });
  const version = json('package.json').version;
  const tag = releaseTag(version, json('package-lock.json'), json('src-tauri/tauri.conf.json'),
    file('src-tauri/Cargo.toml'), file('src-tauri/Cargo.lock'));
  if (result.publish) {
    assert.equal('https://github.com/' + process.env.GITHUB_REPOSITORY, repository, 'Unexpected release repository');
    const command = (exe, ...args) => execFileSync(exe, args, { encoding: 'utf8' }).trim();
    const rev = ref => command('git', 'rev-parse', '--verify', ref + '^{commit}');
    authorize({ tag, confirmation, sha: GITHUB_SHA, main: rev('refs/remotes/origin/main'),
      head: rev('HEAD'), tagged: rev('refs/tags/' + tag), notes: file(`releases/${tag}.md`) });
    // A checkout can preserve the dispatch SHA even after main moved. Compare
    // GitHub's live refs too, including the unpeeled object for annotated tags.
    const remote = ref => command('gh', 'api', 'repos/{owner}/{repo}/git/ref/' + ref, '--jq', '.object.sha');
    assert.equal(remote('heads/main'), GITHUB_SHA, 'main moved since dispatch');
    assert.equal(remote('tags/' + tag), command('git', 'rev-parse', 'refs/tags/' + tag), 'The release tag moved');
  }
  if (process.argv.includes('--require-release')) assert(result.publish, 'Publication was not authorized');
  for (const [key, value] of Object.entries({ ...result, version, tag })) appendFileSync(GITHUB_OUTPUT, `${key}=${value}\n`);
}
