import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, generateKeyPairSync, randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createConnection, createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createSecureContext, createServer as createTlsServer } from 'node:tls';
import pg from 'pg';
import { Server, utils } from 'ssh2';
import { openPostgres } from '../src/main/postgres';
import type { Service } from '../src/main/service';
import { blankConnection } from '../src/shared/contracts';

const enabled = process.env.DEVTOOLS_INTEGRATION === '1';
const config = {
  ...blankConnection('postgres'), host: '127.0.0.1', port: 15432, database: 'devtools',
  username: 'devtools', password: 'devtools',
};
const freshSignal = () => new AbortController().signal;
const run = <T>(service: Service, action: string, input: Record<string, unknown> = {}, readOnly = false) =>
  service.run(action, input, freshSignal(), readOnly) as Promise<T>;

test('PostgreSQL starts without SQL timeouts and preserves the original authentication error', async t => {
  const packets: string[][] = [];
  const proxy = createServer(socket => {
    let packet = Buffer.alloc(0);
    socket.on('data', chunk => {
      packet = Buffer.concat([packet, chunk]);
      if (packet.length < 4 || packet.length < packet.readUInt32BE()) return;
      socket.removeAllListeners('data');
      const params = packet.subarray(8).toString().split('\0');
      packets.push(params);
      const error = params.includes('statement_timeout')
        ? 'C08P01\0Munsupported startup parameter: statement_timeout'
        : 'C28P01\0Mtest authentication failure';
      const payload = Buffer.from(`SFATAL\0${error}\0\0`);
      const header = Buffer.alloc(5);
      header.write('E');
      header.writeUInt32BE(payload.length + 4, 1);
      socket.end(Buffer.concat([header, payload]));
    });
  });
  await new Promise<void>(resolve => proxy.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>(resolve => proxy.close(() => resolve())));
  const port = (proxy.address() as AddressInfo).port;
  await assert.rejects(openPostgres({ ...config, port, database: '' }, AbortSignal.timeout(3000)), { code: '28P01' });
  assert.equal(packets.length, 1);
  assert(packets[0].includes('DevTools Workbench'));
  assert(!packets[0].includes('statement_timeout'));
});

test('PostgreSQL keeps settings local when a proxy sends a virtual backend ID', { skip: !enabled }, async t => {
  const connect = pg.Client.prototype.connect;
  const connections = t.mock.method(pg.Client.prototype, 'connect', function (this: pg.Client) {
    this.connection.prependOnceListener('backendKeyData', message => { message.processID = -1; });
    return Reflect.apply(connect, this, []);
  });
  const service = await openPostgres(config, freshSignal(), 'pg_catalog');
  t.after(() => service.close());
  const sql = "SELECT current_schema(), current_setting('statement_timeout')";
  for (const readOnly of [true, false]) {
    const result = await run<{ rows: unknown[][] }>(service, 'query', { sql }, readOnly);
    assert.deepEqual(result.rows, [['pg_catalog', '30s']]);
  }
  await run(service, 'transaction', { operation: 'begin' });
  await assert.rejects(run(service, 'query', { sql: 'SELECT 1/0' }), { code: '22012' });
  await run(service, 'transaction', { operation: 'rollback' });
  const controller = new AbortController();
  const pending = service.run('query', { sql: 'SELECT pg_sleep(0.5)' }, controller.signal, true);
  setTimeout(() => controller.abort(), 50);
  await assert.rejects(pending, { name: 'AbortError' });
  await assert.rejects(run(service, 'databases'), /重新连接/);
  assert.equal(connections.mock.callCount(), 1, 'must not issue a separate cancel against a reused PID');
});

