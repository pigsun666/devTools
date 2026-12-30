import { runScript } from './pg-script';
import { withScriptCsv, type ScriptCsvWriter } from './pg-export-file';
import { runTableCommand } from './pg-table-command';
import { resolveQueryScope } from './pg-query-scope';
import { isIP, Socket } from 'node:net';
import { checkServerIdentity, type ConnectionOptions } from 'node:tls';
import pg, { type Client as PgClient, type ClientConfig, type QueryConfig, type QueryResult } from 'pg';
import { z } from 'zod';
import type { Connection } from '../shared/contracts';
import type { Service } from './service';
import { openTunnel } from './ssh';
import { design, details, importCsv, objects, pgObject, schemas } from './pg-objects';
import { batchInput, identifier, mutateTable, qualified, quoteIdentifier, rowInput, rowQuery, tableInfo, updateInput } from './pg-data';

const { Client, Query } = pg;
const statementTimeoutMs = 30_000;
const maxResultRows = 10000;
const maxResultBytes = 16 * 1024 * 1024;
const sqlText = z.string().trim().min(1).max(1024 * 1024);
const objectKinds = z.enum(['table', 'view', 'materialized view', 'index', 'function', 'sequence']);
type ObjectKind = z.infer<typeof objectKinds>;
const exportInput = rowInput.extend({
  columns: z.array(identifier).min(1).max(1600)
    .refine(columns => new Set(columns).size === columns.length),
});

class RoutedSocket extends Socket {
  constructor(private readonly endpoint: { host: string; port: number }) {
    super();
  }

  override connect(): this {
    return super.connect(this.endpoint.port, this.endpoint.host);
  }
}

function tlsOptions(connection: Connection): ConnectionOptions {
  const verifyHost = connection.servername || connection.host;
  return {
    rejectUnauthorized: true,
    servername: isIP(verifyHost) ? undefined : verifyHost,
    checkServerIdentity: (_serverName, certificate) => checkServerIdentity(verifyHost, certificate),
    ca: connection.ca || undefined,
    cert: connection.cert || undefined,
    key: connection.key || undefined,
    passphrase: connection.keyPassphrase || undefined,
  };
}

async function connect(config: ClientConfig, signal: AbortSignal): Promise<PgClient> {
  signal.throwIfAborted();
  const client = new Client(config);
  // An idle connection can emit an error when the server or SSH tunnel closes.
  client.on('error', () => undefined);
  const stop = () => void client.end().catch(() => undefined);
  signal.addEventListener('abort', stop, { once: true });
  try {
    await client.connect();
    signal.throwIfAborted();
    return client;
  } catch (error) {
    await client.end().catch(() => undefined);
    signal.throwIfAborted();
    throw error;
  } finally {
    signal.removeEventListener('abort', stop);
  }
}

async function setSchema(client: PgClient, schema: string, local: boolean) {
  const scope = await client.query(
    `SELECT pg_catalog.set_config('search_path', pg_catalog.quote_ident(nspname), $2)
     FROM pg_catalog.pg_namespace WHERE nspname = $1 AND pg_catalog.has_schema_privilege(oid, 'USAGE')`, [schema, local],
  );
  if (!scope.rowCount) throw new Error(`Schema「${schema}」不存在或当前账号没有 USAGE 权限。`);
}

async function initializeSession(client: PgClient, signal: AbortSignal, schema?: string) {
  const stop = () => void client.end().catch(() => undefined);
  signal.addEventListener('abort', stop, { once: true });
  try {
    signal.throwIfAborted();
    // Some proxies reject statement_timeout in StartupMessage. A virtual backend
    // ID also means we cannot assume a session SET or an old PID is safe to reuse.
    const info = await client.query<{ pid: number }>('SELECT pg_catalog.pg_backend_pid() AS pid');
    const pid = info.rows[0].pid;
    const dedicated = 'processID' in client && client.processID === pid;
    if (dedicated) await client.query(`SET statement_timeout = ${statementTimeoutMs}`);
    // Validate the selected schema now. A pool needs it reapplied in each transaction.
    if (schema !== undefined) await setSchema(client, schema, !dedicated);
    signal.throwIfAborted();
    return dedicated ? pid : undefined;
  } catch (error) {
    signal.throwIfAborted();
    throw error;
  } finally {
    signal.removeEventListener('abort', stop);
  }
}

