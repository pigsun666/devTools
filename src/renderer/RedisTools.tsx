import { useEffect, useState } from 'react';
import { ArrowLeft, ArrowRight, Plus, RefreshCw, Trash2 } from 'lucide-react';
import { Button, Confirm, Field, Notice, Table, runAction, useRequest } from './ui';
import './RedisTools.css';

export interface RedisItem {
  key: string; type: string; ttl: number; value: unknown; editable: boolean; truncated?: boolean;
  membersEditable?: boolean; total?: number; cursor?: string | null; start?: string;
}
type Member = { id: string; old: string; value: string; op: 'edit' | 'remove' | 'add' };
export type Diagnostic = 'status' | 'slowlog' | 'memory';
type Status = Record<string, string>;
type Slow = { node: string; id: number; timestamp: number; micros: number; command: string; argc: number; client: string };
type Usage = { key: string; bytes: number };

export function RedisMembers({ item, disabled, pending, page, update }: {
  item: RedisItem; disabled: boolean; pending: boolean; page: (cursor: string) => void; update: (mutation: Member) => void;
}) {
  const [editing, setEditing] = useState<Member>();
  const [deleting, setDeleting] = useState<Member>();
  const [index, setIndex] = useState<number>();
  const [history, setHistory] = useState<string[]>([]);
  const pair = item.type === 'hash' || item.type === 'zset';
  const label = item.type === 'hash' ? '字段' : item.type === 'list' ? '下标' : '成员';
  const valueLabel = item.type === 'zset' ? '分数' : item.type === 'set' ? '成员' : '值';
  const rows = (item.value as (string | string[])[]).map((v, i) =>
    Array.isArray(v) ? v : [item.type === 'list' ? String(Number(item.start) + i) : v, v]);
  const start = item.start || '0';
  const selected = index === undefined ? undefined : rows[index];
  useEffect(() => { setIndex(undefined); setEditing(undefined); if (start === '0') setHistory([]); }, [item]);
  const locked = disabled || pending || !item.membersEditable;
  function edit(i: number) {
    if (pending) return;
    setIndex(i);
    const [id, old] = rows[i];
    setEditing({ id, old, value: old, op: 'edit' });
  }
  return <div className="redis-members">
    <div className="controls">
      <strong>成员</strong><span className="meta">本页 {rows.length} / 共 {item.total} 个</span>
      <Button disabled={locked} onClick={() => { setIndex(undefined); setEditing({ id: '', old: '', value: '', op: 'add' }); }}>
        <Plus size={13} />{item.type === 'list' ? '追加成员' : '添加成员'}</Button>
      <Button kind="danger" disabled={locked || !selected} onClick={() => {
        if (selected) setDeleting({ id: selected[0], old: selected[1], value: '', op: 'remove' });
      }}><Trash2 size={13} />删除成员</Button>
      {history.length > 0 && <Button disabled={pending} onClick={() => {
        page(history[history.length - 1]); setHistory(history.slice(0, -1));
      }}><ArrowLeft size={13} />上一页</Button>}
      {item.cursor && <Button disabled={pending} onClick={() => { setHistory([...history, start]); page(item.cursor!); }}>
        下一页<ArrowRight size={13} /></Button>}
    </div>
    {!item.membersEditable && <Notice kind="warning" inline>本页含二进制或超长成员，只能预览。</Notice>}
    {editing && <form className="redis-edit" onSubmit={event => { event.preventDefault(); if (!locked) update(editing); }}>
      {pair && <Field label={label}><input className="input" value={editing.id} readOnly={editing.op !== 'add' || locked}
        onChange={e => setEditing({ ...editing, id: e.target.value })} /></Field>}
      <Field label={valueLabel}><textarea rows={2} spellCheck={false} className="input" readOnly={locked}
        value={editing.value} onChange={e => setEditing({ ...editing, value: e.target.value })} /></Field>
      <div className="controls"><Button type="submit" kind="primary" disabled={locked}>保存成员</Button>
        <Button disabled={pending} onClick={() => { setEditing(undefined); setIndex(undefined); }}>取消</Button></div>
    </form>}
    <div className="redis-grid scroll">
      <Table headers={item.type === 'set' ? ['成员'] : [label, valueLabel]}
        rows={item.type === 'set' ? rows.map(([v]) => [v]) : rows} selected={index} onSelect={edit} />
    </div>
    {deleting && <Confirm title="删除集合成员" text={'从「' + item.key + '」删除此成员？' + (item.total === 1 ? ' 删除最后一个成员也会删除此键。' : '')}
      code={deleting.id.slice(0, 200)} confirmLabel="删除成员" onConfirm={() => { setDeleting(undefined); if (!locked) update(deleting); }}
      onCancel={() => setDeleting(undefined)} />}
  </div>;
}

