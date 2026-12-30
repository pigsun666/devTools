export const toolOrder = ['postgres', 'redis', 'kafka'] as const;
export type Tool = typeof toolOrder[number];

export interface Connection {
  id: string;
  tool: Tool;
  name: string;
  group: string;
  environment: 'development' | 'test' | 'production';
  host: string;
  port: number;
  username: string;
  password: string;
  database: string;
  tls: boolean;
  ca: string;
  cert: string;
  key: string;
  keyPassphrase: string;
  servername: string;
  ssh: boolean;
  sshHost: string;
  sshPort: number;
  sshUsername: string;
  sshPassword: string;
  sshPrivateKey: string;
  sshKeyPassphrase: string;
  sshHostKey: string;
  redisCluster: boolean;
  kafkaMechanism: '' | 'plain' | 'scram-sha-256' | 'scram-sha-512';
  kafkaTimeout?: number;
  registryUrl: string;
  registryUsername: string;
  registryPassword: string;
  lastUsed?: number;
  visibleDatabases?: string[];
  autoOpenDatabases?: string[];
}

export type ConnectionSummary = Pick<Connection, 'id' | 'tool' | 'name' | 'group' | 'environment' | 'host' | 'port' | 'lastUsed' | 'visibleDatabases' | 'autoOpenDatabases'>;

export const DEFAULT_KAFKA_TIMEOUT_SECONDS = 30;
export const MIN_KAFKA_TIMEOUT_SECONDS = 5;
export const MAX_KAFKA_TIMEOUT_SECONDS = 300;

export const tools = {
  postgres: { name: 'PostgreSQL', port: 5432 },
  redis: { name: 'Redis', port: 6379 },
  kafka: { name: 'Kafka', port: 9092 },
} satisfies Record<Tool, { name: string; port: number }>;

export function blankConnection(tool: Tool): Connection {
  return {
    id: '', tool, name: '', group: '默认', environment: 'development', host: 'localhost',
    port: tools[tool].port, username: '', password: '', database: tool === 'postgres' ? '' : '0',
    tls: false, ca: '', cert: '', key: '', keyPassphrase: '', servername: '',
    ssh: false, sshHost: '', sshPort: 22, sshUsername: '', sshPassword: '', sshPrivateKey: '', sshKeyPassphrase: '',
    sshHostKey: '', redisCluster: false, kafkaMechanism: '', kafkaTimeout: tool === 'kafka' ? DEFAULT_KAFKA_TIMEOUT_SECONDS : undefined,
    registryUrl: '', registryUsername: '', registryPassword: '',
  };
}

export interface SavedQuery {
  id: string;
  connectionId: string;
  database: string;
  name: string;
  sql: string;
  updatedAt: number;
}

export type SavedQueryInput = Omit<SavedQuery, 'id' | 'updatedAt'> & { id?: string };

export interface TableCsvOptions {
  header: boolean;
  bom: boolean;
  lineEnding: 'crlf' | 'lf';
}

export interface TableExportDestination {
  id: string;
  path: string;
}

export type PostgresSessionInfo = { connectionId: string; database: string };

export interface DesktopBridge {
  platform: NodeJS.Platform;
  setTitleBarTheme(scheme: 'dark' | 'light'): Promise<void>;
  writeClipboard(text: string): Promise<void>;
  listQueries(connectionId: string, database: string): Promise<SavedQuery[]>;
  saveQuery(query: SavedQueryInput): Promise<SavedQuery>;
  deleteQuery(id: string): Promise<void>;
  readCsv(encoding?: 'utf-8' | 'gb18030'): Promise<{ name: string; text: string } | null>;
  chooseTableExport(sessionId: string, name: string): Promise<TableExportDestination | null>;
  exportTableCsv(sessionId: string, destinationId: string, input: Record<string, unknown>, options: TableCsvOptions, requestId: string): Promise<number>;
  onTableExportProgress(listener: (requestId: string, rows: number) => void): () => void;
  onPostgresSessionsChanged(listener: (sessions: PostgresSessionInfo[]) => void): () => void;
  onPostgresSessionLost(listener: (sessionId: string) => void): () => void;
  importConnections(): Promise<ConnectionSummary[]>;
  exportConnections(): Promise<boolean>;
  postgresCatalog(id: string, database: string, action: 'schemas' | 'objects' | 'details' | 'completion' | 'completionColumns', input: Record<string, unknown>, requestId: string): Promise<unknown>;
  list(): Promise<ConnectionSummary[]>;
  get(id: string): Promise<Connection>;
  save(connection: Connection): Promise<ConnectionSummary>;
  remove(id: string): Promise<void>;
  test(connection: Connection, requestId: string): Promise<unknown>;
  listPostgresDatabases(id: string, requestId: string): Promise<string[]>;
  connectPostgresDatabase(id: string, database: string, requestId: string): Promise<{ schemas: { name: string; owner: string }[] }>;
  disconnectPostgresDatabase(id: string, database: string): Promise<void>;
  disconnectPostgresConnection(id: string): Promise<void>;
  open(id: string, requestId: string, database?: string, schema?: string): Promise<{ id: string; readOnly: boolean }>;
  run(sessionId: string, action: string, input: Record<string, unknown>, requestId: string): Promise<unknown>;
  cancel(requestId: string): Promise<void>;
  setWritable(sessionId: string, writable: boolean): Promise<void>;
  close(sessionId: string): Promise<void>;
  exportCsv(headers: string[], rows: unknown[][]): Promise<boolean>;
}