export interface QueryOutput {
  headers: string[];
  rows: unknown[][];
  command: string;
  rowCount: number;
  truncated: boolean;
  transaction: boolean;
  resolvedRelation?: string;
}

function serializeResult(result: QueryResult<unknown[]>, transaction: boolean): QueryOutput {
  return {
    headers: result.fields.map(field => field.name),
    rows: result.rows,
    command: result.command,
    rowCount: result.rowCount ?? result.rows.length,
    truncated: false,
    transaction,
  };
}

function resultBudget() {
  return { rows: maxResultRows, bytes: maxResultBytes };
}

function keepRow(budget: ReturnType<typeof resultBudget>, row: unknown[]) {
  if (budget.rows <= 0 || budget.bytes <= 0) return false;
  budget.bytes -= Buffer.byteLength(JSON.stringify(row));
  if (budget.bytes < 0) return false;
  budget.rows--;
  return true;
}

function streamQuery(
  client: PgClient, config: QueryConfig, transaction: boolean, limit = maxResultRows, budget = resultBudget(),
): Promise<QueryOutput> {
  return new Promise((resolve, reject) => {
    // The extended protocol accepts one statement. A row listener without a callback
    // also prevents pg's Query from accumulating the full result in memory.
    // https://node-postgres.com/apis/client#queryconfig
    const queryConfig = { ...config, rowMode: 'array' as const, queryMode: 'extended' as const };
    const query = new Query(queryConfig);
    const rows: unknown[][] = [];
    let seen = 0;
    let truncated = false;
    query.on('row', (row: unknown[]) => {
      seen++;
      if (truncated || rows.length >= limit || !keepRow(budget, row)) {
        truncated = true;
        return;
      }
      rows.push(row);
    });
    query.once('error', reject);
    query.once('end', (result: QueryResult<unknown[]>) => {
      resolve({ ...serializeResult(result, transaction), rows, rowCount: result.rowCount ?? seen, truncated });
    });
    client.query(query);
  });
}

// This cursor belongs to the script transaction. A separate export client cannot see its temporary tables.
async function exportScriptQuery(
  client: PgClient, text: string, signal: AbortSignal, write: ScriptCsvWriter, budget: ReturnType<typeof resultBudget>,
): Promise<QueryOutput> {
  const cursor = 'devtools_script_export';
  await streamQuery(client, { text: `DECLARE ${cursor} NO SCROLL CURSOR FOR ${text}` }, true);
  const rows: unknown[][] = [];
  let rowCount = 0;
  let headers: string[];
  while (true) {
    signal.throwIfAborted();
    const batch = await client.query<(string | null)[]>({
      text: `FETCH FORWARD 64 FROM ${cursor}`, rowMode: 'array', types: { getTypeParser: () => (value: string) => value },
    });
    await write(batch.rows, batch.fields);
    rowCount += batch.rows.length;
    for (const row of batch.rows) {
      if (!keepRow(budget, row)) break;
      rows.push(row);
    }
    if (batch.rows.length < 64) {
      headers = batch.fields.map(field => field.name);
      break;
    }
  }
  await client.query(`CLOSE ${cursor}`);
  return { headers, rows, rowCount, command: 'SELECT', truncated: rows.length < rowCount, transaction: false };
}

function leadingKeyword(sql: string) {
  let offset = 0;
  while (offset < sql.length) {
    const rest = sql.slice(offset);
    const whitespace = /^\s+/.exec(rest);
    if (whitespace) {
      offset += whitespace[0].length;
    } else if (rest.startsWith('--')) {
      const end = rest.indexOf('\n');
      if (end === -1) return '';
      offset += end + 1;
    } else if (rest.startsWith('/*')) {
      let depth = 1;
      offset += 2;
      while (offset < sql.length && depth) {
        if (sql.startsWith('/*', offset)) {
          depth++;
          offset += 2;
        } else if (sql.startsWith('*/', offset)) {
          depth--;
          offset += 2;
        } else {
          offset++;
        }
      }
    } else {
      return (/^[A-Za-z_]+/.exec(rest)?.[0] ?? '').toUpperCase();
    }
  }
  return '';
}

