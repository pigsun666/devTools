import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import type { SavedQuery } from '../shared/contracts';
import { atomicWrite, type VaultCodec } from './vault';

export const queryInput = z.object({
  id: z.uuid().optional(), connectionId: z.uuid(), database: z.string().min(1).max(255),
  name: z.string().trim().min(1).max(160), sql: z.string().min(1).max(500_000),
});

const savedQueries = z.array(queryInput.extend({ id: z.uuid(), updatedAt: z.number().int().nonnegative() })).max(500);
const envelope = z.object({ version: z.literal(1), ciphertext: z.base64() });

export class QueryVault {
  private tail: Promise<unknown> = Promise.resolve();

  constructor(private readonly path: string, private readonly codec: VaultCodec) {}

  private async read(): Promise<SavedQuery[]> {
    let raw: string;
    try {
      raw = await readFile(this.path, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
    try {
      const { ciphertext } = envelope.parse(JSON.parse(raw));
      return savedQueries.parse(JSON.parse(await this.codec.decrypt(Buffer.from(ciphertext, 'base64'))));
    } catch {
      throw new Error('保存的查询无法解密，原文件已保留。');
    }
  }

  private update<T>(change: (entries: SavedQuery[]) => T): Promise<T> {
    const operation = this.tail.then(async () => {
      if (!await this.codec.available()) throw new Error('系统加密暂不可用。');
      const entries = await this.read();
      const result = change(entries);
      if (entries.length > 500) throw new Error('已达 500 条保存查询上限。');
      const plain = JSON.stringify(entries);
      if (Buffer.byteLength(plain) > 8 * 1024 * 1024) throw new Error('保存查询总大小超过 8 MB。');
      const ciphertext = (await this.codec.encrypt(plain)).toString('base64');
      await atomicWrite(this.path, JSON.stringify({ version: 1, ciphertext }));
      return result;
    });
    this.tail = operation.catch(() => undefined);
    return operation;
  }

  async list(connectionId: string, database: string) {
    await this.tail;
    return (await this.read()).filter(query => query.connectionId === connectionId && query.database === database)
      .sort((left, right) => right.updatedAt - left.updatedAt);
  }

  save(query: z.infer<typeof queryInput>): Promise<SavedQuery> {
    return this.update(entries => {
      const index = entries.findIndex(entry => entry.id === query.id &&
        entry.connectionId === query.connectionId && entry.database === query.database);
      if (query.id && index < 0) throw new Error('保存的查询已不存在。');
      const saved = { ...query, id: query.id ?? randomUUID(), updatedAt: Date.now() };
      if (index < 0) entries.push(saved);
      else entries[index] = saved;
      return saved;
    });
  }

  remove(id: string): Promise<void> {
    return this.update(entries => {
      const index = entries.findIndex(entry => entry.id === id);
      if (index >= 0) entries.splice(index, 1);
    });
  }
}
