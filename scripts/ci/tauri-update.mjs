// Offline only. Verify a complete release or preview set before signing any update.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, createPublicKey, verify } from 'node:crypto';
import { channel, digest, filesFor, platforms, releaseAssets, repository, staging as source, updaterKey, verifyStaging } from './tauri-artifacts.mjs';
import { copyFileSync, readdirSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const args = process.argv.slice(2);
const stable = args[0] === '--stable';
if (stable) args.shift();
const [revision, notesFile] = args;
const check = stable && notesFile === '--check';
assert(args.length <= 2 && /^(?:[a-f0-9]{7}|[a-f0-9]{40})$/.test(revision ?? ''),
  'Usage: node scripts/ci/tauri-update.mjs [--stable] <commit> [notes.md|--check]');
const config = channel(stable);
const { version } = config;
const prefix = `DevTools-Workbench-Tauri-${version}-test-${revision.slice(0, 7)}-`;
const release = repository + '/releases/download/' + (stable ? 'v' + version : 'tauri-preview') + '/';
const directory = stable ? 'out/tauri-release' : 'out/tauri-update';
const destination = join(directory, version);
if (stable) verifyStaging(version, revision);
if (!check) {
  assert(!existsSync(destination), `Refusing to overwrite ${destination}`);
  assert(Boolean(process.env.TAURI_SIGNING_PRIVATE_KEY_PATH) !== Boolean(process.env.TAURI_SIGNING_PRIVATE_KEY),
    'Set exactly one of TAURI_SIGNING_PRIVATE_KEY_PATH or TAURI_SIGNING_PRIVATE_KEY');
}
const decode = encoded => Buffer.from(encoded, 'base64').toString().split(/\r?\n/);
const key = updaterKey(config);
const publicKey = createPublicKey({ format: 'jwk', key: { kty: 'OKP', crv: 'Ed25519', x: key.subarray(10).toString('base64url') } });

function checkPackage(file, target) {
  assert(statSync(file).size <= 128 * 1024 * 1024, 'Package exceeds the updater download limit');
  if (target === 'windows-x86_64') {
    // The NSIS launcher itself can be 32-bit. The preview job checks the embedded app.
    assert.equal(readFileSync(file).toString('ascii', 0, 2), 'MZ', 'Expected a Windows installer');
    return;
  }
  const contents = config.productName + '.app/Contents/';
  const entry = name => execFileSync('tar', ['-xOzf', file, contents + name], {
    maxBuffer: 128 * 1024 * 1024, env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot },
  });
  const plist = entry('Info.plist').toString();
  assert.equal(plist.match(/<key>CFBundleShortVersionString<\/key>\s*<string>([^<]+)<\/string>/)?.[1], version);
  assert.equal(plist.match(/<key>CFBundleIdentifier<\/key>\s*<string>([^<]+)<\/string>/)?.[1], config.identifier);
  const header = entry('MacOS/' + config.mainBinaryName);
  assert.equal(header.readUInt32LE(0), 0xfeedfacf, 'Expected a 64-bit Mach-O');
  assert.equal(header.readUInt32LE(4), target === 'darwin-aarch64' ? 0x0100000c : 0x01000007, 'Wrong Mac architecture');
}

function sign(file) {
  const cli = fileURLToPath(import.meta.resolve('@tauri-apps/cli/tauri.js'));
  // Keep both the key and its password out of command arguments and build logs.
  execFileSync(process.execPath, [cli, 'signer', 'sign', '--app-version', version, file], {
    stdio: 'ignore', env: { ...process.env, TAURI_SIGNING_PRIVATE_KEY_PASSWORD: process.env.TAURI_SIGNING_PRIVATE_KEY_PASSWORD ?? '' },
  });
  const signature = readFileSync(file + '.sig', 'utf8').trim();
  // Check the CLI's prehashed Minisign record and authenticated version against the embedded key.
  const [, record, comment, global] = decode(signature);
  const bytes = Buffer.from(record, 'base64');
  assert(bytes.length === 74 && bytes.toString('ascii', 0, 2) === 'ED');
  assert(bytes.subarray(2, 10).equals(key.subarray(2, 10)), 'Signing key does not match the app');
  const sig = bytes.subarray(10);
  const digest = createHash('blake2b512').update(readFileSync(file)).digest();
  assert(verify(null, digest, publicKey, sig), 'Invalid package signature');
  assert(comment.startsWith('trusted comment: '));
  const trusted = comment.slice('trusted comment: '.length);
  assert(verify(null, Buffer.concat([sig, Buffer.from(trusted)]), publicKey, Buffer.from(global, 'base64')), 'Invalid signed metadata');
  assert(trusted.split('\t').includes('version:' + version) && trusted.split('\t').includes('file:' + basename(file)));
  return signature;
}

if (check) {
  for (const [target, platform] of platforms) checkPackage(join(source, filesFor(version, platform).update), target);
  console.log('Verified three Tauri installers, updates and migration helpers. Nothing was signed or uploaded.');
  process.exit(0);
}
const notes = notesFile || (stable && `releases/v${version}.md`);
const manifest = { version, notes: notes ? readFileSync(notes, 'utf8').trim() : '',
  pub_date: new Date().toISOString(), platforms: {} };
if (stable) assert(manifest.notes, 'Empty release notes');
mkdirSync(directory, { recursive: true });
const staging = mkdtempSync(join(directory, '.staging-'));
try {
  for (const [target, platform, suffix] of platforms) {
    const { update, names } = filesFor(version, platform);
    if (stable) {
      for (const name of names) copyFileSync(join(source, name), join(staging, name));
    } else {
      copyFileSync(join('out/tauri-preview', prefix + platform + suffix), join(staging, update));
    }
    checkPackage(join(staging, update), target);
    manifest.platforms[target] = { url: release + update };
  }
  for (const entry of Object.values(manifest.platforms)) entry.signature = sign(join(staging, basename(entry.url)));
  const metadata = JSON.stringify(manifest, null, 2) + '\n';
  assert(Buffer.byteLength(metadata) <= 256 * 1024, 'Manifest exceeds the updater download limit');
  writeFileSync(join(staging, 'latest.json'), metadata);
  if (stable) {
    const sums = readdirSync(staging).sort().map(name => digest(join(staging, name)) + '  ' + name + '\n').join('');
    writeFileSync(join(staging, 'SHA256SUMS.txt'), sums);
    assert.deepEqual(readdirSync(staging).sort(), releaseAssets(version));
  }
  renameSync(staging, destination);
  console.log(`Signed ${stable ? 'release' : 'preview'} update prepared in ${destination}. Nothing was uploaded.`);
} finally {
  rmSync(staging, { recursive: true, force: true });
}