async function listDatabases(client: PgClient) {
  const databases = await client.query<{ name: string }>(
    `SELECT datname AS name FROM pg_database
      WHERE datallowconn AND NOT datistemplate AND has_database_privilege(oid, 'CONNECT')
      ORDER BY datname`,
  );
  return databases.rows.map(row => row.name);
}

async function objectDdl(client: PgClient, schema: string, name: string, kind: ObjectKind, identity: string) {
  const object = qualified(schema, name);
  if (kind === 'function') {
    const result = await client.query<{ sql: string }>(
      `SELECT pg_get_functiondef(p.oid) AS sql FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = $1 AND p.proname = $2 AND pg_get_function_identity_arguments(p.oid) = $3
          AND p.prokind <> 'a'`,
      [schema, name, identity],
    );
    if (!result.rows.length) throw new Error('找不到数据库函数。');
    return { sql: result.rows[0].sql };
  }

  const result = await client.query<{
    oid: string; kind: string; definition: string | null; partitionKey: string | null;
    partitionBound: string | null; parentSchema: string | null; parentName: string | null;
  }>(
    `SELECT c.oid, c.relkind AS kind,
            CASE WHEN c.relkind IN ('v','m') THEN pg_get_viewdef(c.oid, true)
                 WHEN c.relkind IN ('i','I') THEN pg_get_indexdef(c.oid) END AS definition,
            pg_get_partkeydef(c.oid) AS "partitionKey",
            pg_get_expr(c.relpartbound, c.oid, true) AS "partitionBound",
            pn.nspname AS "parentSchema", p.relname AS "parentName"
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       LEFT JOIN pg_inherits h ON h.inhrelid = c.oid AND c.relispartition
       LEFT JOIN pg_class p ON p.oid = h.inhparent
       LEFT JOIN pg_namespace pn ON pn.oid = p.relnamespace
      WHERE n.nspname = $1 AND c.relname = $2`,
    [schema, name],
  );
  const info = result.rows[0];
  const expected: Record<Exclude<ObjectKind, 'function'>, string[]> = {
    table: ['r', 'p'], view: ['v'], 'materialized view': ['m'], index: ['i', 'I'], sequence: ['S'],
  };
  if (!info || !expected[kind].includes(info.kind)) throw new Error('找不到所选数据库对象。');
  if (kind === 'index') return { sql: `${info.definition};` };
  if (kind === 'view' || kind === 'materialized view') {
    return { sql: `CREATE ${kind.toUpperCase()} ${object} AS\n${info.definition?.trimEnd().replace(/;$/, '')};` };
  }
  if (kind === 'sequence') {
    const sequence = await client.query<{
      type: string; start: string; increment: string; min: string; max: string; cache: string; cycle: boolean;
    }>(
      `SELECT format_type(seqtypid, NULL) AS type, seqstart AS start, seqincrement AS increment,
              seqmin AS min, seqmax AS max, seqcache AS cache, seqcycle AS cycle
         FROM pg_sequence WHERE seqrelid = $1`, [info.oid],
    );
    const { type, start, increment, min, max, cache, cycle } = sequence.rows[0];
    return { sql: `CREATE SEQUENCE ${object} AS ${type}\n  INCREMENT BY ${increment} MINVALUE ${min} MAXVALUE ${max}\n  START WITH ${start} CACHE ${cache} ${cycle ? 'CYCLE' : 'NO CYCLE'};` };
  }

  const columns = await client.query<{
      name: string; type: string; notnull: boolean; generated: string; identity: string; expression: string | null;
    }>(
      `SELECT a.attname AS name, format_type(a.atttypid, a.atttypmod) AS type,
              a.attnotnull AS notnull, a.attgenerated AS generated, a.attidentity AS identity,
              pg_get_expr(d.adbin, d.adrelid, true) AS expression
         FROM pg_attribute a LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
        WHERE a.attrelid = $1 AND a.attnum > 0 AND NOT a.attisdropped ORDER BY a.attnum`, [info.oid],
    );
  const constraints = await client.query<{ name: string; definition: string }>(
      'SELECT conname AS name, pg_get_constraintdef(oid, true) AS definition FROM pg_constraint WHERE conrelid = $1 ORDER BY conname',
      [info.oid],
    );
  const indexes = await client.query<{ definition: string }>(
      `SELECT pg_get_indexdef(indexrelid) AS definition FROM pg_index
        WHERE indrelid = $1 AND NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conindid = indexrelid AND conrelid = $1)
        ORDER BY indexrelid`, [info.oid],
    );
  const definitions = columns.rows.map(column => {
    const parts = [quoteIdentifier(column.name), column.type];
    if (column.identity) parts.push(`GENERATED ${column.identity === 'a' ? 'ALWAYS' : 'BY DEFAULT'} AS IDENTITY`);
    else if (column.generated) parts.push(`GENERATED ALWAYS AS (${column.expression}) ${column.generated === 'v' ? 'VIRTUAL' : 'STORED'}`);
    else if (column.expression) parts.push(`DEFAULT ${column.expression}`);
    if (column.notnull) parts.push('NOT NULL');
    return parts.join(' ');
  }).concat(constraints.rows.map(row => `CONSTRAINT ${quoteIdentifier(row.name)} ${row.definition}`));
  const partition = info.partitionKey ? ` PARTITION BY ${info.partitionKey}` : '';
  const create = info.partitionBound && info.parentSchema && info.parentName
    ? `CREATE TABLE ${object} PARTITION OF ${qualified(info.parentSchema, info.parentName)} ${info.partitionBound}${partition};`
    : `CREATE TABLE ${object} (\n  ${definitions.join(',\n  ')}\n)${partition};`;
  return { sql: [create, ...indexes.rows.map(index => `${index.definition};`)].join('\n\n') };
}

