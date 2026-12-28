import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

const { version, productName } = JSON.parse(readFileSync('package.json', 'utf8'));
const app = join('out', `${productName}-win32-x64`);
const output = join('out', 'make', `DevTools-Workbench-${version}-Setup-x64.exe`);
if (process.env.DEVTOOLS_SIGN_RELEASE === '1') {
  throw new Error('Use npm run make on Windows for a signed release.');
}
if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error('Expected a numeric release version.');

// Only remove files the installer owns. Never recursively delete an installation directory.
let size = 0;
const uninstall = [];
function collect(directory) {
  for (const item of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, item.name);
    if (/["$\r\n]/.test(item.name) || item.isSymbolicLink()) throw new Error(`Unsupported file: ${path}`);
    const windowsPath = relative(app, path).split(sep).join('\\');
    if (item.isDirectory()) {
      collect(path);
      uninstall.push(`RMDir "$INSTDIR\\${windowsPath}"`);
    } else {
      size += statSync(path).size;
      uninstall.push(`Delete "$INSTDIR\\${windowsPath}"`);
    }
  }
}

collect(app);
mkdirSync('out/make', { recursive: true });
writeFileSync('out/windows-uninstall.nsh', uninstall.join('\n') + '\n');
const flag = process.platform === 'win32' ? '/' : '-';
execFileSync(process.env.MAKENSIS || 'makensis', [
  flag + 'NOCD', flag + 'INPUTCHARSET', 'UTF8',
  flag + 'DVERSION=' + version, flag + 'DSIZE_KB=' + Math.ceil(size / 1024),
  flag + 'DAPP_DIR=' + app, flag + 'DINSTALLER=' + output, 'scripts/windows.nsi',
], { stdio: 'inherit' });
console.log(`Windows x64 installer: ${output}`);
