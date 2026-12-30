// KafkaJS interop fixture for the ignored Rust tests. It only touches random,
// per-test topics on an explicitly selected loopback Kafka broker.
import { Kafka, CompressionTypes, logLevel } from 'kafkajs';
import { once } from 'node:events';

const [action, topic] = process.argv.slice(2);
const port = Number(process.env.KAFKA_TEST_PORT);
if (!Number.isInteger(port) || port < 1 || port > 65535 ||
    !/^devtools-native-[0-9a-f]{32}$/.test(topic) || !['seed', 'active', 'cleanup'].includes(action)) {
  throw new Error('Expected seed, active or cleanup, an isolated test topic and KAFKA_TEST_PORT.');
}
const kafka = new Kafka({ clientId: 'native-interop', brokers: ['127.0.0.1:' + port], logLevel: logLevel.NOTHING });
const groupId = topic + '-business';
if (action === 'active') {
  const consumer = kafka.consumer({ groupId, allowAutoTopicCreation: false });
  await consumer.connect();
  try {
    await consumer.subscribe({ topic, fromBeginning: true });
    const joined = new Promise(resolve => consumer.on(consumer.events.GROUP_JOIN, resolve));
    await consumer.run({ autoCommit: false, eachMessage: async () => {} });
    await joined;
    process.stdout.write('ready\n');
    process.stdin.resume();
    await once(process.stdin, 'end');
  } finally {
    await consumer.disconnect();
  }
} else {
  const admin = kafka.admin();
  await admin.connect();
  try {
    if (action === 'seed') {
      const producer = kafka.producer({ allowAutoTopicCreation: false });
      await producer.connect();
      try {
        await producer.send({ topic, compression: CompressionTypes.GZIP, messages: [
          { partition: 0, key: Buffer.from([255, 0, 7]), value: 'compressed', headers: { flag: ['one', 'two'] } },
          { partition: 0, key: 'gone', value: null },
        ] });
      } finally {
        await producer.disconnect();
      }
      await admin.setOffsets({ groupId, topic, partitions: [{ partition: 1, offset: '1' }] });
    } else {
      if ((await admin.listGroups()).groups.some(g => g.groupId === groupId)) {
        await admin.deleteGroups([groupId]);
      }
      await admin.deleteTopics({ topics: [topic] });
    }
  } finally {
    await admin.disconnect();
  }
}
