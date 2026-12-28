import type { Client } from 'pg';
import { z } from 'zod';
import { qualified, quoteIdentifier } from './pg-data';

const identifier = z.string().min(1).refine(value => !value.includes('\0') && Buffer.byteLength(value) <= 63, '标识符最多允许 63 个 UTF-8 字节。');
const lookupName = z.string().min(1).max(256).refine(value => !value.includes('\0'));
export const pgObjectKinds = z.enum(['table', 'view', 'materialized view', 'index', 'function', 'sequence']);
export const pgObject = z.object({
  schema: lookupName, name: lookupName, kind: pgObjectKinds, identity: z.string().max(4096).default(''),
});
const objectSearch = z.object({
  schema: lookupName.optional(), kind: pgObjectKinds.optional(), search: z.string().max(256).optional(),
});

const kinds = `CASE c.relkind WHEN 'r' THEN 'table' WHEN 'p' THEN 'table' WHEN 'v' THEN 'view'
  WHEN 'm' THEN 'materialized view' WHEN 'S' THEN 'sequence' ELSE 'index' END`;
const schemaVisible = `n.nspname NOT IN ('pg_catalog','information_schema') AND left(n.nspname, 3) <> 'pg_'
  AND has_schema_privilege(n.oid, 'USAGE')`;
const relationKinds = "'r','p','v','m','S','i','I'";
const objectsSql = `
 SELECT n.nspname AS schema, c.relname AS name, '' AS identity, ${kinds} AS kind,
        pg_get_userbyid(c.relowner) AS owner, obj_description(c.oid, 'pg_class') AS comment
   FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE c.relkind IN (${relationKinds}) AND ${schemaVisible}
    AND ($1::text IS NULL OR n.nspname = $1)
 UNION ALL
 SELECT n.nspname, p.proname, pg_get_function_identity_arguments(p.oid), 'function',
        pg_get_userbyid(p.proowner), obj_description(p.oid, 'pg_proc')
   FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE p.prokind <> 'a' AND ${schemaVisible} AND ($1::text IS NULL OR n.nspname = $1)`;

export async function schemas(client: Client, database: string) {
  const result = await client.query<{ name: string; owner: string }>(
    `SELECT n.nspname AS name, pg_get_userbyid(n.nspowner) AS owner
       FROM pg_namespace n WHERE ${schemaVisible} ORDER BY n.nspname`,
  );
  return { database, schemas: result.rows };
}

export async function objects(client: Client, input: Record<string, unknown>) {
  const { schema, kind, search } = objectSearch.parse(input);
  const result = await client.query(
    `SELECT * FROM (${objectsSql}) AS objects
      WHERE ($2::text IS NULL OR kind = $2)
        AND ($3::text IS NULL OR strpos(lower(name), lower($3)) > 0
          OR strpos(lower(coalesce(comment, '')), lower($3)) > 0)
      ORDER BY schema, kind, name, identity`,
    [schema ?? null, kind ?? null, search?.trim() || null],
  );
  return result.rows;
}

const oidSql = `
 SELECT c.oid, 'pg_class'::regclass::oid AS class
   FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = $1 AND c.relname = $2 AND c.relkind IN (${relationKinds}) AND ${kinds} = $3
 UNION ALL
 SELECT p.oid, 'pg_proc'::regclass::oid
   FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE $3 = 'function' AND n.nspname = $1 AND p.proname = $2 AND p.prokind <> 'a'
    AND pg_get_function_identity_arguments(p.oid) = $4`;