test('PostgreSQL metadata, composite keys, bounded results, read-only mode and cancellation', { skip: !enabled }, async t => {
  const startup = t.mock.method(pg.Connection.prototype as pg.Connection & {
    startup(params: Record<string, string>): void;
  }, 'startup');
  const service = await openPostgres(config, freshSignal());
  const schema = 'test_' + randomUUID().replaceAll('-', '');
  const table = 'quoted"items';
  const qualified = `"${schema}"."quoted""items"`;
  try {
    const timeout = await run<{ rows: string[][] }>(service, 'query', { sql: 'SHOW statement_timeout' });
    assert.deepEqual(timeout.rows, [['30s']]);
    await run(service, 'query', { sql: `CREATE SCHEMA "${schema}"` });
    await run(service, 'query', { sql: `CREATE TABLE ${qualified} (
      id BIGINT, "data-key" TEXT, value JSONB, PRIMARY KEY (id, "data-key") INCLUDE (value)
    )` });
    await run(service, 'query', { sql: `INSERT INTO ${qualified} VALUES
      (9223372036854775807, 'a', '{"test":1}'), (9223372036854775807, 'b', '{"test":2}')` });

    const tree = await run<{ objects: { schema: string; name: string }[] }>(service, 'objects');
    assert(tree.objects.some(object => object.schema === schema && object.name === table));
    const ddl = await run<{ sql: string }>(service, 'ddl', { schema, name: table, kind: 'table' });
    assert.match(ddl.sql, /PRIMARY KEY/);

    const page = await run<{ primaryKey: string[]; rows: string[][]; hasMore: boolean }>(service, 'rows', {
      schema, table, offset: 0, limit: 1,
    });
    assert.deepEqual(page.primaryKey, ['id', 'data-key']);
    assert.deepEqual(page.rows, [['9223372036854775807', 'a', '{"test": 1}']]);
    assert.equal(page.hasMore, true);
    await assert.rejects(run(service, 'update', { schema, table, keys: { id: 1 }, changes: { value: '{}' } }), /完整主键/);
    await run(service, 'update', {
      schema, table, keys: { id: '9223372036854775807', 'data-key': 'a' }, changes: { value: '{"changed":true}' },
    });
    assert.deepEqual(
      (await run<{ rows: string[][] }>(service, 'rows', { schema, table, limit: 1 })).rows,
      [['9223372036854775807', 'a', '{"changed": true}']],
    );

    await assert.rejects(run(service, 'query', { sql: `DELETE FROM ${qualified}` }, true), /只读/);
    await assert.rejects(run(service, 'query', {
      sql: `WITH removed AS (DELETE FROM ${qualified} RETURNING *) SELECT * FROM removed`,
    }, true), /read.only/i);
    await assert.rejects(run(service, 'query', { sql: 'SELECT 1; SELECT 2' }, true), /multiple commands/i);
    assert.deepEqual((await run<{ rows: unknown[][] }>(service, 'query', { sql: 'SELECT 1' }, true)).rows, [[1]]);

    const bounded = await run<{ rowCount: number; rows: unknown[][]; truncated: boolean }>(service, 'query', {
      sql: 'SELECT n FROM generate_series(1, 12000) AS n',
    });
    assert.equal(bounded.rows.length, 10000);
    assert.equal(bounded.rowCount, 12000);
    assert.equal(bounded.truncated, true);

    await run(service, 'transaction', { operation: 'begin' });
    const controller = new AbortController();
    const query = service.run('query', { sql: 'SELECT pg_sleep(10)' }, controller.signal, false);
    const timer = setTimeout(() => controller.abort(), 200);
    const before = Date.now();
    try {
      await assert.rejects(query, { name: 'AbortError' });
      assert(Date.now() - before < 5000);
    } finally {
      clearTimeout(timer);
    }
    await run(service, 'transaction', { operation: 'rollback' });
    assert.deepEqual((await run<{ rows: unknown[][] }>(service, 'query', { sql: 'SELECT 2' })).rows, [[2]]);
    await service.exportTable({ schema, table, columns: ['id'] }, freshSignal(), async () => {});
    assert.equal(startup.mock.callCount(), 3, 'main session, cancellation and export');
    for (const call of startup.mock.calls) assert(!('statement_timeout' in call.arguments[0]));
  } finally {
    await run(service, 'query', { sql: `DROP SCHEMA IF EXISTS "${schema}" CASCADE` }).catch(() => undefined);
    await service.close();
  }
});