export async function openPostgres(
  connection: Connection, signal: AbortSignal, schema?: string,
): Promise<Service & Required<Pick<Service, 'exportTable'>>> {
  if (!connection.username.trim()) throw new Error('请填写 PostgreSQL 用户名。');
  const tunnel = connection.ssh ? await openTunnel(connection, signal) : undefined;
  const endpoint = { host: tunnel?.host ?? connection.host, port: tunnel?.port ?? connection.port };
  const host = connection.tls && connection.servername ? connection.servername : endpoint.host;
  const config: ClientConfig = {
    host,
    port: endpoint.port,
    // pg derives SNI from its host field. A routed stream keeps the actual endpoint
    // separate when a user explicitly sets a different certificate name.
    stream: host === endpoint.host ? undefined : () => new RoutedSocket(endpoint),
    user: connection.username,
    password: connection.password,
    database: connection.database || 'postgres',
    ssl: connection.tls ? tlsOptions(connection) : false,
    connectionTimeoutMillis: 8000,
    application_name: 'DevTools Workbench',
    keepAlive: true,
  };
  let client: PgClient;
  let pid: number | undefined;
  try {
    try {
      client = await connect(config, signal);
    } catch (error) {
      if (connection.database || !['3D000', '42501'].includes((error as { code?: string }).code ?? '')) throw error;
      config.database = 'template1';
      client = await connect(config, signal);
    }
    pid = await initializeSession(client, signal, schema);
  } catch (error) {
    tunnel?.close();
    if (client!) await client.end().catch(() => undefined);
    throw error;
  }
  let transaction: 'readOnly' | 'writable' | null = null;
  let busy = false;
  let closed = false;
  const disconnected = new AbortController();
  function markDisconnected() {
    closed = true;
    disconnected.abort();
  }
  client.once('error', markDisconnected);
  client.once('end', markDisconnected);
  let cancellation: Promise<void> | undefined;
  let finishingScript = false;

  async function cancel() {
    if (pid === undefined) {
      // A transaction pool can already have reassigned the original PID.
      closed = true;
      await client.end();
      return;
    }
    const cancellation = await connect({ ...config, query_timeout: 5000 }, new AbortController().signal);
    try {
      await cancellation.query('SET statement_timeout = 5000');
      await cancellation.query('SELECT pg_cancel_backend($1)', [pid]);
    } finally {
      await cancellation.end();
    }
  }

  async function configureTransaction() {
    if (pid !== undefined) return;
    await client.query(`SET LOCAL statement_timeout = ${statementTimeoutMs}`);
    if (schema !== undefined) await setSchema(client, schema, true);
  }

  async function begin(readOnly: boolean) {
    await client.query(readOnly ? 'BEGIN READ ONLY' : 'BEGIN');
    try {
      await configureTransaction();
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    }
  }

  async function withQueryScope<T>(readOnly: boolean, signal: AbortSignal, execute: () => Promise<T>): Promise<T> {
    if (readOnly && transaction === 'writable') throw new Error('请先回滚已打开的写事务。');
    // A pool needs a transaction to keep the selected schema local to this statement.
    if (transaction || (!readOnly && (pid !== undefined || schema === undefined))) return execute();
    await begin(readOnly);
    let commit = false;
    try {
      signal.throwIfAborted();
      const result = await execute();
      signal.throwIfAborted();
      commit = !readOnly;
      return result;
    } finally {
      await cancellation;
      if (!closed) await client.query(commit ? 'COMMIT' : 'ROLLBACK');
    }
  }

  function query(sql: string, readOnly: boolean, signal: AbortSignal): Promise<QueryOutput> {
    return withQueryScope(readOnly, signal, () => streamQuery(client, { text: sql }, Boolean(transaction)));
  }

  function script(input: Record<string, unknown>, signal: AbortSignal, readOnly: boolean, destination?: string) {
    const { sql, lineOffset } = z.object({
      sql: z.string().min(1).max(1024 * 1024), lineOffset: z.number().int().nonnegative().default(0),
    }).parse(input);
    const budget = resultBudget();
    const execute = (write?: ScriptCsvWriter, seal?: () => Promise<void>) => runScript({
      sql, lineOffset, transaction, readOnly, exportLast: !!destination,
    }, {
      async begin(statement) {
        if (statement) {
          await streamQuery(client, { text: statement }, true);
          if (readOnly) await client.query('SET TRANSACTION READ ONLY');
        } else {
          await client.query(readOnly ? 'BEGIN READ ONLY' : 'BEGIN');
        }
        await configureTransaction();
      },
      async execute(text, exportRows) {
        if (exportRows && write && seal) {
          const result = await exportScriptQuery(client, text, signal, write, budget);
          await seal();
          return result;
        }
        return streamQuery(client, { text }, Boolean(transaction), maxResultRows, budget);
      },
      async finish(text) {
        // Once COMMIT has been sent, await its response even if the user presses Cancel.
        finishingScript = true;
        return (await streamQuery(client, { text }, false)).command;
      },
      async rollback() {
        finishingScript = true;
        await cancellation;
        if (closed) throw new Error('连接已关闭。');
        try {
          await client.query('ROLLBACK');
        } catch (error) {
          closed = true;
          await client.end();
          throw error;
        }
      },
    }, signal);
    return destination ? withScriptCsv(destination, signal, execute) : execute();
  }

  async function run(action: string, input: Record<string, unknown>, signal: AbortSignal, readOnly: boolean, destination?: string): Promise<unknown> {
    switch (action) {
      case 'databases':
        return listDatabases(client);
      case 'schemas':
        return schemas(client, config.database!);
      case 'completion': {
        const catalog = await schemas(client, config.database!);
        const entries = await objects(client, {});
        const builtins = await client.query(
          `SELECT 'pg_catalog' AS schema, p.proname AS name, pg_catalog.pg_get_function_identity_arguments(p.oid) AS identity, 'function' AS kind
           FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
           WHERE n.nspname = 'pg_catalog' AND p.prokind IN ('f', 'a', 'w')
             AND pg_catalog.has_function_privilege(p.oid, 'EXECUTE')
           ORDER BY p.proname, p.oid`,
        );
        return { schemas: catalog.schemas, objects: [...entries, ...builtins.rows] };
      }
      case 'completionColumns': {
        const { relations } = z.object({ relations: z.array(z.object({ schema: identifier, name: identifier })).min(1).max(6) }).parse(input);
        const result = await client.query(
          `SELECT n.nspname AS schema, c.relname AS relation, a.attname AS name, pg_catalog.format_type(a.atttypid, a.atttypmod) AS type
           FROM pg_catalog.jsonb_to_recordset($1::jsonb) AS requested(schema text, name text)
           JOIN pg_catalog.pg_namespace n ON n.nspname = requested.schema
           JOIN pg_catalog.pg_class c ON c.relnamespace = n.oid AND c.relname = requested.name
           JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid
           WHERE c.relkind IN ('r','p','v','m') AND a.attnum > 0 AND NOT a.attisdropped
             AND pg_catalog.has_schema_privilege(n.oid, 'USAGE')
           ORDER BY n.nspname, c.relname, a.attnum`, [JSON.stringify(relations)],
        );
        return { columns: result.rows };
      }
      case 'objects': {
        const entries = await objects(client, input);
        signal.throwIfAborted();
        const databases = input.schema === undefined && input.kind === undefined && input.search === undefined
          ? await listDatabases(client) : [];
        return { database: config.database!, databases, objects: entries };
      }
      case 'details': {
        const object = pgObject.parse(input);
        const { sql } = await objectDdl(client, object.schema, object.name, object.kind, object.identity);
        signal.throwIfAborted();
        return details(client, object, sql, signal);
      }
      case 'tableCommand':
        if (transaction) throw new Error('请先结束当前事务。');
        return runTableCommand(client, input, readOnly);
      case 'design':
        return design(client, input, signal, readOnly, Boolean(transaction), () => cancellation);
      case 'importCsv':
        return importCsv(client, input, signal, readOnly, Boolean(transaction), () => cancellation);
      case 'ddl': {
        const { schema, name, kind, identity } = z.object({
          schema: identifier, name: identifier, kind: objectKinds, identity: z.string().max(4096).default(''),
        }).parse(input);
        return objectDdl(client, schema, name, kind, identity);
      }
      case 'script':
        return script(input, signal, readOnly, destination);
      case 'query':
      case 'explain': {
        const { sql, analyze, autoSchema } = z.object({
          sql: sqlText, analyze: z.boolean().default(false), autoSchema: z.boolean().default(false),
        }).parse(input);
        const keyword = leadingKeyword(sql);
        if (!keyword) throw new Error('请输入要执行的 SQL 语句。');
        if (transaction === 'writable' && readOnly) throw new Error('请先回滚已打开的写事务。');
        if (['BEGIN', 'START', 'COMMIT', 'END', 'ABORT', 'ROLLBACK', 'PREPARE'].includes(keyword)) {
          throw new Error('请使用工作区的事务操作。');
        }
        if (readOnly && (!['SELECT', 'WITH', 'VALUES', 'TABLE', 'SHOW'].includes(keyword) || analyze)) {
          throw new Error('只读模式仅允许查询和普通执行计划。');
        }
        const resolved = autoSchema && !schema && !transaction && keyword === 'SELECT' && !analyze
          ? await resolveQueryScope(client, sql) : { sql };
        signal.throwIfAborted();
        const statement = action === 'explain'
          ? `EXPLAIN (${analyze ? 'ANALYZE, ' : ''}FORMAT TEXT) ${resolved.sql}` : resolved.sql;
        const result = await query(statement, readOnly, signal);
        return resolved.resolvedRelation ? { ...result, resolvedRelation: resolved.resolvedRelation } : result;
      }
      case 'transaction': {
        const { operation } = z.object({ operation: z.enum(['begin', 'commit', 'rollback']) }).parse(input);
        if (operation === 'begin') {
          if (transaction) throw new Error('已有一个打开的事务。');
          await begin(readOnly);
          transaction = readOnly ? 'readOnly' : 'writable';
        } else {
          if (!transaction) throw new Error('当前没有打开的事务。');
          if (operation === 'commit' && readOnly && transaction === 'writable') {
            throw new Error('只读模式下请回滚已打开的写事务。');
          }
          const result = await client.query(operation === 'commit' ? 'COMMIT' : 'ROLLBACK');
          transaction = null;
          if (operation === 'commit' && result.command === 'ROLLBACK') {
            return { transaction: false, outcome: 'rolledBack' };
          }
        }
        return { transaction: Boolean(transaction) };
      }
      case 'rows': {
        const options = rowInput.parse(input);
        return withQueryScope(readOnly, signal, async () => {
          const info = await tableInfo(client, options.schema, options.table);
          signal.throwIfAborted();
          const limit = options.limit;
          const query = rowQuery(options, info, { limit: limit + 1, offset: options.offset });
          const result = await streamQuery(client, query, Boolean(transaction), limit);
          if (!result.rows.length && result.truncated) throw new Error('该行超过工作区显示大小限制。');
          return {
            ...result,
            rowCount: result.rows.length,
            primaryKey: ['r', 'p'].includes(info.relationKind) ? info.primaryKey : [],
            columns: info.columns,
            generated: info.columns.filter(column => column.generated || column.identity === 'a').map(column => column.name),
            hasMore: result.truncated,
          };
        });
      }
      case 'update':
      case 'mutate':
      case 'importRows': {
        if (readOnly || transaction === 'readOnly') throw new Error('只读模式下无法编辑行。');
        if (action === 'update') {
          const { schema, table, keys, changes } = updateInput.parse(input);
          return mutateTable(client, { schema, table, operations: [{ kind: 'update', keys, changes }] },
            Boolean(transaction), signal, () => cancellation);
        }
        const batch = batchInput.parse(input);
        if (action === 'importRows' && !batch.operations.every(operation => operation.kind === 'insert')) {
          throw new Error('导入仅支持新增行。');
        }
        return mutateTable(client, batch, Boolean(transaction), signal, () => cancellation, action === 'importRows');
      }
      default:
        throw new Error('未知 PostgreSQL 操作。');
    }
  }

  return {
    disconnected: disconnected.signal,
    async exportTable(input, signal, write) {
      if (closed) throw new Error('PostgreSQL 连接已断开，请重新连接。');
      const options = exportInput.parse(input);
      // Give the export its own read-only snapshot and leave editor transactions alone.
      const reader = await connect(config, signal);
      let stopping: Promise<void> | undefined;
      const stop = () => { stopping ??= reader.end().catch(() => undefined); };
      signal.addEventListener('abort', stop, { once: true });
      try {
        signal.throwIfAborted();
        await reader.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
        await reader.query('SET LOCAL statement_timeout = 120000');
        const info = await tableInfo(reader, options.schema, options.table);
        signal.throwIfAborted();
        const query = rowQuery(options, info, undefined, options.columns);
        await reader.query({ text: 'DECLARE workbench_export NO SCROLL CURSOR FOR ' + query.text, values: query.values });
        while (true) {
          signal.throwIfAborted();
          const result = await reader.query<(string | null)[]>({
            text: 'FETCH FORWARD 64 FROM workbench_export', rowMode: 'array', types: query.types,
          });
          signal.throwIfAborted();
          if (!result.rows.length) break;
          await write(result.rows, result.fields.map(field => field.dataTypeID));
        }
      } finally {
        signal.removeEventListener('abort', stop);
        stop();
        await stopping;
      }
    },
    async run(action, input, signal, readOnly, destination) {
      if (closed) throw new Error('PostgreSQL 连接已断开，请重新连接。');
      if (busy) throw new Error('连接正在执行另一项操作。');
      signal.throwIfAborted();
      // Only unscoped autocommit SQL through a pool lacks a server-side timeout.
      // Don't cut a multi-statement import short or race SET LOCAL with a client timer.
      const deadline = pid === undefined && !transaction && !readOnly && schema === undefined &&
        (action === 'query' || action === 'explain') ? AbortSignal.timeout(statementTimeoutMs) : undefined;
      if (deadline) signal = AbortSignal.any([signal, deadline]);
      busy = true;
      const abort = () => {
        if (!finishingScript) cancellation ??= cancel().catch(() => undefined);
      };
      signal.addEventListener('abort', abort, { once: true });
      try {
        const result = await run(action, input, signal, readOnly, destination);
        if (!finishingScript) signal.throwIfAborted();
        return result;
      } catch (error) {
        if (action === 'script') throw error;
        if (deadline?.aborted) throw new Error('查询超时，代理连接已断开。请重新连接并核对写入结果后再重试。');
        signal.throwIfAborted();
        throw error;
      } finally {
        signal.removeEventListener('abort', abort);
        // Keep this session busy so a late cancellation cannot hit a later query.
        await cancellation;
        cancellation = undefined;
        finishingScript = false;
        busy = false;
      }
    },
    async close() {
      closed = true;
      try {
        await client.end();
      } finally {
        tunnel?.close();
      }
    },
  };
}