// pg_depend tracks dependencies on relation columns and rewrite rules. Normalize
// those rules to their owning views and add both directions of foreign keys.
// https://www.postgresql.org/docs/current/catalog-pg-depend.html
const dependenciesSql = `
 WITH edges AS (
   SELECT classid AS source_class, objid AS source, refclassid AS target_class, refobjid AS target
     FROM pg_depend WHERE deptype = 'n'
      AND ((classid = $1 AND objid = $2) OR (refclassid = $1 AND refobjid = $2))
   UNION ALL
   SELECT 'pg_class'::regclass, r.ev_class, d.refclassid, d.refobjid
     FROM pg_depend d JOIN pg_rewrite r ON d.classid = 'pg_rewrite'::regclass AND d.objid = r.oid
    WHERE d.deptype = 'n' AND ((d.refclassid = $1 AND d.refobjid = $2)
      OR ($1 = 'pg_class'::regclass AND r.ev_class = $2))
   UNION ALL
   SELECT 'pg_class'::regclass, conrelid, 'pg_class'::regclass, confrelid
     FROM pg_constraint WHERE contype = 'f' AND $1 = 'pg_class'::regclass AND (conrelid = $2 OR confrelid = $2)
 ), neighbors AS (
   SELECT target_class AS class, target AS oid, 'uses' AS direction FROM edges WHERE source_class = $1 AND source = $2
   UNION
   SELECT source_class, source, 'usedBy' FROM edges WHERE target_class = $1 AND target = $2
 ), labels AS (
   SELECT b.direction, n.nspname AS schema, c.relname AS name, ${kinds} AS kind, '' AS identity
     FROM neighbors b JOIN pg_class c ON b.class = 'pg_class'::regclass AND c.oid = b.oid
     JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE c.relkind IN (${relationKinds}) AND ${schemaVisible}
   UNION
   SELECT b.direction, n.nspname, p.proname, 'function', pg_get_function_identity_arguments(p.oid)
     FROM neighbors b JOIN pg_proc p ON b.class = 'pg_proc'::regclass AND p.oid = b.oid
     JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE p.prokind <> 'a' AND ${schemaVisible}
 )
 SELECT * FROM labels WHERE NOT (schema = $3 AND name = $4 AND kind = $5 AND identity = $6)
 ORDER BY direction, schema, kind, name, identity`;

