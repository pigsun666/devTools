import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createServer as createTcpServer, type AddressInfo, type Socket } from 'node:net';
import test from 'node:test';
import { createRegistryDecoder, kafkaClientConfig, kafkaRequestBudgetMs, openKafka } from '../src/main/kafka';
import { blankConnection } from '../src/shared/contracts';

function stringField(tag: number, value: string | Buffer): Buffer {
  const bytes = Buffer.from(value);
  assert.ok(bytes.length < 128);
  return Buffer.concat([Buffer.from([(tag << 3) | 2, bytes.length]), bytes]);
}

function messageDescriptor(name: string, field: string): Buffer {
  const descriptor = Buffer.concat([
    stringField(1, field), Buffer.from([24, 1, 32, 1, 40, 9]), // Field 1, optional, string.
  ]);
  return Buffer.concat([stringField(1, name), stringField(2, descriptor)]);
}

test('authenticated Schema Registry resolves Avro references and decodes the second Protobuf message', async t => {
  const avroRef = { type: 'record', name: 'Address', fields: [{ name: 'city', type: 'string' }] };
  const avro = { type: 'record', name: 'Person', fields: [{ name: 'address', type: 'Address' }] };
  const proto = Buffer.concat([
    stringField(1, 'events.proto'),
    stringField(4, messageDescriptor('First', 'first')),
    stringField(4, messageDescriptor('Second', 'second')),
    stringField(12, 'proto3'),
  ]);
  const requests: string[] = [];
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://localhost');
    requests.push(url.pathname + url.search);
    if (request.headers.authorization !== 'Basic ' + Buffer.from('tester:secret').toString('base64')) {
      response.writeHead(401).end();
      return;
    }
    let body: unknown;
    if (url.pathname === '/schemas/ids/1') body = {
      schema: JSON.stringify(avro),
      references: [{ name: 'Address', subject: 'address', version: 1 }],
    };
    if (url.pathname === '/subjects/address/versions/1') body = {
      schema: JSON.stringify(avroRef), subject: 'address', id: 10, version: 1,
    };
    if (url.pathname === '/schemas/ids/2') body = {
      schemaType: 'PROTOBUF',
      schema: url.searchParams.get('format') === 'serialized' ? proto.toString('base64') : 'syntax = "proto3";',
    };
    response.writeHead(body ? 200 : 404, { 'Content-Type': 'application/json' }).end(JSON.stringify(body ?? {}));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const decoder = createRegistryDecoder({
    ...blankConnection('kafka'),
    registryUrl: 'http://127.0.0.1:' + (server.address() as AddressInfo).port,
    registryUsername: 'tester', registryPassword: 'secret',
  });
  assert.ok(decoder);
  t.after(() => decoder.close());

  const avroResult = await decoder.decode('events', Buffer.from([0, 0, 0, 0, 1, 4, 76, 65]), 'value');
  assert.equal(avroResult.format, 'avro');
  assert.deepEqual(JSON.parse(avroResult.text), { address: { city: 'LA' } });

  // Confluent frame: magic byte, big-endian schema id, zig-zag message path [1], field 1.
  const protobufResult = await decoder.decode('events', Buffer.from([0, 0, 0, 0, 2, 2, 2, 10, 2, 79, 75]), 'key');
  assert.equal(protobufResult.format, 'protobuf');
  assert.equal(JSON.parse(protobufResult.text).second, 'OK');
  assert.ok(requests.some(url => url.includes('/schemas/ids/2?subject=events-key&format=serialized')));
});

test('Kafka client timeouts and IPC request budgets honor default and custom settings', () => {
  const defaultProfile = blankConnection('kafka');
  const defaultConfig = kafkaClientConfig(defaultProfile);
  assert.equal(defaultConfig.connectionTimeout, 30_000);
  assert.equal(defaultConfig.authenticationTimeout, 30_000);
  assert.equal(defaultConfig.requestTimeout, 30_000);
  assert.equal(kafkaRequestBudgetMs(defaultProfile, 16_000), 45_000);
  assert.equal(kafkaRequestBudgetMs(defaultProfile, 20_000), 45_000);

  const missingTimeoutConfig = kafkaClientConfig({ ...defaultProfile, kafkaTimeout: undefined });
  assert.equal(missingTimeoutConfig.connectionTimeout, 30_000);
  assert.equal(missingTimeoutConfig.authenticationTimeout, 30_000);
  assert.equal(missingTimeoutConfig.requestTimeout, 30_000);

  const customProfile = { ...defaultProfile, kafkaTimeout: 60 };
  const customConfig = kafkaClientConfig(customProfile);
  assert.equal(customConfig.connectionTimeout, 60_000);
  assert.equal(customConfig.authenticationTimeout, 60_000);
  assert.equal(customConfig.requestTimeout, 60_000);
  assert.equal(kafkaRequestBudgetMs(customProfile, 16_000), 75_000);
  assert.equal(kafkaRequestBudgetMs(customProfile, 20_000), 75_000);
  assert.equal(kafkaRequestBudgetMs(customProfile, 120_000), 120_000);
  assert.equal(kafkaRequestBudgetMs({ ...defaultProfile, kafkaTimeout: 180 }, 120_000), 195_000);

  assert.equal(kafkaRequestBudgetMs(blankConnection('postgres'), 16_000), 16_000);
});

