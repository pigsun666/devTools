'use strict';

const { app, BrowserWindow, dialog, ipcMain, safeStorage } = require('electron');
const { mkdtempSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { onQuit } = require('./cleanup.cjs');
const { join } = require('node:path');
const { copySession, saveNew, seal, snapshot, validPassword } = require('./archive.cjs');

// Keep package.json's productName identical to Electron Workbench. Electron
// derives both its default profile and the macOS safeStorage service from it.
// The helper's executable and bundle identifier remain independent.
const profile = join(app.getPath('appData'), app.getName());
const temporary = mkdtempSync(join(tmpdir(), 'devtools-migration-session-'));
app.setPath('userData', temporary);
app.setPath('sessionData', temporary);
app.on('quit', () => onQuit(temporary));

const html = join(__dirname, 'index.html');
const title = 'DevTools 旧版迁移助手';
let busy = false;

async function start() {
  try {
    copySession(profile, temporary);
  } catch {
    throw new Error('无法复制旧版存储。请完全退出旧版，再打开迁移助手。');
  }
  await app.whenReady();
  const window = new BrowserWindow({
    title, width: 520, height: 548, minWidth: 480, minHeight: 520, autoHideMenuBar: true, show: false,
    webPreferences: {
      preload: join(__dirname, 'preload.cjs'), sandbox: true, contextIsolation: true,
      nodeIntegration: false, spellcheck: false, devTools: false,
    },
  });
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', event => event.preventDefault());
  window.webContents.session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  window.on('close', event => { if (busy) event.preventDefault(); });
  window.on('closed', () => app.quit());
  // Bind IPC to the document Chromium actually committed for our fixed local
  // file. On Windows, Node and Chromium can spell the same path differently.
  await window.loadFile(html);
  const frame = window.webContents.mainFrame;
  const url = frame.url;
  if (!url.startsWith('file:///') || !url.endsWith('/index.html')) throw new Error('Invalid migration page');
  ipcMain.handle('export-workbench', async (event, password, storage) => {
    if (event.sender !== window.webContents || event.senderFrame !== frame ||
        frame !== window.webContents.mainFrame || frame.url !== url) {
      return { error: '请从迁移助手主窗口导出。' };
    }
    if (busy) return { error: '正在导出，请稍候。' };
    if (!validPassword(password)) return { error: '请检查迁移口令的长度和字符。' };
    busy = true;
    try {
      const { canceled, filePath } = await dialog.showSaveDialog(window, {
        title: '保存加密迁移文件', defaultPath: 'DevTools-Workbench.dtmigration',
        filters: [{ name: 'DevTools 加密迁移文件', extensions: ['dtmigration'] }],
      });
      if (canceled || !filePath) return { canceled: true };
      if (!filePath.toLowerCase().endsWith('.dtmigration')) return { error: '请使用 .dtmigration 文件扩展名。' };
      const { profiles, queries, storage: preferences } = await snapshot(profile, safeStorage, storage);
      const bytes = await seal({ profiles, queries, storage: preferences }, password);
      await saveNew(filePath, bytes);
      return { profiles: profiles.length, queries: queries.length, storage: Object.keys(preferences).length };
    } catch (error) {
      if (error.code === 'EEXIST') return { error: '文件已存在，请换一个新文件名。' };
      return { error: error.code ? '无法写入迁移文件，请检查目录权限和可用空间。' : error.message };
    } finally {
      busy = false;
    }
  });
  window.show();
}

start().catch(async () => {
  await app.whenReady();
  dialog.showErrorBox(title, '无法启动迁移助手。请完全退出旧版并检查本地存储权限后重试。');
  app.quit();
});
