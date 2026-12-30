// Private gateway for the ignored Redis transport test. It can only forward
// the fixture's two Redis listeners, never an arbitrary endpoint or shell.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createConnection } from 'node:net';
import ssh2 from 'ssh2';

const host = 'redis.internal.invalid';
const address = '127.0.0.1';
const ports = [Number(process.env.REDIS_TEST_PORT), Number(process.env.REDIS_TLS_TEST_PORT)];
assert(ports.every(port => Number.isInteger(port) && port > 0 && port <= 65535));
const { Server, utils } = ssh2;
const key = utils.generateKeyPairSync('ed25519');
const sshHostKey = 'SHA256:' + createHash('sha256').update(utils.parseKey(key.public).getPublicSSH()).digest('base64');
const forwarded = new Set();
const gateway = new Server({ hostKeys: [key.private] }, client => {
  client.on('error', () => {});
  client.on('authentication', context => {
    if (context.username === 'tester' && context.method === 'password' && context.password === 'redis-test') {
      context.accept();
    } else {
      context.reject(['password']);
    }
  });
  client.on('ready', () => client.on('tcpip', (accept, reject, info) => {
    if (info.destIP !== host || !ports.includes(info.destPort)) return reject();
    const upstream = createConnection(info.destPort, address);
    upstream.once('error', reject);
    upstream.once('connect', () => {
      upstream.off('error', reject);
      const channel = accept();
      forwarded.add(info.destPort);
      channel.on('error', () => upstream.destroy()).on('close', () => upstream.destroy());
      upstream.on('error', () => channel.destroy()).on('close', () => channel.destroy());
      channel.pipe(upstream).pipe(channel);
    });
  }));
});

await new Promise((resolve, reject) => {
  gateway.once('error', reject);
  gateway.listen(0, address, resolve);
});
process.stdout.write(JSON.stringify({
  host, ssh: true, sshHost: address, sshPort: gateway.address().port,
  sshHostKey, sshUsername: 'tester', sshPassword: 'redis-test',
}) + '\n');
process.stdin.resume();
process.stdin.once('end', async () => {
  const deadline = setTimeout(() => process.exit(1), 4000);
  await new Promise(resolve => gateway.close(resolve));
  clearTimeout(deadline);
  assert(ports.every(p => forwarded.has(p)), 'expected plain and TLS Redis requests over SSH');
});
