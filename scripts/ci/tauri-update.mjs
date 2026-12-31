// Offline only. Run on the signing machine with the three verified preview artifacts.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, createPublicKey, verify } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const [revision, notesFile] = process.argv.slice(2);
assert.match(revision ?? '', /^(?:[a-f0-9]{7}|[a-f0-9]{40})$/, 'Usage: node scripts/ci/tauri-update.mjs <commit> [notes.md]');
const json = file => JSON.parse(readFileSync(file, 'utf8'));
const { version } = json('package.json');
const config = json('src-tauri/tauri.conf.json');
assert.match(version, /^\d+\.\d+\.\d+$/);
assert.equal(version, config.version, 'Tauri and package versions must agree');
const prefix = `DevTools-Workbench-Tauri-${version}-test-${revision.slice(0, 7)}-`;
const platforms = [
  ['windows-x86_64', 'Windows-x64', '-setup.exe'],
  ['darwin-x86_64', 'macOS-x64', '.app.tar.gz'],
  ['darwin-aarch64', 'macOS-arm64', '.app.tar.gz'],
];
const release = 'https://github.com/pigsun666/devTools/releases/download/tauri-preview/';
const manifest = { version, notes: notesFile ? readFileSync(notesFile, 'utf8').trim() : '',
  pub_date: new Date().toISOString(), platforms: {} };
const destination = join('out', 'tauri-update', version);
assert(!existsSync(destination), `Refusing to overwrite ${destination}`);
assert(Boolean(process.env.TAURI_SIGNING_PRIVATE_KEY_PATH) !== Boolean(process.env.TAURI_SIGNING_PRIVATE_KEY),
  'Set exactly one of TAURI_SIGNING_PRIVATE_KEY_PATH or TAURI_SIGNING_PRIVATE_KEY');
const cli = fileURLToPath(import.meta.resolve('@tauri-apps/cli/tauri.js'));
const decode = encoded => Buffer.from(encoded, 'base64').toString().split(/\r?\n/);
const key = Buffer.from(decode(config.plugins.updater.pubkey)[1], 'base64');
assert(key.length === 42 && key.toString('ascii', 0, 2) === 'Ed', 'Expected a Tauri Minisign public key');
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
  const header = entry('MacOS/devtools-pg-prototype');
  assert.equal(header.readUInt32LE(0), 0xfeedfacf, 'Expected a 64-bit Mach-O');
  assert.equal(header.readUInt32LE(4), target === 'darwin-aarch64' ? 0x0100000c : 0x01000007, 'Wrong Mac architecture');
}

function sign(file) {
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

mkdirSync('out/tauri-update', { recursive: true });
const staging = mkdtempSync('out/tauri-update/.staging-');
try {
  for (const [target, platform, suffix] of platforms) {
    const file = `DevTools-${version}-${target}${suffix}`;
    const copy = join(staging, file);
    copyFileSync(join('out/tauri-preview', prefix + platform + suffix), copy);
    checkPackage(copy, target);
    manifest.platforms[target] = { url: release + file };
  }
  for (const entry of Object.values(manifest.platforms)) entry.signature = sign(join(staging, basename(entry.url)));
  const metadata = JSON.stringify(manifest, null, 2) + '\n';
  assert(Buffer.byteLength(metadata) <= 256 * 1024, 'Manifest exceeds the updater download limit');
  writeFileSync(join(staging, 'latest.json'), metadata);
  renameSync(staging, destination);
  console.log(`Signed preview update prepared in ${destination}. Nothing was uploaded.`);
} finally {
  rmSync(staging, { recursive: true, force: true });
}