export async function details(client: Client, object: z.infer<typeof pgObject>, sql: string, signal: AbortSignal) {
  const { schema, name, kind, identity } = object;
  const target = await client.query<{ oid: number; class: number }>(oidSql, [schema, name, kind, identity]);
  const address = target.rows[0];
  if (!address) throw new Error('找不到所选数据库对象。');
  signal.throwIfAborted();
  const relation = ['table', 'view', 'materialized view'].includes(kind);
  const tableComment = relation ? (await client.query<{ comment: string | null }>(
    `SELECT obj_description($1, 'pg_class') AS comment`, [address.oid],
  )).rows[0]?.comment ?? null : null;
  signal.throwIfAborted();
  const columns = relation ? (await client.query(
    `SELECT a.attname AS name, format_type(a.atttypid, a.atttypmod) AS type, a.attnotnull AS "notNull",
            pg_get_expr(d.adbin, d.adrelid) AS "defaultValue", col_description(a.attrelid, a.attnum) AS comment,
            a.attidentity AS identity, a.attgenerated AS generated,
            EXISTS (SELECT 1 FROM pg_constraint pk WHERE pk.conrelid = a.attrelid AND pk.contype = 'p'
              AND a.attnum = ANY(pk.conkey)) AS "primaryKey",
            (SELECT array_position(pk.conkey, a.attnum)
               FROM pg_constraint pk
              WHERE pk.conrelid = a.attrelid AND pk.contype = 'p'
              LIMIT 1) AS "primaryKeyPosition"
       FROM pg_attribute a LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
      WHERE a.attrelid = $1 AND a.attnum > 0 AND NOT a.attisdropped ORDER BY a.attnum`, [address.oid],
  )).rows : [];
  signal.throwIfAborted();
  const indexes = relation ? (await client.query(
    `SELECT c.relname AS name, c.oid::text AS oid, pg_get_indexdef(i.indexrelid) AS definition,
            am.amname AS method, i.indisunique AS "unique", i.indisprimary AS "primary",
            i.indisvalid AS valid, pg_get_userbyid(c.relowner) AS owner, t.spcname AS tablespace,
            obj_description(c.oid, 'pg_class') AS comment,
            ARRAY(SELECT pg_get_indexdef(i.indexrelid, pos, true)
                    FROM generate_series(1, i.indnkeyatts) AS pos ORDER BY pos) AS fields
       FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid JOIN pg_am am ON am.oid = c.relam
       LEFT JOIN pg_tablespace t ON t.oid = c.reltablespace
       WHERE i.indrelid = $1 ORDER BY c.relname`, [address.oid],
  )).rows : [];
  signal.throwIfAborted();
  const fkActionLabel = (code?: string | null) =>
    ({ a: 'NO ACTION', r: 'RESTRICT', c: 'CASCADE', n: 'SET NULL', d: 'SET DEFAULT' } as Record<string, string>)[code ?? ''] ?? 'NO ACTION';
  const constraints = relation ? (await client.query(
    `SELECT c.conname AS name, c.contype AS type, c.oid::text AS oid,
            pg_get_constraintdef(c.oid, true) AS definition,
            obj_description(c.oid, 'pg_constraint') AS comment,
            ARRAY(
              SELECT a.attname
                FROM unnest(c.conkey) WITH ORDINALITY AS k(attnum, ord)
                JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.attnum
               ORDER BY k.ord
            ) AS columns,
            rn.nspname AS "referenceSchema",
            rc.relname AS "referenceTable",
            CASE WHEN c.contype = 'f' THEN ARRAY(
              SELECT ra.attname
                FROM unnest(c.confkey) WITH ORDINALITY AS k(attnum, ord)
                JOIN pg_attribute ra ON ra.attrelid = c.confrelid AND ra.attnum = k.attnum
               ORDER BY k.ord
            ) ELSE NULL END AS "referenceColumns",
            c.confdeltype AS "onDeleteCode",
            c.confupdtype AS "onUpdateCode"
       FROM pg_constraint c
       LEFT JOIN pg_class rc ON rc.oid = c.confrelid
       LEFT JOIN pg_namespace rn ON rn.oid = rc.relnamespace
      WHERE c.conrelid = $1
      ORDER BY c.conname`, [address.oid],
  )).rows.map(({ onDeleteCode, onUpdateCode, ...row }) => ({
    ...row,
    ...(row.type === 'f' ? { onDelete: fkActionLabel(onDeleteCode), onUpdate: fkActionLabel(onUpdateCode) } : {}),
  })) : [];
  signal.throwIfAborted();
  const dependencies = (await client.query(dependenciesSql, [address.class, address.oid, schema, name, kind, identity])).rows;
  signal.throwIfAborted();
  const rules = relation ? (await client.query(
    `SELECT rulename AS name, oid::text AS oid, pg_get_ruledef(oid, true) AS definition
       FROM pg_rewrite WHERE ev_class = $1 AND rulename <> '_RETURN' ORDER BY rulename`, [address.oid],
  )).rows : [];
  signal.throwIfAborted();
  const triggers = relation ? (await client.query(
    `SELECT tgname AS name, oid::text AS oid, pg_get_triggerdef(oid, true) AS definition, tgenabled AS mode
       FROM pg_trigger WHERE tgrelid = $1 AND NOT tgisinternal ORDER BY tgname`, [address.oid],
  )).rows : [];
  return { sql, tableComment, columns, indexes, constraints, dependencies, rules, triggers };
}

const columnList = (columns: string[]) => columns.map(quoteIdentifier).join(', ');

function hasUnquotedSemicolon(value: string): boolean {
  let inQuote = false;
  for (let i = 0; i < value.length; i++) {
    const ch = value[i];
    if (ch === "'") {
      if (inQuote && value[i + 1] === "'") { i++; continue; }
      inQuote = !inQuote;
    } else if (ch === ';' && !inQuote) {
      return true;
    }
  }
  return false;
}

