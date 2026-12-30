import { app, BrowserWindow, clipboard, dialog, ipcMain, safeStorage } from 'electron';
import squirrelStartup from 'electron-squirrel-startup';
import { randomUUID } from 'node:crypto';
import { open as openFile, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { z } from 'zod';
import { blankConnection, type Connection, type DesktopBridge, type PostgresSessionInfo, type Tool } from '../shared/contracts';
import { openPostgres } from './postgres';
import { openRedis } from './redis';
import { openKafka, kafkaRequestBudgetMs } from './kafka';
import type { Service } from './service';
import { id, parseConnection, payload, publicError, requestId } from './validation';
import { Vault } from './vault';
import { QueryVault, queryInput } from './query-vault';
import { identifier } from './pg-data';
import { writeTableCsv } from './pg-export-file';

const adapters: Record<Tool, (connection: Connection, signal: AbortSignal) => Promise<Service>> = {
  postgres: openPostgres, redis: openRedis, kafka: openKafka,
};

type Session = { service: Service; connection: Connection; readOnly: boolean; tree: boolean };
type Request = { controller: AbortController; session?: string };
type Context = { sensitive: Connection[]; window: BrowserWindow };

const sessions = new Map<string, Session>();
const requests = new Map<string, Request>();
const connectionRevisions = new Map<string, number>();
const schemaList = z.object({ schemas: z.array(z.object({ name: z.string(), owner: z.string() })) });
const databaseRequests = new Set<{ connectionId: string; database?: string; key: string; task: Promise<unknown> }>();
const connectingDatabases = new Map<string, Promise<z.infer<typeof schemaList>>>();
// An undefined database means the entire PostgreSQL connection is closing.
const closingDatabases = new Map<string, string | undefined>();
const exportDestinations = new Map<string, { sessionId: string; path: string }>();
const activeExportPaths = new Set<string>();
let window: BrowserWindow | undefined;
let vault: Vault;
let queries: QueryVault;

const databaseName = z.string().min(1).max(255).refine(name => !name.includes('\0'));
const postgresProfileFields = [
  'name', 'group', 'environment', 'host', 'port', 'username', 'database', 'tls', 'ca', 'servername',
  'ssh', 'sshHost', 'sshPort', 'sshUsername', 'sshHostKey', 'visibleDatabases', 'autoOpenDatabases',
] as const;

function portableProfile(connection: Connection) {
  return Object.fromEntries(postgresProfileFields.map(key => [key, connection[key]]));
}

async function readLocalFile(path: string, limit: number) {
  const handle = await openFile(path, 'r');
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > limit) throw new Error('文件大小超出允许范围。');
    const bytes = Buffer.alloc(stat.size);
    let length = 0;
    while (length < bytes.length) {
      const { bytesRead } = await handle.read(bytes, length, bytes.length - length, length);
      if (!bytesRead) break;
      length += bytesRead;
    }
    return bytes.subarray(0, length);
  } finally {
    await handle.close();
  }
}

type BridgeMethod = {
  [K in keyof DesktopBridge]: DesktopBridge[K] extends (...args: any[]) => any ? K : never;
}[keyof DesktopBridge];

function on<A extends BridgeMethod>(
  channel: A,
  handle: (context: Context, ...args: Parameters<DesktopBridge[A]>) => ReturnType<DesktopBridge[A]>,
) {
  ipcMain.handle(`workbench:${channel}`, async (event, ...args) => {
    const activeWindow = window;
    if (!activeWindow || activeWindow.isDestroyed() || event.sender !== activeWindow.webContents ||
        event.senderFrame !== activeWindow.webContents.mainFrame) {
      return { ok: false, error: '该请求来自未授权的窗口。' };
    }
    const context: Context = { sensitive: [], window: activeWindow };
    try {
      const data = await handle(context, ...(args as Parameters<DesktopBridge[A]>));
      return { ok: true, data };
    } catch (error) {
      return { ok: false, error: publicError(error, context.sensitive) };
    }
  });
}

