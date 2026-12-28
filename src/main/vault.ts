import { randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rename, rm } from 'node:fs/promises';
import { dirname } from 'node:path';
import { z } from 'zod';
import type { Connection, ConnectionSummary } from '../shared/contracts';
import { id, parseConnection } from './validation';

export interface VaultCodec {
  available(): Promise<boolean>;
  encrypt(text: string): Promise<Buffer>;
  decrypt(ciphertext: Buffer): Promise<string>;
}

const envelope = z.object({
  version: z.literal(1),
  records: z.array(z.object({ id, ciphertext: z.base64() })),
});
type Envelope = z.infer<typeof envelope>;

function summary(connection: Connection): ConnectionSummary {
  const { id, tool, name, group, environment, host, port, lastUsed, visibleDatabases, autoOpenDatabases } = connection;
  return { id, tool, name, group, environment, host, port, lastUsed, visibleDatabases, autoOpenDatabases };
}

export async function atomicWrite(path: string, value: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    const handle = await open(temporary, 'wx', 0o600);
    try {
      await handle.writeFile(value, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true }).catch(() => undefined);
  }
}

export class Vault {
  private tail: Promise<unknown> = Promise.resolve();

  constructor(private readonly path: string, private readonly codec: VaultCodec) {}

  private serial<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.tail.then(operation);
    this.tail = result.catch(() => undefined);
    return result;
  }

  private async read(): Promise<Envelope> {
    try {
      return envelope.parse(JSON.parse(await readFile(this.path, 'utf8')));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { version: 1, records: [] };
      throw new Error('连接存储无法读取。原文件已保留。');
    }
  }

  private async ensureEncryption() {
    if (!await this.codec.available()) throw new Error('系统加密暂不可用，请解锁系统凭据后重试。');
  }

  private async readConnection(record: Envelope['records'][number]): Promise<Connection | null> {
    try {
      const raw = JSON.parse(await this.codec.decrypt(Buffer.from(record.ciphertext, 'base64')));
      if (raw.id !== record.id) throw new Error('Record ID mismatch');
      // Leave retired standalone TLS profiles encrypted on disk for older versions.
      if (raw.tool === 'tls') return null;
      return parseConnection(raw);
    } catch {
      throw new Error('连接配置无法解密。原文件已保留，请确认当前系统账号及凭据存储可用。');
    }
  }

  private async decrypt(record: Envelope['records'][number]): Promise<Connection> {
    const connection = await this.readConnection(record);
    if (!connection) throw new Error('此连接类型已停用。');
    return connection;
  }

  list(): Promise<ConnectionSummary[]> {
    return this.serial(async () => {
      const { records } = await this.read();
      if (!records.length) return [];
      await this.ensureEncryption();
      const connections = await Promise.all(records.map((record) => this.readConnection(record)));
      return connections.filter(item => item !== null).map(summary)
        .sort((a, b) => (b.lastUsed ?? 0) - (a.lastUsed ?? 0) || a.name.localeCompare(b.name));
    });
  }

  get(id: string): Promise<Connection> {
    return this.serial(async () => {
      const record = (await this.read()).records.find((entry) => entry.id === id);
      if (!record) throw new Error('此连接已删除或不存在。');
      await this.ensureEncryption();
      return this.decrypt(record);
    });
  }

  save(connection: Connection): Promise<ConnectionSummary> {
    return this.serial(async () => {
      const data = await this.read();
      await this.ensureEncryption();
      const existing = data.records.find((record) => record.id === connection.id);
      if (connection.id && !existing) throw new Error('此连接已删除或不存在。');
      const previous = existing && await this.decrypt(existing);
      const saved = { ...connection, id: connection.id || randomUUID(), lastUsed: previous?.lastUsed };
      await this.storeRecord(data, saved);
      return summary(saved);
    });
  }

  importConnections(connections: Connection[]): Promise<ConnectionSummary[]> {
    return this.serial(async () => {
      const data = await this.read();
      await this.ensureEncryption();
      const saved = connections.map(connection => ({ ...connection, id: randomUUID(), lastUsed: undefined }));
      const records = await Promise.all(saved.map(async connection => ({
        id: connection.id, ciphertext: (await this.codec.encrypt(JSON.stringify(connection))).toString('base64'),
      })));
      await atomicWrite(this.path, JSON.stringify({ version: 1, records: [...data.records, ...records] }));
      return saved.map(summary);
    });
  }

  markUsed(id: string): Promise<void> {
    return this.serial(async () => {
      const data = await this.read();
      const record = data.records.find((entry) => entry.id === id);
      if (!record) return;
      await this.ensureEncryption();
      const connection = await this.decrypt(record);
      await this.storeRecord(data, { ...connection, lastUsed: Date.now() });
    });
  }

  private async storeRecord(data: Envelope, connection: Connection) {
    const ciphertext = await this.codec.encrypt(JSON.stringify(connection));
    const record = { id: connection.id, ciphertext: ciphertext.toString('base64') };
    await atomicWrite(this.path, JSON.stringify({ version: 1, records: [...data.records.filter((item) => item.id !== connection.id), record] }));
  }

  remove(id: string): Promise<void> {
    return this.serial(async () => {
      const data = await this.read();
      const records = data.records.filter((record) => record.id !== id);
      if (records.length !== data.records.length) {
        await this.ensureEncryption();
        await this.decrypt(data.records.find((record) => record.id === id)!);
        await atomicWrite(this.path, JSON.stringify({ version: 1, records }));
      }
    });
  }
}