// Accept SQL type syntax over an allowlist and validate modifiers as numbers. No user input is emitted as arbitrary SQL.
const supportedTypes = /^(?:smallint|integer|bigint|smallserial|serial|bigserial|decimal|numeric|real|double precision|boolean|text|char|character|varchar|character varying|bytea|date|time|timestamp|timestamptz|timetz|interval|uuid|json|jsonb|inet|cidr|macaddr|xml)(?:\(\d{1,4}(?:,\s*-?\d{1,4})?\))?(?: (?:with|without) time zone)?(?:\[\])*$/i;
const sqlType = z.string().trim().max(100).refine(value => supportedTypes.test(value), '请选择受支持的 PostgreSQL 类型。');
const literal = z.string().max(65536).refine(value => !value.includes('\0')).nullable().optional();
const sqlExpression = z.string().trim().min(1).max(4096).refine(
  value => !value.includes('\0') && !hasUnquotedSemicolon(value),
  '表达式不能包含分号或空字符。',
);
const optionalExpression = sqlExpression.nullable().optional();
const commentText = z.string().max(4096).refine(value => !value.includes('\0')).nullable().optional();
const indexMethod = z.enum(['btree', 'hash', 'gin', 'gist', 'brin']).optional();
const fkAction = z.enum(['NO ACTION', 'RESTRICT', 'CASCADE', 'SET NULL', 'SET DEFAULT']).optional();
const identityMode = z.enum(['by_default', 'always']).nullable().optional();
const flag = z.boolean().optional();
const columnNames = z.array(identifier).min(1).max(32).refine(values => new Set(values).size === values.length);
const column = {
  name: identifier,
  type: sqlType,
  notNull: flag,
  defaultValue: literal,
  defaultExpression: optionalExpression,
  identity: identityMode,
  comment: commentText,
};
const namedKey = { name: identifier, columns: columnNames };
const operations = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('column'), ...column }),
  z.object({ kind: z.literal('renameColumn'), name: identifier, to: identifier }),
  z.object({ kind: z.literal('dropColumn'), name: identifier }),
  z.object({ kind: z.literal('alterColumn'), ...column, type: sqlType.optional() }),
  z.object({ kind: z.literal('index'), ...namedKey, method: indexMethod, unique: flag, comment: commentText }),
  z.object({ kind: z.literal('primary'), ...namedKey }),
  z.object({ kind: z.literal('unique'), ...namedKey, comment: commentText }),
  z.object({
    kind: z.literal('foreign'),
    ...namedKey,
    referenceSchema: identifier,
    referenceTable: identifier,
    referenceColumns: columnNames,
    onDelete: fkAction,
    onUpdate: fkAction,
    comment: commentText,
  }),
  z.object({ kind: z.literal('check'), name: identifier, expression: sqlExpression, comment: commentText }),
  z.object({ kind: z.literal('tableComment'), comment: commentText }),
  z.object({ kind: z.literal('dropIndex'), name: identifier }),
  z.object({ kind: z.literal('dropConstraint'), name: identifier }),
]);
const designInput = z.object({
  schema: identifier, table: identifier, mode: z.enum(['create', 'alter']),
  operations: z.array(operations).min(1).max(200), apply: z.boolean().default(false),
});

function quoteLiteral(value: string) {
  return `E'${value.replaceAll('\\', '\\\\').replaceAll("'", "''")}'`;
}

function columnDefinition(operation: z.infer<typeof operations> & { kind: 'column' }) {
  let defaultClause = '';
  if (operation.identity === 'always') defaultClause = ' GENERATED ALWAYS AS IDENTITY';
  else if (operation.identity === 'by_default') defaultClause = ' GENERATED BY DEFAULT AS IDENTITY';
  else if (typeof operation.defaultExpression === 'string') defaultClause = ` DEFAULT ${operation.defaultExpression}`;
  else if (typeof operation.defaultValue === 'string') defaultClause = ` DEFAULT ${quoteLiteral(operation.defaultValue)}`;
  return `${quoteIdentifier(operation.name)} ${operation.type}${defaultClause}${operation.notNull ? ' NOT NULL' : ''}`;
}

async function dropTableIndex(client: Client, schema: string, table: string, name: string) {
  const result = await client.query(
    `SELECT 1 FROM pg_index i JOIN pg_class tbl ON tbl.oid = i.indrelid
       JOIN pg_class idx ON idx.oid = i.indexrelid JOIN pg_namespace n ON n.oid = tbl.relnamespace
      WHERE n.nspname = $1 AND tbl.relname = $2 AND idx.relname = $3`, [schema, table, name],
  );
  if (!result.rowCount) throw new Error('该索引不属于指定表。');
}

async function rollback(client: Client, barrier: () => Promise<void> | undefined) {
  // A cancellation query from a separate connection must finish before cleanup SQL runs.
  await barrier();
  await client.query('ROLLBACK').catch(() => undefined);
}

