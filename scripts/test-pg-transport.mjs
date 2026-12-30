// Child of the ignored Rust transport test. All listeners and upstream sockets
// are loopback-only. Ephemeral credentials travel over the child's stdout pipe.
import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createConnection, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer as createTlsServer } from 'node:tls';
import ssh2 from 'ssh2';

const pgPort = Number(process.env.PG_TEST_PORT);
assert(Number.isInteger(pgPort) && pgPort > 0 && pgPort < 65536);
const loopback = '127.0.0.1';
const keyPassphrase = 'test-tls-passphrase';
const sshKeyPassphrase = 'test-ssh-passphrase';

function certificates() {
  const cwd = mkdtempSync(join(tmpdir(), 'workbench-transport-'));
  const openssl = (...args) => execFileSync('openssl', args, { cwd, stdio: ['ignore', 'ignore', 'inherit'] });
  const pem = file => readFileSync(join(cwd, file), 'utf8');
  try {
    openssl('req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-days', '1',
      '-subj', '/CN=Workbench Fixture CA', '-addext', 'basicConstraints=critical,CA:TRUE',
      '-keyout', 'ca.key', '-out', 'ca.pem');
    for (const role of ['server', 'client']) {
      const secret = role === 'client' ? ['-passout', 'pass:' + keyPassphrase] : ['-nodes'];
      openssl('req', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', ...secret, '-subj', '/CN=' + role,
        '-keyout', role + '.key', '-out', role + '.csr');
      const san = role === 'server' ? 'subjectAltName=DNS:db.example.test,IP:127.0.0.1\n' : '';
      writeFileSync(join(cwd, 'extensions'), 'extendedKeyUsage=' + role + 'Auth\n' + san);
      openssl('x509', '-req', '-in', role + '.csr', '-days', '1', '-CA', 'ca.pem', '-CAkey', 'ca.key',
        '-CAcreateserial', '-extfile', 'extensions', '-out', role + '.pem');
    }
    return {
      ca: pem('ca.pem'), cert: pem('client.pem'), key: pem('client.key'),
      serverCert: pem('server.pem'), serverKey: pem('server.key'),
    };
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

function forward(a, b) {
  a.on('error', () => b.destroy());
  b.on('error', () => a.destroy());
  a.on('close', () => b.destroy());
  b.on('close', () => a.destroy());
  a.pipe(b).pipe(a);
}

async function listen(server) {
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, loopback, resolve);
  });
  return server.address().port;
}

const { ca, cert, key, serverCert, serverKey } = certificates();
const names = [];
const proxy = createTlsServer({
  ca, cert: serverCert, key: serverKey, requestCert: true, rejectUnauthorized: true,
}, socket => {
  assert(socket.authorized);
  assert.equal(socket.getPeerCertificate().subject.CN, 'client');
  names.push(socket.servername);
  const pg = createConnection(pgPort, loopback);
  pg.on('error', () => socket.destroy());
  socket.on('error', () => pg.destroy());
  // A cancellation is a single short message. Keep it buffered until the
  // upstream TCP socket is ready, including when the sender already sent FIN.
  pg.once('connect', () => forward(socket, pg));
});
const upgrade = createServer(socket => {
  socket.on('error', () => socket.destroy());
  const readRequest = () => {
    const request = socket.read(8);
    if (request === null) return;
    socket.off('readable', readRequest);
    assert.equal(request.readUInt32BE(0), 8);
    assert.equal(request.readUInt32BE(4), 80877103);
    socket.write('S');
    proxy.emit('connection', socket);
  };
  socket.on('readable', readRequest);
});
const port = await listen(upgrade);

const { Server, utils } = ssh2;
const gateway = utils.generateKeyPairSync('rsa', { bits: 2048 });
const sshHostKey = 'SHA256:' + createHash('sha256').update(utils.parseKey(gateway.public).getPublicSSH()).digest('base64');
const identity = utils.generateKeyPairSync('ed25519', { cipher: 'aes256-ctr', passphrase: sshKeyPassphrase });
const allowed = utils.parseKey(identity.public);
const forwarded = [];
const ssh = new Server({ hostKeys: [gateway.private] }, client => {
  client.on('error', () => {});
  client.on('authentication', ctx => {
    if (ctx.username === 'tester') {
      if (ctx.method === 'password' && ctx.password === 'test-password') return ctx.accept();
      if (ctx.method === 'publickey' && ctx.key.data.equals(allowed.getPublicSSH())
        && (!ctx.signature || allowed.verify(ctx.blob, ctx.signature, ctx.hashAlgo) === true)) return ctx.accept();
    }
    ctx.reject(['publickey', 'password']);
  });
  client.on('ready', () => client.on('tcpip', (accept, reject, info) => {
    if (info.destIP !== 'postgres.internal.invalid' || ![pgPort, port].includes(info.destPort)) return reject();
    forwarded.push(info.destPort);
    const socket = createConnection(info.destPort, loopback);
    socket.once('error', reject);
    socket.once('connect', () => {
      socket.off('error', reject);
      forward(accept(), socket);
    });
  }));
});
const sshPort = await listen(ssh);

process.stdout.write(JSON.stringify({
  tool: 'postgres', username: 'workbench', database: 'workbench_bench',
  host: 'postgres.internal.invalid', port, tls: true, servername: 'db.example.test',
  ca, cert, key, keyPassphrase, ssh: true, sshHost: loopback, sshPort, sshHostKey,
  sshUsername: 'tester', sshPrivateKey: identity.private, sshKeyPassphrase,
}) + '\n');

// Drop all database clients before closing stdin so this also catches leaks.
process.stdin.resume();
process.stdin.once('end', async () => {
  const deadline = setTimeout(() => {
    console.error('A test SSH or TLS connection remained open');
    process.exit(1);
  }, 3000);
  await Promise.all([ssh, upgrade].map(server => new Promise(resolve => server.close(resolve))));
  clearTimeout(deadline);
  assert(forwarded.includes(pgPort), 'password-authenticated tunnel');
  assert(forwarded.filter(p => p === port).length >= 2, 'TLS session and cancellation both crossed SSH');
  assert(names.filter(name => name === 'db.example.test').length >= 2, 'SNI did not match the override');
  assert(names.some(name => !name), 'IP verification should omit SNI');
});
