import { execFileSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import packager from '@electron/packager';
import { filesFor, json } from '../ci/tauri-artifacts.mjs';

const mac = process.platform === 'darwin';
const arch = process.argv[2] || process.arch;
if (mac ? !['x64', 'arm64'].includes(arch) : process.platform !== 'win32' || arch !== 'x64') {
  throw new Error('Build the helper on macOS (arm64 or x64) or Windows (x64).');
}
const directory = import.meta.dirname;
const root = resolve(directory, '../..');
const version = json(join(root, 'package.json')).version;
const manifest = json(join(directory, 'package.json'));
const name = 'DevTools Migration';
const output = join(root, 'out/tauri-migration');
const filename = filesFor(version, (mac ? 'macOS-' : 'Windows-') + arch).migration;
const release = process.env.DEVTOOLS_SIGN_RELEASE === '1';
const run = (cmd, ...args) => execFileSync(cmd, args, { stdio: 'inherit' });
const required = name => {
  if (!process.env[name]) throw new Error('Missing signing configuration: ' + name);
  return process.env[name];
};

function signingOptions() {
  if (!release) return {};
  if (mac) {
    return {
      osxSign: { identity: required('APPLE_SIGNING_IDENTITY'), continueOnError: false },
      osxNotarize: {
        appleId: required('APPLE_ID'), appleIdPassword: required('APPLE_PASSWORD'), teamId: required('APPLE_TEAM_ID'),
      },
    };
  }
  const thumbprint = required('WINDOWS_CERTIFICATE_THUMBPRINT');
  if (!/^[0-9a-f]{40}$/i.test(thumbprint)) throw new Error('Invalid certificate thumbprint.');
  // Select the imported CurrentUser certificate, never pass PFX secrets to signtool.
  delete process.env.WINDOWS_CERTIFICATE_PASSWORD;
  delete process.env.WINDOWS_CERTIFICATE_FILE;
  return {
    windowsSign: {
      signWithParams: ['/sha1', thumbprint], automaticallySelectCertificate: false,
      hashes: ['sha256'], continueOnError: false,
    },
  };
}

const signing = signingOptions();
const stage = await mkdtemp(join(tmpdir(), 'devtools-migration-build-'));
try {
  const source = join(stage, 'app');
  await mkdir(source);
  // Stage only the helper, without the main app's files or dependencies. Keep the
  // legacy productName inside app.asar for Electron's safeStorage and profile path.
  for (const file of ['archive.cjs', 'cleanup.cjs', 'index.html', 'main.cjs', 'preload.cjs', 'renderer.js', 'style.css']) {
    await copyFile(join(directory, file), join(source, file));
  }
  await writeFile(join(source, 'package.json'), JSON.stringify({ ...manifest, version }));
  const [bundle] = await packager({
    name, executableName: name, dir: source, out: join(stage, 'bundle'), arch, platform: process.platform,
    appVersion: version, appBundleId: 'dev.devtools.workbench.migration', asar: true, prune: false,
    icon: join(root, mac ? 'src-tauri/icons/icon.icns' : 'src-tauri/icons/icon.ico'),
    electronVersion: json(join(root, 'node_modules/electron/package.json')).version,
    electronZipDir: process.env.DEVTOOLS_ELECTRON_ZIP_DIR,
    ...signing,
  });
  const archive = join(stage, filename);
  if (mac) {
    const app = join(bundle, name + '.app');
    if (!release) run('/usr/bin/codesign', '--force', '--deep', '--sign', '-', app);
    run('/usr/bin/codesign', '--verify', '--deep', '--strict', app);
    if (release) run('xcrun', 'stapler', 'validate', app);
    run('/usr/bin/ditto', '-c', '-k', '--sequesterRsrc', '--keepParent', app, archive);
    run('/usr/bin/unzip', '-tq', archive);
  } else {
    if (release) {
      process.env.MIGRATION_EXE = join(bundle, name + '.exe');
      run('pwsh', '-NoProfile', '-NonInteractive', '-Command',
        '$s = Get-AuthenticodeSignature -LiteralPath $env:MIGRATION_EXE; ' +
        'if ($s.Status -ne "Valid" -or $s.SignerCertificate.Thumbprint -ne $env:WINDOWS_CERTIFICATE_THUMBPRINT) { throw "Invalid helper signature" }');
    }
    run('tar.exe', '-a', '-cf', archive, '-C', dirname(bundle), basename(bundle));
    run('7z', 't', archive);
  }
  await mkdir(output, { recursive: true });
  await copyFile(archive, join(output, filename));
  console.log('Created ' + join(output, filename));
} finally {
  await rm(stage, { recursive: true, force: true, maxRetries: 3 });
}
