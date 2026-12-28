import { randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import { isUtf8 } from 'node:buffer';
import { AvroDeserializer, JsonDeserializer, ProtobufDeserializer, SchemaRegistryClient, SerdeType, type SchemaInfo } from '@confluentinc/schemaregistry';
import { Kafka, logLevel, type KafkaConfig, type KafkaMessage } from 'kafkajs';
import { common, Namespace, parse, Root, Type } from 'protobufjs';
import { DEFAULT_KAFKA_TIMEOUT_SECONDS, type Connection } from '../shared/contracts';
import type { Service } from './service';

const maxBrowseBytes = 4 * 1024 * 1024;
const groupPrefix = 'devtools-browse-';
const decimal = /^\d{1,19}$/;

export function kafkaTimeoutMs(connection: Pick<Connection, 'kafkaTimeout'>): number {
  return (connection.kafkaTimeout ?? DEFAULT_KAFKA_TIMEOUT_SECONDS) * 1_000;
}

export function kafkaRequestBudgetMs(connection: Pick<Connection, 'tool' | 'kafkaTimeout'>, baseMs: number): number {
  return connection.tool === 'kafka' ? Math.max(baseMs, kafkaTimeoutMs(connection) + 15_000) : baseMs;
}

function int(value: unknown, name: string, min: number, max: number) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(name + ' 超出允许范围。');
  }
  return value;
}

function name(value: unknown, field: string) {
  if (typeof value !== 'string' || !value.trim() || value.length > 255) {
    throw new Error('请选择有效的 ' + field + '。');
  }
  return value;
}

function brokerAddress(connection: Connection) {
  const host = isIP(connection.host) === 6 ? '[' + connection.host + ']' : connection.host;
  return host + ':' + connection.port;
}

// A Confluent Protobuf frame adds zig-zag encoded message indexes after the schema id.
function protobufPath(bytes: Buffer) {
  let cursor = 5;
  const readIndex = () => {
    let value = 0;
    for (let shift = 0; shift <= 21 && cursor < bytes.length; shift += 7) {
      const byte = bytes[cursor++];
      value |= (byte & 127) << shift;
      if (byte < 128 && (value & 1) === 0) return value >>> 1;
      if (byte < 128) break;
    }
    throw new Error('无效的 Protobuf 消息索引。');
  };
  const length = readIndex();
  if (length > 32) throw new Error('Protobuf 消息索引过深。');
  const indexes = length === 0 ? [0] : Array.from({ length }, readIndex);
  return { indexes, cursor };
}

const protobufDeclarations = (scope: Namespace | Type) => scope.nestedArray.filter(value => value instanceof Type);
const protobufBuiltins = common as unknown as Record<string, { nested: Parameters<Root['addJSON']>[0] }>;

async function protobufSource(registry: SchemaRegistryClient, schema: SchemaInfo) {
  const root = new Root();
  const parsed = parse(schema.schema, root, { keepCase: true });
  const scope = parsed.package ? root.lookup(parsed.package, Namespace) : root;
  if (!(scope instanceof Namespace)) throw new Error('无效的 Protobuf 命名空间。');
  const declarations = protobufDeclarations(scope);
  const loaded = new Set<string>();
  async function addImports(info: SchemaInfo, imports: string[]) {
    for (const reference of info.references || []) {
      const id = reference.subject + ':' + reference.version;
      if (loaded.has(id)) continue;
      if (loaded.size >= 64) throw new Error('Protobuf Schema 引用过多。');
      loaded.add(id);
      const dependency = await registry.getSchemaMetadata(reference.subject, reference.version);
      const result = parse(dependency.schema, root, { keepCase: true });
      await addImports(dependency, result.imports || []);
    }
    for (const path of imports) {
      if (!path.startsWith('google/protobuf/') || !Object.hasOwn(protobufBuiltins, path) || loaded.has(path)) continue;
      loaded.add(path);
      root.addJSON(protobufBuiltins[path].nested);
    }
  }
  await addImports(schema, parsed.imports || []);
  root.resolveAll();
  return (bytes: Buffer) => {
    const { indexes, cursor } = protobufPath(bytes);
    let types = declarations;
    let target: Type | undefined;
    for (const index of indexes) {
      target = types[index];
      if (!target) throw new Error('Protobuf 消息索引超出范围。');
      types = protobufDeclarations(target);
    }
    if (!target) throw new Error('Protobuf 消息类型为空。');
    return target.toObject(target.decode(bytes.subarray(cursor)), { longs: String, enums: String, bytes: String, json: true });
  };
}

