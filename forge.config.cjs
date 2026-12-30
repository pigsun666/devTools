const { execFileSync } = require('node:child_process');
const { join } = require('node:path');

const windows = process.platform === 'win32';
const mac = process.platform === 'darwin';
const release = process.env.DEVTOOLS_SIGN_RELEASE === '1';
const signingFile = process.env.WINDOWS_CERTIFICATE_FILE;
const signingPassword = process.env.WINDOWS_CERTIFICATE_PASSWORD;

if (release && mac && (!process.env.APPLE_ID || !process.env.APPLE_APP_SPECIFIC_PASSWORD || !process.env.APPLE_TEAM_ID)) {
  throw new Error('Missing macOS notarization credentials.');
}
if (release && windows && (!signingFile || !signingPassword)) {
  throw new Error('Missing Windows signing certificate.');
}

module.exports = {
  // ssh2 has a JavaScript implementation. Its optional accelerators are host-specific.
  rebuildConfig: { onlyModules: [] },
  packagerConfig: {
    asar: true,
    ...(process.env.DEVTOOLS_ELECTRON_ZIP_DIR ? { electronZipDir: process.env.DEVTOOLS_ELECTRON_ZIP_DIR } : {}),
    appBundleId: 'dev.devtools.workbench',
    executableName: 'DevTools Workbench',
    ignore: [
      /^\/(?:src|src-tauri|tests|scripts|resources|out|\.github|\.cache|\.env[^/]*)(?:\/|$)/,
      /\/node_modules\/cpu-features(?:\/|$)/,
      /\/node_modules\/ssh2\/lib\/protocol\/crypto\/build(?:\/|$)/,
      /^\/(?:tsconfig.*\.json|vite\.config\.mjs|compose\.test\.yml|PRODUCT\.md|README\.md)$/,
    ],
    ...(release && mac ? {
      osxSign: {},
      osxNotarize: {
        appleId: process.env.APPLE_ID,
        appleIdPassword: process.env.APPLE_APP_SPECIFIC_PASSWORD,
        teamId: process.env.APPLE_TEAM_ID,
      },
    } : {}),
    ...(release && windows ? {
      windowsSign: { certificateFile: signingFile, certificatePassword: signingPassword },
    } : {}),
  },
  makers: [
    { name: '@electron-forge/maker-dmg', platforms: ['darwin'] },
    {
      name: '@electron-forge/maker-squirrel',
      platforms: ['win32'],
      config: {
        name: 'devtools_workbench',
        setupExe: 'DevTools-Workbench-Setup-x64.exe',
        ...(release ? { certificateFile: signingFile, certificatePassword: signingPassword } : {}),
      },
    },
  ],
  hooks: {
    prePackage: async (_config, platform) => {
      if (release && platform !== process.platform) throw new Error('Signed releases require the target OS.');
    },
    postPackage: async (_config, { platform, arch, outputPaths }) => {
      if (platform !== 'darwin' || arch !== 'arm64' || release) return;
      for (const path of outputPaths) {
        const bundle = join(path, 'DevTools Workbench.app');
        execFileSync('codesign', ['--force', '--deep', '--sign', '-', bundle]);
        execFileSync('codesign', ['--verify', '--deep', '--strict', bundle]);
      }
    },
  },
};
