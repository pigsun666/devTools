import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { openRedis } from '../src/main/redis';
import type { Service } from '../src/main/service';
import { blankConnection } from '../src/shared/contracts';

const enabled = process.env.DEVTOOLS_INTEGRATION === '1';
const freshSignal = () => new AbortController().signal;
const run = <T>(service: Service, action: string, input: Record<string, unknown>, readOnly = false) =>
  service.run(action, input, freshSignal(), readOnly) as Promise<T>;

test('Redis standalone edits all five types, retains TTL and rejects read-only writes', { skip: !enabled }, async () => {
  const service = await openRedis({ ...blankConnection('redis'), host: '127.0.0.1', port: 16379 }, freshSignal());
  const prefix = 'devtools_test_' + randomUUID();
  const cases = [
    { type: 'string', value: '{"hello":"世界"}', replacement: 'new string' },
    { type: 'list', value: ['one', 'two'], replacement: ['three'] },
    { type: 'hash', value: [['field', 'one']], replacement: [['field', 'three']] },
    { type: 'set', value: ['one'], replacement: ['three'] },
    { type: 'zset', value: [['one', '1.5']], replacement: [['three', '3']] },
  ];
  try {
    for (const { type, value, replacement } of cases) {
      const key = `${prefix}:${type}`;
      await run(service, 'save', { key, type, value, create: true });
      await assert.rejects(run(service, 'save', { key, type, value: replacement, create: true }), /键已存在/);
      const read = await run<{ type: string; value: unknown; editable: boolean }>(service, 'get', { key });
      assert.equal(read.type, type);
      assert.equal(read.editable, true);
      assert.deepEqual(read.value, value);
      await run(service, 'ttl', { key, ttl: 100 });
      await run(service, 'save', { key, type, value: replacement, create: false });
      const saved = await run<{ value: unknown; ttl: number }>(service, 'get', { key });
      assert.deepEqual(saved.value, replacement);
      assert(saved.ttl > 0 && saved.ttl <= 100);
      await run(service, 'ttl', { key, ttl: -1 });
      assert.equal((await run<{ ttl: number }>(service, 'get', { key })).ttl, -1);
    }
    const key = `${prefix}:string`;
    await assert.rejects(run(service, 'delete', { key }, true), /只读/);
    await assert.rejects(run(service, 'command', { args: ['SET', key, 'forbidden'] }, true), /只读/);
    assert.deepEqual(await run(service, 'command', { args: ['GET', key] }, true), { result: 'new string' });
    await assert.rejects(run(service, 'save', { key, type: 'list', value: ['wrong type'] }), /类型已变更/);
    assert.equal((await run<{ value: string }>(service, 'get', { key })).value, 'new string');
    await run(service, 'delete', { key });
    await assert.rejects(run(service, 'save', { key, type: 'string', value: 'resurrected', create: false }), /已删除或过期/);
  } finally {
    for (const { type } of cases) await run(service, 'delete', { key: `${prefix}:${type}` }).catch(() => undefined);
    await service.close();
  }
});

test('Redis Cluster scans all primaries, pages keys and replaces same-slot collections', { skip: !enabled }, async () => {
  const service = await openRedis({
    ...blankConnection('redis'), host: '127.0.0.1', port: 17000, redisCluster: true,
  }, freshSignal());
  const prefix = 'devtools_cluster_' + randomUUID();
  const keys = Array.from({ length: 105 }, (_unused, index) => `${prefix}:${index}`);
  keys.push(`${prefix}:{}literal`, `${prefix}:{tag}literal`, `${prefix}:unterminated{brace`);
  try {
    for (const key of keys) await run(service, 'save', { key, type: 'hash', value: [['field', 'value']] });
    const actual: string[] = [];
    let cursor: string | null = null;
    let calls = 0;
    do {
      const page: { keys: string[]; cursor: string | null } = await run(service, 'scan', {
        pattern: `${prefix}:*`, cursor,
      });
      assert(page.keys.length <= 100);
      actual.push(...page.keys);
      cursor = page.cursor;
      calls++;
      assert(calls < 100);
    } while (cursor !== null);
    assert.deepEqual(actual.sort(), [...keys].sort());
    const controller = new AbortController();
    const pending = service.run('scan', { pattern: '*' }, controller.signal, false);
    controller.abort();
    await assert.rejects(pending, { name: 'AbortError' });
  } finally {
    for (const key of keys) await run(service, 'delete', { key }).catch(() => undefined);
    await service.close();
  }
});
