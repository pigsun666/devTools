'use strict';

const { spawn } = require('node:child_process');
const { rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { basename, dirname, resolve } = require('node:path');

function cleanup(directory, retry = false) {
  if (!directory || dirname(resolve(directory)) !== resolve(tmpdir()) ||
      !/^devtools-migration-session-[a-zA-Z0-9]{6}$/.test(basename(directory))) return;
  try {
    rmSync(directory, { recursive: true, force: true, maxRetries: retry ? 12 : 0, retryDelay: 200 });
  } catch { /* Chromium may still be flushing the temporary session. */ }
}

// Windows may hold LevelDB handles until shutdown. Chromium can also recreate
// caches after the Electron quit event on macOS. Retry only after browser exit.
function onQuit(directory) {
  cleanup(directory);
  const child = spawn(process.execPath, [__filename, directory, String(process.pid)], {
    detached: true, stdio: 'ignore', windowsHide: true,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
  });
  child.on('error', () => {});
  child.unref();
}

if (require.main === module) {
  const parent = Number(process.argv[3]);
  let attempts = 0;
  const timer = setInterval(() => {
    try {
      process.kill(parent, 0);
      if (++attempts < 60) return;
    } catch { /* already exited */ }
    clearInterval(timer);
    cleanup(process.argv[2], true);
  }, 150);
}

module.exports = { cleanup, onQuit };
