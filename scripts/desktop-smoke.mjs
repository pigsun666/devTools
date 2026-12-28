import assert from 'node:assert/strict';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { _electron as electron } from 'playwright-core';

const profile = await mkdtemp(join(tmpdir(), 'devtools-desktop-smoke-'));
const executablePath = process.env.DEVTOOLS_APP_EXECUTABLE;
const name = 'Local PG smoke ' + Date.now();
const password = 'devtools';
const hasServices = process.env.DEVTOOLS_INTEGRATION === '1';
const catalogTable = 'devtools_smoke_' + Date.now();
const scope = 'scope_' + catalogTable.slice('devtools_smoke_'.length);
const scopeTable = 'sample_' + scope;
let application;

async function launch() {
  application = await electron.launch({
    executablePath,
    args: [...(executablePath ? [] : ['.']), `--user-data-dir=${profile}`],
    timeout: 30_000,
  });
  const page = await application.firstWindow();
  await page.getByRole('navigation', { name: '工具切换' }).getByRole('button', { name: 'PostgreSQL', exact: true }).waitFor();
  return page;
}

async function changeTheme(page, name) {
  await page.getByRole('button', { name: '主题配色', exact: true }).click();
  const theme = page.getByRole('menu', { name: '主题配色' });
  await theme.getByRole('menuitemradio', { name, exact: true }).click();
  await theme.waitFor({ state: 'hidden' });
}

function luminance(hex) {
  let color = hex.slice(1);
  if (color.length === 3) color = [...color].map(channel => channel.repeat(2)).join('');
  const rgb = color.match(/../g).map(channel => parseInt(channel, 16) / 255)
    .map(channel => channel <= .04045 ? channel / 12.92 : ((channel + .055) / 1.055) ** 2.4);
  return .2126 * rgb[0] + .7152 * rgb[1] + .0722 * rgb[2];
}