export async function design(client: Client, raw: Record<string, unknown>, signal: AbortSignal, readOnly: boolean,
  transaction: boolean, barrier: () => Promise<void> | undefined) {
  const { schema, table, mode, operations, apply } = designInput.parse(raw);
  if (apply && readOnly) throw new Error('当前连接为只读。');
  if (apply && transaction) throw new Error('请先结束当前事务，再应用表结构变更。');
  const relation = qualified(schema, table);
  const statements: string[] = [];
  if (mode === 'create') {
    const columns = operations.filter(operation => operation.kind === 'column');
    if (!columns.length) throw new Error('创建表至少需要一列。');
    if (operations.some(operation => !['column', 'index', 'primary', 'unique', 'foreign', 'check', 'tableComment'].includes(operation.kind))) {
      throw new Error('新建表只接受列、索引、约束和注释定义。');
    }
    statements.push(`CREATE TABLE ${relation} (\n  ${columns.map(columnDefinition).join(',\n  ')}\n)`);
  }
  signal.throwIfAborted();
  try {
    if (apply) await client.query('BEGIN');
    if (mode === 'alter' && apply) await client.query(`LOCK TABLE ${relation} IN ACCESS EXCLUSIVE MODE`);
    for (const operation of operations) {
      signal.throwIfAborted();
      const name = 'name' in operation ? quoteIdentifier(operation.name) : '';
      const alter = (clause: string) => statements.push(`ALTER TABLE ${relation} ${clause}`);
      switch (operation.kind) {
        case 'column':
          if (mode === 'alter') alter('ADD COLUMN ' + columnDefinition(operation));
          if (operation.comment) statements.push(`COMMENT ON COLUMN ${relation}.${name} IS ${quoteLiteral(operation.comment)}`);
          break;
        case 'renameColumn': alter(`RENAME COLUMN ${name} TO ${quoteIdentifier(operation.to)}`); break;
        case 'dropColumn': alter(`DROP COLUMN ${name}`); break;
        case 'alterColumn':
          if (operation.identity === null) alter(`ALTER COLUMN ${name} DROP IDENTITY IF EXISTS`);
          if (operation.type) alter(`ALTER COLUMN ${name} TYPE ${operation.type}`);
          if (operation.notNull !== undefined) alter(`ALTER COLUMN ${name} ${operation.notNull ? 'SET' : 'DROP'} NOT NULL`);
          if (operation.defaultExpression === null || operation.defaultValue === null) alter(`ALTER COLUMN ${name} DROP DEFAULT`);
          if (typeof operation.defaultExpression === 'string') alter(`ALTER COLUMN ${name} SET DEFAULT ${operation.defaultExpression}`);
          else if (typeof operation.defaultValue === 'string') alter(`ALTER COLUMN ${name} SET DEFAULT ${quoteLiteral(operation.defaultValue)}`);
          if (operation.identity === 'always' || operation.identity === 'by_default') {
            alter(`ALTER COLUMN ${name} ADD GENERATED ${operation.identity === 'always' ? 'ALWAYS' : 'BY DEFAULT'} AS IDENTITY`);
          }
          if (operation.comment !== undefined) {
            statements.push(`COMMENT ON COLUMN ${relation}.${name} IS ${operation.comment ? quoteLiteral(operation.comment) : 'NULL'}`);
          }
          break;
        case 'index': {
          const methodClause = operation.method && operation.method !== 'btree' ? ` USING ${operation.method}` : '';
          statements.push(`CREATE ${operation.unique ? 'UNIQUE ' : ''}INDEX ${name} ON ${relation}${methodClause} (${columnList(operation.columns)})`);
          if (operation.comment) statements.push(`COMMENT ON INDEX ${qualified(schema, operation.name)} IS ${quoteLiteral(operation.comment)}`);
          break;
        }
        case 'primary': alter(`ADD CONSTRAINT ${name} PRIMARY KEY (${columnList(operation.columns)})`); break;
        case 'unique':
          alter(`ADD CONSTRAINT ${name} UNIQUE (${columnList(operation.columns)})`);
          if (operation.comment) statements.push(`COMMENT ON CONSTRAINT ${name} ON ${relation} IS ${quoteLiteral(operation.comment)}`);
          break;
        case 'foreign':
          if (operation.columns.length !== operation.referenceColumns.length) throw new Error('外键列和引用列数量必须一致。');
          alter(
            `ADD CONSTRAINT ${name} FOREIGN KEY (${columnList(operation.columns)}) REFERENCES ${qualified(operation.referenceSchema, operation.referenceTable)} (${columnList(operation.referenceColumns)})` +
            `${operation.onUpdate ? ` ON UPDATE ${operation.onUpdate}` : ''}${operation.onDelete ? ` ON DELETE ${operation.onDelete}` : ''}`,
          );
          if (operation.comment) statements.push(`COMMENT ON CONSTRAINT ${name} ON ${relation} IS ${quoteLiteral(operation.comment)}`);
          break;
        case 'check':
          alter(`ADD CONSTRAINT ${name} CHECK (${operation.expression})`);
          if (operation.comment) statements.push(`COMMENT ON CONSTRAINT ${name} ON ${relation} IS ${quoteLiteral(operation.comment)}`);
          break;
        case 'tableComment':
          statements.push(`COMMENT ON TABLE ${relation} IS ${operation.comment ? quoteLiteral(operation.comment) : 'NULL'}`);
          break;
        case 'dropIndex':
          await dropTableIndex(client, schema, table, operation.name);
          statements.push(`DROP INDEX ${qualified(schema, operation.name)}`);
          break;
        case 'dropConstraint': alter(`DROP CONSTRAINT ${name}`); break;
      }
    }
    if (!statements.length) throw new Error('没有可执行的结构变更。');
    if (apply) {
      for (const text of statements) {
        signal.throwIfAborted();
        const statement = { text, queryMode: 'extended' };
        await client.query(statement);
      }
      signal.throwIfAborted();
      await client.query('COMMIT');
    }
    return { sql: statements.join(';\n\n') + ';' };
  } catch (error) {
    if (apply) await rollback(client, barrier);
    throw error;
  }
}