async function runRequest<T>(
  key: string,
  timeout: number | null,
  execute: (signal: AbortSignal) => Promise<T>,
  session?: string,
  preserveFailure = false,
): Promise<T> {
  requestId.parse(key);
  if (requests.has(key)) throw new Error('请求 ID 已使用。');
  const controller = new AbortController();
  requests.set(key, { controller, session });
  const timer = timeout === null ? undefined
    : setTimeout(() => controller.abort(new Error('操作超时，请重试。')), timeout);
  try {
    return await execute(controller.signal);
  } catch (error) {
    if (controller.signal.aborted && !preserveFailure) throw controller.signal.reason;
    throw error;
  } finally {
    clearTimeout(timer);
    requests.delete(key);
  }
}

function findSession(raw: string): Session {
  const result = sessions.get(id.parse(raw));
  if (!result) throw new Error('连接已关闭，请重新连接。');
  return result;
}

function notifyPostgresSessions(lostSessionId?: string) {
  if (!window || window.isDestroyed() || window.webContents.isDestroyed()) return;
  const snapshot: PostgresSessionInfo[] = [];
  for (const { connection, service } of sessions.values()) {
    if (connection.tool === 'postgres' && !service.disconnected?.aborted) {
      snapshot.push({ connectionId: connection.id, database: connection.database });
    }
  }
  if (lostSessionId) window.webContents.send('workbench:postgresSessionLost', lostSessionId);
  window.webContents.send('workbench:postgresSessionsChanged', snapshot);
}

function detachSession(sessionId: string) {
  const session = sessions.get(sessionId);
  if (!session) return;
  sessions.delete(sessionId);
  for (const [key, destination] of exportDestinations) {
    if (destination.sessionId === sessionId) exportDestinations.delete(key);
  }
  return session;
}

async function closeSession(sessionId: string, notify = true): Promise<void> {
  const session = detachSession(id.parse(sessionId));
  if (!session) return;
  if (notify && session.connection.tool === 'postgres') notifyPostgresSessions();
  for (const request of requests.values()) {
    if (request.session === sessionId) request.controller.abort(new Error('连接已关闭。'));
  }
  await session.service.close();
}

async function invalidateConnection(connectionId: string) {
  connectionRevisions.set(connectionId, (connectionRevisions.get(connectionId) ?? 0) + 1);
  await Promise.allSettled([...sessions].filter(([, session]) => session.connection.id === connectionId)
    .map(([sessionId]) => closeSession(sessionId)));
}

function matchesDatabase(session: Session, connectionId: string, database?: string) {
  const { connection } = session;
  return connection.tool === 'postgres' && connection.id === connectionId &&
    (database === undefined || connection.database === database);
}

const databaseKey = (connectionId: string, database: string) => JSON.stringify([connectionId, database]);

async function runDatabaseRequest<T>(
  connectionId: string, database: string | undefined, key: string, timeout: number,
  execute: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const closing = closingDatabases.get(connectionId);
  if (closingDatabases.has(connectionId) && (closing === undefined || closing === database)) {
    throw new Error('数据库正在断开，请稍后重试。');
  }
  const task = runRequest(key, timeout, execute);
  const pending = { connectionId, database, key, task };
  databaseRequests.add(pending);
  try {
    return await task;
  } finally {
    databaseRequests.delete(pending);
  }
}