try {
  const page = await launch();
  const rendererErrors = [];
  page.on('pageerror', (error) => rendererErrors.push(error.message));
  const initialUrl = new URL(page.url());
  assert.equal(initialUrl.protocol, 'file:');
  const security = await application.evaluate(({ BrowserWindow, app }) => {
    const window = BrowserWindow.getAllWindows()[0];
    const preferences = window.webContents.getLastWebPreferences();
    return {
      isolated: preferences.contextIsolation,
      sandboxed: preferences.sandbox,
      nodeIntegration: preferences.nodeIntegration,
      profile: app.getPath('userData'),
    };
  });
  assert.deepEqual(security, {
    isolated: true,
    sandboxed: true,
    nodeIntegration: false,
    profile: security.profile,
  });
  assert.equal(await realpath(security.profile), await realpath(profile));
  assert.equal(await page.evaluate(() => typeof window.require), 'undefined');
  const palettes = [
    ['dark', '深色', 'dark'],
    ['light', '浅色', 'light'],
  ];
  const backgrounds = new Set();
  for (const [id, label, scheme] of palettes) {
    await changeTheme(page, label);
    const actual = await page.evaluate(() => {
      const style = getComputedStyle(document.documentElement);
      const colors = ['canvas', 'surface', 'text', 'quiet', 'accent', 'accent-ink', 'sql-keyword', 'sql-string', 'sql-number']
        .map(key => style.getPropertyValue('--' + key).trim());
      return { theme: document.documentElement.dataset.theme, scheme: style.colorScheme, colors };
    });
    assert.equal(actual.theme, id);
    assert.equal(actual.scheme, scheme);
    const [canvas, surface, text, quiet, accent, ink, keyword, string, number] = actual.colors;
    backgrounds.add(canvas);
    for (const [foreground, background] of [[text, canvas], [quiet, surface], [ink, accent], ...[keyword, string, number].map(token => [token, canvas])]) {
      const [darker, lighter] = [luminance(foreground), luminance(background)].sort((a, b) => a - b);
      assert.ok((lighter + .05) / (darker + .05) >= 4.5, `${id}: ${foreground} on ${background}`);
    }
  }
  assert.equal(backgrounds.size, palettes.length);
  await page.emulateMedia({ colorScheme: 'light' });
  await changeTheme(page, '跟随系统');
  await page.waitForFunction(() => document.documentElement.dataset.theme === 'light');
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.waitForFunction(() => document.documentElement.dataset.theme === 'dark');
  await changeTheme(page, '浅色');
  await page.getByRole('button', { name: '主题配色', exact: true }).click();
  const themeMenu = page.getByRole('menu', { name: '主题配色' });
  assert.equal(await themeMenu.getByRole('menuitemradio', { name: '浅色' }).getAttribute('aria-checked'), 'true');
  await page.keyboard.press('Escape');
  await page.getByLabel('调整连接列表宽度').focus();
  await page.keyboard.press('ArrowRight');
  assert.equal(await page.getByLabel('调整连接列表宽度').getAttribute('aria-valuenow'), '257');
  if (!hasServices && process.env.DEVTOOLS_SMOKE_SCREENSHOT) {
    await page.getByLabel('调整连接列表宽度').blur();
    await page.screenshot({ path: process.env.DEVTOOLS_SMOKE_SCREENSHOT });
  }
  await page.getByRole('button', { name: '新建连接', exact: true }).first().click();
  await page.getByLabel('连接名称').fill(name);
  const tls = page.getByRole('checkbox', { name: '启用 TLS' });
  await tls.check();
  await page.getByLabel('SNI 主机名').waitFor();
  await tls.uncheck();
  await page.getByLabel('主机', { exact: true }).fill('127.0.0.1');
  await page.getByLabel('端口').fill('15432');
  assert.equal(await page.getByLabel('初始数据库（可选）').isVisible(), false);
  await page.getByLabel('用户名').fill('devtools');
  await page.getByLabel('密码').fill(password);
  await page.getByText('数据库显示与自动打开', { exact: true }).click();
  await page.getByLabel('仅显示这些数据库').fill('devtools\npostgres');
  if (hasServices) await page.getByLabel('打开连接时自动打开').fill('devtools');
  if (hasServices) {
    await page.getByRole('button', { name: '测试连接' }).click();
    await page.getByText('连接测试成功。', { exact: true }).waitFor();
  }
  await page.getByRole('button', { name: '加密保存' }).click();
  await page.getByRole('heading', { name, exact: true }).waitFor();
  const stored = await page.evaluate(async (connectionName) =>
    (await window.desktop.list()).find((item) => item.name === connectionName), name);
  assert.ok(stored);
  assert.equal('password' in stored, false);
  const raw = await readFile(join(security.profile, 'connections.v1.json'), 'utf8');
  assert.ok(!raw.includes(name) && !raw.includes('127.0.0.1') && !raw.includes(password));
  const record = JSON.parse(raw).records.find((entry) => entry.id === stored.id);
  assert.deepEqual(Object.keys(record).sort(), ['ciphertext', 'id']);
  assert.deepEqual(rendererErrors, []);
  await application.close();

  const reopened = await launch();
  assert.equal(await reopened.evaluate(() => document.documentElement.dataset.theme), 'light');
  const read = await reopened.evaluate((id) => window.desktop.get(id), stored.id);
  assert.equal(read.name, name);
  assert.equal(read.password, password);
  assert.equal(read.database, '');
  assert.deepEqual(read.visibleDatabases, ['devtools', 'postgres']);

  if (hasServices) {
    await reopened.getByRole('button', { name, exact: true }).first().click();
    const list = reopened.getByLabel('数据库列表', { exact: true });
    await list.getByRole('button', { name: 'devtools', exact: true }).waitFor();
    await reopened.getByRole('button', { name: `devtools · ${name}`, exact: true }).waitFor();
    if (process.env.DEVTOOLS_SMOKE_SCREENSHOT) {
      await reopened.screenshot({ path: process.env.DEVTOOLS_SMOKE_SCREENSHOT });
    }
    await reopened.getByLabel('筛选数据库').fill('devtools');
    await list.getByRole('button', { name: 'postgres', exact: true }).waitFor({ state: 'hidden' });
    await list.getByRole('button', { name: 'devtools', exact: true }).click();
    await reopened.getByRole('textbox', { name: 'SQL 编辑器' }).fill('SELECT current_database() AS database');
    assert.equal(await reopened.locator('.work-panel:visible .work-heading').count(), 0);
    const sqlTools = reopened.getByRole('group', { name: 'SQL 工具栏', exact: true });
    const runButton = sqlTools.getByRole('button', { name: '运行 SQL', exact: true });
    const shortcut = process.platform === 'darwin' ? '⌘ ↵' : 'Ctrl+Enter';
    assert.equal(await runButton.getAttribute('title'), `运行 SQL (${shortcut})`);
    assert.equal(await runButton.textContent(), '运行');
    await reopened.getByRole('button', { name: '连接操作' }).click();
    const connectionMenu = reopened.getByRole('menu', { name: '连接操作' });
    await connectionMenu.getByRole('menuitem', { name: '断开当前工作区' }).waitFor();
    await reopened.keyboard.press('Escape');
    await reopened.getByRole('button', { name: '运行 SQL', exact: true }).click();
    await reopened.getByRole('cell', { name: 'devtools', exact: true }).waitFor();

    await reopened.getByRole('button', { name, exact: true }).last().click();
    await reopened.getByLabel('筛选数据库').clear();
    await list.getByRole('button', { name: 'postgres', exact: true }).click();
    await reopened.getByRole('textbox', { name: 'SQL 编辑器' }).fill('SELECT current_database() AS database');
    await reopened.getByRole('button', { name: '运行 SQL', exact: true }).click();
    await reopened.getByRole('cell', { name: 'postgres', exact: true }).waitFor();
    await reopened.getByRole('button', { name: `devtools · ${name}`, exact: true }).click();
    await reopened.getByRole('cell', { name: 'devtools', exact: true }).waitFor();
    const editor = reopened.getByRole('textbox', { name: 'SQL 编辑器' });
    const editorText = () => editor.innerText();
    const runSql = reopened.getByRole('button', { name: '运行 SQL', exact: true });
    await editor.fill(`CREATE SCHEMA "${scope}"`);
    await runSql.click();
    await reopened.getByText(/CREATE.*0 行/).waitFor();
    await editor.fill(`CREATE TABLE "${scope}".${scopeTable} AS SELECT 'Scoped match' AS marker`);
    await runSql.click();
    await reopened.locator('.pg-query:visible').getByText(/SELECT.*1 行/).waitFor();
    await editor.fill(`SELECT * FROM ${scopeTable}`);
    await runSql.click();
    await reopened.getByRole('cell', { name: 'Scoped match', exact: true }).waitFor();
    const resolved = reopened.getByText(`已定位 "${scope}"."${scopeTable}"`, { exact: true });
    await resolved.waitFor();
    if (process.env.DEVTOOLS_THEME_SCREENSHOT) {
      await changeTheme(reopened, '霜白');
      await reopened.getByRole('button', { name: '主题配色', exact: true }).click();
      await reopened.getByRole('menu', { name: '主题配色' }).waitFor();
      await reopened.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      await reopened.screenshot({ path: process.env.DEVTOOLS_THEME_SCREENSHOT });
      await reopened.keyboard.press('Escape');
    }
    assert.equal(await editorText(), `SELECT * FROM ${scopeTable}`);
    if (process.env.DEVTOOLS_SCOPE_SCREENSHOT) await reopened.screenshot({ path: process.env.DEVTOOLS_SCOPE_SCREENSHOT });
    await editor.fill(`UPDATE ${scopeTable} SET marker = 'Unexpected write'`);
    await runSql.click();
    await reopened.getByText(new RegExp(`relation "${scopeTable}" does not exist`)).waitFor();

    const otherScope = scope + '_other';
    const resultHeading = reopened.locator('.pg-query:visible .pg-result-heading');
    const execute = async (sql, command) => {
      await editor.fill(sql);
      await runSql.click();
      await resultHeading.getByText(command).waitFor();
    };
    await execute(`CREATE SCHEMA "${otherScope}"`, /CREATE.*0 行/);
    await execute(`CREATE TABLE "${otherScope}".${scopeTable} AS SELECT 'Other schema' AS marker`, /SELECT.*1 行/);
    await editor.fill(`SELECT * FROM ${scopeTable}`);
    await runSql.click();
    await reopened.getByText(/找到同名表/).waitFor();
    assert.equal(await reopened.getByRole('cell', { name: 'Other schema', exact: true }).count(), 0);
    await execute(`CREATE TABLE public.${scopeTable} AS SELECT 'Search path wins' AS marker`, /SELECT.*1 行/);
    await editor.fill(`SELECT * FROM ${scopeTable}`);
    await runSql.click();
    await reopened.getByRole('cell', { name: 'Search path wins', exact: true }).waitFor();
    assert.equal(await resolved.count(), 0);
    await execute(`DROP TABLE public.${scopeTable}, "${otherScope}".${scopeTable}`, /DROP.*0 行/);
    await execute(`DROP SCHEMA "${otherScope}"`, /DROP.*0 行/);
    const completion = reopened.locator('.cm-tooltip-autocomplete [role="listbox"]');
    await editor.fill(`SELECT * FROM "${scope}".${scopeTable.slice(0, -3)}`);
    await editor.press('Control+Space');
    await completion.getByRole('option', { name: new RegExp(scopeTable) }).waitFor();
    if (process.env.DEVTOOLS_COMPLETION_SCREENSHOT) {
      await reopened.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      await reopened.screenshot({ path: process.env.DEVTOOLS_COMPLETION_SCREENSHOT });
    }
    await completion.getByRole('option', { name: new RegExp(scopeTable) }).first().click();
    assert.equal(await editorText(), `SELECT * FROM "${scope}"."${scopeTable}"`);
    await runSql.click();
    await reopened.getByRole('cell', { name: 'Scoped match', exact: true }).waitFor();
    const queryDatabase = reopened.getByRole('combobox', { name: '查询数据库', exact: true });
    const querySchema = reopened.getByRole('combobox', { name: '查询 Schema', exact: true });
    await querySchema.selectOption(scope);
    await reopened.waitForFunction(value => document.querySelector('select[aria-label="查询 Schema"]').value === value, scope);
    const draft = `select 'ignored';\nselect * from ${scopeTable}`;
    await editor.fill(draft);
    await editor.press('End');
    await editor.press('Shift+Home');
    const editorMenu = reopened.getByRole('menu', { name: 'SQL 编辑器操作' });
    await editor.dispatchEvent('contextmenu', { clientX: 410, clientY: 180, button: 2 });
    await editorMenu.getByRole('menuitem', { name: '运行所选 SQL' }).click();
    await reopened.getByRole('cell', { name: 'Scoped match', exact: true }).waitFor();
    assert.equal(await reopened.getByRole('cell', { name: 'ignored', exact: true }).count(), 0);
    await editor.dispatchEvent('contextmenu', { clientX: 410, clientY: 180, button: 2 });
    await editorMenu.getByRole('menuitem', { name: '格式化所选 SQL' }).click();
    await editor.getByText('SELECT', { exact: true }).first().waitFor();
    assert.match(await editorText(), /^select 'ignored';/);
    await editor.fill(`SELECT t.ma FROM ${scopeTable} AS t`);
    await editor.press('Home');
    for (let i = 0; i < 11; i++) await editor.press('ArrowRight');
    await editor.press('r');
    await completion.getByRole('option', { name: /marker text/ }).waitFor();
    if (process.env.DEVTOOLS_COMPLETION_SCREENSHOT) {
      await reopened.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      await reopened.screenshot({ path: process.env.DEVTOOLS_COMPLETION_SCREENSHOT });
    }
    await editor.press('Escape');
    await editor.fill('SELECT current_datab');
    await completion.getByRole('option', { name: /current_database.*pg_catalog/ }).waitFor();
    await editor.press('Escape');
    const beforeSwitch = await editorText();
    await queryDatabase.selectOption('postgres');
    await reopened.waitForFunction(() => document.querySelector('.pg-query:not([hidden]) select[aria-label="查询数据库"]').value === 'postgres');
    assert.equal(await editorText(), beforeSwitch);
    await editor.fill('SELECT current_database() AS switched_database');
    await runSql.click();
    await reopened.getByRole('cell', { name: 'postgres', exact: true }).waitFor();
    await queryDatabase.selectOption('devtools');
    await reopened.waitForFunction(() => document.querySelector('.pg-query:not([hidden]) select[aria-label="查询数据库"]').value === 'devtools');
    await editor.fill(`CREATE TABLE public.${catalogTable} (id integer PRIMARY KEY, label text, day date)`);
    await reopened.getByRole('button', { name: '运行 SQL', exact: true }).click();
    await reopened.getByText(/CREATE.*0 行/).waitFor();
    await editor.fill(`INSERT INTO public.${catalogTable} (id, label, day) VALUES (1, 'Sample row', '2026-01-04'), (2, 'Other row', NULL)`);
    await reopened.getByRole('button', { name: '运行 SQL', exact: true }).click();
    await reopened.getByText(/INSERT.*2 行/).waitFor();
    await sqlTools.getByRole('button', { name: /^保存查询 \((⌘ S|Ctrl\+S)\)$/ }).click();
    await reopened.getByLabel('查询名称').fill('Smoke saved query');
    await reopened.getByRole('button', { name: '保存到本机' }).click();
    await reopened.waitForFunction(async (id) =>
      (await window.desktop.listQueries(id, 'devtools')).some(query => query.name === 'Smoke saved query'), stored.id);
    await editor.fill(`CREATE TRIGGER smoke_catalog_trigger BEFORE UPDATE ON public.${catalogTable}
      FOR EACH ROW EXECUTE FUNCTION suppress_redundant_updates_trigger()`);
    await runSql.click();
    await reopened.locator('.pg-query:visible .pg-result-heading').getByText(/CREATE.*0 行/).waitFor();
    const sidebar = reopened.getByRole('complementary', { name: '连接列表' });
    assert.equal(await sidebar.getByRole('button', { name: '数据库', exact: true }).count(), 0);
    await sidebar.getByRole('button', { name: 'devtools', exact: true }).click();
    await sidebar.getByRole('button', { name: `打开 ${scope}`, exact: true }).click();
    await reopened.getByRole('button', { name: 'SQL 查询', exact: true }).click();
    assert.equal(await querySchema.inputValue(), scope);
    await editor.fill(`SELECT * FROM ${scopeTable}`);
    await runSql.click();
    await reopened.getByRole('cell', { name: 'Scoped match', exact: true }).waitFor();
    await sidebar.getByRole('button', { name: 'public', exact: true }).click();
    await sidebar.getByRole('button', { name: '展开 表 节点', exact: true }).click();
    const tableNode = sidebar.getByRole('button', { name: catalogTable, exact: true });
    const inspector = reopened.getByRole('complementary', { name: '对象检查器' });
    const inspectorToggle = reopened.getByRole('button', { name: '对象检查器', exact: true });
    const navigationToggle = reopened.getByRole('button', { name: '连接导航', exact: true });
    await navigationToggle.click();
    await sidebar.waitFor({ state: 'hidden' });
    await navigationToggle.click();
    await tableNode.waitFor();
    assert.equal(await sidebar.getByRole('searchbox', { name: '搜索当前数据库的表' }).count(), 0);
    await sidebar.getByRole('button', { name: '表', exact: true }).dblclick();
    const catalog = reopened.getByRole('region', { name: '数据库表目录', exact: true });
    const catalogObject = catalog.getByRole('button', { name: catalogTable, exact: true });
    await catalogObject.waitFor();
    await catalog.getByRole('button', { name: scopeTable, exact: true }).waitFor();
    assert.equal(await catalog.getByRole('combobox', { name: '选择 Schema' }).inputValue(), '');
    for (const value of ['public', scope]) {
      await catalog.getByRole('cell', { name: value, exact: true }).first().waitFor();
    }
    if (process.env.DEVTOOLS_CATALOG_SCREENSHOT) {
      await reopened.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      await reopened.screenshot({ path: process.env.DEVTOOLS_CATALOG_SCREENSHOT });
    }
    const finder = catalog.getByRole('searchbox', { name: '搜索当前数据库的表', exact: true });
    await finder.fill(`public.${catalogTable}`);
    assert.equal(await catalog.getByRole('table').locator('tbody tr').count(), 1);

    const postgresNode = sidebar.getByRole('button', { name: 'postgres', exact: true });
    await postgresNode.click();
    await inspector.getByText(`${name} / postgres`, { exact: true }).waitFor();
    assert.equal(await finder.inputValue(), `public.${catalogTable}`);
    const postgresBranch = postgresNode.locator('../..');
    await postgresBranch.getByRole('button', { name: 'public', exact: true }).click();
    await postgresBranch.getByRole('button', { name: '表', exact: true }).dblclick();
    await catalog.waitFor();
    assert.equal(await finder.inputValue(), '');
    await finder.fill(catalogTable);
    await catalog.getByText(/没有匹配的表|没有可显示的表/).waitFor();
    assert.equal(await catalogObject.count(), 0);
    await postgresNode.click();

    await reopened.getByRole('button', { name: '表 · devtools', exact: true }).click();
    assert.equal(await finder.inputValue(), `public.${catalogTable}`);
    await tableNode.click();
    await inspector.getByRole('cell', { name: 'label', exact: true }).waitFor();
    assert.equal(await catalog.isVisible(), true);
    const tableBranch = tableNode.locator('../..');
    await tableBranch.getByRole('button', { name: `展开 ${catalogTable} 节点` }).click();
    await tableBranch.getByRole('button', { name: '字段 · 3', exact: true }).click();
    const selectedInfo = inspector.getByLabel('所选对象详情');
    await selectedInfo.getByText('数量', { exact: true }).waitFor();
    await tableBranch.getByRole('button', { name: 'label', exact: true }).click();
    await selectedInfo.getByText('数据类型', { exact: true }).waitFor();
    await selectedInfo.getByText('text', { exact: true }).waitFor();
    assert.equal(await tableBranch.getByRole('button', { name: 'label', exact: true }).getAttribute('aria-current'), 'true');
    await tableBranch.getByRole('button', { name: '索引 · 1', exact: true }).click();
    await tableBranch.getByRole('button', { name: `${catalogTable}_pkey`, exact: true }).click();
    await selectedInfo.getByText('btree', { exact: true }).waitFor();
    await selectedInfo.locator('pre').filter({ hasText: 'CREATE UNIQUE INDEX' }).waitFor();
    if (process.env.DEVTOOLS_INSPECTION_SCREENSHOT) {
      await reopened.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      await reopened.screenshot({ path: process.env.DEVTOOLS_INSPECTION_SCREENSHOT });
    }
    await tableBranch.getByRole('button', { name: '触发器 · 1', exact: true }).click();
    await tableBranch.getByRole('button', { name: 'smoke_catalog_trigger', exact: true }).click();
    await selectedInfo.getByText('正常', { exact: true }).waitFor();
    assert.equal(await finder.inputValue(), `public.${catalogTable}`);
    await catalogObject.click();
    await inspector.getByRole('cell', { name: 'label', exact: true }).waitFor();
    assert.equal(await catalog.isVisible(), true);
    await catalogObject.dblclick();
    await reopened.getByRole('button', { name: 'Sample row', exact: true }).waitFor();
    await sidebar.getByRole('button', { name: '表', exact: true }).dblclick();
    assert.equal(await finder.inputValue(), `public.${catalogTable}`);
    await finder.press('Enter');
    await reopened.getByRole('button', { name: 'Sample row', exact: true }).waitFor();

    await reopened.getByRole('button', { name: `${scope} · devtools`, exact: true }).click();
    await editor.fill(`DROP TABLE "${scope}".${scopeTable}`);
    await runSql.click();
    await reopened.locator('.pg-query:visible .pg-result-heading').getByText(/DROP.*0 行/).waitFor();
    await editor.fill(`DROP SCHEMA "${scope}"`);
    await runSql.click();
    await reopened.locator('.pg-query:visible .pg-result-heading').getByText(/DROP.*0 行/).waitFor();
    await reopened.getByRole('button', { name: `${catalogTable} · devtools`, exact: true }).click();
    await sidebar.getByRole('button', { name: '表', exact: true }).click({ button: 'right' });
    const menu = reopened.getByRole('menu', { name: '表操作' });
    assert.equal(await menu.getByRole('menuitem', { name: '打开表', exact: true }).isEnabled(), false);
    assert.equal(await menu.getByRole('menuitem', { name: '新建表' }).isEnabled(), true);
    await reopened.keyboard.press('Escape');
    await tableNode.click({ button: 'right' });
    if (process.env.DEVTOOLS_MENU_SCREENSHOT) {
      await menu.waitFor();
      await reopened.screenshot({ path: process.env.DEVTOOLS_MENU_SCREENSHOT });
    }
    await menu.getByRole('menuitem', { name: '查看 DDL', exact: true }).click();
    await reopened.locator('pre.code-block:visible').filter({ hasText: new RegExp(`CREATE TABLE.*${catalogTable}`, 's') }).waitFor();
    await tableNode.click();
    await sidebar.getByRole('button', { name: '字段 · 3', exact: true }).waitFor();
    await tableNode.click({ button: 'right' });
    await menu.getByRole('menuitem', { name: '打开表', exact: true }).click();
    await reopened.getByRole('button', { name: '筛选', exact: true }).waitFor();
    await reopened.getByRole('button', { name: '2026-01-04', exact: true }).dblclick();
    assert.equal(await reopened.locator('input[aria-label="编辑 day"]').getAttribute('type'), 'date');
    await reopened.keyboard.press('Escape');
    const sampleCell = reopened.getByRole('button', { name: 'Sample row', exact: true });
    await sampleCell.dblclick();
    await reopened.getByRole('button', { name: 'Other row', exact: true }).click();
    await reopened.getByRole('textbox', { name: '编辑 label' }).waitFor({ state: 'hidden' });
    assert.equal(await reopened.getByRole('button', { name: '提交更改' }).count(), 0);
    await sampleCell.dblclick();
    await reopened.getByRole('textbox', { name: '编辑 label' }).fill('Updated row');
    await reopened.getByRole('button', { name: '暂存' }).click();
    await reopened.getByRole('button', { name: '记录表单', exact: true }).click();
    const recordForm = reopened.getByRole('region', { name: '单条记录' });
    await recordForm.getByRole('button', { name: 'Updated row', exact: true }).waitFor();
    await recordForm.getByRole('button', { name: '下一行' }).click();
    await recordForm.getByRole('button', { name: 'Other row', exact: true }).waitFor();
    await reopened.getByRole('button', { name: '网格视图', exact: true }).click();
    await inspectorToggle.click();
    await inspector.waitFor({ state: 'hidden' });
    await reopened.getByRole('button', { name: '提交更改' }).waitFor();
    const tabsBeforeDdl = await reopened.locator('.tabs .tab').count();
    await tableNode.click({ button: 'right' });
    await menu.getByRole('menuitem', { name: '查看 DDL', exact: true }).click();
    await inspector.locator('pre.code-block').filter({ hasText: catalogTable }).waitFor();
    assert.equal(await reopened.locator('.tabs .tab').count(), tabsBeforeDdl);
    const sortTool = reopened.getByRole('button', { name: '排序', exact: true });
    const filterTool = reopened.getByRole('button', { name: '筛选', exact: true });
    const columnTool = reopened.getByRole('button', { name: '显示列', exact: true });
    const applyRules = reopened.getByRole('button', { name: '应用', exact: true });
    await sortTool.click();
    await reopened.getByRole('button', { name: '添加排序' }).click();
    await reopened.getByLabel('排序方向 1').selectOption('desc');
    await applyRules.click();
    const draftPrompt = reopened.getByRole('dialog', { name: '应用前处理数据草稿' });
    await draftPrompt.getByRole('button', { name: '取消', exact: true }).click();
    await reopened.getByRole('button', { name: '提交更改' }).waitFor();
    await applyRules.click();
    await draftPrompt.getByRole('button', { name: '提交并应用', exact: true }).click();
    await reopened.locator('.pg-data-grid:visible tbody tr').first().getByRole('button', { name: 'Other row', exact: true }).waitFor();
    await sortTool.getByText('排序 1', { exact: true }).waitFor();
    await columnTool.click();
    const columnPanel = reopened.getByRole('region', { name: '显示列设置' });
    await columnPanel.getByRole('searchbox', { name: '搜索列' }).fill('day');
    await columnPanel.getByRole('checkbox', { name: 'day', exact: true }).uncheck();
    assert.equal(await reopened.getByRole('columnheader', { name: 'day', exact: true }).count(), 0);
    await columnTool.getByText('隐藏 1', { exact: true }).waitFor();
    await columnPanel.getByRole('checkbox', { name: 'day', exact: true }).check();
    await reopened.getByRole('columnheader', { name: 'day', exact: true }).waitFor();
    await filterTool.click();
    const activeTabButton = reopened.locator('.tab.active .tab-name');
    await activeTabButton.focus();
    await reopened.keyboard.press('Home');
    assert.equal(await reopened.locator('.tabs .tab-name').first().evaluate(button => button === document.activeElement), true);
    await reopened.keyboard.press('End');
    assert.equal(await reopened.locator('.tabs .tab-name').last().evaluate(button => button === document.activeElement), true);
    await reopened.getByRole('button', { name: '添加条件' }).click();
    await reopened.getByLabel('筛选列 1').selectOption('id');
    await reopened.getByLabel('筛选值 1').fill('1');
    await reopened.getByRole('button', { name: '添加条件' }).click();
    await reopened.getByLabel('条件连接 2').selectOption('or');
    await reopened.getByLabel('筛选值 2').fill('2');
    await reopened.getByRole('button', { name: '添加条件' }).click();
    await reopened.getByLabel('条件连接 3').selectOption('and');
    await reopened.getByLabel('筛选列 3').selectOption('label');
    await reopened.getByLabel('筛选值 3').fill('Other row');
    await reopened.getByRole('button', { name: 'Other row', exact: true }).dblclick();
    await reopened.getByRole('textbox', { name: '编辑 label' }).fill('Temporary draft');
    await reopened.getByRole('button', { name: '暂存', exact: true }).click();
    await applyRules.click();
    await draftPrompt.getByRole('button', { name: '丢弃并应用', exact: true }).click();
    await filterTool.getByText('筛选 3', { exact: true }).waitFor();
    await sortTool.getByText('排序 1', { exact: true }).waitFor();
    await reopened.locator('.pg-data-grid:visible tbody tr').first().getByRole('button', { name: 'Other row', exact: true }).waitFor();
    await reopened.getByRole('button', { name: 'Updated row', exact: true }).waitFor();
    if (process.env.DEVTOOLS_FILTER_SCREENSHOT) {
      await reopened.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      await reopened.screenshot({ path: process.env.DEVTOOLS_FILTER_SCREENSHOT });
    }
    await reopened.getByLabel('筛选值 3').fill('No match');
    await applyRules.click();
    await reopened.getByRole('button', { name: 'Other row', exact: true }).waitFor({ state: 'hidden' });
    await reopened.getByRole('button', { name: 'Updated row', exact: true }).waitFor();
    await reopened.getByRole('button', { name: '移除条件 3', exact: true }).click();
    await reopened.getByRole('button', { name: '移除条件 2', exact: true }).click();
    await applyRules.click();
    await reopened.getByRole('button', { name: 'Other row', exact: true }).waitFor({ state: 'hidden' });
    await reopened.getByRole('button', { name: '详情', exact: true }).click();
    await reopened.getByRole('button', { name: 'DDL', exact: true }).click();
    await inspector.locator('pre.code-block').filter({ hasText: new RegExp(`CREATE TABLE.*${catalogTable}`, 's') }).waitFor();
    await reopened.getByRole('button', { name: 'Updated row', exact: true }).waitFor();
    await inspectorToggle.click();
    await inspector.waitFor({ state: 'hidden' });
    await reopened.getByRole('button', { name: '详情', exact: true }).click();
    await inspector.locator('pre.code-block').filter({ hasText: catalogTable }).waitFor();
    const rightDivider = reopened.getByRole('separator', { name: '调整对象检查器宽度' });
    await rightDivider.focus();
    await reopened.keyboard.press('ArrowRight');
    assert.notEqual(await rightDivider.getAttribute('aria-valuenow'), '294');
    await rightDivider.blur();
    if (process.env.DEVTOOLS_SMOKE_SCREENSHOT) {
      await reopened.screenshot({ path: process.env.DEVTOOLS_SMOKE_SCREENSHOT });
    }
    await reopened.getByRole('button', { name: '设计表', exact: true }).click();
    const designer = reopened.locator('.pg-designer:visible');
    const designSheet = designer.locator('.pg-design-sheet');
    await designSheet.getByRole('textbox', { name: '第 2 行字段名' }).waitFor();
    assert.equal(await designSheet.getByRole('textbox', { name: '第 2 行字段名' }).inputValue(), 'label');
    await designer.getByRole('tab', { name: /索引/ }).click();
    await designer.getByRole('tab', { name: /唯一键/ }).click();
    await designer.getByRole('tab', { name: /字段/ }).click();
    await designer.getByRole('button', { name: '添加字段', exact: true }).first().click();
    await designSheet.getByLabel('第 4 行字段名').fill('note');
    await designSheet.getByLabel('第 4 行类型').fill('text');
    await reopened.getByRole('button', { name: 'SQL 查询', exact: true }).click();
    await reopened.getByRole('dialog', { name: '切换工作区' }).getByRole('button', { name: '取消', exact: true }).click();
    if (process.env.DEVTOOLS_DESIGN_SCREENSHOT) {
      await reopened.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      await reopened.screenshot({ path: process.env.DEVTOOLS_DESIGN_SCREENSHOT });
    }
    await designer.getByRole('tab', { name: /SQL 预览/ }).click();
    await designer.getByText(/ADD COLUMN "note"/).waitFor();
    await designer.getByRole('button', { name: '保存', exact: true }).click();
    await reopened.getByRole('button', { name: '确认保存' }).click();
    await inspector.getByRole('cell', { name: 'note', exact: true }).waitFor();

    const csvPath = join(profile, 'data.csv');
    const csvOutput = join(profile, 'exported.csv');
    await writeFile(csvPath, 'id,label,note\n3,Imported row,CSV fixture\n');
    await application.evaluate(({ dialog }, paths) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [paths.input] });
      dialog.showSaveDialog = async () => ({ canceled: false, filePath: paths.output });
    }, { input: csvPath, output: csvOutput });
    await reopened.getByRole('button', { name: '表数据', exact: true }).click();
    await reopened.getByRole('button', { name: '导入／导出', exact: true }).click();
    await reopened.getByRole('button', { name: '导入 CSV', exact: true }).click();
    await reopened.getByRole('button', { name: '选择文件', exact: true }).click();
    await reopened.getByRole('button', { name: '导入 1 条记录', exact: true }).click();
    await reopened.getByText('已导入 1 条记录。', { exact: true }).waitFor();
    await reopened.getByRole('button', { name: '表数据', exact: true }).click();
    await reopened.getByRole('button', { name: 'Other row', exact: true }).waitFor();
    await columnTool.click();
    await columnPanel.getByRole('checkbox', { name: 'day', exact: true }).uncheck();
    await reopened.getByRole('button', { name: '导入／导出', exact: true }).click();
    await reopened.getByRole('button', { name: '导出 CSV', exact: true }).click();
    const exportWizard = reopened.getByRole('region', { name: '表数据导出向导' });
    await exportWizard.getByLabel('导出范围').selectOption('all');
    await exportWizard.getByRole('button', { name: '下一步' }).click();
    assert.equal(await exportWizard.getByLabel('导出字段').inputValue(), 'visible');
    await exportWizard.getByText('3 / 4 列', { exact: true }).waitFor();
    await exportWizard.getByLabel('导出字段').selectOption('custom');
    await exportWizard.getByRole('checkbox', { name: 'note', exact: true }).uncheck();
    await exportWizard.getByRole('button', { name: '选择位置' }).click();
    await exportWizard.getByText(csvOutput, { exact: true }).waitFor();
    if (process.env.DEVTOOLS_EXPORT_SCREENSHOT) {
      await reopened.screenshot({ path: process.env.DEVTOOLS_EXPORT_SCREENSHOT });
    }
    await exportWizard.getByRole('button', { name: '下一步' }).click();
    await exportWizard.getByRole('button', { name: '上一步' }).click();
    assert.equal(await exportWizard.getByRole('checkbox', { name: 'note', exact: true }).isChecked(), false);
    await exportWizard.getByRole('button', { name: '下一步' }).click();
    await exportWizard.getByLabel('换行符').selectOption('lf');
    await exportWizard.getByRole('button', { name: '开始导出' }).click();
    await reopened.getByText('已导出 3 条记录。', { exact: true }).waitFor();
    assert.match(await readFile(csvOutput, 'utf8'), /^\ufeff"id","label"\n[^\n]*\n[^\n]*\n"3","Imported row"\n$/);

    await tableNode.click({ button: 'right' });
    await menu.getByRole('menuitem', { name: '导出 CSV…' }).click();
    await exportWizard.getByRole('heading', { name: '导出向导' }).waitFor();
    await exportWizard.getByRole('button', { name: '下一步' }).click();
    await exportWizard.getByText('4 / 4 列', { exact: true }).waitFor();
    const workspaceDiscard = reopened.getByRole('dialog', { name: '丢弃未提交的修改？' });
    async function finishClosing(tab) {
      await Promise.race([tab.waitFor({ state: 'hidden' }), workspaceDiscard.waitFor()]);
      if (await workspaceDiscard.isVisible()) {
        await workspaceDiscard.getByRole('button', { name: '丢弃并继续' }).click();
      }
      await tab.waitFor({ state: 'hidden' });
    }
    const exportTab = reopened.getByRole('button', { name: `导出 CSV · ${catalogTable}`, exact: true });
    await reopened.keyboard.press('ControlOrMeta+w');
    await finishClosing(exportTab);
    await reopened.getByRole('button', { name: `${catalogTable} · devtools`, exact: true }).click();
    await reopened.getByRole('button', { name: '对象', exact: true }).click();
    await reopened.getByRole('region', { name: '数据库对象' }).getByRole('button', { name: '新建表', exact: true }).click();
    await reopened.getByLabel('表名', { exact: true }).fill(`${catalogTable}_new`);
    await designSheet.getByLabel('第 1 行字段名').fill('new_id');
    await designSheet.getByLabel('第 1 行类型').fill('integer');
    await designer.getByRole('button', { name: '添加字段', exact: true }).first().click();
    await designSheet.getByLabel('第 2 行字段名').fill('new_label');
    await designSheet.getByLabel('第 2 行类型').fill('text');
    await designer.getByRole('tab', { name: /SQL 预览/ }).click();
    await designer.locator('pre').filter({ hasText: /CREATE TABLE.*"new_label" text/s }).waitFor();
    await designer.getByRole('button', { name: '保存', exact: true }).click();
    await reopened.getByRole('button', { name: '确认保存' }).click();
    await inspector.getByRole('cell', { name: 'new_label', exact: true }).waitFor();
    await reopened.getByRole('button', { name: 'SQL 查询', exact: true }).click();
    await reopened.getByRole('textbox', { name: 'SQL 编辑器' }).fill(`DROP TABLE public.${catalogTable}_new, public.${catalogTable}`);
    await reopened.getByRole('button', { name: '运行 SQL', exact: true }).click();
    await reopened.locator('.pg-query:visible .pg-result-heading').getByText(/DROP.*0 行/).waitFor();
    await reopened.getByRole('button', { name: '新建查询', exact: true }).click();
    const queryTabs = reopened.locator('.pg-query-tabs:visible .pg-query-tab > button:not(.icon-button)');
    await queryTabs.last().click({ button: 'right' });
    const queryMenu = reopened.getByRole('menu', { name: '查询标签操作' });
    await queryMenu.getByRole('menuitem', { name: '关闭其他标签' }).click();
    const queryDiscard = reopened.getByRole('dialog', { name: '关闭查询标签' });
    await queryDiscard.getByRole('button', { name: '取消' }).click();
    assert.equal(await queryTabs.count(), 2);
    await queryTabs.last().press('Shift+F10');
    await queryMenu.getByRole('menuitem', { name: '关闭所有标签' }).click();
    await queryDiscard.getByRole('button', { name: '关闭标签' }).click();
    assert.equal(await queryTabs.count(), 1);
    await editor.locator('.cm-placeholder').waitFor();
    assert.equal(await runSql.isDisabled(), true);

    const workTabs = reopened.locator('.tabs .tab-name');
    const workMenu = reopened.getByRole('menu', { name: '标签操作' });
    assert.ok(await workTabs.count() > 1);
    await workTabs.last().click({ button: 'right' });
    if (process.env.DEVTOOLS_TABS_SCREENSHOT) {
      await workMenu.waitFor();
      await reopened.screenshot({ path: process.env.DEVTOOLS_TABS_SCREENSHOT });
    }
    assert.equal(await workMenu.getByRole('menuitem', { name: '关闭右侧标签' }).isEnabled(), false);
    await reopened.keyboard.press('Escape');
    const countBeforeRight = await workTabs.count();
    await workTabs.nth(countBeforeRight - 2).click({ button: 'right' });
    await workMenu.getByRole('menuitem', { name: '关闭右侧标签' }).click();
    assert.equal(await workTabs.count(), countBeforeRight - 1);
    await workTabs.last().click({ button: 'right' });
    await workMenu.getByRole('menuitem', { name: '关闭左侧标签' }).click();
    await workspaceDiscard.getByRole('button', { name: '取消' }).click();
    assert.ok(await workTabs.count() > 1);
    await workTabs.last().click({ button: 'right' });
    await workMenu.getByRole('menuitem', { name: '关闭左侧标签' }).click();
    await workspaceDiscard.getByRole('button', { name: '丢弃并继续' }).click();
    assert.equal(await workTabs.count(), 1);
    await workTabs.last().click({ button: 'right' });
    await workMenu.getByRole('menuitem', { name: '关闭所有标签' }).click();
    await finishClosing(workTabs.last());
  }
  const exportPath = join(profile, 'postgres-connections.json');
  await application.evaluate(({ dialog }, filePath) => {
    dialog.showSaveDialog = async () => ({ canceled: false, filePath });
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [filePath] });
  }, exportPath);
  assert.equal(await reopened.evaluate(() => window.desktop.exportConnections()), true);
  const profileExport = JSON.parse(await readFile(exportPath, 'utf8'));
  assert.equal(profileExport.profiles[0].host, '127.0.0.1');
  assert.ok(!Object.hasOwn(profileExport.profiles[0], 'password'));
  const imported = await reopened.evaluate(async () => {
    const [profile] = await window.desktop.importConnections();
    return window.desktop.get(profile.id);
  });
  assert.notEqual(imported.id, stored.id);
  assert.equal(imported.password, '');
  assert.deepEqual(imported.visibleDatabases, ['devtools', 'postgres']);

  const chooseTool = async name => {
    await reopened.getByRole('navigation', { name: '工具切换' }).getByRole('button', { name, exact: true }).click();
  };
  await chooseTool('Redis');
  await reopened.getByRole('heading', { name: 'Redis 连接', exact: true }).waitFor();
  await chooseTool('Kafka');
  await reopened.getByRole('heading', { name: 'Kafka 连接', exact: true }).waitFor();
  await reopened.getByRole('heading', { name: 'Kafka 连接', exact: true }).waitFor();
  const tools = reopened.getByRole('navigation', { name: '工具切换' }).getByRole('button');
  assert.deepEqual(await tools.evaluateAll(buttons => buttons.map(button => button.getAttribute('aria-label'))),
    ['PostgreSQL', 'Redis', 'Kafka']);
  console.log('Desktop smoke passed: sandbox, encrypted profile, restart and profile import/export.');
  if (hasServices) console.log('PostgreSQL smoke passed: object tree and search, split panes, SQL, data edits, filtering, DDL and CSV round trip.');
} finally {
  await application?.close().catch(() => undefined);
  await rm(profile, { recursive: true, force: true });
}
