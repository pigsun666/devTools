import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runScript } from '../src/main/pg-script';

type Session = Parameters<typeof runScript>[1];
type Options = Parameters<typeof runScript>[0];

function fixture(sql: string, options: Partial<Options> = {}) {
  const controller = new AbortController();
  const events: string[] = [];
  const session: Session = {
    async begin(text) { events.push(text ?? 'implicit'); },
    async execute(text, exporting) {
      events.push((exporting ? 'export ' : '') + text);
      const command = text.split(' ')[0];
      const returns = command === 'SELECT';
      return {
        command, headers: returns ? ['value'] : [], rows: returns ? [[text]] : [], rowCount: Number(returns),
        truncated: false, transaction: !!options.transaction,
      };
    },
    async finish(text) {
      events.push(text);
      return text;
    },
    async rollback() { events.push('recover'); },
  };
  const run = () => runScript({
    sql, lineOffset: 0, readOnly: false, transaction: null, exportLast: false, ...options,
  }, session, controller.signal);
  return { session, events, run, controller };
}

test('explicit isolation, local settings, procedure body and 96 calls stay ordered until commit', async () => {
  const calls = Array.from({ length: 96 }, (_, index) => `CALL pg_temp.scan(${index + 1})`);
  const steps = [
    'BEGIN ISOLATION LEVEL REPEATABLE READ',
    "SET LOCAL statement_timeout = '15min'", 'SET LOCAL jit = off', "SET LOCAL lock_timeout = '5s'",
    "SET LOCAL timezone = 'UTC'", "SET LOCAL datestyle = 'ISO, YMD'", 'SET LOCAL search_path = pg_temp',
    'CREATE TEMP TABLE outbox (v int) ON COMMIT DROP', 'CREATE TEMP TABLE work (v int) ON COMMIT DROP',
    'CREATE PROCEDURE pg_temp.scan(n int) LANGUAGE plpgsql AS $body$ BEGIN NULL; END; $body$',
    ...calls, 'DROP PROCEDURE pg_temp.scan(int)', 'DO $check$ BEGIN NULL; END; $check$',
    'SELECT v FROM outbox', 'COMMIT',
  ];
  const { run, events, session } = fixture(steps.join(';\n') + ';');
  const record = session.execute;
  let inFlight = false;
  session.execute = async (...args) => {
    assert.equal(inFlight, false);
    inFlight = true;
    await Promise.resolve();
    inFlight = false;
    return record(...args);
  };
  const result = await run();
  assert.deepEqual(events, steps);
  assert.equal(result.statementCount, 110);
  assert.equal(result.outcome, 'committed');
  assert.equal(result.transaction, false);
  assert.deepEqual(result.results.map(r => r.rows), [[['SELECT v FROM outbox']]]);
});

test('unwrapped script is atomic and keeps results in order, exporting only the last query', async () => {
  const { run, events } = fixture('SELECT 1; SELECT 2;', { exportLast: true });
  const result = await run();
  assert.deepEqual(events, ['implicit', 'SELECT 1', 'export SELECT 2', 'COMMIT']);
  assert.deepEqual(result.results.map(r => r.rows[0][0]), ['SELECT 1', 'SELECT 2']);
  const undo = fixture('BEGIN; SELECT 1; ROLLBACK;');
  assert.equal((await undo.run()).outcome, 'rolledBack');
  assert.deepEqual(undo.events, ['BEGIN', 'SELECT 1', 'ROLLBACK']);
});

test('reject invalid boundaries or writes before touching the session', async () => {
  for (const example of [
    fixture('BEGIN; SELECT 1;'), fixture('SELECT 1; COMMIT;'), fixture('BEGIN; COMMIT; SELECT 1; COMMIT;'),
    fixture('BEGIN; SELECT 1; COMMIT AND CHAIN'), fixture('BEGIN; SELECT 1; ROLLBACK TO x'),
    fixture('BEGIN; SELECT 1; COMMIT;', { transaction: 'writable' }),
    fixture('SELECT 1; CREATE TEMP TABLE t(x int);', { readOnly: true }),
    fixture('SELECT 1; UPDATE t SET x=2;', { transaction: 'readOnly' }),
    fixture('SELECT 1; DROP TABLE t;', { exportLast: true }),
  ]) {
    await assert.rejects(example.run());
    assert.deepEqual(example.events, []);
  }
});

test('errors identify the original editor line, stop the batch and roll back exactly once', async () => {
  const { session, run, events } = fixture('BEGIN;\n-- test\nCALL fail(); SELECT 2; COMMIT;', { lineOffset: 4 });
  session.execute = async text => { events.push(text); throw new Error('fixture error'); };
  await assert.rejects(run(), /第 2 条（第 7 行）.*已回滚.*fixture error/);
  assert.deepEqual(events, ['BEGIN', '-- test\nCALL fail()', 'recover']);
});

test('cancellation stops before the next statement or the final commit', async () => {
  for (const sql of ['SELECT 1; SELECT 2', 'SELECT 1']) {
    const { run, session, events, controller } = fixture(sql);
    const record = session.execute;
    session.execute = async (...args) => { controller.abort(); return record(...args); };
    await assert.rejects(run(), /已取消/);
    assert.deepEqual(events, ['implicit', 'SELECT 1', 'recover']);
  }
});

test('a manual transaction is neither nested nor committed by the script', async () => {
  const { run, events } = fixture('SELECT 1; SELECT 2', { transaction: 'writable' });
  assert.equal((await run()).outcome, 'pending');
  assert.deepEqual(events, ['SELECT 1', 'SELECT 2']);
});

test('server rollback at commit never reports success or issues a second rollback', async () => {
  const { run, events, session } = fixture('SELECT 1; SELECT 2');
  session.finish = async text => { events.push(text); return 'ROLLBACK'; };
  await assert.rejects(run(), /已回滚.*ROLLBACK/);
  assert.deepEqual(events, ['implicit', 'SELECT 1', 'SELECT 2', 'COMMIT']);
});

test('late cancellation cannot undo a confirmed commit or mislabel the result', async () => {
  const { run, controller, session } = fixture('SELECT 1; SELECT 2');
  session.finish = async text => { controller.abort(); return text; };
  assert.equal((await run()).outcome, 'committed');
});
