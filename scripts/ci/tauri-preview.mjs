// Package the native Tauri build as a test artifact. No release or tag operations.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const target = process.argv[2];
const config = JSON.parse(readFileSync('src-tauri/tauri.conf.json', 'utf8'));
const version = JSON.parse(readFileSync('package.json', 'utf8')).version;
const revision = process.env.GITHUB_SHA;
assert.equal(version, config.version);
assert.match(revision, /^[a-f0-9]{40}$/);
const windows = target === 'Windows-x64';
assert.ok(windows || target === 'macOS-x64' || target === 'macOS-arm64');
const cross = windows && process.platform === 'linux';
if (!cross) assert.equal(process.platform, windows ? 'win32' : 'darwin');
const release = resolve('src-tauri/target', cross ? 'x86_64-pc-windows-gnu' : '', 'release');
const out = 'out/tauri-preview';
const name = `DevTools-Workbench-Tauri-${version}-test-${revision.slice(0, 7)}-${target}`;
const installer = join(out, name + (windows ? '-setup.exe' : '.dmg'));
const binary = 'devtools-pg-prototype';
const run = (program, ...args) => execFileSync(program, args, { encoding: 'utf8' }).trim();
const digest = file => createHash('sha256').update(readFileSync(file)).digest('hex');
function checkBinary(path) {
  const data = readFileSync(path);
  assert(!data.includes('DEVTOOLS_BENCH_FILE'), 'Unexpected benchmark hooks');
  if (windows) {
    assert.equal(data.toString('ascii', 0, 2), 'MZ');
    const pe = data.readUInt32LE(0x3c);
    assert.equal(data.readUInt32LE(pe), 0x4550);
    assert.equal(data.readUInt16LE(pe + 4), 0x8664, 'Expected AMD64 payload');
  } else {
    assert.equal(run('lipo', '-archs', path), target === 'macOS-arm64' ? 'arm64' : 'x86_64');
  }
}

mkdirSync(out, { recursive: true });
if (windows) {
  checkBinary(join(release, binary + '.exe'));
  const folder = join(release, 'bundle', 'nsis');
  const files = readdirSync(folder).filter(file => file.endsWith('-setup.exe'));
  assert.equal(files.length, 1, 'Expected one Tauri NSIS installer');
  copyFileSync(join(folder, files[0]), installer);
  run('7z', 't', installer);
  if (cross) {
    const contents = run('7z', 'l', installer);
    assert.match(contents, /WebView2Loader\.dll/i, 'Missing WebView2Loader.dll');
    // The full PE dump includes tens of MiB of exception tables. Stream only imports.
    const imports = run('bash', '-eo', 'pipefail', '-c',
      'x86_64-w64-mingw32-objdump -p "$1" | grep "DLL Name:"', 'imports', join(release, binary + '.exe'));
    for (const [, dll] of imports.matchAll(/DLL Name:\s+(lib(?:gcc|winpthread|stdc\+\+)\S*\.dll)/gi)) {
      assert.ok(contents.toLowerCase().includes(dll.toLowerCase()), 'Missing ' + dll);
    }
  }
} else {
  const app = config.productName + '.app';
  const source = join(release, 'bundle', 'macos', app);
  const stage = mkdtempSync(join(tmpdir(), 'tauri-image-'));
  const mount = mkdtempSync(join(tmpdir(), 'tauri-check-'));
  const bundle = join(stage, app);
  run('ditto', source, bundle);
  const executable = join(app, 'Contents', 'MacOS', binary);
  const plist = join(bundle, 'Contents', 'Info.plist');
  assert.equal(run('/usr/libexec/PlistBuddy', '-c', 'Print :CFBundleIdentifier', plist), config.identifier);
  assert.equal(run('/usr/libexec/PlistBuddy', '-c', 'Print :CFBundleShortVersionString', plist), version);
  checkBinary(join(stage, executable));
  // Ad hoc signature only, including the ARM64 executable. No Apple credentials.
  run('codesign', '--force', '--sign', '-', '--timestamp=none', bundle);
  run('codesign', '--verify', '--strict', bundle);
  // Archive the very same signed .app that will be on the disk image.
  // No updater private key is required or exposed on the build runner.
  const archive = join(out, name + '.app.tar.gz');
  execFileSync('/usr/bin/tar', ['-czf', archive, '-C', stage, app], {
    env: { ...process.env, COPYFILE_DISABLE: '1' },
  });
  const hash = digest(archive);
  console.log(hash, archive);
  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(process.env.GITHUB_OUTPUT, `archive=${archive}\narchive_sha256=${hash}\n`);
  }
  symlinkSync('/Applications', join(stage, 'Applications'));
  run('hdiutil', 'create', '-quiet', '-fs', 'HFS+', '-format', 'UDZO',
    '-volname', config.productName, '-srcfolder', stage, installer);
  run('hdiutil', 'verify', installer);
  run('hdiutil', 'attach', '-readonly', '-nobrowse', '-noautoopen', '-mountpoint', mount, installer);
  try {
    assert.equal(digest(join(mount, executable)), digest(join(stage, executable)));
    run('codesign', '--verify', '--strict', join(mount, app));
  } finally {
    run('hdiutil', 'detach', mount);
  }
}
const sha256 = digest(installer);
console.log(sha256, installer);
if (process.env.GITHUB_OUTPUT) {
  appendFileSync(process.env.GITHUB_OUTPUT, `path=${installer.replaceAll('\\', '/')}\nsha256=${sha256}\n`);
}