test('openKafka aborts promptly when AbortSignal fires against an unresponsive broker', async t => {
  const sockets = new Set<Socket>();
  const server = createTcpServer(socket => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>(resolve => server.close(() => resolve()));
  });

  const controller = new AbortController();
  const startedAt = Date.now();
  const timer = setTimeout(() => controller.abort(new Error('操作超时，请重试。')), 100);
  t.after(() => clearTimeout(timer));

  await assert.rejects(
    openKafka({
      ...blankConnection('kafka'),
      host: '127.0.0.1',
      port: (server.address() as AddressInfo).port,
      kafkaTimeout: 30,
    }, controller.signal),
    /操作超时，请重试。/,
  );
  assert.ok(Date.now() - startedAt < 1_000, 'Expected openKafka abort to settle promptly');
});

test('Kafka browse reads the selected partition without changing the business consumer offset', {
  skip: process.env.DEVTOOLS_INTEGRATION !== '1',
  timeout: 30_000,
}, async t => {
  const { Kafka, logLevel } = await import('kafkajs');
  const { randomUUID } = await import('node:crypto');
  const { openKafka } = await import('../src/main/kafka');
  const suffix = randomUUID();
  const topic = 'devtools-test-' + suffix;
  const groupId = 'devtools-test-business-' + suffix;
  const profile = {
    ...blankConnection('kafka'), host: '127.0.0.1', port: 19092, registryUrl: 'http://127.0.0.1:18081',
  };
  const kafka = new Kafka({ brokers: [profile.host + ':' + profile.port], logLevel: logLevel.NOTHING });
  const admin = kafka.admin();
  await admin.connect();
  t.after(async () => {
    await admin.deleteGroups([groupId]).catch(() => {});
    await admin.deleteTopics({ topics: [topic] }).catch(() => {});
    await admin.disconnect();
  });
  await admin.createTopics({ topics: [{ topic, numPartitions: 2, replicationFactor: 1 }] });
  const signal = new AbortController().signal;
  const service = await openKafka(profile, signal);
  t.after(() => service.close());
  for (const value of ['{"seq":0}', '{"seq":1}', '{"seq":2}']) {
    await service.run('send', { topic, partition: 1, value, headers: { test: 'yes' } }, signal, false);
  }
  await service.run('send', { topic, partition: 0, value: 'ignored' }, signal, false);
  await admin.setOffsets({ groupId, topic, partitions: [{ partition: 1, offset: '1' }] });
  await assert.rejects(service.run('send', { topic, partition: 1, value: 'blocked' }, signal, true), /只读/);

  const browse = await service.run('messages', {
    topic, partition: 1, start: 'offset', offset: '1', limit: 10,
  }, signal, true) as { partition: number; offset: string; value: { text: string } }[];
  assert.deepEqual(browse.map(row => [row.partition, row.offset, row.value.text]), [
    [1, '1', '{"seq":1}'], [1, '2', '{"seq":2}'],
  ]);

  const lag = await service.run('lag', { topic, group: groupId }, signal, true) as
    { partition: number; committed: string | null; latest: string; lag: string | null }[];
  assert.deepEqual(lag.find(row => row.partition === 1), {
    partition: 1, committed: '1', latest: '3', lag: '2',
  });

  const referenceSubject = topic + '-address';
  const registeredSubjects: string[] = [];
  t.after(async () => {
    for (const url of registeredSubjects.reverse()) {
      await fetch(url, { method: 'DELETE' }).catch(() => {});
    }
  });
  const registerSchema = async (subject: string, schema: Record<string, unknown>) => {
    const subjectUrl = profile.registryUrl + '/subjects/' + subject;
    const response = await fetch(subjectUrl + '/versions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/vnd.schemaregistry.v1+json' },
      body: JSON.stringify(schema),
    });
    assert.ok(response.ok, await response.clone().text());
    registeredSubjects.push(subjectUrl);
    return (await response.json() as { id: number }).id;
  };
  await registerSchema(referenceSubject, {
    schema: JSON.stringify({ type: 'record', name: 'Address', fields: [{ name: 'city', type: 'string' }] }),
  });
  const keyId = await registerSchema(topic + '-key', {
    schema: JSON.stringify({ type: 'record', name: 'Person', fields: [{ name: 'address', type: 'Address' }] }),
    references: [{ name: 'Address', subject: referenceSubject, version: 1 }],
  });
  const id = await registerSchema(topic + '-value', {
    schemaType: 'PROTOBUF',
    schema: 'syntax = "proto3"; message First { string first = 1; } message Second { string second = 1; }',
  });
  const key = Buffer.from([0, 0, 0, 0, 0, 4, 76, 65]);
  key.writeUInt32BE(keyId, 1);
  const frame = Buffer.from([0, 0, 0, 0, 0, 2, 2, 10, 2, 79, 75]);
  frame.writeUInt32BE(id, 1);
  const producer = kafka.producer();
  await producer.connect();
  try {
    await producer.send({ topic, messages: [{ partition: 1, key, value: frame }] });
  } finally {
    await producer.disconnect();
  }
  const decoded = await service.run('messages', {
    topic, partition: 1, start: 'latest', limit: 1,
  }, signal, true) as { key: { format: string; text: string }; value: { format: string; text: string; decodeError?: string } }[];
  assert.equal(decoded[0].key.format, 'avro');
  assert.deepEqual(JSON.parse(decoded[0].key.text), { address: { city: 'LA' } });
  assert.equal(decoded[0].value.format, 'protobuf', decoded[0].value.decodeError);
  assert.deepEqual(JSON.parse(decoded[0].value.text), { second: 'OK' });
});