async function databaseRequest<T>(
  context: Context, rawId: string, rawDatabase: string, key: string, timeout: number,
  execute: (target: Connection, revision: number | undefined, signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const connectionId = id.parse(rawId);
  const database = databaseName.parse(rawDatabase);
  const revision = connectionRevisions.get(connectionId);
  return runDatabaseRequest(connectionId, database, key, timeout, async signal => {
    const connection = await vault.get(connectionId);
    context.sensitive.push(connection);
    signal.throwIfAborted();
    if (connection.tool !== 'postgres') throw new Error('请选择 PostgreSQL 连接。');
    return execute({ ...connection, database }, revision, signal);
  });
}

async function prepareSession(connection: Connection, revision: number | undefined, signal: AbortSignal) {
  await vault.markUsed(connection.id);
  signal.throwIfAborted();
  if (connectionRevisions.get(connection.id) !== revision) throw new Error('连接配置已变更，请重新连接。');
}

function registerSession(connection: Connection, service: Service, tree = false) {
  if (service.disconnected?.aborted) throw new Error('连接已关闭，请重新连接。');
  const readOnly = connection.environment === 'production';
  const sessionId = randomUUID();
  sessions.set(sessionId, { service, connection, readOnly, tree });
  if (connection.tool === 'postgres') {
    service.disconnected?.addEventListener('abort', () => {
      if (!detachSession(sessionId)) return;
      notifyPostgresSessions(sessionId);
      // Let in-flight statements report their original failure and transaction outcome.
      void service.close().catch(error => console.error('清理已断开的 PostgreSQL 会话失败', publicError(error, [connection])));
    }, { once: true });
    notifyPostgresSessions();
  }
  return { id: sessionId, readOnly };
}

async function openWorkspace(connection: Connection, revision: number | undefined, signal: AbortSignal, schema?: string) {
  signal.throwIfAborted();
  const service = schema === undefined ? await adapters[connection.tool](connection, signal) : await openPostgres(connection, signal, schema);
  try {
    await prepareSession(connection, revision, signal);
    return registerSession(connection, service);
  } catch (error) {
    await service.close();
    throw error;
  }
}

async function connectTree(connection: Connection, revision: number | undefined, signal: AbortSignal) {
  const tree = [...sessions.values()].find(session =>
    session.tree && matchesDatabase(session, connection.id, connection.database) && !session.service.disconnected?.aborted);
  // Never read the directory through a workspace transaction.
  const service = tree?.service ?? await openPostgres(connection, signal);
  let keep = !!tree;
  try {
    signal.throwIfAborted();
    const result = schemaList.parse(await service.run('schemas', {}, signal, true));
    signal.throwIfAborted();
    if (tree) {
      if (service.disconnected?.aborted) throw new Error('连接已关闭，请重新连接。');
    } else {
      await prepareSession(connection, revision, signal);
      const connected = [...sessions.values()].some(session =>
        matchesDatabase(session, connection.id, connection.database) && !session.service.disconnected?.aborted);
      if (!connected) {
        registerSession(connection, service, true);
        keep = true;
      }
    }
    return result;
  } finally {
    if (!keep) await service.close();
  }
}

async function disconnectPostgres(context: Context, rawId: string, database?: string) {
  const connectionId = id.parse(rawId);
  if (closingDatabases.has(connectionId)) throw new Error('数据库正在断开。');
  closingDatabases.set(connectionId, database);
  try {
    if (database === undefined) {
      connectionRevisions.set(connectionId, (connectionRevisions.get(connectionId) ?? 0) + 1);
    }
    const pending = [...databaseRequests].filter(item => item.connectionId === connectionId &&
      (database === undefined || item.database === database));
    for (const item of pending) requests.get(item.key)?.controller.abort(new Error('数据库已断开。'));
    const targets = [...sessions].filter(([, session]) => matchesDatabase(session, connectionId, database));
    const closing = targets.map(([sessionId, session]) => {
      context.sensitive.push(session.connection);
      return closeSession(sessionId, false);
    });
    notifyPostgresSessions();
    const results = await Promise.allSettled(closing);
    await Promise.allSettled(pending.map(item => item.task));
    const failure = results.find(result => result.status === 'rejected');
    if (failure) throw failure.reason;
  } finally {
    closingDatabases.delete(connectionId);
  }
}

function parseFor(context: Context, raw: unknown): Connection {
  const connection = parseConnection(raw);
  context.sensitive.push(connection);
  return connection;
}

function csvCell(value: unknown): string {
  if (value == null) return '""';
  let cell = typeof value === 'object' ? JSON.stringify(value) : String(value);
  if (typeof value === 'string' && /^[\s\u0000]*[=+@-]|^[\t\r\n]/.test(cell)) cell = "'" + cell;
  return '"' + cell.replaceAll('"', '""') + '"';
}

function registerHandlers() {
  on('setTitleBarTheme', async (context, rawScheme) => {
    const scheme = z.enum(['dark', 'light']).parse(rawScheme);
    const backgroundColor = scheme === 'dark' ? '#0f0f10' : '#f1f2f5';
    context.window.setBackgroundColor(backgroundColor);
    if (process.platform !== 'darwin' && typeof context.window.setTitleBarOverlay === 'function') {
      context.window.setTitleBarOverlay({
        color: backgroundColor,
        symbolColor: scheme === 'dark' ? '#a1a1aa' : '#52525b',
        height: 40,
      });
    }
  });
  on('writeClipboard', async (_context, value) => clipboard.writeText(z.string().max(32 * 1024 * 1024, '复制内容过大，请缩小筛选范围。').parse(value)));
  on('listQueries', (_context, connection, database) => queries.list(id.parse(connection), databaseName.parse(database)));
  on('saveQuery', async (_context, raw) => {
    const query = queryInput.parse(raw);
    if ((await vault.get(query.connectionId)).tool !== 'postgres') throw new Error('请选择 PostgreSQL 连接。');
    return queries.save(query);
  });
  on('deleteQuery', (_context, key) => queries.remove(id.parse(key)));
  on('readCsv', async (context, encoding) => {
    const decoder = new TextDecoder(z.enum(['utf-8', 'gb18030']).default('utf-8').parse(encoding), { fatal: true });
    const result = await dialog.showOpenDialog(context.window, {
      properties: ['openFile'], filters: [{ name: 'CSV / TSV', extensions: ['csv', 'tsv', 'txt'] }],
    });
    if (result.canceled || !result.filePaths[0]) return null;
    const path = result.filePaths[0];
    try {
      return { name: basename(path), text: decoder.decode(await readLocalFile(path, 8 * 1024 * 1024)) };
    } catch (error) {
      if (error instanceof TypeError) throw new Error('文件编码不匹配，请更换编码后重试。');
      throw error;
    }
  });
  on('chooseTableExport', async (context, sessionId, rawName) => {
    const session = findSession(sessionId);
    if (!session.service.exportTable) throw new Error('只有 PostgreSQL 支持表数据导出。');
    const name = z.string().min(1).max(256).parse(rawName)
      .replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').replace(/[. ]+$/u, '').slice(0, 120) || 'results';
    const filename = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name) ? '_' + name : name;
    const { canceled, filePath } = await dialog.showSaveDialog(context.window, {
      defaultPath: join(app.getPath('downloads'), filename + '.csv'),
      filters: [{ name: 'CSV', extensions: ['csv'] }],
      title: '选择 CSV 保存位置',
    });
    if (canceled || !filePath || context.window.isDestroyed()) return null;
    if (findSession(sessionId) !== session) throw new Error('连接已关闭，请重新连接。');
    const key = randomUUID();
    exportDestinations.set(key, { sessionId, path: filePath });
    if (exportDestinations.size > 64) exportDestinations.delete(exportDestinations.keys().next().value!);
    return { id: key, path: filePath };
  });
  on('exportTableCsv', async (context, sessionId, destinationId, raw, options, key) => {
    const session = findSession(sessionId);
    const destination = exportDestinations.get(id.parse(destinationId));
    if (!destination || destination.sessionId !== sessionId) throw new Error('请重新选择保存位置。');
    const read = session.service.exportTable;
    if (!read) throw new Error('只有 PostgreSQL 支持表数据导出。');
    context.sensitive.push(session.connection);
    const input = payload.parse(raw);
    const columns = z.array(identifier).min(1).max(1600).parse(input.columns);
    const format = z.object({
      header: z.boolean(), bom: z.boolean(), lineEnding: z.enum(['crlf', 'lf']),
    }).parse(options);
    return runRequest(key, null, async (signal) => {
      if (activeExportPaths.has(destination.path)) throw new Error('该文件正在导出，请选择其他保存位置。');
      activeExportPaths.add(destination.path);
      try {
        const lost = session.service.disconnected;
        const exportSignal = lost ? AbortSignal.any([signal, lost]) : signal;
        const count = await writeTableCsv(destination.path, columns, format, exportSignal, write => read(input, exportSignal, write), rows => {
          if (!context.window.isDestroyed()) context.window.webContents.send('workbench:tableExportProgress', key, rows);
        });
        exportDestinations.delete(destinationId);
        return count;
      } finally {
        activeExportPaths.delete(destination.path);
      }
    }, sessionId);
  });
  on('exportConnections', async (context) => {
    const profiles = await Promise.all((await vault.list()).filter(entry => entry.tool === 'postgres')
      .map(async entry => portableProfile(await vault.get(entry.id))));
    const result = await dialog.showSaveDialog(context.window, {
      defaultPath: 'postgres-connections.json', filters: [{ name: '连接配置', extensions: ['json'] }],
    });
    if (result.canceled || !result.filePath) return false;
    await writeFile(result.filePath, JSON.stringify({ version: 1, profiles }, null, 2), { mode: 0o600 });
    return true;
  });
  on('importConnections', async (context) => {
    const result = await dialog.showOpenDialog(context.window, {
      properties: ['openFile'], filters: [{ name: '连接配置', extensions: ['json'] }],
    });
    if (result.canceled || !result.filePaths[0]) return [];
    let data: unknown;
    try {
      data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(await readLocalFile(result.filePaths[0], 8 * 1024 * 1024)));
    } catch {
      throw new Error('无法读取连接配置文件，请选择有效的 JSON 导出文件。');
    }
    const { profiles } = z.object({ version: z.literal(1), profiles: z.array(payload).max(500) }).parse(data);
    const connections = profiles.map(profile => {
      const fields = Object.fromEntries(postgresProfileFields.filter(key => Object.hasOwn(profile, key)).map(key => [key, profile[key]]));
      const connection = parseConnection({ ...blankConnection('postgres'), ...fields });
      if (!connection.name) throw new Error('导入的连接缺少名称。');
      return connection;
    });
    return connections.length ? vault.importConnections(connections) : [];
  });
  on('connectPostgresDatabase', (context, rawId, database, key) =>
    databaseRequest(context, rawId, database, key, 25_000, async (target, revision, signal) => {
      const scope = databaseKey(target.id, target.database);
      const current = connectingDatabases.get(scope);
      if (current) {
        const result = await current;
        signal.throwIfAborted();
        return result;
      }
      const task = connectTree(target, revision, signal);
      connectingDatabases.set(scope, task);
      try {
        return await task;
      } finally {
        connectingDatabases.delete(scope);
      }
    }));
  on('disconnectPostgresDatabase', (context, rawId, database) =>
    disconnectPostgres(context, rawId, databaseName.parse(database)));
  on('disconnectPostgresConnection', (context, rawId) => disconnectPostgres(context, rawId));
  on('postgresCatalog', (context, key, database, operation, input, request) =>
    databaseRequest(context, key, database, request, 25_000, async (target, _revision, signal) => {
      const action = z.enum(['schemas', 'objects', 'details', 'completion', 'completionColumns']).parse(operation);
      const service = await openPostgres(target, signal);
      try {
        signal.throwIfAborted();
        return await service.run(action, payload.parse(input), signal, true);
      } finally {
        await service.close();
      }
    }));
  on('list', () => vault.list());
  on('get', (_context, value) => vault.get(id.parse(value)));
  on('save', async (context, raw) => {
    const connection = parseFor(context, raw);
    if (!connection.name) throw new Error('请输入连接名称。');
    const saved = await vault.save(connection);
    if (connection.id) await invalidateConnection(connection.id);
    return saved;
  });
  on('remove', async (_context, rawId) => {
    const connectionId = id.parse(rawId);
    await vault.remove(connectionId);
    await invalidateConnection(connectionId);
  });
  on('test', (context, raw, key) => {
    const connection = parseFor(context, raw);
    return runRequest(key, kafkaRequestBudgetMs(connection, 16_000), async (signal) => {
      const service = await adapters[connection.tool](connection, signal);
      try {
        signal.throwIfAborted();
        return { connected: true };
      } finally {
        await service.close();
      }
    });
  });
  on('listPostgresDatabases', (context, rawId, key) => {
    const connectionId = id.parse(rawId);
    const revision = connectionRevisions.get(connectionId);
    return runDatabaseRequest(connectionId, undefined, key, 20_000, async signal => {
      const connection = await vault.get(connectionId);
      context.sensitive.push(connection);
      signal.throwIfAborted();
      if (connection.tool !== 'postgres') throw new Error('请选择 PostgreSQL 连接。');
      const service = await openPostgres(connection, signal);
      try {
        const names = z.array(z.string()).parse(await service.run('databases', {}, signal, true));
        signal.throwIfAborted();
        await prepareSession(connection, revision, signal);
        return names;
      } finally {
        await service.close();
      }
    });
  });
  on('open', async (context, rawId, key, rawDatabase, rawSchema) => {
    const schema = databaseName.optional().parse(rawSchema);
    if (rawDatabase !== undefined) {
      return databaseRequest(context, rawId, rawDatabase, key, 20_000,
        (target, revision, signal) => openWorkspace(target, revision, signal, schema));
    }
    if (schema !== undefined) throw new Error('请先选择 PostgreSQL 数据库。');
    const connectionId = id.parse(rawId);
    const revision = connectionRevisions.get(connectionId);
    const connection = await vault.get(connectionId);
    context.sensitive.push(connection);
    if (connection.tool === 'postgres') {
      if (connectionRevisions.get(connectionId) !== revision) throw new Error('连接已关闭，请重新连接。');
      return runDatabaseRequest(connectionId, connection.database, key, 20_000,
        signal => openWorkspace(connection, revision, signal));
    }
    return runRequest(key, kafkaRequestBudgetMs(connection, 20_000),
      signal => openWorkspace(connection, revision, signal));
  });
  on('run', (context, sessionId, action, input, key) => {
    const session = findSession(sessionId);
    context.sensitive.push(session.connection);
    const operation = z.string().regex(/^[a-zA-Z][a-zA-Z0-9-]{0,30}$/).parse(action);
    const params = payload.parse(input);
    if (operation === 'script' && session.connection.tool === 'postgres') {
      // A script may set a different statement_timeout for each batch. Do not time out the whole transaction.
      return runRequest(key, null, async (signal) => {
        if (params.destinationId === undefined) return session.service.run(operation, params, signal, session.readOnly);
        const token = id.parse(params.destinationId);
        const destination = exportDestinations.get(token);
        if (!destination || destination.sessionId !== sessionId) throw new Error('请重新选择保存位置。');
        if (activeExportPaths.has(destination.path)) throw new Error('该文件正在导出，请选择其他保存位置。');
        exportDestinations.delete(token);
        activeExportPaths.add(destination.path);
        try {
          return await session.service.run(operation, params, signal, session.readOnly, destination.path);
        } finally {
          activeExportPaths.delete(destination.path);
        }
      }, sessionId, true);
    }
    return runRequest(
      key,
      kafkaRequestBudgetMs(session.connection, 120_000),
      (signal) => session.service.run(operation, params, signal, session.readOnly),
      sessionId,
    );
  });
  on('cancel', async (_context, key) => {
    requests.get(requestId.parse(key))?.controller.abort(new Error('操作已取消。'));
  });
  on('setWritable', async (_context, sessionId, writable) => {
    const session = findSession(sessionId);
    session.readOnly = !z.boolean().parse(writable);
  });
  on('close', (_context, sessionId) => closeSession(sessionId));
  on('exportCsv', async (context, columns, values) => {
    const headers = z.array(z.string().max(500)).max(500).parse(columns);
    const rows = z.array(z.array(z.unknown()).length(headers.length)).max(25_000).parse(values);
    const { canceled, filePath } = await dialog.showSaveDialog(context.window, {
      defaultPath: 'results.csv', filters: [{ name: 'CSV', extensions: ['csv'] }],
    });
    if (canceled || !filePath) return false;
    const csv = [headers, ...rows].map((row) => row.map(csvCell).join(',')).join('\r\n');
    await writeFile(filePath, '\ufeff' + csv + '\r\n', { encoding: 'utf8', mode: 0o600 });
    return true;
  });
}

