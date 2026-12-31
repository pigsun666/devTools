// Run with the local Electron binary, isolated scratch data and test-only keys.
import assert from 'node:assert/strict';
import { createDecipheriv, createHash, pbkdf2Sync, randomUUID } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { existsSync } from 'node:fs';
import { setTimeout as wait } from 'node:timers/promises';
import { join } from 'node:path';
import { _electron as electron } from 'playwright-core';

const root = await mkdtemp(join(tmpdir(), 'devtools-migration-test-'));
const fixtureName = 'DevTools Migration Test';
const source = join(root, fixtureName);
const password = '临时口令-migration';
const dest = join(root, 'snapshot.dtmigration');
const connection = { id: randomUUID(), tool: 'postgres', name: 'fixture', host: 'localhost', port: 5432, username: 'tester', password: 'only-in-test' };
const query = { id: randomUUID(), name: 'fixture', connectionId: connection.id, database: 'demo', sql: 'SELECT 123', updatedAt: 1 };
const storage = { 'devtools.layout.v2': '{"tool":"postgres"}', 'devtools.appearance.theme': 'dark',
  ['devtools.queryHistory.v3:' + JSON.stringify([connection.id, 'demo'])]: '{"history":[]}' };

async function fingerprints() {
  const digests = {};
  for (const name of await readdir(source, { recursive: true, withFileTypes: true })) {
    if (!name.isFile()) continue;
    const file = join(name.parentPath, name.name);
    digests[file] = createHash('sha256').update(await readFile(file)).digest('hex');
  }
  return digests;
}

let application;
try {
  await mkdir(source);
  // The seed and exporter run in separate Electron processes with the same
  // synthetic app name. They cannot access a normal Workbench userData dir.
  for (const name of ['seed', 'export']) {
    const dir = join(root, name);
    await mkdir(dir);
    await writeFile(join(dir, 'package.json'), JSON.stringify({ name, productName: fixtureName, main: 'boot.cjs' }));
    const code = name === 'seed' ? `
      app.whenReady().then(async () => {
        const w = new BrowserWindow({show:false});
        await w.loadFile(require('node:path').join(__dirname,'seed.html'));
      });
    ` : `require('./main.cjs');`;
    await writeFile(join(dir, 'boot.cjs'), `
      const { app, BrowserWindow, dialog } = require('electron');
      app.setPath('appData', ${JSON.stringify(root)});
      app.setPath('userData', ${JSON.stringify(source)});
      app.setPath('sessionData', ${JSON.stringify(source)});
      if (app.getName() !== ${JSON.stringify(fixtureName)} || app.getPath('userData') !== ${JSON.stringify(source)}) {
        throw new Error('Expected a disposable Electron profile');
      }
      dialog.showSaveDialog = async () => ({ canceled:false, filePath:${JSON.stringify(dest)} });
      ${code}
    `);
  }
  await writeFile(join(root, 'seed/seed.html'), '<!doctype html><title>Temporary profile</title>');
  for (const name of ['main.cjs', 'archive.cjs', 'cleanup.cjs', 'preload.cjs', 'index.html', 'style.css', 'renderer.js']) {
    await copyFile(join(import.meta.dirname, name), join(root, 'export', name));
  }
  const launch = dir => electron.launch({
    args: [join(root, dir), '--use-mock-keychain'],
    timeout: 30_000,
  });
  application = await launch('seed');
  const seed = await application.firstWindow();
  await seed.waitForURL('**/seed.html');
  await seed.evaluate(items => {
    for (const [key, value] of Object.entries(items)) localStorage.setItem(key, value);
    localStorage.setItem('unrelated', 'ignored');
  }, storage);
  const [record, favorites] = await application.evaluate(async ({ safeStorage }, { connection, query }) => {
    const encrypt = async value => (await safeStorage.encryptStringAsync(JSON.stringify(value))).toString('base64');
    return [await encrypt(connection), await encrypt([query])];
  }, { connection, query });
  await writeFile(join(source, 'connections.v1.json'), JSON.stringify({ version: 1, records: [{ id: connection.id, ciphertext: record }] }));
  await writeFile(join(source, 'queries.v1.json'), JSON.stringify({ version: 1, ciphertext: favorites }));
  await application.evaluate(({ session }) => session.defaultSession.flushStorageData());
  await application.close();
  application = null;
  const before = await fingerprints();
  application = await launch('export');
  const page = await application.firstWindow();
  page.setDefaultTimeout(15_000);
  await page.locator('#password').fill(password);
  await page.locator('#repeat').fill(password + '错');
  await page.getByRole('button').click();
  assert.match(await page.getByRole('status').textContent(), /两次输入的口令不一致/);
  await page.locator('#repeat').fill(password);
  await page.getByRole('button').click();
  await page.waitForFunction(() => !document.querySelector('button').disabled);
  const message = await page.getByRole('status').textContent();
  assert.match(message, /^已导出 1 个连接、1 条收藏 SQL、3 项本地记录/);
  assert.equal(await page.locator('#password').inputValue(), '');
  assert.equal(await page.locator('#repeat').inputValue(), '');
  const temporary = await application.evaluate(({ app }) => app.getPath('userData'));
  assert.notEqual(temporary, source);
  await application.close();
  application = null;
  for (let attempt = 0; attempt < 100 && existsSync(temporary); attempt++) await wait(200);
  assert.equal(existsSync(temporary), false, 'the copied Chromium profile must be removed');
  assert.deepEqual(await fingerprints(), before);
  const bytes = await readFile(dest);
  const key = pbkdf2Sync(password, bytes.subarray(15, 31), 600_000, 32, 'sha256');
  const cipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(31, 43));
  cipher.setAAD(bytes.subarray(0, 43));
  cipher.setAuthTag(bytes.subarray(-16));
  const plain = Buffer.concat([cipher.update(bytes.subarray(43, -16)), cipher.final()]);
  assert.deepEqual(JSON.parse(plain), { profiles: [connection], queries: [query], storage });
  console.log('Electron migration passed for safeStorage, localStorage, archive and unchanged source files.');
} finally {
  await application?.close();
  await rm(root, { recursive: true, force: true, maxRetries: 3 });
}
