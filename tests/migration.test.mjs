import assert from 'node:assert/strict';
import { createDecipheriv, pbkdf2Sync } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import archive from '../scripts/migration/archive.cjs';

const { copySession, saveNew, seal, snapshot, validPassword } = archive;
const password = '四个汉字';
const record = { id: 'pg', tool: 'postgres', name: '开发', password: 'test-only-secret' };
const query = { id: 'favorite', connectionId: 'pg', sql: 'SELECT 1' };
const storage = {
  'devtools.layout.v2': '{}', 'devtools.appearance.theme': 'dark',
  'devtools.queryDrafts.v2:pg': '[]', 'devtools.queryDrafts.v3:pg': '[]', 'devtools.queryHistory.v3:pg': '[]',
};
const expected = { profiles: [record], queries: [query], storage };

async function temporary(t) {
  const dir = await mkdtemp(join(tmpdir(), 'dtwb-migration-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test('standalone helper keeps the Electron profile name and Windows publisher metadata', async () => {
  const manifest = async path => JSON.parse(await readFile(new URL(path, import.meta.url), 'utf8'));
  const workbench = await manifest('../package.json');
  const helper = await manifest('../scripts/migration/package.json');
  assert.equal(helper.productName, workbench.productName);
  assert.equal(helper.author, workbench.author);
  assert.ok(helper.author?.trim());
  assert.notEqual(helper.name, workbench.name);
});

function unseal(bytes, password) {
  assert.equal(bytes.subarray(0, 15).toString('ascii'), 'DTWB-MIGRATION\x01');
  const key = pbkdf2Sync(password, bytes.subarray(15, 31), 600_000, 32, 'sha256');
  const cipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(31, 43));
  cipher.setAAD(bytes.subarray(0, 43));
  cipher.setAuthTag(bytes.subarray(-16));
  return JSON.parse(Buffer.concat([cipher.update(bytes.subarray(43, -16)), cipher.final()]));
}

test('v1 archive encrypts the entire JSON, randomizes each export and authenticates header and content', async () => {
  const bytes = await seal(expected, password);
  const second = await seal(expected, password);
  assert.equal(bytes.length, 59 + Buffer.byteLength(JSON.stringify(expected)));
  assert.equal(bytes.includes(record.password), false);
  assert.equal(bytes.includes(query.sql), false);
  assert.notDeepEqual(bytes.subarray(15, 43), second.subarray(15, 43));
  assert.deepEqual(unseal(bytes, password), expected);
  assert.throws(() => unseal(bytes, password + ' '));
  for (const offset of [15, 31, 43, bytes.length - 1]) {
    const tampered = Buffer.from(bytes);
    tampered[offset] ^= 1;
    assert.throws(() => unseal(tampered, password));
  }
});

test('password byte boundaries match Rust, without trimming or replacing invalid Unicode', async () => {
  assert.equal(validPassword('a'.repeat(11)), false);
  assert.equal(validPassword(password), true);
  assert.equal(validPassword('🐱'.repeat(64)), true);
  assert.equal(validPassword('🐱'.repeat(64) + ' '), false);
  assert.equal(validPassword('a'.repeat(12) + '\ud800'), false);
  await assert.rejects(seal(expected, 'short'), /口令/);
});

test('save is exclusive, owner-only, and never truncates an existing file', async t => {
  const file = join(await temporary(t), 'archive.dtmigration');
  await saveNew(file, Buffer.from('first'));
  await assert.rejects(saveNew(file, Buffer.from('second')), { code: 'EEXIST' });
  assert.equal(await readFile(file, 'utf8'), 'first');
  if (process.platform !== 'win32') assert.equal((await stat(file)).mode & 0o777, 0o600);
});

// Tests use only synthetic data. The real Electron safeStorage integration
// (with two isolated Electron processes) is exercised by scripts/migration/smoke.mjs.
const ciphertext = data => Buffer.from(JSON.stringify(data)).toString('base64');
const fakeStorage = {
  isAsyncEncryptionAvailable: async () => true,
  decryptStringAsync: async input => ({ result: input.toString() }),
};
const connections = (dir, records) => writeFile(join(dir, 'connections.v1.json'), JSON.stringify({ version: 1, records }));
const saved = (dir, queries) => writeFile(join(dir, 'queries.v1.json'), JSON.stringify({ version: 1, ciphertext: ciphertext(queries) }));

