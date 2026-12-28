import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { openPostgres } from '../src/main/postgres';
import { blankConnection } from '../src/shared/contracts';
import { encodeCsv, parseCsv } from '../src/shared/csv';

const enabled = process.env.DEVTOOLS_INTEGRATION === '1';

test('CSV supports BOM, separators, escaped multiline fields, and physical line errors', () => {
  assert.deepEqual(parseCsv('\ufeffid;note\r\n1;"A\r\nB ""quoted"""\r\n2;\r\n', ';'), {
    headers: ['id', 'note'], rows: [{ line: 2, values: ['1', 'A\r\nB "quoted"'] }, { line: 4, values: ['2', ''] }],
  });
  assert.throws(() => parseCsv('id,note\n1'), /第 2 行/);
  assert.throws(() => parseCsv('id,note\n1,"opening'), /第 2 行/);
  assert.equal(encodeCsv(['a', 'b'], [[null, ''], ['=1+1', 'a"b']]), '"a","b"\r\n,""\r\n"\'=1+1","a""b"\r\n');
});

test('PostgreSQL lazy catalog, object dependencies, table design and atomic CSV import', { skip: !enabled }, async () => {
  const connection = {
    ...blankConnection('postgres'), host: '127.0.0.1', port: 15432, database: 'devtools',
    username: 'devtools', password: 'devtools',
  };
  const signal = new AbortController().signal;
  const service = await openPostgres(connection, signal);
  const schema = 'test_' + randomUUID().replaceAll('-', '');
  function run<T>(action: string, input: Record<string, unknown> = {}, readOnly = false) {
    return service.run(action, input, signal, readOnly) as Promise<T>;
  }
  const sql = (statement: string) => run<{ rows: unknown[][] }>('query', { sql: statement });
  try {
    await sql(`CREATE SCHEMA ${schema}`);
    const first = await run<{ schemas: { name: string }[] }>('schemas');
    assert(first.schemas.some(row => row.name === schema));
    const table = 'test"parent';
    const parent = `${schema}."test""parent"`;
    const create = {
      schema, table, mode: 'create', operations: [
        { kind: 'column', name: 'id', type: 'integer', notNull: true },
        { kind: 'column', name: 'payload', type: 'text', defaultValue: "a'\\b" },
        { kind: 'primary', name: 'pk_parent', columns: ['id'] },
        { kind: 'index', name: 'idx_parent', columns: ['payload'] },
      ],
    };
    const preview = await run<{ sql: string }>('design', create, true);
    assert.match(preview.sql, /CREATE TABLE.*"test""parent"/);
    assert.deepEqual((await run<{ objects: unknown[] }>('objects', { schema, kind: 'table' })).objects, []);
    await assert.rejects(run('design', { ...create, apply: true }, true), /只读/);
    await run('design', { ...create, apply: true });
    await sql(`COMMENT ON TABLE ${parent} IS 'Primary catalog fixture'`);
    await sql(`CREATE TABLE ${schema}.child (id integer REFERENCES ${parent})`);
    await sql(`CREATE VIEW ${schema}.child_view AS SELECT id FROM ${schema}.child`);
    const catalog = await run<{ objects: { name: string; owner: string; comment: string }[] }>('objects', {
      schema, kind: 'table', search: 'catalog fixture',
    });
    assert.deepEqual(catalog.objects.map(({ name, owner, comment }) => [name, owner, comment]), [
      [table, 'devtools', 'Primary catalog fixture'],
    ]);
    interface Details {
      columns: { name: string; defaultValue: string }[];
      indexes: { name: string }[];
      constraints: { name: string }[];
      dependencies: { direction: string; name: string }[];
    }
    const details = await run<Details>('details', { schema, name: table, kind: 'table' });
    assert.equal(details.columns[1].name, 'payload');
    assert.match(details.columns[1].defaultValue, /a''/);
    assert(details.indexes.some(row => row.name === 'idx_parent'));
    assert(details.constraints.some(row => row.name === 'pk_parent'));
    assert(details.dependencies.some(row => row.name === 'child' && row.direction === 'usedBy'));
    const child = await run<Details>('details', { schema, name: 'child', kind: 'table' });
    assert(child.dependencies.some(row => row.name === table && row.direction === 'uses'));
    assert(child.dependencies.some(row => row.name === 'child_view' && row.direction === 'usedBy'));

    const mapping = [{ source: 0, column: 'id' }, { source: 1, column: 'payload' }];
    const failed = await run<{ inserted: number; failed: { line: number } }>('importCsv', {
      schema, table, mapping, rows: [{ line: 2, values: ['1', ''] }, { line: 7, values: ['abc', 'bad'] }],
    });
    assert.equal(failed.inserted, 0);
    assert.equal(failed.failed.line, 7);
    assert.deepEqual((await sql(`SELECT count(*) FROM ${parent}`)).rows, [['0']]);
    await run('importCsv', {
      schema, table, mapping, rows: [{ line: 2, values: ['1', ''] }, { line: 3, values: ['2', null] }],
    });
    assert.deepEqual((await sql(`SELECT id,payload FROM ${parent} ORDER BY id`)).rows, [[1, ''], [2, null]]);

    await assert.rejects(run('design', {
      schema, table, mode: 'alter', apply: true, operations: [
        { kind: 'column', name: 'new_col', type: 'text' }, { kind: 'dropColumn', name: 'does_not_exist' },
      ],
    }), /does_not_exist/);
    assert(!(await run<Details>('details', { schema, name: table, kind: 'table' })).columns.some(row => row.name === 'new_col'));
    await run('design', { schema, table, mode: 'alter', apply: true, operations: [
      { kind: 'renameColumn', name: 'payload', to: 'note' }, { kind: 'dropIndex', name: 'idx_parent' },
    ] });
    assert((await run<Details>('details', { schema, name: table, kind: 'table' })).columns.some(row => row.name === 'note'));
  } finally {
    await sql(`DROP SCHEMA ${schema} CASCADE`).catch(() => undefined);
    await service.close();
  }
});

