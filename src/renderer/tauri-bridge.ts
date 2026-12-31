import type { DesktopBridge, PostgresSessionInfo } from '../shared/contracts';
import { splitStatements } from '../shared/pg-sql';

type MaintenanceMethod = 'appInfo' | 'checkUpdate' | 'downloadUpdate' | 'installUpdate' | 'uninstallApp'
  | 'inspectMigration' | 'commitMigration' | 'discardMigration';
export type MigrationPreview = {
  token: string;
  empty: boolean;
  profiles: { id: string; tool: string }[];
  storage: Record<string, string>;
  summary: { profiles: number; queries: number; skippedProfiles: number; skippedQueries: number; orphanedQueries: number };
};
export type UpdateCheck = { state: 'current' | 'unpublished' } | { state: 'available'; version: string; notes?: string };
export type DownloadProgress = { received: number; total: number | null };

type Tauri = {
  core: {
    invoke<T>(command: string, payload: { method: keyof DesktopBridge | MaintenanceMethod; args: unknown[] }): Promise<T>;
  };
  event: {
    listen<T>(name: string, callback: (event: { payload: T }) => void): Promise<() => void>;
  };
};

declare global {
  interface Window { __TAURI__?: Tauri }
}

// Electron supplies its own bridge through the preload script. Never replace it.
const tauri = typeof window !== 'undefined' && !window.desktop ? window.__TAURI__ : undefined;
export const isTauriWorkbench = !!tauri;

async function invoke<T>(method: MaintenanceMethod, ...args: string[]): Promise<T> {
  if (!tauri) throw new Error('请在 Tauri 应用中打开。');
  try {
    return await tauri.core.invoke<T>('desktop', { method, args });
  } catch (reason) {
    throw reason instanceof Error ? reason : new Error(String(reason));
  }
}

export const maintenance = {
  info: () => invoke<{ version: string; arch: string; preview: boolean; productName: string }>('appInfo'),
  inspectMigration: (password: string) => invoke<MigrationPreview | null>('inspectMigration', password),
  commitMigration: (token: string) => invoke<void>('commitMigration', token),
  discardMigration: (token: string) => invoke<void>('discardMigration', token),
  check: () => invoke<UpdateCheck>('checkUpdate'),
  async download(version: string, progress: (value: DownloadProgress) => void) {
    const stop = await tauri?.event.listen<DownloadProgress>('updateProgress', event => progress(event.payload));
    try { await invoke<void>('downloadUpdate', version); } finally { stop?.(); }
  },
  install: (version: string) => invoke<void>('installUpdate', version),
  uninstall: () => invoke<string>('uninstallApp'),
};

function createBridge(api: Tauri): DesktopBridge {
  async function call<T>(method: keyof DesktopBridge, ...args: unknown[]): Promise<T> {
    try {
      return await api.core.invoke<T>('desktop', { method, args });
    } catch (reason) {
      throw reason instanceof Error ? reason : new Error(String(reason));
    }
  }

  function listen<T>(name: string, listener: (payload: T) => void) {
    // React can unmount a panel before Tauri has finished registering the event.
    let disposed = false;
    const pending = api.event.listen<T>(name, ({ payload }) => {
      if (!disposed) listener(payload);
    }).catch(error => { console.error('无法订阅工作区事件', name, error); });
    return () => {
      disposed = true;
      void pending.then(unlisten => unlisten?.());
    };
  }

  return {
    platform: navigator.platform.includes('Mac') ? 'darwin' : 'win32',
    setTitleBarTheme: (...args) => call('setTitleBarTheme', ...args),
    writeClipboard: (...args) => call('writeClipboard', ...args),
    listQueries: (...args) => call('listQueries', ...args),
    saveQuery: (...args) => call('saveQuery', ...args),
    deleteQuery: (...args) => call('deleteQuery', ...args),
    readCsv: (...args) => call('readCsv', ...args),
    chooseTableExport: (...args) => call('chooseTableExport', ...args),
    exportTableCsv: (...args) => call('exportTableCsv', ...args),
    onTableExportProgress: listener => listen<{ requestId: string; rows: number }>(
      'tableExportProgress', event => listener(event.requestId, event.rows),
    ),
    onPostgresSessionsChanged: listener => listen<PostgresSessionInfo[]>('postgresSessionsChanged', listener),
    onPostgresSessionLost: listener => listen<string>('postgresSessionLost', listener),
    importConnections: (...args) => call('importConnections', ...args),
    exportConnections: (...args) => call('exportConnections', ...args),
    postgresCatalog: (...args) => call('postgresCatalog', ...args),
    list: () => call('list'),
    get: (...args) => call('get', ...args),
    save: (...args) => call('save', ...args),
    remove: (...args) => call('remove', ...args),
    test: (...args) => call('test', ...args),
    listPostgresDatabases: (...args) => call('listPostgresDatabases', ...args),
    connectPostgresDatabase: (...args) => call('connectPostgresDatabase', ...args),
    disconnectPostgresDatabase: (...args) => call('disconnectPostgresDatabase', ...args),
    disconnectPostgresConnection: (...args) => call('disconnectPostgresConnection', ...args),
    open: (...args) => call('open', ...args),
    run: (id, action, input, requestId) => {
      const params = action === 'script' && typeof input.sql === 'string'
        ? { ...input, statements: splitStatements(input.sql) }
        : input;
      return call('run', id, action, params, requestId);
    },
    cancel: (...args) => call('cancel', ...args),
    setWritable: (...args) => call('setWritable', ...args),
    close: (...args) => call('close', ...args),
    exportCsv: (...args) => call('exportCsv', ...args),
  };
}

if (tauri) window.desktop = createBridge(tauri);