test('legacy vaults and only recognized preferences survive export, preserving raw connection fields', async t => {
  const dir = await temporary(t);
  const records = [record, { id: 'tls', tool: 'tls' }].map(row => ({ id: row.id, ciphertext: ciphertext(row) }));
  await connections(dir, records);
  await saved(dir, [query]);
  const entries = { ...storage, 'devtools.unrelated': 'ignored', 'devtools.queryHistory.v3': 'ignored', 'devtools.queryDrafts.v3:x': 42 };
  assert.deepEqual(await snapshot(dir, fakeStorage, entries), expected);
  assert.deepEqual(JSON.parse(await readFile(join(dir, 'connections.v1.json'))), { version: 1, records });
});

test('preferences may be migrated without credentials, but an empty source cannot produce a misleading backup', async t => {
  const dir = await temporary(t);
  assert.deepEqual(await snapshot(dir, null, storage), { profiles: [], queries: [], storage });
  await assert.rejects(snapshot(dir, fakeStorage, {}), /没有找到/);
  const oversized = 'devtools.queryDrafts.v3:' + '键'.repeat(1400);
  await assert.rejects(snapshot(dir, fakeStorage, { [oversized]: '[]' }), /过大/);
});

test('damaged or inaccessible vaults abort the entire backup without leaking record content', async t => {
  const dir = await temporary(t);
  const valid = { id: record.id, ciphertext: ciphertext(record) };
  await connections(dir, [valid]);
  await assert.rejects(snapshot(dir, { isAsyncEncryptionAvailable: async () => false }, storage), /无法解密/);
  const denied = { ...fakeStorage, decryptStringAsync: async () => { throw new Error(record.password); } };
  await assert.rejects(snapshot(dir, denied, storage), error => !error.message.includes(record.password) && error.message.includes('无法解密'));
  for (const rows of [[valid, valid], [{ ...valid, id: 'wrong' }], [{ ...valid, ciphertext: 'invalid!' }]]) {
    await connections(dir, rows);
    await assert.rejects(snapshot(dir, fakeStorage, storage), /无法解密/);
  }
  await connections(dir, [valid]);
  await saved(dir, {});
  await assert.rejects(snapshot(dir, fakeStorage, storage), /无法解密/);
  await writeFile(join(dir, 'queries.v1.json'), '{"version":2}');
  await assert.rejects(snapshot(dir, fakeStorage, storage), /无法读取/);
});

test('Chromium receives only a private copy of required session files, never its original caches or locks', async t => {
  const source = await temporary(t);
  const target = await temporary(t);
  const store = join('Local Storage', 'leveldb');
  await mkdir(join(source, store), { recursive: true });
  await writeFile(join(source, 'Local State'), 'synthetic');
  await writeFile(join(source, 'Cookies'), 'ignore');
  const allowed = ['00001.log', '00002.ldb', '00003.sst', 'CURRENT', 'MANIFEST-00001'];
  for (const name of [...allowed, 'LOCK', 'LOG', 'backup.log']) await writeFile(join(source, store, name), name);
  copySession(source, target);
  assert.deepEqual((await readdir(target)).sort(), ['Local State', 'Local Storage']);
  assert.deepEqual((await readdir(join(target, store))).sort(), allowed);
  await writeFile(join(target, store, 'CURRENT'), 'changed copy');
  assert.equal(await readFile(join(source, store, 'CURRENT'), 'utf8'), 'CURRENT');
  if (process.platform !== 'win32') {
    await symlink(join(source, 'Cookies'), join(source, store, '123.log'));
    assert.throws(() => copySession(source, target), /无效/);
  }
});

test('temporary cleanup accepts only migration session directories directly under the system temp root', async t => {
  const { cleanup } = await import('../scripts/migration/cleanup.cjs');
  const original = await temporary(t);
  const nested = await mkdtemp(join(original, 'devtools-migration-session-'));
  cleanup(original);
  cleanup(nested);
  assert.ok((await stat(nested)).isDirectory());
  const session = await mkdtemp(join(tmpdir(), 'devtools-migration-session-'));
  t.after(() => rm(session, { recursive: true, force: true }));
  await writeFile(join(session, 'Local State'), 'synthetic');
  cleanup(session);
  await assert.rejects(stat(session), { code: 'ENOENT' });
});
