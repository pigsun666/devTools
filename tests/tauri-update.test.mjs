import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(import.meta.resolve('@tauri-apps/cli/tauri.js'));
const script = fileURLToPath(new URL('../scripts/ci/tauri-update.mjs', import.meta.url));
const version = '1.2.3';
const revision = '123abcd';
const stem = 'DevTools-Workbench-Tauri-1.2.3-test-123abcd-';

test('offline Tauri update preparation signs only a complete, matching preview set', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'tauri-update-'));
  t.after(() => rmSync(cwd, { force: true, recursive: true }));
  const env = { ...process.env };
  for (const name of Object.keys(env)) if (name.startsWith('TAURI_SIGNING_')) delete env[name];
  const key = join(cwd, 'test.key');
  execFileSync(process.execPath, [cli, 'signer', 'generate', '--ci', '-w', key], { cwd, env, stdio: 'ignore' });
  const pubkey = readFileSync(key + '.pub', 'utf8').trim();
  const run = () => spawnSync(process.execPath, [script, revision, 'notes.md'], {
    cwd, env: { ...env, TAURI_SIGNING_PRIVATE_KEY_PATH: key }, encoding: 'utf8',
  });
  const input = join(cwd, 'out/tauri-preview');
  const output = join(cwd, 'out/tauri-update', version);
  const productName = 'DevTools Workbench Tauri';
  const app = productName + '.app';
  mkdirSync(join(cwd, 'src-tauri'));
  mkdirSync(input, { recursive: true });
  mkdirSync(join(cwd, app, 'Contents/MacOS'), { recursive: true });
  writeFileSync(join(cwd, 'package.json'), JSON.stringify({ version }));
  writeFileSync(join(cwd, 'notes.md'), '测试更新\n');
  const config = publicKey => writeFileSync(join(cwd, 'src-tauri/tauri.conf.json'), JSON.stringify({
    version, productName, identifier: 'dev.test', plugins: { updater: { pubkey: publicKey } },
  }));
  config(pubkey);
  writeFileSync(join(cwd, app, 'Contents/Info.plist'), `<key>CFBundleShortVersionString</key><string>${version}</string>
    <key>CFBundleIdentifier</key><string>dev.test</string>`);
  const archive = (platform, cpu) => {
    const header = Buffer.alloc(8);
    header.writeUInt32LE(0xfeedfacf);
    header.writeUInt32LE(cpu, 4);
    writeFileSync(join(cwd, app, 'Contents/MacOS/devtools-pg-prototype'), header);
    execFileSync('tar', ['-czf', join(input, stem + platform + '.app.tar.gz'), app], { cwd, env });
  };
  archive('macOS-x64', 0x01000007);
  archive('macOS-arm64', 0x01000007);
  const win = join(input, stem + 'Windows-x64-setup.exe');
  const other = win.replace(revision, 'f00ba42');
  writeFileSync(other, 'MZ fake');
  assert.match(run().stderr, /ENOENT/);
  renameSync(other, win);
  assert.match(run().stderr, /Wrong Mac architecture/);
  assert(!existsSync(output));
  archive('macOS-arm64', 0x0100000c);
  // Preserve the key ID but substitute an unrelated public key. An ID-only check must fail.
  const parts = Buffer.from(pubkey, 'base64').toString().split('\n');
  const bytes = Buffer.from(parts[1], 'base64');
  bytes[12] ^= 1;
  parts[1] = bytes.toString('base64');
  config(Buffer.from(parts.join('\n')).toString('base64'));
  assert.match(run().stderr, /Invalid package signature/);
  assert.deepEqual(readdirSync(join(cwd, 'out/tauri-update')), []);
  config(pubkey);
  const result = run();
  assert.equal(result.status, 0, result.stderr);
  const manifest = JSON.parse(readFileSync(join(output, 'latest.json')));
  assert.equal(manifest.notes, '测试更新');
  assert.equal(manifest.version, version);
  assert.deepEqual(Object.keys(manifest.platforms), ['windows-x86_64', 'darwin-x86_64', 'darwin-aarch64']);
  for (const [target, entry] of Object.entries(manifest.platforms)) {
    const file = 'DevTools-1.2.3-' + target + (target.startsWith('windows') ? '-setup.exe' : '.app.tar.gz');
    assert.equal(entry.url, 'https://github.com/pigsun666/devTools/releases/download/tauri-preview/' + file);
    assert.equal(entry.signature, readFileSync(join(output, file + '.sig'), 'utf8').trim());
    assert.match(Buffer.from(entry.signature, 'base64').toString(), /\tversion:1\.2\.3\r?\n/);
  }
  assert.equal(readdirSync(output).length, 7);
  assert.match(run().stderr, /Refusing to overwrite/);
});
