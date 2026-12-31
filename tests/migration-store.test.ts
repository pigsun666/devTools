import test from 'node:test';
import assert from 'node:assert/strict';
import { storagePlan, commitStorage } from '../src/renderer/migration-store';
import type { MigrationPreview } from '../src/renderer/tauri-bridge';

const theme = 'devtools.appearance.theme';
const layout = 'devtools.layout.v2';
const database = 'sales:1"]with]brackets';
const pair = JSON.stringify(['pg', database]);
const draft = 'devtools.queryDrafts.v3:' + pair + ':[null,null,null,null,null]';
const history = 'devtools.queryHistory.v3:' + pair;
const original = JSON.stringify({ activeId: '1', queries: [{ id: '1', name: 'a', sql: 'SELECT 42' }] });
const snapshot: MigrationPreview = {
  token: 'token', empty: true, profiles: [{ id: 'pg', tool: 'postgres' }, { id: 'cache', tool: 'redis' }],
  summary: { profiles: 2, queries: 0, skippedProfiles: 0, skippedQueries: 0, orphanedQueries: 0 },
  storage: {
    [theme]: 'light',
    [layout]: JSON.stringify({ tool: 'postgres', tabs: [
      { type: 'connection', connectionId: 'pg', database, command: 'truncate' },
      { type: 'connection', connectionId: 'cache', database: '9' },
      { type: 'connection', connectionId: 'missing' },
    ] }),
    [draft]: original, [history]: JSON.stringify({ history: [{ createdAt: 1, sql: 'SELECT 1' }] }),
    'devtools.queryDrafts.v2:pg:db': original,
    'devtools.queryDrafts.v2:cache:db': original,
    'devtools.queryDrafts.v2:missing:db': original,
    'devtools.queryDrafts.v3:bad': original,
    'devtools.queryHistory.v3:["pg","bad"]': '{"history":[{"sql":{}}]}',
    'devtools.updates.checkOnStart': 'true',
  },
};

function fixture() {
  const data = new Map([[theme, 'dark']]);
  return {
    data, getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => { data.set(key, value); },
    removeItem: (key: string) => { data.delete(key); },
  };
}

test('migration validates all storage keys and restores only passive tabs and eligible drafts', async () => {
  const store = fixture();
  const plan = storagePlan(snapshot, store);
  assert.equal(plan.skipped, 5);
  assert.equal(plan.sql.length, 3);
  assert.equal(store.data.size, 1);
  await commitStorage(store, [...plan.sql, ...plan.preferences], async () => {});
  assert.equal(store.getItem(theme), 'light');
  assert.equal(store.getItem(draft), original);
  assert.deepEqual(JSON.parse(store.getItem(layout)!).tabs, [
    { type: 'connection', connectionId: 'pg', database }, { type: 'connection', connectionId: 'cache' },
  ]);
  assert.equal(storagePlan(snapshot, store).sql.length, 0);
});

test('a failed native save or quota error rolls back every staged change', async () => {
  const store = fixture();
  const plan = storagePlan(snapshot, store);
  const entries = [...plan.preferences, ...plan.sql];
  const original = new Map(store.data);
  await assert.rejects(commitStorage(store, entries, async () => { throw new Error('locked'); }), /locked/);
  assert.deepEqual(store.data, original);
  let called = false;
  await assert.rejects(commitStorage({ ...store, setItem(key, value) {
    if (key === draft) throw new Error('quota');
    store.setItem(key, value);
  } }, entries, async () => { called = true; }), /不足/);
  assert.equal(called, false);
  assert.deepEqual(store.data, original);
  store.setItem(draft, 'user edit');
  await assert.rejects(commitStorage(store, entries, async () => { called = true; }), /已变化/);
  assert.equal(store.getItem(draft), 'user edit');
  assert.equal(store.getItem(theme), 'dark');
  assert.equal(called, false);
});
