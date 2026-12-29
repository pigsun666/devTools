import assert from 'node:assert/strict';
import { test } from 'node:test';
import { splitStatements, statementAt, statementCount, statementRange, statementWords } from '../src/shared/pg-sql';

test('splitStatements retains comments but uses the first non-comment line', () => {
  const sql = '\ufeff;-- ignored;\r\n; /* outer;\r\n /* inner; */ */\r\n  sElEcT 1; ;\r-- note\n  commit -- tail\n;/* empty */';
  assert.deepEqual(splitStatements(sql), [
    { text: '/* outer;\r\n /* inner; */ */\r\n  sElEcT 1', line: 4, keyword: 'SELECT' },
    { text: '-- note\n  commit -- tail', line: 6, keyword: 'COMMIT' },
  ]);
  assert.equal(statementCount(sql), 2);
  assert.deepEqual(splitStatements(' ; -- comment\n /* another; */ ; '), []);
});

test('semicolons in strings, quoted names and dollar bodies never split statements', () => {
  const body = "DO $block_2$\nBEGIN\n  PERFORM ';';\nEND;\n$block_2$";
  const query = "SELECT 'it''s;ok', E'a\\';b', \"a\"\";b\", $$-- ;$$, $标签$;$标签$";
  assert.deepEqual(splitStatements(body + ';\n' + query + '; SELECT item$tag$; VALUES (1)'), [
    { text: body, line: 1, keyword: 'DO' },
    { text: query, line: 6, keyword: 'SELECT' },
    { text: 'SELECT item$tag$', line: 6, keyword: 'SELECT' },
    { text: 'VALUES (1)', line: 6, keyword: 'VALUES' },
  ]);
});

test('statementWords separates tokens without dropping non-keyword syntax', () => {
  assert.deepEqual(statementWords(' /* a */ start/**/transaction -- b\nread only'), ['START', 'TRANSACTION', 'READ', 'ONLY']);
  assert.deepEqual(statementWords('be/**/gin'), ['BE', 'GIN']);
  assert.deepEqual(statementWords('rollback to savepoint "a;b"'), ['ROLLBACK', 'TO', 'SAVEPOINT', '"a;b"']);
  assert.deepEqual(statementWords("commit +1, 'work' $$abc$$;"), ['COMMIT', '+', '1', ',', "'work'", '$$abc$$', ';']);
  assert.deepEqual(statementWords('commit /* open'), ['COMMIT', '/* open']);
  assert.deepEqual(statementWords('commit$1'), ['COMMIT$1']);
  assert.deepEqual(splitStatements('"BEGIN"; (select 1); +;').map(s => s.keyword), ['', '', '']);
});

test('statementRange and statementAt preserve editor behavior at a terminator', () => {
  const sql = "SELECT ';';\nSELECT 2";
  const end = sql.indexOf('\n');
  assert.deepEqual(statementRange(sql, end - 1), { start: 0, end: end - 1 });
  assert.equal(statementAt(sql, end), "SELECT ';';");
  assert.equal(statementAt(sql, end + 1), 'SELECT 2');
  assert.equal(statementCount(sql), 2);
});
