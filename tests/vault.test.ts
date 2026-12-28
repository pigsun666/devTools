import { strict as assert } from 'node:assert';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { blankConnection } from '../src/shared/contracts';
import { Vault, type VaultCodec } from '../src/main/vault';
import { parseConnection, publicError } from '../src/main/validation';

function testCodec(): VaultCodec {
  const key = randomBytes(32);
  return {
    available: async () => true,
    encrypt: async (text) => {
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', key, iv);
      const data = Buffer.concat([cipher.update(text), cipher.final()]);
      return Buffer.concat([iv, cipher.getAuthTag(), data]);
    },
    decrypt: async (data) => {
      const decipher = createDecipheriv('aes-256-gcm', key, data.subarray(0, 12));
      decipher.setAuthTag(data.subarray(12, 28));
      return Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]).toString();
    },
  };
}

const testConnection = {
  ...blankConnection('kafka'),
  name: 'sensitive-display-name',
  group: 'sensitive-group',
  host: 'internal.hostname.test',
  username: 'sensitive-user',
  password: 'sensitive/password',
  registryPassword: 'sensitive-registry-secret',
};

test('encrypts the complete record, supports parallel saves and reopens records', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'devtools-vault-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'connections.json');
  const codec = testCodec();
  const vault = new Vault(path, codec);
  const [record, second] = await Promise.all([
    vault.save(testConnection),
    vault.save({ ...testConnection, name: 'Second' }),
  ]);
  await vault.markUsed(record.id);
  const disk = await readFile(path, 'utf8');
  for (const value of [testConnection.name, testConnection.group, testConnection.host,
    testConnection.username, testConnection.password, testConnection.registryPassword]) {
    assert.ok(!disk.includes(value));
  }
  assert.deepEqual(Object.keys(JSON.parse(disk)).sort(), ['records', 'version']);
  assert.deepEqual(Object.keys(JSON.parse(disk).records[0]).sort(), ['ciphertext', 'id']);
  const reopened = new Vault(path, codec);
  assert.equal((await reopened.get(record.id)).registryPassword, testConnection.registryPassword);
  assert.deepEqual((await reopened.list()).map((item) => item.id), [record.id, second.id]);
  assert.ok(!('password' in (await reopened.list())[0]));
  await reopened.remove(second.id);
  assert.deepEqual((await reopened.list()).map((item) => item.id), [record.id]);
});

test('retired TLS profiles stay encrypted without hiding database connections using TLS', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'devtools-vault-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'connections.json');
  const codec = testCodec();
  const id = '59c3e28b-8541-427b-8c66-71bb3c55b00d';
  const retired = { ...testConnection, id, tool: 'tls', port: 443, tls: true };
  assert.throws(() => parseConnection(retired));
  const record = { id, ciphertext: (await codec.encrypt(JSON.stringify(retired))).toString('base64') };
  await writeFile(path, JSON.stringify({ version: 1, records: [record] }));

  const vault = new Vault(path, codec);
  assert.deepEqual(await vault.list(), []);
  await assert.rejects(vault.get(id), /已停用/);
  const saved = await vault.save({ ...blankConnection('postgres'), name: 'DB', tls: true, servername: 'db.test' });
  assert.deepEqual((await vault.list()).map(item => item.id), [saved.id]);
  assert.equal((await vault.get(saved.id)).tls, true);
  assert.equal((await vault.get(saved.id)).servername, 'db.test');
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')).records[0], record);
});

test('preserves ciphertext across unavailable encryption, failed saves and corrupted data', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'devtools-vault-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'connections.json');
  const codec = testCodec();
  const vault = new Vault(path, codec);
  const record = await vault.save(testConnection);
  const before = await readFile(path, 'utf8');

  await assert.rejects(new Vault(path, { ...codec, available: async () => false }).remove(record.id), /暂不可用/);
  await assert.rejects(new Vault(path, { ...codec, encrypt: async () => { throw new Error('write interrupted'); } })
    .save({ ...testConnection, id: record.id, name: 'Updated' }), /interrupted/);
  assert.equal(await readFile(path, 'utf8'), before);
  assert.deepEqual(await readdir(dir), ['connections.json']);

  const corrupted = JSON.parse(before);
  corrupted.records[0].ciphertext = Buffer.from('tampered data').toString('base64');
  await writeFile(path, JSON.stringify(corrupted));
  await assert.rejects(vault.get(record.id), /无法解密/);
  assert.equal(await readFile(path, 'utf8'), JSON.stringify(corrupted));
  await writeFile(path, '{"version":2,"records":[]}');
  await assert.rejects(vault.save(testConnection), /原文件已保留/);
  assert.equal(await readFile(path, 'utf8'), '{"version":2,"records":[]}');
});

