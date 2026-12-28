import type { Client, QueryConfig } from 'pg';
import { z } from 'zod';

export const identifier = z.string().min(1).max(256).refine(value => !value.includes('\0'));
const relation = { schema: identifier, table: identifier };

export function quoteIdentifier(identifier: string) {
  return '"' + identifier.replaceAll('"', '""') + '"';
}

export function qualified(schema: string, object: string) {
  return `${quoteIdentifier(schema)}.${quoteIdentifier(object)}`;
}

export interface TableColumn {
  name: string;
  type: string;
  nullable: boolean;
  defaultValue: string | null;
  generated: string;
  identity: string;
}

interface CatalogColumn extends TableColumn {
  keyPosition: number | null;
  relationKind: string;
}

export interface TableInfo {
  columns: TableColumn[];
  primaryKey: string[];
  relationKind: string;
}

export async function tableInfo(client: Client, schema: string, table: string): Promise<TableInfo> {
  const result = await client.query<CatalogColumn>(
    `SELECT a.attname AS name, format_type(a.atttypid, a.atttypmod) AS type,
            NOT a.attnotnull AS nullable, pg_get_expr(d.adbin, d.adrelid) AS "defaultValue",
            a.attgenerated AS generated, a.attidentity AS identity,
            c.relkind AS "relationKind", array_position(i.indkey::smallint[], a.attnum) AS "keyPosition"
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       JOIN pg_attribute a ON a.attrelid = c.oid
       LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
       LEFT JOIN pg_index i ON i.indrelid = c.oid AND i.indisprimary
         AND a.attnum = ANY(i.indkey)
         AND array_position(i.indkey::smallint[], a.attnum) - array_lower(i.indkey::smallint[], 1) < i.indnkeyatts
      WHERE n.nspname = $1 AND c.relname = $2 AND c.relkind IN ('r','p','v','m')
        AND a.attnum > 0 AND NOT a.attisdropped
      ORDER BY a.attnum`,
    [schema, table],
  );
  const first = result.rows[0];
  if (!first) throw new Error('找不到可浏览的表或视图。');
  const primaryKey = result.rows.filter(row => row.keyPosition !== null)
    .sort((left, right) => left.keyPosition! - right.keyPosition!)
    .map(row => row.name);
  const columns = result.rows.map(({ keyPosition, relationKind, ...column }) => column);
  return { columns, primaryKey, relationKind: first.relationKind };
}

const comparisons = { eq: '=', ne: '<>', lt: '<', lte: '<=', gt: '>', gte: '>=' } as const;
const filterJoin = z.enum(['and', 'or']).optional();
const filter = z.discriminatedUnion('op', [
  z.object({ column: identifier, op: z.enum(['isNull', 'notNull']), join: filterJoin }),
  z.object({
    column: identifier,
    op: z.enum(['eq', 'ne', 'lt', 'lte', 'gt', 'gte', 'contains', 'startsWith']),
    value: z.string().max(8192),
    join: filterJoin,
  }),
]);
const sort = z.object({ column: identifier, direction: z.enum(['asc', 'desc']) });
export const rowInput = z.object({
  ...relation,
  offset: z.number().int().min(0).max(10_000_000).default(0),
  limit: z.number().int().min(1).max(500).default(100),
  filters: z.array(filter).max(20).default([]),
  sort: z.array(sort).max(20).default([]),
  match: z.enum(['all', 'any']).default('all'),
});
type RowInput = z.output<typeof rowInput>;

export function rowQuery(
  input: RowInput, info: TableInfo, page?: { limit: number; offset: number }, columns?: readonly string[],
): QueryConfig {
  const validColumns = new Set(info.columns.map(column => column.name));
  const qualifiedColumn = (column: string) => {
    if (!validColumns.has(column)) throw new Error(`找不到列「${column}」。请刷新表结构。`);
    return 't.' + quoteIdentifier(column);
  };
  const values: (string | number)[] = [];
  const conditions = input.filters.map((filter) => {
    const column = qualifiedColumn(filter.column);
    if (!('value' in filter)) return column + (filter.op === 'isNull' ? ' IS NULL' : ' IS NOT NULL');
    const placeholder = '$' + values.push(filter.value);
    if (filter.op === 'contains') return `strpos(${column}::text, ${placeholder}) > 0`;
    if (filter.op === 'startsWith') return `starts_with(${column}::text, ${placeholder})`;
    return `${column} ${comparisons[filter.op]} ${placeholder}`;
  });
  const sorted = new Set<string>();
  const order = input.sort.map(({ column, direction }) => {
    if (sorted.has(column)) throw new Error(`重复的排序列「${column}」。`);
    sorted.add(column);
    return `${qualifiedColumn(column)} ${direction === 'asc' ? 'ASC' : 'DESC'} NULLS LAST`;
  });
  for (const column of info.primaryKey) {
    if (!sorted.has(column)) order.push(qualifiedColumn(column));
  }
  if (!info.primaryKey.length) {
    // Physical identifiers break ties in heaps. Views have no row identifier.
    // Identical projected view rows can be returned in either order.
    if (info.relationKind === 'r' || info.relationKind === 'p' || info.relationKind === 'm') {
      order.push('t.tableoid', 't.ctid');
    } else {
      order.push('row_to_json(t)::text COLLATE "C"');
    }
  }
  const where = conditions.length ? ' WHERE ' + conditions.map((condition, index) => {
    if (!index) return condition;
    const join = input.filters[index].join ?? (input.match === 'all' ? 'and' : 'or');
    return (join === 'and' ? ' AND ' : ' OR ') + condition;
  }).join('') : '';
  const projection = columns ? columns.map(qualifiedColumn).join(', ') : 't.*';
  const pagination = page ? ` LIMIT $${values.push(page.limit)} OFFSET $${values.push(page.offset)}` : '';
  const text = `SELECT ${projection} FROM ${qualified(input.schema, input.table)} AS t${where}
    ORDER BY ${order.join(', ')}${pagination}`;
  // Returning values as text preserves exact decimals, bigint, arrays and timestamps.
  return { text, values, types: { getTypeParser: () => (value: string) => value } };
}

