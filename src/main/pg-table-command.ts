import type { Client } from 'pg';
import { z } from 'zod';
import { qualified, quoteIdentifier } from './pg-data';

const identifier = z.string().min(1).refine(value => !value.includes('\0') && Buffer.byteLength(value) <= 63, '名称最多 63 个 UTF-8 字节');
const command = z.object({
  schema: identifier, table: identifier,
  operation: z.enum(['rename', 'duplicate', 'delete', 'truncate', 'drop']),
  name: identifier.optional(),
});

export async function runTableCommand(client: Client, input: Record<string, unknown>, readOnly: boolean) {
  if (readOnly) throw new Error('当前连接为只读。');
  const { schema, table, operation, name } = command.parse(input);
  const relation = await client.query<{ kind: string }>(
    `SELECT c.relkind AS kind FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = $1 AND c.relname = $2 AND c.relkind IN ('r', 'p')`, [schema, table],
  );
  const kind = relation.rows[0]?.kind;
  if (!kind) throw new Error('目标表不存在，或不支持此操作。');
  if (kind === 'p' && (['delete', 'truncate', 'drop'].includes(operation))) {
    throw new Error('此操作仅针对单张表。请选择具体分区。');
  }
  const source = qualified(schema, table);
  if ((operation === 'rename' || operation === 'duplicate') && (!name || table === name)) {
    throw new Error('请输入与原表不同的名称。');
  }
  const sql = {
    rename: () => `ALTER TABLE ${source} RENAME TO ${quoteIdentifier(name!)}`,
    duplicate: () => `CREATE TABLE ${qualified(schema, name!)} (LIKE ${source} INCLUDING ALL)`,
    delete: () => `DELETE FROM ONLY ${source}`,
    truncate: () => `TRUNCATE TABLE ONLY ${source} CONTINUE IDENTITY RESTRICT`,
    drop: () => `DROP TABLE ${source} RESTRICT`,
  }[operation]();
  const result = await client.query(sql);
  return { rowCount: result.rowCount };
}
