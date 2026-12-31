'use strict';

const { createCipheriv, pbkdf2, randomBytes } = require('node:crypto');
const { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, statSync } = require('node:fs');
const { open, readFile, unlink } = require('node:fs/promises');
const { join } = require('node:path');
const { promisify } = require('node:util');

const derive = promisify(pbkdf2);
const maxSize = 64 * 1024 * 1024;
const magic = Buffer.from('DTWB-MIGRATION\x01', 'ascii');

function validPassword(password) {
  return typeof password === 'string' && password.isWellFormed() &&
    Buffer.byteLength(password) >= 12 && Buffer.byteLength(password) <= 256;
}

// Format shared with the Rust importer. Only the header and GCM tag are
// outside the encrypted snapshot. Neither the password nor the key is saved.
async function seal(snapshot, password) {
  if (!validPassword(password)) throw new Error('迁移口令长度须为 12 至 256 个 UTF-8 字节。');
  const salt = randomBytes(16);
  const nonce = randomBytes(12);
  const header = Buffer.concat([magic, salt, nonce]);
  const plain = Buffer.from(JSON.stringify(snapshot), 'utf8');
  let key;
  try {
    if (header.length + plain.length + 16 > maxSize) throw new Error('迁移文件不能超过 64 MiB。');
    key = await derive(password, salt, 600_000, 32, 'sha256');
    const cipher = createCipheriv('aes-256-gcm', key, nonce);
    cipher.setAAD(header);
    return Buffer.concat([header, cipher.update(plain), cipher.final(), cipher.getAuthTag()]);
  } finally {
    plain.fill(0);
    key?.fill(0);
  }
}

async function saveNew(path, data) {
  // Never overwrite an earlier archive or an Electron source file.
  const file = await open(path, 'wx', 0o600);
  try {
    await file.writeFile(data);
    await file.sync();
    await file.close();
  } catch (error) {
    await file.close().catch(() => {});
    await unlink(path).catch(() => {});
    throw error;
  }
}

function filteredStorage(entries) {
  const items = Object.entries(entries).filter(([key, value]) =>
    typeof value === 'string' && (
      key === 'devtools.layout.v2' || key === 'devtools.appearance.theme' ||
      key.startsWith('devtools.queryDrafts.v2:') || key.startsWith('devtools.queryDrafts.v3:') ||
      key.startsWith('devtools.queryHistory.v3:')
    ));
  let remaining = 16 * 1024 * 1024;
  for (const [key, value] of items) {
    remaining -= Buffer.byteLength(key) + Buffer.byteLength(value);
    if (Buffer.byteLength(key) > 4096 || remaining < 0) throw new Error('旧版界面数据过大，无法导入。');
  }
  return Object.fromEntries(items);
}

function regularFile(file, limit) {
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.size > limit) throw new Error('旧版文件无效或过大。');
  return stat.size;
}

// Only Chromium opens the copy. Opening the original LevelDB could lock it
// and rewrite its journal or compact files, even for localStorage reads.
function copySession(profile, temporary) {
  if (!existsSync(profile)) return;
  if (!lstatSync(profile).isDirectory()) throw new Error('旧版数据目录无效。');
  const copy = (name, limit) => {
    const from = join(profile, name);
    const to = join(temporary, name);
    const size = regularFile(from, limit);
    copyFileSync(from, to);
    chmodSync(to, 0o600);
    if (statSync(to).size !== size) throw new Error('旧版数据有变动。');
    return size;
  };
  // Electron on Windows needs its original Local State for safeStorage.
  if (existsSync(join(profile, 'Local State'))) copy('Local State', maxSize);
  const storage = join('Local Storage', 'leveldb');
  if (!existsSync(join(profile, storage))) return;
  for (const dir of ['Local Storage', storage]) {
    if (!lstatSync(join(profile, dir)).isDirectory()) throw new Error('旧版存储目录无效。');
  }
  mkdirSync(join(temporary, storage), { recursive: true, mode: 0o700 });
  const files = readdirSync(join(profile, storage))
    .filter(name => /^(?:CURRENT|MANIFEST-\d+|\d+\.(?:log|ldb|sst))$/.test(name));
  if (files.length && (!files.includes('CURRENT') || !files.some(name => name.startsWith('MANIFEST-')))) {
    throw new Error('旧版存储缺少必要文件。');
  }
  let remaining = 4 * maxSize;
  for (const name of files) {
    remaining -= copy(join(storage, name), remaining);
  }
}

async function readVault(profile, name) {
  const file = join(profile, name);
  try {
    regularFile(file, 2 * maxSize);
    const data = JSON.parse(await readFile(file, 'utf8'));
    if (data?.version !== 1) throw new Error('不支持的旧版格式。');
    return data;
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw new Error('无法读取旧版数据。请先用旧版确认数据完整。');
  }
}

async function snapshot(profile, safeStorage, entries) {
  const connections = await readVault(profile, 'connections.v1.json');
  const favorites = await readVault(profile, 'queries.v1.json');
  if (connections && !Array.isArray(connections.records)) throw new Error('连接记录格式无效。');
  const records = connections?.records ?? [];
  const profiles = [];
  let queries = [];
  if (records.length || favorites) {
    try {
      if (!await safeStorage.isAsyncEncryptionAvailable()) throw new Error();
      const decrypt = async ciphertext => {
        if (typeof ciphertext !== 'string' || !ciphertext) throw new Error();
        const bytes = Buffer.from(ciphertext, 'base64');
        if (bytes.toString('base64') !== ciphertext) throw new Error();
        return JSON.parse((await safeStorage.decryptStringAsync(bytes)).result);
      };
      const ids = new Set();
      for (const record of records) {
        const raw = await decrypt(record.ciphertext);
        if (typeof record.id !== 'string' || !record.id || raw.id !== record.id || ids.has(record.id)) throw new Error();
        ids.add(record.id);
        if (raw.tool === 'tls') continue; // Also retired by the old workbench.
        if (!['postgres', 'redis', 'kafka'].includes(raw.tool)) throw new Error();
        profiles.push(raw);
      }
      if (favorites) queries = await decrypt(favorites.ciphertext);
      if (!Array.isArray(queries) || queries.length > 500) throw new Error();
    } catch {
      // Never surface a parsing or safeStorage exception containing user data.
      throw new Error('无法解密旧版数据。请使用原系统账号并授权访问系统凭据，原文件已保留。');
    }
  }
  const storage = filteredStorage(entries);
  if (!profiles.length && !queries.length && !Object.keys(storage).length) {
    throw new Error('没有找到可迁移的旧版数据。请在安装过 Electron 版的系统账号下运行。');
  }
  return { profiles, queries, storage };
}

module.exports = { copySession, filteredStorage, saveNew, seal, snapshot, validPassword };