test('PostgreSQL over SSH verifies the expected host key and forwards the configured endpoint', { skip: !enabled }, async () => {
  const { privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });
  const parsed = utils.parseKey(privateKey);
  assert(!Array.isArray(parsed) && !(parsed instanceof Error));
  const sshHostKey = 'SHA256:' + createHash('sha256').update(parsed.getPublicSSH()).digest('base64').replace(/=$/, '');
  const server = new Server({ hostKeys: [privateKey] }, client => {
    client.on('error', () => undefined);
    client.on('authentication', context => {
      if (context.method === 'password' && context.username === 'test' && context.password === 'test-password') {
        context.accept();
      } else {
        context.reject(['password']);
      }
    });
    client.on('ready', () => client.on('tcpip', (accept, reject, info) => {
      if (info.destIP !== config.host || info.destPort !== config.port) return reject();
      const target = createConnection(info.destPort, info.destIP);
      target.once('error', reject);
      target.once('connect', () => {
        target.removeListener('error', reject);
        const stream = accept();
        target.on('error', () => stream.destroy());
        stream.on('error', () => target.destroy());
        target.on('close', () => stream.destroy());
        stream.on('close', () => target.destroy());
        target.pipe(stream).pipe(target);
      });
    }));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert(address && typeof address !== 'string');
  const tunnel = {
    ...config, ssh: true, sshHost: '127.0.0.1', sshPort: address.port,
    sshUsername: 'test', sshPassword: 'test-password', sshHostKey,
  };
  try {
    await assert.rejects(openPostgres({ ...tunnel, sshHostKey: 'SHA256:' + 'A'.repeat(43) }, freshSignal()), /指纹不匹配/);
    const service = await openPostgres(tunnel, freshSignal());
    try {
      assert.deepEqual((await run<{ rows: unknown[][] }>(service, 'query', { sql: 'SELECT 3' })).rows, [[3]]);
    } finally {
      await service.close();
    }
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test('PostgreSQL upgrades SSLRequest and routes to the endpoint with an explicit TLS name', { skip: !enabled }, async t => {
  const directory = mkdtempSync(join(tmpdir(), 'devtools-pg-tls-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const certPath = join(directory, 'cert.pem');
  const keyPath = join(directory, 'key.pem');
  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
    '-subj', '/CN=db.example.test', '-addext', 'subjectAltName=DNS:db.example.test',
    '-keyout', keyPath, '-out', certPath,
  ], { stdio: 'ignore' });
  const cert = readFileSync(certPath);
  const key = readFileSync(keyPath);
  const context = createSecureContext({ cert, key });
  let requestedName = '';
  const tlsProxy = createTlsServer({ cert, key, SNICallback(servername, callback) {
    requestedName = servername;
    callback(null, context);
  } }, socket => {
    const database = createConnection(config.port, config.host);
    socket.on('error', () => database.destroy());
    database.on('error', () => socket.destroy());
    socket.on('close', () => database.destroy());
    database.on('close', () => socket.destroy());
    socket.pipe(database).pipe(socket);
  });
  const proxy = createServer(socket => {
    socket.once('data', request => {
      if (request.length !== 8 || request.readUInt32BE(0) !== 8 || request.readUInt32BE(4) !== 80877103) {
        socket.destroy();
        return;
      }
      socket.write('S');
      tlsProxy.emit('connection', socket);
    });
  });
  await new Promise<void>(resolve => proxy.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>(resolve => proxy.close(() => resolve())));
  const profile = { ...config, tls: true, ca: cert.toString(), port: (proxy.address() as AddressInfo).port };
  const service = await openPostgres({ ...profile, servername: 'db.example.test' }, freshSignal());
  try {
    assert.equal(requestedName, 'db.example.test');
    assert.deepEqual((await run<{ rows: unknown[][] }>(service, 'query', { sql: 'SELECT 4' })).rows, [[4]]);
  } finally {
    await service.close();
  }
  await assert.rejects(openPostgres({ ...profile, servername: 'wrong.example.test' }, freshSignal()), {
    code: 'ERR_TLS_CERT_ALTNAME_INVALID',
  });
});