export function createRegistryDecoder(connection: Connection) {
  if (!connection.registryUrl) return;
  const url = new URL(connection.registryUrl);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error('Schema Registry URL 必须是无内嵌凭据的 HTTP(S) 地址。');
  }
  const config = {
    baseURLs: [url.toString().replace(/\/$/, '')],
    cacheCapacity: 128,
    maxRetries: 0,
    createAxiosDefaults: { timeout: 4_000, maxRedirects: 0, maxContentLength: 2 * 1024 * 1024 },
    basicAuthCredentials: connection.registryUsername ? {
      credentialsSource: 'USER_INFO' as const, userInfo: connection.registryUsername + ':' + connection.registryPassword,
    } : undefined,
  };
  const registry = new SchemaRegistryClient(config);
  // This client caches by subject/id, irrespective of format. Protobuf needs serialized descriptors.
  const protoRegistry = new SchemaRegistryClient(config);
  const createReaders = (type: SerdeType) => ({
    AVRO: new AvroDeserializer(registry, type, {}),
    JSON: new JsonDeserializer(registry, type, {}),
    PROTOBUF: new ProtobufDeserializer(protoRegistry, type, {}),
  });
  const sourceReaders = new Map<string, Promise<(bytes: Buffer) => Record<string, unknown>>>();
  const keyReaders = createReaders(SerdeType.KEY);
  const valueReaders = createReaders(SerdeType.VALUE);
  return {
    async decode(topic: string, bytes: Buffer, kind: 'key' | 'value') {
      const id = bytes.readUInt32BE(1);
      const info = await registry.getBySubjectAndId(topic + '-' + kind, id);
      const type = info.schemaType || 'AVRO';
      if (type !== 'AVRO' && type !== 'PROTOBUF' && type !== 'JSON') {
        throw new Error('此消息的 Schema 类型暂不支持。');
      }
      const readers = kind === 'key' ? keyReaders : valueReaders;
      let decoded: unknown;
      if (type === 'PROTOBUF') {
        const subject = topic + '-' + kind;
        const descriptor = await protoRegistry.getBySubjectAndId(subject, id, 'serialized');
        // Redpanda can return .proto source even when the serialized form is requested.
        if (/[{};]/.test(descriptor.schema)) {
          const cacheKey = subject + ':' + id;
          let source = sourceReaders.get(cacheKey);
          if (!source) {
            if (sourceReaders.size >= 128) {
              const oldest = sourceReaders.keys().next().value;
              if (oldest) sourceReaders.delete(oldest);
            }
            source = protobufSource(registry, descriptor);
            sourceReaders.set(cacheKey, source);
            void source.catch(() => sourceReaders.delete(cacheKey));
          }
          decoded = (await source)(bytes);
        } else {
          decoded = await readers.PROTOBUF.deserialize(topic, bytes);
        }
      } else {
        decoded = await readers[type].deserialize(topic, bytes);
      }
      return {
        format: type.toLowerCase(),
        text: JSON.stringify(decoded, (_key, value) => typeof value === 'bigint' ? value.toString() : value, 2) ?? '',
      };
    },
    async close() {
      await Promise.allSettled([registry.close(), protoRegistry.close()]);
    },
  };
}

type Registry = ReturnType<typeof createRegistryDecoder>;

