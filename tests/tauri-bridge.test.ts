import assert from 'node:assert/strict';
import test from 'node:test';
import { blankConnection, type DesktopBridge } from '../src/shared/contracts';

test('the Tauri workbench sends the existing bridge contract to Tauri', async t => {
  const calls: Array<{ method: string; args: unknown[] }> = [];
  let unsubscribed = false;
  let notify: ((event: { payload: unknown }) => void) | undefined;
  const host = {
    __TAURI__: {
      core: { invoke: async (cmd: string, params: typeof calls[number]) => {
        assert.equal(cmd, 'desktop');
        calls.push(params);
        if (params.method === 'setWritable') throw '只读';
      } },
      event: { listen: async (name: string, listener: typeof notify) => {
        assert.equal(name, 'postgresSessionsChanged');
        notify = listener;
        return () => { unsubscribed = true; };
      } },
    },
    desktop: undefined as DesktopBridge | undefined,
  };
  Object.defineProperty(globalThis, 'window', { configurable: true, value: host });
  t.after(() => { Reflect.deleteProperty(globalThis, 'window'); });
  const { isTauriWorkbench } = await import('../src/renderer/tauri-bridge');
  assert.equal(isTauriWorkbench, true);
  const api = host.desktop!;
  const profile = blankConnection('postgres');
  await api.test(profile, 'check');
  assert.deepEqual(calls.pop(), { method: 'test', args: [profile, 'check'] });
  for (const [action, input] of [
    ['batchTtl', { keys: ['users:1', 'users:2'], ttl: -1, expectedDatabase: 1 }],
    ['member', { key: 'scores', type: 'zset', id: 'user', old: '1', op: 'edit', value: '2' }],
    ['messages', { topic: 'orders', partition: 'all', fromTimestamp: 0, search: 'test' }],
    ['resetOffsets', { topic: 'orders', group: 'example', start: 'offset', offset: '9007199254740993' }],
    ['alterTopicConfig', { topic: 'orders', configs: { 'retention.ms': null } }],
  ] as const) {
    await api.run('session', action, input, 'request');
    assert.deepEqual(calls.pop(), { method: 'run', args: ['session', action, input, 'request'] });
  }
  const script = { sql: "SELECT 'a;b';\n-- next\nSELECT 2;" };
  await api.run('s', 'script', script, 'r');
  const call = calls.pop()!;
  assert.deepEqual(call.args.slice(0, 2), ['s', 'script']);
  assert.equal(call.args[3], 'r');
  const input = call.args[2] as { statements: { text: string; line: number }[] };
  assert.deepEqual(input.statements.map(s => s.line), [1, 3]);
  assert.equal(input.statements[0].text, "SELECT 'a;b'");
  assert.equal('statements' in script, false);
  await assert.rejects(api.setWritable('s', true), /只读/);

  const snapshots: unknown[] = [];
  const unsubscribe = api.onPostgresSessionsChanged(sessions => snapshots.push(sessions));
  notify!({ payload: [{ connectionId: 'pg', database: 'example' }] });
  unsubscribe();
  notify!({ payload: [] });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(unsubscribed, true);
  assert.deepEqual(snapshots, [[{ connectionId: 'pg', database: 'example' }]]);
});