test('validates IPC connection parameters and removes credentials from errors', () => {
  assert.throws(() => parseConnection({ ...testConnection, port: -1 }));
  assert.throws(() => parseConnection({ ...testConnection, registryUrl: 'http://user:pass@example.net' }));
  assert.throws(() => parseConnection({ ...blankConnection('redis'), ssh: true, redisCluster: true }));
  const message = publicError(new Error(
    'Failed sensitive/password, sensitive%2Fpassword, sensitive-registry-secret, https://a:private@host'
  ), [testConnection]);
  assert.equal(message, 'Failed ••••, ••••, ••••, https://••••@host');
});

test('saved PostgreSQL queries stay encrypted and scoped to the connection and database', async (t) => {
  const { QueryVault } = await import('../src/main/query-vault');
  const dir = await mkdtemp(join(tmpdir(), 'devtools-queries-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'queries.json');
  const codec = testCodec();
  const queries = new QueryVault(path, codec);
  const connectionId = 'f1b7cd32-a9a9-4c1a-9fe4-bd79d0b1b4e5';
  const data = { connectionId, database: 'client_workspace', name: 'Find orders', sql: 'SELECT * FROM client_orders' };
  const saved = await queries.save(data);
  const refreshed = new QueryVault(path, codec);
  assert.deepEqual(await refreshed.list(connectionId, data.database), [saved]);
  assert.deepEqual(await refreshed.list(connectionId, 'other'), []);
  const ciphertext = await readFile(path, 'utf8');
  assert.ok(!ciphertext.includes(data.sql) && !ciphertext.includes(data.database) && !ciphertext.includes(data.name));
  await assert.rejects(refreshed.save({ ...saved, database: 'other' }), /已不存在/);
  await refreshed.remove(saved.id);
  assert.deepEqual(await refreshed.list(connectionId, data.database), []);
});

test('batch-imported connection presets get fresh IDs and retain display preferences', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'devtools-profiles-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const vault = new Vault(join(dir, 'connections.json'), testCodec());
  const form = {
    ...blankConnection('postgres'), name: 'Integration', visibleDatabases: ['alpha', 'beta'], autoOpenDatabases: ['alpha'],
  };
  const original = await vault.save(form);
  const [loaded] = await vault.importConnections([{ ...form, id: original.id, lastUsed: 42 }]);
  assert.notEqual(loaded.id, original.id);
  assert.equal(loaded.lastUsed, undefined);
  assert.deepEqual((await vault.get(loaded.id)).autoOpenDatabases, ['alpha']);
  assert.deepEqual((await vault.get(loaded.id)).visibleDatabases, ['alpha', 'beta']);
});

test('validates kafkaTimeout bounds, supplies legacy default, and preserves custom timeout in vault', async (t) => {
  const { kafkaTimeout: _removed, ...legacyKafka } = blankConnection('kafka');
  assert.equal(parseConnection(legacyKafka).kafkaTimeout, 30);
  assert.equal(parseConnection({ ...blankConnection('kafka'), kafkaTimeout: undefined }).kafkaTimeout, 30);
  assert.equal(parseConnection({ ...blankConnection('kafka'), kafkaTimeout: 5 }).kafkaTimeout, 5);
  assert.equal(parseConnection({ ...blankConnection('kafka'), kafkaTimeout: 300 }).kafkaTimeout, 300);
  assert.throws(() => parseConnection({ ...blankConnection('kafka'), kafkaTimeout: 4 }));
  assert.throws(() => parseConnection({ ...blankConnection('kafka'), kafkaTimeout: 301 }));
  assert.throws(() => parseConnection({ ...blankConnection('kafka'), kafkaTimeout: 12.5 }));

  const dir = await mkdtemp(join(tmpdir(), 'devtools-kafka-timeout-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const vault = new Vault(join(dir, 'connections.json'), testCodec());
  const saved = await vault.save({ ...blankConnection('kafka'), name: 'Slow Kafka', kafkaTimeout: 90 });
  assert.equal((await vault.get(saved.id)).kafkaTimeout, 90);
});