test('table menu writes target quoted table names and enforces read-only', { skip: process.env.DEVTOOLS_INTEGRATION !== '1' }, async () => {
  const { Client } = await import('pg');
  const { runTableCommand } = await import('../src/main/pg-table-command');
  const client = new Client({ host: '127.0.0.1', port: 15432, database: 'devtools', user: 'devtools', password: 'devtools' });
  await client.connect();
  await client.query('BEGIN');
  try {
    await client.query('CREATE TEMP TABLE "source table" (id int primary key); INSERT INTO "source table" VALUES (1)');
    const { rows } = await client.query('SELECT nspname FROM pg_namespace WHERE oid = pg_my_temp_schema()');
    const input = { schema: rows[0].nspname, table: 'source table' };
    await assert.rejects(runTableCommand(client, { ...input, operation: 'delete' }, true), /只读/);
    await runTableCommand(client, { ...input, operation: 'duplicate', name: 'menu copy' }, false);
    await runTableCommand(client, { ...input, operation: 'rename', name: 'source renamed' }, false);
    assert.equal((await client.query('SELECT count(*) FROM "source renamed"')).rows[0].count, '1');
    assert.equal((await client.query(`SELECT count(*) FROM "${input.schema}"."menu copy"`)).rows[0].count, '0');
    const renamed = { ...input, table: 'source renamed' };
    assert.equal((await runTableCommand(client, { ...renamed, operation: 'delete' }, false)).rowCount, 1);
    await client.query('INSERT INTO "source renamed" VALUES (2)');
    await runTableCommand(client, { ...renamed, operation: 'truncate' }, false);
    assert.equal((await client.query('SELECT count(*) FROM "source renamed"')).rows[0].count, '0');
    await runTableCommand(client, { ...renamed, operation: 'drop' }, false);
    assert.equal((await client.query('SELECT to_regclass($1) AS name', ['"source renamed"'])).rows[0].name, null);
  } finally {
    await client.query('ROLLBACK').finally(() => client.end());
  }
});
