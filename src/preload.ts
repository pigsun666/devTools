import { contextBridge, ipcRenderer } from 'electron';
import type { DesktopBridge, PostgresSessionInfo } from './shared/contracts';

type Response<T> = { ok: true; data: T } | { ok: false; error: string };

async function call<T>(channel: keyof DesktopBridge, ...args: unknown[]): Promise<T> {
  const reply: Response<T> = await ipcRenderer.invoke(`workbench:${channel}`, ...args);
  if (!reply.ok) throw new Error(reply.error);
  return reply.data;
}

const sessionLostListeners = new Set<(sessionId: string) => void>();
ipcRenderer.on('workbench:postgresSessionLost', (_event, sessionId: string) => {
  for (const listener of sessionLostListeners) listener(sessionId);
});

const bridge: DesktopBridge = {
  platform: process.platform,
  setTitleBarTheme: (scheme) => call('setTitleBarTheme', scheme),
  writeClipboard: (text) => call('writeClipboard', text),
  listQueries: (connection, database) => call('listQueries', connection, database),
  saveQuery: (query) => call('saveQuery', query),
  deleteQuery: (id) => call('deleteQuery', id),
  readCsv: (encoding) => call('readCsv', encoding),
  chooseTableExport: (session, name) => call('chooseTableExport', session, name),
  exportTableCsv: (session, destination, input, options, key) => call('exportTableCsv', session, destination, input, options, key),
  onTableExportProgress: (listener) => {
    const receive = (_event: Electron.IpcRendererEvent, key: string, rows: number) => listener(key, rows);
    ipcRenderer.on('workbench:tableExportProgress', receive);
    return () => { ipcRenderer.removeListener('workbench:tableExportProgress', receive); };
  },
  onPostgresSessionsChanged: (listener) => {
    const receive = (_event: Electron.IpcRendererEvent, sessions: PostgresSessionInfo[]) => listener(sessions);
    ipcRenderer.on('workbench:postgresSessionsChanged', receive);
    return () => { ipcRenderer.removeListener('workbench:postgresSessionsChanged', receive); };
  },
  onPostgresSessionLost: (listener) => {
    sessionLostListeners.add(listener);
    return () => { sessionLostListeners.delete(listener); };
  },
  importConnections: () => call('importConnections'),
  exportConnections: () => call('exportConnections'),
  postgresCatalog: (id, database, action, input, requestId) => call('postgresCatalog', id, database, action, input, requestId),
  list: () => call('list'),
  get: (id) => call('get', id),
  save: (connection) => call('save', connection),
  remove: (id) => call('remove', id),
  test: (connection, requestId) => call('test', connection, requestId),
  listPostgresDatabases: (id, requestId) => call('listPostgresDatabases', id, requestId),
  connectPostgresDatabase: (id, database, requestId) => call('connectPostgresDatabase', id, database, requestId),
  disconnectPostgresDatabase: (id, database) => call('disconnectPostgresDatabase', id, database),
  disconnectPostgresConnection: id => call('disconnectPostgresConnection', id),
  open: (id, requestId, database, schema) => call('open', id, requestId, database, schema),
  run: (sessionId, action, input, requestId) => call('run', sessionId, action, input, requestId),
  cancel: (requestId) => call('cancel', requestId),
  setWritable: (id, writable) => call('setWritable', id, writable),
  close: (id) => call('close', id),
  exportCsv: (headers, rows) => call('exportCsv', headers, rows),
};

contextBridge.exposeInMainWorld('desktop', bridge);