function bytes(n: number) {
  if (n < 1024) return n + ' B';
  if (n < 1048576) return (n / 1024).toFixed(1) + ' KiB';
  return (n / 1048576).toFixed(2) + ' MiB';
}

const metrics: [string, string, boolean?][] = [
  ['redis_version', 'Redis 版本'], ['role', '节点角色'], ['uptime_in_seconds', '运行秒数'], ['connected_clients', '连接数'],
  ['blocked_clients', '阻塞连接'], ['instantaneous_ops_per_sec', '每秒操作'], ['used_memory', '已用内存', true],
  ['used_memory_peak', '峰值内存', true], ['used_memory_rss', '驻留内存', true], ['maxmemory', '内存上限', true],
  ['mem_fragmentation_ratio', '碎片率'], ['keyspace_hits', '命中'], ['keyspace_misses', '未命中'],
  ['evicted_keys', '已淘汰键'], ['expired_keys', '已过期键'], ['total_commands_processed', '累计执行命令'],
];

export function RedisDiagnostics({ sessionId, mode, keys, open }: {
  sessionId: string; mode: Diagnostic; keys: string[]; open: (key: string) => void;
}) {
  const request = useRequest();
  const [status, setStatus] = useState<Status[]>([]);
  const [slow, setSlow] = useState<Slow[]>([]);
  const [usage, setUsage] = useState<Usage[]>([]);
  const [when, setWhen] = useState('');
  const sample = keys.slice(0, 500);
  function load() {
    if (mode === 'memory' && !sample.length) return;
    void request.execute(id => runAction<unknown[]>(sessionId, mode, mode === 'memory' ? { keys: sample } : {}, id), data => {
      if (mode === 'status') setStatus(data as Status[]);
      if (mode === 'slowlog') setSlow(data as Slow[]);
      if (mode === 'memory') setUsage(data as Usage[]);
      setWhen(new Date().toLocaleTimeString());
    });
  }
  useEffect(load, [sessionId, mode]);
  const sum = usage.reduce((acc, row) => acc + row.bytes, 0);
  return <>
    <div className="toolbar">
      <Button onClick={load} disabled={request.pending || (mode === 'memory' && !sample.length)}><RefreshCw size={14} />刷新</Button>
      {request.pending && <Button onClick={() => void request.cancel()}>取消</Button>}
      <span className="meta">{request.pending ? '正在读取…' : when && '更新于 ' + when}</span>
      {mode === 'slowlog' && <span className="meta">每个主节点最近 50 条，隐藏参数内容</span>}
      {mode === 'memory' && <span className="meta">对搜索结果中前 {sample.length} 个已加载键采样，{usage.length} 个有效，合计约 {bytes(sum)}</span>}
    </div>
    {request.error && <Notice kind="error">{request.error}</Notice>}
    <section className="scroll redis-diagnostics">
      {mode === 'status' && status.map(data => <div key={data.node}>
        <div className="pane-heading"><h2>{data.node}</h2><span className="meta">{data.role}</span></div>
        <Table headers={['指标', '当前值']} rows={[
          ...metrics.filter(([k]) => k in data).map(([k, label, size]) =>
            [label, size ? k === 'maxmemory' && data[k] === '0' ? '无限制' : bytes(Number(data[k])) : data[k]]),
          ...Object.entries(data).filter(([k]) => /^db\d+$/.test(k))
        ]} />
      </div>)}
      {mode === 'slowlog' && !request.pending && !request.error && <Table headers={['时间', '耗时 (ms)', '命令', '参数数', '客户端', '节点', 'ID']}
        rows={slow.map(s => [new Date(s.timestamp * 1000).toLocaleString(), (s.micros / 1000).toFixed(3), s.command, s.argc, s.client, s.node, s.id])}
        empty="当前没有慢查询记录。" />}
      {mode === 'memory' && !request.pending && !request.error && <Table headers={['键名', '估算占用', '字节', '样本占比']}
        rows={usage.map(s => [s.key || '（空键）', bytes(s.bytes), s.bytes, (s.bytes * 100 / Math.max(1, sum)).toFixed(2) + '%'])}
        empty="请先在键浏览器中搜索要分析的键。" onSelect={i => open(usage[i].key)} />}
    </section>
  </>;
}
