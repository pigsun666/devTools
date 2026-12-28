import { z } from 'zod';
import {
  blankConnection, DEFAULT_KAFKA_TIMEOUT_SECONDS, MAX_KAFKA_TIMEOUT_SECONDS, MIN_KAFKA_TIMEOUT_SECONDS,
  toolOrder, type Connection,
} from '../shared/contracts';

const text = z.string().max(10_000);
const pem = z.string().max(512_000);
const port = z.number().int().min(1).max(65_535);
const hostname = z.string().trim().min(1).max(253).regex(/^[a-zA-Z0-9_.:%-]+$/, '请输入有效的主机名或 IP');
export const id = z.uuid();
export const requestId = z.uuid();
export const payload = z.record(z.string(), z.unknown());
const registryUrl = z.string().max(2048).refine((value) => {
  if (!value) return true;
  try {
    const url = new URL(value);
    return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password && !url.hash && !url.search;
  } catch {
    return false;
  }
}, 'Schema Registry 地址须使用 HTTP(S)，认证信息请单独填写');

const connection = z.object({
  id: z.union([id, z.literal('')]),
  tool: z.enum(toolOrder),
  name: z.string().trim().max(160),
  group: z.string().trim().max(160),
  environment: z.enum(['development', 'test', 'production']),
  host: hostname, port,
  username: text, password: text, database: text,
  tls: z.boolean(), ca: pem, cert: pem, key: pem, keyPassphrase: text,
  servername: z.union([hostname, z.literal('')]),
  ssh: z.boolean(), sshHost: z.union([hostname, z.literal('')]), sshPort: port,
  sshUsername: text, sshPassword: text, sshPrivateKey: pem, sshKeyPassphrase: text, sshHostKey: text,
  redisCluster: z.boolean(),
  kafkaMechanism: z.enum(['', 'plain', 'scram-sha-256', 'scram-sha-512']),
  kafkaTimeout: z.number().int().min(MIN_KAFKA_TIMEOUT_SECONDS).max(MAX_KAFKA_TIMEOUT_SECONDS).optional(),
  registryUrl, registryUsername: text, registryPassword: text,
  lastUsed: z.number().int().nonnegative().optional(),
  visibleDatabases: z.array(z.string().min(1).max(255)).max(200).optional(),
  autoOpenDatabases: z.array(z.string().min(1).max(255)).max(20).optional(),
});

export function parseConnection(value: unknown): Connection {
  const { tool } = connection.pick({ tool: true }).parse(value);
  const parsed = connection.parse({ ...blankConnection(tool), ...(value as object) });
  if (parsed.ssh && (!parsed.sshHost || !parsed.sshUsername || !parsed.sshHostKey)) {
    throw new Error('请填写 SSH 主机、用户名和服务器主机指纹');
  }
  if (parsed.ssh && (tool === 'kafka' || (tool === 'redis' && parsed.redisCluster))) {
    throw new Error('该连接类型暂不支持 SSH 隧道');
  }
  if (Boolean(parsed.cert) !== Boolean(parsed.key)) {
    throw new Error('请同时提供客户端证书和私钥');
  }
  if (tool === 'redis' && !parsed.redisCluster && !/^\d{1,6}$/.test(parsed.database)) {
    throw new Error('Redis 数据库请输入非负整数');
  }
  return {
    ...parsed,
    kafkaTimeout: tool === 'kafka' ? (parsed.kafkaTimeout ?? DEFAULT_KAFKA_TIMEOUT_SECONDS) : undefined,
  };
}

export function publicError(error: unknown, connections: Connection[]): string {
  let message = error instanceof z.ZodError
    ? error.issues.map((issue) => `${issue.path.join('.') || '参数'}：${issue.message}`).join('；')
    : error instanceof Error ? error.message : '操作失败';
  const secrets = connections.flatMap((value) => [
    value.password, value.sshPassword, value.sshPrivateKey, value.sshKeyPassphrase,
    value.registryPassword, value.key, value.keyPassphrase,
  ]).filter(Boolean).sort((a, b) => b.length - a.length);
  for (const secret of secrets) {
    for (const form of new Set([secret, encodeURIComponent(Buffer.from(secret, 'utf8').toString('utf8')), JSON.stringify(secret).slice(1, -1)])) {
      message = message.replaceAll(form, '••••');
    }
  }
  return message
    .replace(/-----BEGIN [^-\r\n]*PRIVATE KEY-----[\s\S]*?-----END [^-\r\n]*PRIVATE KEY-----/g, '••••')
    .replace(/(\w+:\/\/)[^\s/]*@/g, '$1••••@')
    .slice(0, 1800);
}