function rawValue(bytes: Buffer) {
  const base64 = bytes.toString('base64');
  if (!isUtf8(bytes) || bytes.includes(0)) {
    return { base64, text: bytes.toString('hex'), format: 'hex' };
  }
  const text = bytes.toString('utf8');
  const looksJson = /^[\s]*[\[{]/.test(text);
  if (looksJson) {
    try {
      JSON.parse(text);
      return { base64, text, format: 'json' };
    } catch { /* Keep the original text. */ }
  }
  return { base64, text, format: 'text' };
}

async function messageValue(registry: Registry, topic: string, bytes: Buffer | null, kind: 'key' | 'value') {
  if (bytes === null) return null;
  const raw = rawValue(bytes);
  if (!registry || bytes.length < 5 || bytes[0] !== 0) return raw;
  try {
    return { ...raw, ...await registry.decode(topic, bytes, kind) };
  } catch (error) {
    const status = (error as { status?: number }).status;
    return { ...raw, decodeError: status
      ? 'Schema Registry 解码失败 (HTTP ' + status + ')。'
      : '无法解码消息。请检查 Registry 凭据、Schema 类型、引用和消息内容。' };
  }
}

function headersOf(message: KafkaMessage) {
  return Object.fromEntries(Object.entries(message.headers || {}).map(([key, value]) => {
    const describe = (item: Buffer | string | undefined) => item == null ? null : rawValue(Buffer.from(item));
    return [key, Array.isArray(value) ? value.map(describe) : describe(value)];
  }));
}

function messageSize(message: KafkaMessage) {
  const headers = Object.values(message.headers ?? {}).flat();
  return (message.key?.length || 0) + (message.value?.length || 0) +
    headers.reduce((size, header) => size + (header?.length || 0), 0);
}

function saslOptions(connection: Connection): KafkaConfig['sasl'] {
  const { kafkaMechanism, username, password } = connection;
  if (!kafkaMechanism) return undefined;
  if (!username) throw new Error('SASL 连接需要用户名。');
  switch (kafkaMechanism) {
    case 'plain': return { mechanism: kafkaMechanism, username, password };
    case 'scram-sha-256': return { mechanism: kafkaMechanism, username, password };
    case 'scram-sha-512': return { mechanism: kafkaMechanism, username, password };
  }
}

function abortable<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
    operation.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

async function closeKafkaClient(
  client: { disconnect(): Promise<void> },
  signal: AbortSignal,
  pending?: Promise<unknown>,
) {
  if (signal.aborted) {
    // KafkaJS disconnect() awaits pending in-flight requests, so fire-and-forget on abort.
    void client.disconnect().catch(() => {});
    void pending?.then(
      () => client.disconnect(),
      () => client.disconnect(),
    ).catch(() => {});
    return;
  }
  await client.disconnect().catch(() => {});
}

export function kafkaClientConfig(connection: Connection): KafkaConfig {
  const timeoutMs = kafkaTimeoutMs(connection);
  return {
    clientId: 'devtools',
    brokers: [brokerAddress(connection)],
    ssl: connection.tls ? {
      rejectUnauthorized: true,
      ca: connection.ca || undefined,
      cert: connection.cert || undefined,
      key: connection.key || undefined,
      passphrase: connection.keyPassphrase || undefined,
      ...(connection.servername ? { servername: connection.servername } : {}),
    } : undefined,
    sasl: saslOptions(connection),
    connectionTimeout: timeoutMs,
    authenticationTimeout: timeoutMs,
    requestTimeout: timeoutMs,
    retry: { retries: 0 },
    logLevel: logLevel.NOTHING,
  };
}

export async function openKafka(connection: Connection, signal: AbortSignal): Promise<Service> {
  const timeoutMs = kafkaTimeoutMs(connection);
  const kafka = new Kafka(kafkaClientConfig(connection));
  const admin = kafka.admin();
  const registry = createRegistryDecoder(connection);
  const connecting = admin.connect();
  try {
    signal.throwIfAborted();
    await abortable(connecting, signal);
    signal.throwIfAborted();
  } catch (error) {
    await Promise.allSettled([closeKafkaClient(admin, signal, connecting), registry?.close()]);
    throw error;
  }

  async function browse(input: Record<string, unknown>, signal: AbortSignal) {
    const topic = name(input.topic, 'Topic');
    const partition = int(input.partition, '分区', 0, 2 ** 31 - 1);
    const limit = int(input.limit ?? 50, '读取数量', 1, 200);
    const topicOffsets = await abortable(admin.fetchTopicOffsets(topic), signal);
    const offsets = topicOffsets.find(row => row.partition === partition);
    if (!offsets) throw new Error('Topic 不包含此分区。');
    const lowest = BigInt(offsets.low);
    const upper = BigInt(offsets.high);
    let from: bigint;
    switch (input.start) {
      case 'earliest':
        from = lowest;
        break;
      case 'latest':
        from = upper - BigInt(limit);
        break;
      case 'offset':
        if (typeof input.offset !== 'string' || !decimal.test(input.offset)) throw new Error('请输入非负整数 Offset。');
        from = BigInt(input.offset);
        break;
      case 'timestamp': {
        const timestamp = int(input.timestamp, '时间戳', 0, Number.MAX_SAFE_INTEGER);
        const positions = await abortable(admin.fetchTopicOffsetsByTimestamp(topic, timestamp), signal);
        const position = positions.find(row => row.partition === partition);
        const requested = position ? BigInt(position.offset) : -1n;
        from = requested < 0n ? upper : requested;
        break;
      }
      default:
        throw new Error('请选择起始读取位置。');
    }
    signal.throwIfAborted();
    from = from < lowest ? lowest : from;
    if (from >= upper) return [];

    const consumer = kafka.consumer({
      groupId: groupPrefix + randomUUID(),
      allowAutoTopicCreation: false,
      maxWaitTimeInMs: 500,
      maxBytesPerPartition: maxBrowseBytes,
      maxBytes: maxBrowseBytes,
    });
    const messages: KafkaMessage[] = [];
    let totalBytes = 0;
    let ready = false;
    let done = false;
    let complete!: () => void;
    let fail!: (error: unknown) => void;
    const result = new Promise<void>((resolve, reject) => {
      complete = () => { done = true; resolve(); };
      fail = (error) => { done = true; reject(error); };
    });
    // Cancellation can settle the result while initial broker requests are still in flight.
    void result.catch(() => {});
    const abort = () => fail(new Error('读取已取消。'));
    signal.addEventListener('abort', abort, { once: true });
    const removeListener = consumer.on(consumer.events.CRASH, ({ payload }) => fail(payload.error));
    let readTimer: ReturnType<typeof setTimeout> | undefined;
    const restartReadTimer = () => {
      clearTimeout(readTimer);
      readTimer = setTimeout(complete, 3_000);
    };
    let consumerConnect: Promise<void> | undefined;
    try {
      consumerConnect = consumer.connect();
      await abortable(consumerConnect, signal);
      signal.throwIfAborted();
      await abortable(consumer.subscribe({ topic, fromBeginning: true }), signal);
      signal.throwIfAborted();
      await abortable(consumer.run({
        autoCommit: false,
        eachBatchAutoResolve: false,
        eachBatch: async ({ batch, isStale, isRunning, resolveOffset }) => {
          if (!ready || done || isStale() || !isRunning() || batch.partition !== partition) return;
          for (const message of batch.messages) {
            const offset = BigInt(message.offset);
            if (offset >= upper || messages.length >= limit) {
              complete();
              break;
            }
            resolveOffset(message.offset); // In-memory cursor only, with automatic commits disabled.
            if (offset < from) continue;
            const bytes = messageSize(message);
            if (totalBytes + bytes > maxBrowseBytes) {
              if (!messages.length) fail(new Error('单条消息超过 4 MB，无法在工作区预览。'));
              else complete();
              break;
            }
            totalBytes += bytes;
            messages.push(message);
            if (offset >= upper - 1n || messages.length === limit) {
              complete();
              break;
            }
          }
          if (!done) restartReadTimer();
        },
      }), signal);
      signal.throwIfAborted();
      const others = topicOffsets.map(row => row.partition).filter(id => id !== partition);
      if (others.length) consumer.pause([{ topic, partitions: others }]);
      consumer.seek({ topic, partition, offset: from.toString() });
      ready = true;
      restartReadTimer();
      await result;
    } finally {
      clearTimeout(readTimer);
      signal.removeEventListener('abort', abort);
      removeListener();
      await closeKafkaClient(consumer, signal, consumerConnect);
    }

    const rows = [];
    // Bound parallel work while allowing one registry lookup to serve each batch of rows.
    for (let index = 0; index < messages.length; index += 8) {
      signal.throwIfAborted();
      rows.push(...await Promise.all(messages.slice(index, index + 8).map(async message => {
        const [key, value] = await Promise.all([
          messageValue(registry, topic, message.key, 'key'),
          messageValue(registry, topic, message.value, 'value'),
        ]);
        return { partition, offset: message.offset, timestamp: message.timestamp, key, value, headers: headersOf(message) };
      })));
    }
    return rows;
  }

  return {
    async run(action, input, requestSignal, readOnly) {
      requestSignal.throwIfAborted();
      if (action === 'topics') {
        const metadata = await abortable(admin.fetchTopicMetadata(), requestSignal);
        return metadata.topics.map(topic => ({
          name: topic.name,
          partitions: topic.partitions.map(partition => ({
            id: partition.partitionId, leader: partition.leader, replicas: partition.replicas, isr: partition.isr,
          })),
        }));
      }
      if (action === 'messages') return browse(input, requestSignal);
      if (action === 'groups') {
        const result = await abortable(admin.listGroups(), requestSignal);
        return result.groups.filter(group => !group.groupId.startsWith(groupPrefix))
          .map(group => ({ id: group.groupId, protocolType: group.protocolType }));
      }
      if (action === 'lag') {
        const groupId = name(input.group, 'Consumer Group');
        const topic = name(input.topic, 'Topic');
        const [positions, end] = await abortable(Promise.all([
          admin.fetchOffsets({ groupId, topics: [topic], resolveOffsets: false }),
          admin.fetchTopicOffsets(topic),
        ]), requestSignal);
        const committedByPartition = new Map(positions[0]?.partitions.map(entry => [entry.partition, entry.offset]));
        return end.map(row => {
          const committed = committedByPartition.get(row.partition);
          const available = committed != null && BigInt(committed) >= 0n ? BigInt(committed) : null;
          const lag = available === null ? null : BigInt(row.high) - available;
          return {
            partition: row.partition,
            committed: available?.toString() ?? null,
            latest: row.high,
            lag: lag === null ? null : (lag < 0n ? 0n : lag).toString(),
          };
        });
      }
      if (action === 'send') {
        if (readOnly) throw new Error('当前连接处于只读模式。');
        const topic = name(input.topic, 'Topic');
        const value = input.value;
        if (typeof value !== 'string' || Buffer.byteLength(value) > maxBrowseBytes ||
          (input.key !== undefined && (typeof input.key !== 'string' || Buffer.byteLength(input.key) > maxBrowseBytes))) {
          throw new Error('消息必须为文本，且键和值分别不得超过 4 MB。');
        }
        if (input.headers != null && (typeof input.headers !== 'object' || Array.isArray(input.headers))) {
          throw new Error('Headers 必须是文本键值对对象。');
        }
        const entries = input.headers == null ? [] : Object.entries(input.headers);
        if (entries.length > 64 || entries.some(([key, header]) => !key || key.length > 255 || typeof header !== 'string' || header.length > 16_384)) {
          throw new Error('Headers 必须是最多 64 个文本键值对。');
        }
        const headers = Object.fromEntries(entries) as Record<string, string>;
        const partition = input.partition === undefined ? undefined : int(input.partition, '分区', 0, 2 ** 31 - 1);
        const producer = kafka.producer({ allowAutoTopicCreation: false });
        let producerConnect: Promise<void> | undefined;
        try {
          producerConnect = producer.connect();
          await abortable(producerConnect, requestSignal);
          requestSignal.throwIfAborted();
          return await abortable(producer.send({
            topic, messages: [{ partition, key: input.key as string | undefined, value, headers }], timeout: timeoutMs,
          }), requestSignal);
        } finally {
          await closeKafkaClient(producer, requestSignal, producerConnect);
        }
      }
      throw new Error('未知 Kafka 操作。');
    },
    async close() {
      await Promise.allSettled([admin.disconnect(), registry?.close()]);
    },
  };
}
