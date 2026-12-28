import { randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import { checkServerIdentity, type ConnectionOptions } from 'node:tls';
import Redis, { Cluster, type RedisOptions } from 'ioredis';
import { z } from 'zod';
import type { Connection } from '../shared/contracts';
import type { Service } from './service';
import { openTunnel, type Tunnel } from './ssh';

type RedisClient = Redis | Cluster;

const keyName = z.string().max(4096);
const member = z.string().max(65536);
const maxValueBytes = 1024 * 1024;
const maxCollectionItems = 200;
const maxSearchKeys = 100_000;
const pageSize = 100;
const valueType = z.enum(['string', 'hash', 'list', 'set', 'zset']);

const readCommands = new Set([
  'PING', 'INFO', 'DBSIZE', 'GET', 'MGET', 'GETRANGE', 'STRLEN', 'TYPE', 'TTL', 'PTTL', 'EXISTS',
  'SCAN', 'HGET', 'HMGET', 'HGETALL', 'HLEN', 'HEXISTS', 'HSCAN', 'LRANGE', 'LLEN', 'LINDEX',
  'SMEMBERS', 'SCARD', 'SISMEMBER', 'SSCAN', 'ZRANGE', 'ZCARD', 'ZSCORE', 'ZCOUNT', 'ZSCAN',
  'XRANGE', 'XREVRANGE', 'XLEN',
]);
const sessionCommands = new Set([
  'MONITOR', 'SUBSCRIBE', 'SSUBSCRIBE', 'PSUBSCRIBE', 'UNSUBSCRIBE', 'SUNSUBSCRIBE', 'PUNSUBSCRIBE',
  'MULTI', 'EXEC', 'DISCARD', 'WATCH', 'UNWATCH', 'SHUTDOWN', 'SYNC', 'PSYNC', 'HELLO', 'RESET',
  'BLPOP', 'BRPOP', 'BRPOPLPUSH', 'BLMOVE', 'BLMPOP', 'BZPOPMIN', 'BZPOPMAX', 'BZMPOP', 'WAIT', 'WAITAOF',
]);

// Stage collections before replacing the original so a failed Redis command
// cannot leave the original missing or partially rebuilt. Both keys hash to the same slot.
const saveValue = `
local existing = redis.call('TYPE', KEYS[1]).ok
local wanted = ARGV[1]
if ARGV[2] == '1' and existing ~= 'none' then
  return redis.error_reply('DEVTOOLS_KEY_EXISTS')
end
if ARGV[2] == '0' and existing == 'none' then
  return redis.error_reply('DEVTOOLS_KEY_MISSING')
end
if existing ~= 'none' and existing ~= wanted then
  return redis.error_reply('DEVTOOLS_TYPE_CHANGED')
end
if wanted == 'string' then
  if existing == 'string' and redis.call('STRLEN', KEYS[1]) > 65536 then
    return redis.error_reply('DEVTOOLS_VALUE_TOO_LARGE')
  end
  return redis.call('SET', KEYS[1], ARGV[3], 'KEEPTTL')
end
if redis.call('EXISTS', KEYS[2]) == 1 then
  return redis.error_reply('DEVTOOLS_STAGE_EXISTS')
end
local sizes = { hash = 'HLEN', list = 'LLEN', set = 'SCARD', zset = 'ZCARD' }
if existing ~= 'none' and redis.call(sizes[wanted], KEYS[1]) > 200 then
  return redis.error_reply('DEVTOOLS_VALUE_TOO_LARGE')
end
local commands = { hash = 'HSET', list = 'RPUSH', set = 'SADD', zset = 'ZADD' }
redis.call(commands[wanted], KEYS[2], unpack(ARGV, 3))
local ttl = redis.call('PTTL', KEYS[1])
if ttl >= 0 then redis.call('PEXPIRE', KEYS[2], math.max(ttl, 1)) end
local moved = redis.pcall('RENAME', KEYS[2], KEYS[1])
if type(moved) == 'table' and moved.err then
  redis.call('DEL', KEYS[2])
  return moved
end
return moved
`;

function slot(bytes: string) {
  let crc = 0;
  for (const byte of Buffer.from(bytes)) {
    crc ^= byte << 8;
    for (let bit = 0; bit < 8; bit++) {
      crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
    }
  }
  return crc & 0x3fff;
}

function temporaryKey(key: string, clustered: boolean) {
  if (!clustered) return `__devtools_stage:${randomUUID()}`;
  const opening = key.indexOf('{');
  const closing = opening < 0 ? -1 : key.indexOf('}', opening + 1);
  let tag = closing > opening + 1 ? key.slice(opening + 1, closing) : key;
  if (!tag || tag.includes('}')) {
    const expected = slot(key);
    // This case covers keys with unmatched/empty braces. Find a tag in their actual slot.
    for (let candidate = 0; ; candidate++) {
      tag = candidate.toString(36);
      if (slot(tag) === expected) break;
    }
  }
  return `__devtools_stage:{${tag}}:${randomUUID()}`;
}

function redisOptions(connection: Connection): RedisOptions {
  const verifyHost = connection.servername || (connection.redisCluster ? '' : connection.host);
  const tls: ConnectionOptions | undefined = connection.tls ? {
    rejectUnauthorized: true,
    ca: connection.ca || undefined,
    cert: connection.cert || undefined,
    key: connection.key || undefined,
    passphrase: connection.keyPassphrase || undefined,
    servername: verifyHost && !isIP(verifyHost) ? verifyHost : undefined,
    checkServerIdentity: verifyHost
      ? (_serverName, certificate) => checkServerIdentity(verifyHost, certificate)
      : undefined,
  } : undefined;
  return {
    username: connection.username || undefined,
    password: connection.password || undefined,
    tls,
    db: Number(connection.database || '0'),
    lazyConnect: true,
    connectTimeout: 8000,
    commandTimeout: 8000,
    maxRetriesPerRequest: 0,
    retryStrategy: () => null,
    enableOfflineQueue: false,
    connectionName: 'DevTools Workbench',
  };
}

function createClient(connection: Connection, tunnel?: Tunnel): RedisClient {
  const options = redisOptions(connection);
  const endpoint = { host: tunnel?.host ?? connection.host, port: tunnel?.port ?? connection.port };
  const client = connection.redisCluster
    ? new Cluster([endpoint], {
      redisOptions: options,
      lazyConnect: true,
      enableOfflineQueue: false,
      clusterRetryStrategy: () => null,
      slotsRefreshTimeout: 8000,
      maxRedirections: 4,
      dnsLookup: (address, callback) => callback(null, address),
    })
    : new Redis({ ...options, ...endpoint });
  // ioredis emits errors asynchronously when a connection is lost.
  client.on('error', () => undefined);
  return client;
}

function abortable<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
    operation.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

async function connect(client: RedisClient, signal: AbortSignal) {
  signal.throwIfAborted();
  try {
    await abortable(client.connect(), signal);
    await abortable(client.ping(), signal);
  } catch (error) {
    client.disconnect();
    throw error;
  }
}

function decode(bytes: Buffer) {
  const text = bytes.toString('utf8');
  const binary = !Buffer.from(text).equals(bytes);
  if (binary) return { text: `[Base64] ${bytes.subarray(0, 4096).toString('base64')}`, editable: false };
  return { text: text.slice(0, 65536), editable: bytes.length <= 65536 };
}

interface ScanState {
  token: string;
  pattern: string;
  nodes: Redis[];
  node: number;
  cursor: string;
  pending: string[];
  seen: Set<string>;
}

function findNodes(client: RedisClient): Redis[] {
  return client instanceof Cluster ? client.nodes('master') : [client];
}

function parseValue(type: z.infer<typeof valueType>, value: unknown) {
  if (type === 'string') return [member.parse(value)];
  if (type === 'hash') return z.array(z.tuple([member, member])).min(1).max(maxCollectionItems).parse(value).flat();
  if (type === 'zset') {
    const entries = z.array(z.tuple([member, z.union([z.number(), z.string().min(1).max(32)])]))
      .min(1).max(maxCollectionItems).parse(value);
    return entries.flatMap(([entry, score]) => {
      const text = String(score);
      if (!/^[+-]?(?:inf|(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?)$/i.test(text)
        || (!/^[+-]?inf$/i.test(text) && !Number.isFinite(Number(text)))) {
        throw new Error('有序集合的分数必须是有效数字。');
      }
      return [text, entry];
    });
  }
  return z.array(member).min(1).max(maxCollectionItems).parse(value);
}

async function readValue(client: RedisClient, key: string, signal: AbortSignal) {
  const [type, ttl] = await Promise.all([client.type(key), client.ttl(key)]);
  signal.throwIfAborted();
  if (type === 'none' || ttl === -2) return { key, type: 'none', ttl: -2, value: null, editable: false };
  if (type === 'string') {
    const [length, buffer] = await Promise.all([client.strlen(key), client.getrangeBuffer(key, 0, 65535)]);
    const value = decode(buffer);
    return { key, type, ttl, value: value.text, editable: value.editable && length <= 65536, truncated: length > 65536 };
  }
  const command = { hash: 'HSCAN', set: 'SSCAN', list: 'LRANGE', zset: 'ZRANGE' }[type];
  if (!command) return { key, type, ttl, value: null, editable: false };

  const paired = type === 'hash' || type === 'zset';
  const items: string[] = [];
  let bytes = 0;
  let editable = true;
  let truncated = false;
  const stride = paired ? 2 : 1;
  const add = (entries: Buffer[]) => {
    for (let index = 0; index < entries.length; index += stride) {
      const entry = entries.slice(index, index + stride);
      bytes += entry.reduce((length, part) => length + part.length, 0);
      if (bytes > maxValueBytes || items.length >= maxCollectionItems * stride) {
        truncated = true;
        return;
      }
      for (const part of entry) {
        const result = decode(part);
        items.push(result.text);
        editable &&= result.editable;
      }
    }
  };

  if (type === 'list' || type === 'zset') {
    const args = type === 'zset' ? [key, '0', String(maxCollectionItems), 'WITHSCORES'] : [key, '0', String(maxCollectionItems)];
    add(await client.callBuffer(command, ...args) as Buffer[]);
  } else {
    let cursor = '0';
    let batches = 0;
    const seen = new Set<string>();
    do {
      signal.throwIfAborted();
      const [next, entries] = await client.callBuffer(command, key, cursor, 'COUNT', '100') as [Buffer, Buffer[]];
      cursor = next.toString();
      for (let index = 0; index < entries.length && !truncated; index += stride) {
        const identity = entries[index].toString('base64');
        if (seen.has(identity)) continue;
        seen.add(identity);
        add(entries.slice(index, index + stride));
      }
      batches++;
    } while (!truncated && cursor !== '0' && batches < 24);
    truncated ||= cursor !== '0';
  }
  const value = paired ? items.filter((_item, index) => index % 2 === 0)
    .map((item, index) => [item, items[index * 2 + 1]]) : items;
  return { key, type, ttl, value, editable: editable && !truncated, truncated };
}

export async function openRedis(connection: Connection, signal: AbortSignal): Promise<Service> {
  if (!/^\d+$/.test(connection.database || '0') || !Number.isSafeInteger(Number(connection.database || '0'))) {
    throw new Error('Redis 数据库编号应为非负整数。');
  }
  if (connection.redisCluster && (connection.ssh || Number(connection.database) > 0)) {
    throw new Error('Redis Cluster 使用数据库 0，SSH 转发仅适用于单机连接。');
  }

  const tunnel = connection.ssh ? await openTunnel(connection, signal) : undefined;
  const client = createClient(connection, tunnel);
  try {
    await connect(client, signal);
  } catch (error) {
    tunnel?.close();
    throw error;
  }

  let search: ScanState | undefined;
  let closed = false;
  let scanning = false;
  const consoles = new Set<RedisClient>();

  async function scan(pattern: string, token: string, signal: AbortSignal) {
    if (scanning) throw new Error('已有键搜索正在执行。');
    scanning = true;
    try {
      const initial = token ? search : {
        token: randomUUID(), pattern, nodes: findNodes(client), node: 0, cursor: '0', pending: [], seen: new Set<string>(),
      };
      if (!initial || (token && (token !== initial.token || pattern !== initial.pattern))) {
        throw new Error('搜索游标已失效，请重新搜索。');
      }
      let { node, cursor } = initial;
      const pending = [...initial.pending];
      const discovered = new Set<string>();
      const keys: string[] = [];
      let truncated = false;

      function drain() {
        while (pending.length && keys.length < pageSize) keys.push(pending.shift()!);
      }

      drain();
      for (let batches = 0; batches < 8 && node < initial.nodes.length && keys.length < pageSize && !truncated; batches++) {
        const [next, entries] = await abortable(
          initial.nodes[node].scanBuffer(cursor, 'MATCH', pattern, 'COUNT', 200),
          signal,
        ) as [Buffer, Buffer[]];
        signal.throwIfAborted();
        for (const bytes of entries) {
          const value = decode(bytes);
          if (!value.editable || bytes.length > 4096 || initial.seen.has(value.text) || discovered.has(value.text)) continue;
          if (initial.seen.size + discovered.size >= maxSearchKeys) {
            truncated = true;
            break;
          }
          discovered.add(value.text);
          pending.push(value.text);
        }
        cursor = next.toString();
        if (cursor === '0') node++;
        drain();
      }
      signal.throwIfAborted();
      for (const key of discovered) initial.seen.add(key);
      search = truncated || (node >= initial.nodes.length && !pending.length)
        ? undefined
        : { ...initial, node, cursor, pending };
      return { keys, cursor: search?.token ?? null, truncated };
    } finally {
      scanning = false;
    }
  }

  return {
    async run(action, input, signal, readOnly) {
      if (closed) throw new Error('Redis 连接已断开。');
      signal.throwIfAborted();
      switch (action) {
        case 'scan': {
          const { pattern, cursor } = z.object({
            pattern: z.string().max(1024).default('*'), cursor: z.string().max(100).nullish(),
          }).parse(input);
          return scan(pattern || '*', cursor || '', signal);
        }
        case 'get': {
          const { key } = z.object({ key: keyName }).parse(input);
          return abortable(readValue(client, key, signal), signal);
        }
        case 'save': {
          if (readOnly) throw new Error('只读模式下无法保存键。');
          const { key, type, value, create } = z.object({
            key: keyName, type: valueType, value: z.unknown(), create: z.boolean().optional(),
          }).parse(input);
          const args = parseValue(type, value);
          if (args.reduce((bytes, value) => bytes + Buffer.byteLength(value), 0) > maxValueBytes
            || args.some(value => Buffer.byteLength(value) > 65536)) {
            throw new Error('值过大，无法在编辑器中保存。');
          }
          try {
            const keys = type === 'string' ? [key] : [key, temporaryKey(key, connection.redisCluster)];
            const mode = create === undefined ? '' : create ? '1' : '0';
            await client.eval(saveValue, keys.length, ...keys, type, mode, ...args);
          } catch (error) {
            const message = error instanceof Error ? error.message : '';
            if (message.includes('DEVTOOLS_KEY_EXISTS')) throw new Error('键已存在，请换一个名称。');
            if (message.includes('DEVTOOLS_KEY_MISSING')) throw new Error('键已删除或过期，请刷新后重试。');
            if (message.includes('DEVTOOLS_TYPE_CHANGED')) throw new Error('键类型已变更，请刷新后重试。');
            if (message.includes('DEVTOOLS_VALUE_TOO_LARGE')) throw new Error('值已超出编辑器大小限制。');
            throw error;
          }
          return { ok: true };
        }
        case 'ttl': {
          if (readOnly) throw new Error('只读模式下无法修改 TTL。');
          const { key, ttl } = z.object({ key: keyName, ttl: z.number().int().min(-1).max(2147483647) }).parse(input);
          if (ttl < 0) await client.persist(key);
          else await client.expire(key, ttl);
          return { ok: true };
        }
        case 'delete': {
          if (readOnly) throw new Error('只读模式下无法删除键。');
          const { key } = z.object({ key: keyName }).parse(input);
          await client.del(key);
          return { ok: true };
        }
        case 'command': {
          const { args } = z.object({
            args: z.array(z.string().max(65536)).min(1).max(100),
          }).parse(input);
          const command = args[0].toUpperCase();
          if (!/^[A-Z][A-Z0-9_.]*$/.test(command) || sessionCommands.has(command)
            || ((command === 'XREAD' || command === 'XREADGROUP') && args.some(arg => arg.toUpperCase() === 'BLOCK'))) {
            throw new Error('命令台支持一次执行一条会返回结果的命令。');
          }
          if (readOnly && !readCommands.has(command)) throw new Error('只读模式下无法执行该命令。');
          // A console command may change SELECT/CLIENT/AUTH settings. Keep that state
          // isolated from the workbench connection and discard it after the command.
          const console = createClient(connection, tunnel);
          consoles.add(console);
          try {
            await connect(console, signal);
            const result = await abortable(console.call(command, ...args.slice(1)), signal);
            if (Buffer.byteLength(JSON.stringify(result ?? null)) > maxValueBytes) {
              throw new Error('命令结果超过 1 MB，请缩小查询范围。');
            }
            return { result };
          } finally {
            consoles.delete(console);
            console.disconnect();
          }
        }
        default:
          throw new Error('未知 Redis 操作。');
      }
    },
    async close() {
      closed = true;
      search = undefined;
      for (const console of consoles) console.disconnect();
      client.disconnect();
      tunnel?.close();
    },
  };
}
