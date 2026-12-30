import { isPgPrototype } from './tauri-bridge';
import { useState } from 'react';
import { FlaskConical, Save, Square } from 'lucide-react';
import {
  DEFAULT_KAFKA_TIMEOUT_SECONDS, MAX_KAFKA_TIMEOUT_SECONDS, MIN_KAFKA_TIMEOUT_SECONDS,
  type Connection, type ConnectionSummary,
} from '../shared/contracts';
import { bridge, Button, CheckBox, environments, errorMessage, Field, Notice, toolLabels, useRequest } from './ui';

export function ConnectionForm({ initial, beforeSave, onSaved, onCancel }: {
  initial: Connection;
  beforeSave: (id: string) => (() => void) | undefined;
  onSaved: (summary: ConnectionSummary) => void;
  onCancel: () => void;
}) {
  const [draft, setDraft] = useState(initial);
  const [tested, setTested] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState('');
  const request = useRequest();
  const editable = !request.pending && !saving;
  const { tool } = draft;

  function set<K extends keyof Connection>(key: K, value: Connection[K]) {
    setTested(false);
    setDraft((current) => ({ ...current, [key]: value }));
  }

  function input(
    field: 'name' | 'group' | 'host' | 'database' | 'username' | 'password' | 'servername' | 'keyPassphrase'
      | 'sshHost' | 'sshUsername' | 'sshHostKey' | 'sshPassword' | 'sshKeyPassphrase' | 'registryUrl' | 'registryUsername' | 'registryPassword',
    label: string,
    options: { required?: boolean; wide?: boolean; secret?: boolean; placeholder?: string; autoFocus?: boolean } = {},
  ) {
    return <Field label={label} wide={options.wide}>
      <input className="input" autoComplete="off" type={options.secret ? 'password' : 'text'}
        value={draft[field]} disabled={!editable} required={options.required} placeholder={options.placeholder} autoFocus={options.autoFocus}
        onChange={(event) => set(field, event.target.value)} spellCheck={false} />
    </Field>;
  }

  function pem(field: 'ca' | 'cert' | 'key' | 'sshPrivateKey', label: string) {
    return <Field label={label} wide><textarea rows={2} value={draft[field]} disabled={!editable}
      placeholder="粘贴 PEM 内容" spellCheck={false} onChange={(event) => set(field, event.target.value)} /></Field>;
  }

  function number(field: 'port' | 'sshPort', label: string) {
    return <Field label={label}><input className="input" type="number" min={1} max={65535} required disabled={!editable} value={draft[field] || ''}
      onChange={(event) => set(field, Number(event.target.value))} /></Field>;
  }

  return <>
    <header className="work-heading"><div><h1>{initial.id ? '编辑连接' : '新建连接'}</h1><p>{toolLabels[tool]}</p></div></header>
    <form className="form" onSubmit={(event) => {
      event.preventDefault();
      if (!editable) return;
      const release = draft.id ? beforeSave(draft.id) : undefined;
      if (draft.id && !release) return;
      setSaveError('');
      setSaving(true);
      void Promise.resolve().then(() => bridge().save({
        ...draft,
        visibleDatabases: draft.visibleDatabases && [...new Set(draft.visibleDatabases.map(name => name.trim()).filter(Boolean))],
        autoOpenDatabases: draft.autoOpenDatabases && [...new Set(draft.autoOpenDatabases.map(name => name.trim()).filter(Boolean))],
      })).then(onSaved)
        .catch((error) => setSaveError(errorMessage(error))).finally(() => { release?.(); setSaving(false); });
    }}>
      <h2 className="wide">连接信息</h2>
      {isPgPrototype && <p className="wide pg-muted">仅限本机 PostgreSQL 只读连接。退出后会清除连接、密码、SQL 草稿和查询历史。</p>}
      {input('name', '连接名称', { required: true, placeholder: '例如：本地开发', autoFocus: true })}
      {input('group', '分组')}
      <Field label="环境"><select disabled={!editable} value={draft.environment} onChange={(event) => set('environment', event.target.value as Connection['environment'])}>
        {Object.entries(environments).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
      </select></Field>
      {input('host', tool === 'kafka' ? 'Bootstrap 主机' : '主机', { required: true })}
      {number('port', '端口')}
      {tool === 'kafka' && <Field label="连接 / 认证超时（秒）">
        <input className="input" type="number" min={MIN_KAFKA_TIMEOUT_SECONDS} max={MAX_KAFKA_TIMEOUT_SECONDS} step={1}
          disabled={!editable} placeholder={String(DEFAULT_KAFKA_TIMEOUT_SECONDS)}
          value={draft.kafkaTimeout ?? ''}
          onChange={(event) => {
            const raw = event.target.value;
            set('kafkaTimeout', raw === '' ? undefined : Number(raw));
          }} />
      </Field>}
      {tool === 'redis' && <>
        <CheckBox disabled={!editable} checked={draft.redisCluster} onChange={(event) => {
          const value = event.target.checked;
          set('redisCluster', value);
          if (value) set('ssh', false);
        }}>Redis Cluster</CheckBox>
        {!draft.redisCluster && input('database', '逻辑数据库', { required: true })}
      </>}
      {tool === 'kafka' && <Field label="SASL 认证" wide>
        <select disabled={!editable} value={draft.kafkaMechanism} onChange={(event) => set('kafkaMechanism', event.target.value as Connection['kafkaMechanism'])}>
          <option value="">无</option><option value="plain">PLAIN</option><option value="scram-sha-256">SCRAM-SHA-256</option><option value="scram-sha-512">SCRAM-SHA-512</option>
        </select>
      </Field>}
      {(tool === 'postgres' || tool === 'redis' || (tool === 'kafka' && draft.kafkaMechanism)) && <>
        {input('username', '用户名', { required: tool === 'postgres' || tool === 'kafka' })}
        {input('password', '密码', { secret: true, required: tool === 'kafka' })}
      </>}
      {tool === 'postgres' && <details className="wide postgres-advanced" open={initial.database && initial.database !== 'postgres' ? true : undefined}>
        <summary>高级连接选项</summary>
        {input('database', '初始数据库（可选）', { placeholder: 'postgres' })}
        <p className="placeholder">连接后可从列表打开数据库。账号只能访问指定库时，在这里填写库名。</p>
      </details>}
      {tool === 'postgres' && <details className="wide postgres-advanced">
        <summary>数据库显示与自动打开</summary>
        <div className="pg-profile-options">
          <Field label="仅显示这些数据库">
            <textarea rows={3} value={draft.visibleDatabases?.join('\n') ?? ''}
              placeholder="每行一个库名，留空显示全部"
              onChange={event => set('visibleDatabases', event.target.value.split('\n'))} />
          </Field>
          <Field label="打开连接时自动打开">
            <textarea rows={3} value={draft.autoOpenDatabases?.join('\n') ?? ''}
              placeholder="每行一个库名"
              onChange={event => set('autoOpenDatabases', event.target.value.split('\n'))} />
          </Field>
        </div>
      </details>}
      <h2 className="wide">安全选项</h2>
      <CheckBox disabled={isPgPrototype || !editable} checked={draft.tls} onChange={(event) => set('tls', event.target.checked)}>启用 TLS</CheckBox>
      {(tool === 'postgres' || (tool === 'redis' && !draft.redisCluster)) &&
        <CheckBox disabled={isPgPrototype || !editable} checked={draft.ssh} onChange={(event) => set('ssh', event.target.checked)}>使用 SSH 隧道</CheckBox>}
      {draft.tls && <>
        {input('servername', 'SNI 主机名', { wide: true, placeholder: '默认使用连接主机' })}
        {pem('ca', '自定义 CA')}
        {pem('cert', '客户端证书（mTLS）')}
        {pem('key', '客户端私钥')}
        {input('keyPassphrase', 'TLS 私钥口令', { secret: true, wide: true })}
      </>}
      {draft.ssh && <>
        <h2 className="wide">SSH 隧道</h2>
        {input('sshHost', 'SSH 主机', { required: true })}
        {number('sshPort', 'SSH 端口')}
        {input('sshUsername', 'SSH 用户名', { required: true })}
        {input('sshHostKey', 'SSH 主机指纹', { required: true, placeholder: 'SHA256:…' })}
        {input('sshPassword', 'SSH 密码', { secret: true })}
        {input('sshKeyPassphrase', 'SSH 私钥口令', { secret: true })}
        {pem('sshPrivateKey', 'SSH 私钥')}
      </>}
      {tool === 'kafka' && <>
        <h2 className="wide">Schema Registry</h2>
        {input('registryUrl', 'URL', { wide: true, placeholder: 'https://registry.example.com' })}
        {input('registryUsername', 'Registry 用户名')}
        {input('registryPassword', 'Registry 密码', { secret: true })}
      </>}
      {(saveError || request.error) && <div className="wide"><Notice kind="error" inline>{saveError || request.error}</Notice></div>}
      {tested && !request.error && <div className="wide"><Notice kind="success" inline>连接测试成功。</Notice></div>}
      <div className="controls form-actions wide">
        <Button kind="primary" type="submit" disabled={!editable}><Save size={15} />{isPgPrototype ? '保存到本次会话' : saving ? '正在加密保存…' : '加密保存'}</Button>
        {request.pending
          ? <Button onClick={() => void request.cancel()}><Square size={14} />取消测试</Button>
          : <Button disabled={saving} onClick={(event) => {
            if (!event.currentTarget.form?.reportValidity()) return;
            setTested(false);
            setSaveError('');
            void request.execute((id) => bridge().test({ ...draft, visibleDatabases: undefined, autoOpenDatabases: undefined }, id), () => setTested(true));
          }}><FlaskConical size={15} />测试连接</Button>}
        <Button onClick={onCancel} disabled={saving}>关闭</Button>
      </div>
    </form>
  </>;
}