async function createWindow() {
  const isMac = process.platform === 'darwin';
  const next = new BrowserWindow({
    title: 'DevTools Workbench',
    width: 1360,
    height: 860,
    minWidth: 840,
    minHeight: 580,
    backgroundColor: '#0f0f10',
    ...(isMac
      ? { titleBarStyle: 'hiddenInset' as const, trafficLightPosition: { x: 14, y: 13 } }
      : { titleBarStyle: 'hidden' as const, titleBarOverlay: { color: '#0f0f10', symbolColor: '#a1a1aa', height: 40 } }),
    show: false,
    webPreferences: {
      preload: join(__dirname, '../preload.js'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      spellcheck: false,
    },
  });
  window = next;
  next.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  next.webContents.on('will-navigate', (event) => event.preventDefault());
  next.webContents.on('will-prevent-unload', event => {
    const choice = dialog.showMessageBoxSync(next, {
      type: 'warning', title: '确认离开工作区', buttons: ['取消', '仍然离开'], defaultId: 0, cancelId: 0,
      message: '工作区有未保存的修改、未提交的事务或正在进行的操作。',
      detail: '关闭或重新加载窗口可能丢失草稿、中断导入导出或表操作。请先确认操作结果。',
    });
    // Electron only overrides the renderer’s unload veto when this event is prevented.
    if (choice === 1) event.preventDefault();
  });
  next.webContents.session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  next.once('ready-to-show', () => next.show());
  next.once('closed', () => {
    if (window === next) window = undefined;
    for (const { controller } of requests.values()) controller.abort(new Error('窗口已关闭。'));
    void Promise.allSettled([...sessions.keys()].map(sessionId => closeSession(sessionId)));
  });
  await next.loadFile(join(__dirname, '../../renderer/index.html'));
}

if (squirrelStartup || !app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (window?.isMinimized()) window.restore();
    window?.focus();
  });
  void app.whenReady().then(async () => {
    const codec = {
      available: () => safeStorage.isAsyncEncryptionAvailable(),
      encrypt: (text: string) => safeStorage.encryptStringAsync(text),
      decrypt: async (value: Buffer) => (await safeStorage.decryptStringAsync(value)).result,
    };
    vault = new Vault(join(app.getPath('userData'), 'connections.v1.json'), codec);
    queries = new QueryVault(join(app.getPath('userData'), 'queries.v1.json'), codec);
    registerHandlers();
    await createWindow();
    app.on('activate', () => {
      if (!window) void createWindow();
    });
  }).catch(() => {
    dialog.showErrorBox('DevTools Workbench', '应用无法启动。请重新安装或检查应用文件。');
    app.quit();
  });
  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });
}
