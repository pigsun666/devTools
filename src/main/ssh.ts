import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer, type Socket } from 'node:net';
import { Client } from 'ssh2';
import type { Connection } from '../shared/contracts';

export interface Tunnel {
  host: string;
  port: number;
  close(): void;
}

export async function openTunnel(connection: Connection, signal: AbortSignal): Promise<Tunnel> {
  signal.throwIfAborted();
  const fingerprint = /^SHA256:([A-Za-z0-9+/]{43})=?$/.exec(connection.sshHostKey.trim());
  if (!fingerprint) throw new Error('请填写 SSH 服务器的 SHA256 主机指纹。');
  const expectedKey = Buffer.from(fingerprint[1], 'base64');
  const client = new Client();
  const sockets = new Set<Socket>();
  let closed = false;
  let wrongHostKey = false;
  const server = createServer(socket => {
    sockets.add(socket);
    socket.on('error', () => socket.destroy());
    socket.on('close', () => sockets.delete(socket));
    socket.setTimeout(8000, () => socket.destroy());
    client.forwardOut(
      '127.0.0.1', socket.remotePort ?? 0, connection.host, connection.port,
      (error, stream) => {
        if (error) return void socket.destroy();
        if (socket.destroyed) return void stream.destroy();
        socket.setTimeout(0);
        stream.on('error', () => socket.destroy());
        stream.on('close', () => socket.destroy());
        socket.on('close', () => stream.destroy());
        socket.pipe(stream).pipe(socket);
      },
    );
  });

  function close() {
    if (closed) return;
    closed = true;
    for (const socket of sockets) socket.destroy();
    if (server.listening) server.close();
    client.destroy();
  }

  client.on('error', close);
  client.on('close', close);
  server.on('error', close);
  signal.addEventListener('abort', close, { once: true });

  try {
    await new Promise<void>((resolve, reject) => {
      const cleanup = () => signal.removeEventListener('abort', abort);
      const fail = (error: Error) => {
        cleanup();
        reject(wrongHostKey ? new Error('SSH 主机指纹不匹配。') : error);
      };
      const abort = () => reject(signal.reason);
      signal.addEventListener('abort', abort, { once: true });
      client.once('error', fail);
      client.once('close', () => fail(new Error('SSH 连接已关闭。')));
      client.once('ready', () => {
        cleanup();
        resolve();
      });
      // Omit hostHash so ssh2 provides the full key blob, matching OpenSSH fingerprint calculation.
      // https://github.com/mscdex/ssh2#client-methods
      client.connect({
        host: connection.sshHost,
        port: connection.sshPort,
        username: connection.sshUsername,
        password: connection.sshPassword || undefined,
        privateKey: connection.sshPrivateKey || undefined,
        passphrase: connection.sshKeyPassphrase || undefined,
        readyTimeout: 8000,
        keepaliveInterval: 15000,
        keepaliveCountMax: 3,
        hostVerifier(key: Buffer) {
          wrongHostKey = !timingSafeEqual(createHash('sha256').update(key).digest(), expectedKey);
          return !wrongHostKey;
        },
      });
    });
    signal.throwIfAborted();
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        if (closed) {
          server.close();
          reject(new Error('SSH 连接已关闭。'));
        } else {
          resolve();
        }
      });
    });
    signal.throwIfAborted();
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('无法打开 SSH 本地转发。');
    return { host: '127.0.0.1', port: address.port, close };
  } catch (error) {
    close();
    signal.throwIfAborted();
    throw error;
  } finally {
    signal.removeEventListener('abort', close);
  }
}
