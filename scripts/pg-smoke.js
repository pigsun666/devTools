// Compiled exclusively into --features bench-hooks. First exercise the actual
// form, connection tree and CodeMirror query through the shared benchmark.
(async function checkWorkspace(initial) {
  if (initial.stage !== 'ready') return initial;
  const db = 'workbench_bench';
  const api = window.desktop;
  const request = () => crypto.randomUUID();
  const check = (ok, detail) => { if (!ok) throw Error(detail); };
  let step = 'toolbar';
  async function button(label) {
    const end = performance.now() + 5000;
    do {
      const item = [...document.querySelectorAll('button')].find(node =>
        node.getAttribute('aria-label') === label && node.getClientRects().length && !node.disabled);
      if (item) return item;
      await new Promise(resolve => requestAnimationFrame(resolve));
    } while (performance.now() < end);
    throw Error(label);
  }
  try {
    await button('导入 PostgreSQL 连接配置');
    await button('导出 PostgreSQL 连接配置');
    (await button('开始事务')).click();
    (await button('回滚事务')).click();
    (await button('开始事务')).click();
    (await button('提交事务')).click();
    await button('开始事务');
    step = 'profile and saved query';
    const [sample] = await api.list();
    const profile = await api.get(sample.id);
    const saved = await api.saveQuery({ connectionId: sample.id, database: db, name: 'fixture', sql: 'SELECT 42' });
    check((await api.listQueries(sample.id, db))[0]?.id === saved.id, 'saved query missing');
    await api.deleteQuery(saved.id);
    const isolated = await api.save({ ...profile, id: '', environment: 'production', name: 'PG smoke' });
    const session = await api.open(isolated.id, request(), db);
    const run = (action, input) => api.run(session.id, action, input, request());
    const query = sql => run('query', { sql });
    step = 'production read-only';
    check(session.readOnly, 'writable on open');
    const create = 'CREATE TEMP TABLE smoke_entries(id int PRIMARY KEY, note text)';
    await query(create).then(() => { throw Error('write accepted'); }, e => check(e.message.includes('只读'), e.message));
    await api.setWritable(session.id, true);
    await query(create);
    step = 'table and CSV import';
    const schema = (await query('SELECT nspname FROM pg_namespace WHERE oid=pg_my_temp_schema()')).rows[0][0];
    check(schema.startsWith('pg_temp_'), 'expected a temporary schema');
    const table = { schema, table: 'smoke_entries' };
    const imported = await run('importCsv', { ...table, mapping: [{ source: 0, column: 'id' }, { source: 1, column: 'note' }],
      rows: [{ line: 2, values: ['1', '中文'] }, { line: 3, values: ['2', null] }] });
    check(imported.inserted === 2, 'bad row count');
    const page = await run('rows', { ...table, limit: 2, offset: 0 });
    check(page.rows[0][1] === '中文' && page.rows[1][1] === null, JSON.stringify(page.rows));
    step = 'transaction';
    await run('transaction', { operation: 'begin' });
    await run('update', { ...table, keys: { id: '1' }, changes: { note: 'changed' } });
    await run('transaction', { operation: 'rollback' });
    check((await query('SELECT note FROM smoke_entries WHERE id=1')).rows[0][0] === '中文', 'rollback failed');
    step = 'script';
    const result = await run('script', { sql: "BEGIN; INSERT INTO smoke_entries VALUES (3, 'a;b'); SELECT * FROM smoke_entries; COMMIT;" });
    check(result.outcome === 'committed' && result.results[0].rowCount === 3, 'script failed');
    step = 'cancel';
    const token = request();
    const long = api.run(session.id, 'script', { sql: 'DELETE FROM smoke_entries; SELECT pg_sleep(15)' }, token);
    setTimeout(() => void api.cancel(token), 250);
    await long.then(() => { throw Error('cancel ignored'); }, e => check(e.message.includes('已回滚'), e.message));
    check((await query('SELECT COUNT(*) FROM smoke_entries')).rows[0][0] === '3', 'cancel lost rows');
    await api.setWritable(session.id, false);
    await api.close(session.id);
    await api.remove(isolated.id);
    return { stage: 'ready', rows: initial.rows, transactionButtons: true, productionGuard: true,
      savedQuery: true, csvImport: imported.inserted, rollback: true, script: result.outcome, cancel: true };
  } catch (error) {
    return { stage: 'error', error: step + ' / ' + error.message };
  }
})
