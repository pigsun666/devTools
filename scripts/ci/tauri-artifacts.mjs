import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

export const platforms = [
  ['windows-x86_64', 'Windows-x64', '-setup.exe'],
  ['darwin-x86_64', 'macOS-x64', '.app.tar.gz'],
  ['darwin-aarch64', 'macOS-arm64', '.app.tar.gz'],
];
export const json = file => JSON.parse(readFileSync(file, 'utf8'));
export const digest = file => createHash('sha256').update(readFileSync(file)).digest('hex');
export const repository = 'https://github.com/pigsun666/devTools';
export const staging = 'out/tauri-stable';

export function updaterKey(config) {
  const text = Buffer.from(config.plugins.updater.pubkey, 'base64').toString();
  const key = Buffer.from(text.split(/\r?\n/)[1], 'base64');
  assert(key.length === 42 && key.toString('ascii', 0, 2) === 'Ed', 'Expected a Tauri Minisign public key');
  return key;
}

export function channel(stable) {
  const release = json('src-tauri/tauri.conf.json');
  const preview = json('src-tauri/tauri.preview.conf.json');
  const config = stable ? release : { ...release, ...preview };
  assert.equal(config.version, json('package.json').version);
  assert.match(config.version, /^\d+\.\d+\.\d+$/);
  assert.equal(config.plugins.updater.requireSignedVersion, true);
  if (stable) {
    assert.equal(config.identifier, 'dev.devtools.workbench');
    assert.equal(config.productName, 'DevTools Workbench');
    assert.equal(config.mainBinaryName, 'devtools-workbench');
    assert(!updaterKey(preview).subarray(10).equals(updaterKey(config).subarray(10)), 'Preview and release keys must differ');
    assert.deepEqual(config.plugins.updater.endpoints, [repository + '/releases/latest/download/latest.json']);
  } else {
    assert.equal(config.identifier, 'dev.devtools.workbench.pgprototype');
    assert.equal(config.productName, 'DevTools Workbench Tauri');
    assert.equal(config.mainBinaryName, 'devtools-pg-prototype');
    assert.deepEqual(config.plugins.updater.endpoints, [repository + '/releases/download/tauri-preview/latest.json']);
  }
  return config;
}

export function filesFor(version, target) {
  const [key, , suffix] = platforms.find(([, platform]) => target === platform);
  const update = `DevTools-${version}-${key}${suffix}`;
  const installer = key.startsWith('windows') ? update : `DevTools-Workbench-${version}-${target}.dmg`;
  const migration = `DevTools-Migration-${version}-${target}.zip`;
  return { installer, update, migration, names: [...new Set([installer, update, migration])] };
}

export function releaseAssets(version) {
  return [...platforms.flatMap(([, target]) => {
    const { update, names } = filesFor(version, target);
    return [...names, update + '.sig'];
  }), 'latest.json', 'SHA256SUMS.txt'].sort();
}

// Each runner records its source revision and the bytes it actually tested.
// Validate the entire set again after downloading the three jobs' artifacts.
export function verifyStaging(version, revision, directory = staging) {
  assert.match(revision, /^[0-9a-f]{40}$/);
  const expected = [];
  for (const [, target] of platforms) {
    const receipt = target + '.json';
    const info = json(join(directory, receipt));
    const { names } = filesFor(version, target);
    assert.equal(info.revision, revision, 'Mixed source revisions');
    assert.equal(info.version, version, 'Mixed release versions');
    assert.equal(info.target, target, 'Wrong platform');
    for (const name of names) {
      const path = join(directory, name);
      const stat = lstatSync(path);
      assert(stat.isFile() && stat.size > 0, 'Invalid release file: ' + name);
      assert.equal(digest(path), info.files[name], 'SHA-256 mismatch for ' + name);
    }
    expected.push(...names, receipt);
  }
  assert.deepEqual(readdirSync(directory).sort(), expected.sort(), 'Unexpected staging contents');
}