const csvInput = z.object({
  schema: lookupName, table: lookupName,
  mapping: z.array(z.object({ source: z.number().int().min(0).max(499), column: lookupName })).min(1).max(500),
  rows: z.array(z.object({
    line: z.number().int().positive(), values: z.array(z.string().max(1024 * 1024).nullable()).min(1).max(500),
  })).min(1).max(10000),
});

export async function importCsv(client: Client, raw: Record<string, unknown>, signal: AbortSignal, readOnly: boolean,
  transaction: boolean, barrier: () => Promise<void> | undefined) {
  if (readOnly) throw new Error('当前连接为只读。');
  if (transaction) throw new Error('请先结束当前事务，再导入 CSV。');
  const { schema, table, mapping, rows } = csvInput.parse(raw);
  const columns = mapping.map(item => item.column);
  if (new Set(columns).size !== columns.length) throw new Error('同一个目标列只能选择一次。');
  if (Buffer.byteLength(JSON.stringify(rows)) > 24 * 1024 * 1024) throw new Error('CSV 解析后超过导入限制。');
  const relation = qualified(schema, table);
  signal.throwIfAborted();
  try {
    await client.query('BEGIN');
    await client.query('SET CONSTRAINTS ALL IMMEDIATE');
    await client.query(`LOCK TABLE ${relation} IN ROW EXCLUSIVE MODE`);
    const editable = await client.query<{ name: string }>(
      `SELECT a.attname AS name FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
         JOIN pg_attribute a ON a.attrelid = c.oid
        WHERE n.nspname = $1 AND c.relname = $2 AND c.relkind IN ('r','p')
          AND a.attnum > 0 AND NOT a.attisdropped AND a.attgenerated = '' AND a.attidentity <> 'a'`, [schema, table],
    );
    if (columns.some(name => !editable.rows.some(item => item.name === name))) throw new Error('映射包含无法写入的列。');
    const parameters = mapping.map((_item, index) => '$' + (index + 1)).join(', ');
    const statement = `INSERT INTO ${relation} (${columnList(columns)}) VALUES (${parameters})`;
    for (const row of rows) {
      signal.throwIfAborted();
      try {
        if (mapping.some(item => item.source >= row.values.length)) throw new Error('源记录缺少映射列。');
        await client.query(statement, mapping.map(item => row.values[item.source]));
      } catch (error) {
        signal.throwIfAborted();
        await rollback(client, barrier);
        const message = error instanceof Error ? error.message : '写入失败。';
        return { inserted: 0, failed: { line: row.line, message } };
      }
    }
    signal.throwIfAborted();
    await client.query('COMMIT');
    return { inserted: rows.length };
  } catch (error) {
    await rollback(client, barrier);
    throw error;
  }
}
