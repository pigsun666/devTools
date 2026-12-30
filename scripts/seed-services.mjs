// Only run against an empty native-fixtures.py instance with its ownership marker.
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import Redis from 'ioredis';
import { Kafka, logLevel } from 'kafkajs';

const base = '.cache/native-fixtures';
const dir = readFileSync(join(base, 'current'), 'utf8');
if (!/^run-[a-z0-9_-]+$/.test(dir) || !existsSync(join(base, dir, 'ready'))) throw Error('Start native-fixtures.py first');
const redis = new Redis({ host: '127.0.0.1', port: 56379, retryStrategy: () => null });
const kafka = new Kafka({ brokers: ['127.0.0.1:59092'], logLevel: logLevel.NOTHING });
const admin = kafka.admin();
const producer = kafka.producer({ allowAutoTopicCreation: false });
const topic = 'devtools-benchmark-events';
const ids = Array.from({ length: 100 }, (_, i) => String(i).padStart(3, '0'));
try {
  await admin.connect();
  if (await redis.dbsize() || (await admin.listTopics()).includes(topic)) throw Error('Expected fresh benchmark fixtures');
  if (!await admin.createTopics({ topics: [{ topic, numPartitions: 1, replicationFactor: 1 }], waitForLeaders: true }))
    throw Error('Topic creation failed');
  await producer.connect();
  await producer.send({ topic, messages: ids.map(id => ({ partition: 0, key: 'bench-' + id, value: 'kafka-row-' + id })) });
  if (!await redis.msetnx(...ids.flatMap(id => ['bench-' + id, 'redis-row-' + id]))) throw Error('Expected fresh keys');
  const [part] = await admin.fetchTopicOffsets(topic);
  if (part.high !== '100' || await redis.dbsize() !== 100) throw Error('Fixture count mismatch');
  console.log('100 keys and 100 messages ready');
} finally {
  redis.disconnect();
  await producer.disconnect();
  await admin.disconnect();
}