const cell = z.union([z.string().max(1024 * 1024), z.number(), z.boolean(), z.null()]);
const data = z.record(identifier, cell);
const operation = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('insert'), values: data }),
  z.object({ kind: z.literal('update'), keys: data, changes: data, original: data.optional() }),
  z.object({ kind: z.literal('delete'), keys: data, original: data.optional() }),
]);
export const batchInput = z.object({ ...relation, operations: z.array(operation).min(1).max(500) });
export const updateInput = z.object({ ...relation, keys: data, changes: data });
type Mutation = z.output<typeof operation>;
type Parameter = z.output<typeof cell>;

function rowMutation(target: string, info: TableInfo, mutation: Mutation): QueryConfig {
  const columns = new Set(info.columns.map(column => column.name));
  const editable = new Set(info.columns.filter(column => !column.generated && column.identity !== 'a').map(column => column.name));
  const values: Parameter[] = [];
  const parameter = (value: Parameter) => '$' + values.push(value);
  const validateColumns = (data: Record<string, Parameter>) => {
    const names = Object.keys(data);
    if (!names.every(name => editable.has(name))) throw new Error('所选列不存在或由数据库自动生成。');
    return names;
  };

  if (mutation.kind === 'insert') {
    const names = validateColumns(mutation.values);
    const insert = names.length
      ? `(${names.map(quoteIdentifier).join(', ')}) VALUES (${names.map(name => parameter(mutation.values[name])).join(', ')})`
      : 'DEFAULT VALUES';
    return { text: `INSERT INTO ${target} ${insert}`, values };
  }

  const { keys, original } = mutation;
  if (info.primaryKey.length !== Object.keys(keys).length ||
    !info.primaryKey.every(key => Object.hasOwn(keys, key) && keys[key] !== null)) {
    throw new Error('只有包含完整主键的行可以编辑。');
  }
  const assignments = mutation.kind === 'update' ? validateColumns(mutation.changes)
    .map(name => `${quoteIdentifier(name)} = ${parameter(mutation.changes[name])}`) : [];
  if (mutation.kind === 'update' && !assignments.length) throw new Error('没有可保存的列。');

  const predicates = info.primaryKey.map(key => `${quoteIdentifier(key)} = ${parameter(keys[key])}`);
  for (const [column, value] of Object.entries(original ?? {})) {
    if (!columns.has(column)) throw new Error('表结构已变更，请刷新后重试。');
    // The grid reads raw PostgreSQL text, including types with no equality operator (e.g. JSON).
    const field = quoteIdentifier(column);
    const snapshot = value === null ? null : String(value);
    predicates.push(`(CASE WHEN ${field} IS NOT DISTINCT FROM NULL THEN NULL
      ELSE pg_catalog.format('%s', ${field}) END) IS NOT DISTINCT FROM ${parameter(snapshot)}`);
  }
  const command = mutation.kind === 'delete' ? `DELETE FROM ${target}` : `UPDATE ${target} SET ${assignments.join(', ')}`;
  return { text: `${command} WHERE ${predicates.join(' AND ')}`, values };
}

type BatchInput = z.output<typeof batchInput>;

export async function mutateTable(
  client: Client,
  input: BatchInput,
  inTransaction: boolean,
  signal: AbortSignal,
  waitForCancel: () => Promise<void> | undefined,
  insertWithoutPrimaryKey = false,
) {
  if (Buffer.byteLength(JSON.stringify(input.operations)) > 16 * 1024 * 1024) throw new Error('本次改动超过 16 MB。');
  const info = await tableInfo(client, input.schema, input.table);
  signal.throwIfAborted();
  const importOnly = insertWithoutPrimaryKey && input.operations.every(operation => operation.kind === 'insert');
  if (!['r', 'p'].includes(info.relationKind) || (!info.primaryKey.length && !importOnly)) {
    throw new Error('只有带主键的表支持表格编辑。');
  }
  const target = qualified(input.schema, input.table);
  const statements = input.operations.map((entry) => rowMutation(target, info, entry));
  await client.query(inTransaction ? 'SAVEPOINT devtools_batch' : 'BEGIN');
  try {
    for (const [index, statement] of statements.entries()) {
      signal.throwIfAborted();
      try {
        if ((await client.query(statement)).rowCount !== 1) {
          throw new Error('行已删除、被其他会话修改或超出当前账号的写权限。请刷新后重试。');
        }
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        throw new Error(`第 ${index + 1} 项改动失败：${reason}`, { cause: error });
      }
    }
    signal.throwIfAborted();
    await client.query(inTransaction ? 'RELEASE SAVEPOINT devtools_batch' : 'COMMIT');
    return { rowCount: statements.length };
  } catch (error) {
    await waitForCancel();
    try {
      await client.query(inTransaction ? 'ROLLBACK TO SAVEPOINT devtools_batch' : 'ROLLBACK');
      if (inTransaction) await client.query('RELEASE SAVEPOINT devtools_batch');
    } catch (rollbackError) {
      throw new Error('无法确认事务已回滚。请断开并重新连接数据库。', { cause: rollbackError });
    }
    throw error;
  }
}
