import { useEffect, useState } from 'react';
import { Plus, RefreshCw, RotateCcw, Save, X } from 'lucide-react';
import { Button, Confirm, Field, IconButton, Notice, runAction, Table, toast, type useRequest } from './ui';
import './KafkaTools.css';

type Tools = { sessionId: string; readOnly: boolean; request: ReturnType<typeof useRequest> };
type Config = { name: string; value: string | null; isDefault: boolean; readOnly: boolean; sensitive: boolean };
type GroupDetail = {
  id: string; state: string; protocolType: string; protocol: string;
  members: { id: string; clientId: string; clientHost: string; assignments: { topic: string; partitions: number[] }[] }[];
};
type ResetOffset = { partition: number; offset: string };

function ReadOnlyNotice() {
  return <Notice kind="warning" inline>当前连接为只读。可在连接工具栏启用写入。</Notice>;
}

export function CreateTopic({ sessionId, readOnly, request, onCreated }: Tools & { onCreated: (name: string) => void }) {
  const [name, setName] = useState('');
  const [partitions, setPartitions] = useState(1);
  const [replicationFactor, setReplicationFactor] = useState(1);
  const [entries, setEntries] = useState<{ name: string; value: string }[]>([]);
  const [configs, setConfigs] = useState<Record<string, string>>();
  const disabled = readOnly || request.pending;
  const topic = name.trim();

  function review() {
    if (disabled) return;
    if (!/^[a-zA-Z0-9._-]{1,249}$/.test(topic) || topic === '.' || topic === '..') {
      request.setError('Topic 名称只能包含字母、数字、点、下划线和连字符，最多 249 个字符，不能是单点或双点。');
      return;
    }
    const names = entries.map(item => item.name.trim());
    if (names.some(key => !key) || new Set(names).size !== names.length) {
      request.setError('配置名称不能为空或重复。');
      return;
    }
    request.setError('');
    setConfigs(Object.fromEntries(entries.map((item, i) => [names[i], item.value])));
  }

  async function create() {
    if (!configs || disabled) return;
    setConfigs(undefined);
    let created = false;
    await request.execute(id => runAction(sessionId, 'createTopic', { topic, partitions, replicationFactor, configs }, id),
      () => { created = true; toast.success(`已创建 Topic「${topic}」。`); });
    if (created) onCreated(topic);
  }

  return <form className="detail-stack scroll kafka-create" onSubmit={event => { event.preventDefault(); review(); }}>
    <h2>新建 Topic</h2>
    {readOnly && <ReadOnlyNotice />}
    <Field label="Topic 名称"><input className="input" maxLength={249} required disabled={disabled} value={name}
      onChange={event => setName(event.target.value)} placeholder="例如 orders.events" /></Field>
    <div className="kafka-fields">
      <Field label="分区数"><input className="input" type="number" min={1} max={10000} required disabled={disabled}
        value={partitions || ''} onChange={event => setPartitions(Number(event.target.value))} /></Field>
      <Field label="副本因子"><input className="input" type="number" min={1} max={32767} required disabled={disabled}
        value={replicationFactor || ''} onChange={event => setReplicationFactor(Number(event.target.value))} /></Field>
    </div>
    <div className="controls"><h2>自定义配置</h2>
      <Button disabled={disabled} size="sm" onClick={() => setEntries([...entries, { name: '', value: '' }])}><Plus size={13} />添加配置</Button>
    </div>
    {entries.map((entry, i) => <div className="kafka-config-pair" key={i}>
      <input className="input" aria-label={`配置名称 ${i + 1}`} placeholder="retention.ms" required disabled={disabled}
        value={entry.name} onChange={event => setEntries(entries.map((item, n) => i === n ? { ...entry, name: event.target.value } : item))} />
      <input className="input" aria-label={`配置值 ${i + 1}`} placeholder="604800000" disabled={disabled}
        value={entry.value} onChange={event => setEntries(entries.map((item, n) => i === n ? { ...entry, value: event.target.value } : item))} />
      <IconButton icon={X} label={`移除配置 ${i + 1}`} disabled={disabled} onClick={() => setEntries(entries.filter((_, n) => n !== i))} />
    </div>)}
    {!entries.length && <span className="meta">未指定的配置沿用集群默认值。</span>}
    <div className="controls"><Button type="submit" kind="primary" disabled={disabled}><Plus size={14} />创建 Topic</Button></div>
    {configs && !readOnly && <Confirm title="创建 Topic" text={`确认创建「${topic}」？分区数为 ${partitions}，副本因子为 ${replicationFactor}。`}
      code={Object.entries(configs).map(([key, value]) => key + ' = ' + value).join('\n')}
      confirmLabel="确认创建" onCancel={() => setConfigs(undefined)} onConfirm={create} />}
  </form>;
}

export function TopicConfig({ topic, sessionId, readOnly, request }: Tools & { topic: string }) {
  const [items, setItems] = useState<Config[]>();
  const [filter, setFilter] = useState('');
  const [selected, setSelected] = useState('');
  const [draft, setDraft] = useState('');
  const [change, setChange] = useState<string | null>();
  const filtered = items?.filter(item => item.name.toLowerCase().includes(filter.trim().toLowerCase()));
  const current = filtered?.find(item => item.name === selected);
  const blocked = readOnly || request.pending || !current || current.readOnly || current.sensitive;

  function load() {
    if (!topic) return;
    void request.execute(id => runAction<Config[]>(sessionId, 'topicConfig', { topic }, id), next => {
      setItems(next);
      setDraft(next.find(item => item.name === selected)?.value ?? '');
    });
  }

  useEffect(load, [topic]);

  async function save() {
    if (blocked || change === undefined) return;
    setChange(undefined);
    let updated = false;
    await request.execute(id => runAction(sessionId, 'alterTopicConfig', { topic, configs: { [current.name]: change } }, id),
      () => { updated = true; toast.success(change === null ? '已恢复默认值。' : 'Topic 配置已保存。'); });
    if (updated) {
      setItems(undefined);
      load();
    }
  }

  if (!topic) return <p className="placeholder">选择 Topic 后查看或修改配置。</p>;
  return <>
    <div className="toolbar">
      <input className="input fill" type="search" aria-label="过滤配置" placeholder="过滤配置名称" value={filter}
        onChange={event => setFilter(event.target.value)} />
      <Button disabled={request.pending} onClick={load}><RefreshCw size={13} />刷新配置</Button>
    </div>
    <div className="kafka-partition-meta">{topic}{items && ` · ${items.length} 项配置`}{readOnly ? ' · 只读' : ' · 选择配置项查看详情'}</div>
    <div className="scroll">
      {filtered && <Table headers={['配置名称', '当前值', '来源', '权限']}
        rows={filtered.map(item => [item.name, item.sensitive ? '已隐藏' : item.value, item.isDefault ? '默认' : '自定义',
          item.sensitive ? '敏感' : readOnly || item.readOnly ? '只读' : '可修改'])}
        selected={filtered.findIndex(item => item.name === selected)}
        onSelect={index => { setSelected(filtered[index].name); setDraft(filtered[index].sensitive ? '' : filtered[index].value ?? ''); }} />}
    </div>
    {current && <form className="detail-stack kafka-config-edit" onSubmit={event => { event.preventDefault(); if (!blocked) setChange(draft); }}>
      <Field label={current.name}>
        <input className="input" aria-label="配置值" disabled={blocked} value={current.sensitive ? '已隐藏' : draft}
          onChange={event => setDraft(event.target.value)} />
      </Field>
      <div className="controls">
        <Button kind="primary" type="submit" disabled={blocked || draft === current.value}><Save size={13} />保存配置</Button>
        <Button disabled={blocked || current.isDefault} onClick={() => setChange(null)}><RotateCcw size={13} />恢复默认</Button>
      </div>
      {change !== undefined && !blocked && <Confirm title={change === null ? '恢复默认配置' : '修改 Topic 配置'}
        text={`确认修改「${topic}」的 ${current.name}？`}
        code={`${current.value ?? 'NULL'} → ${change ?? '集群默认值'}`} confirmLabel={change === null ? '确认恢复' : '确认保存'}
        onCancel={() => setChange(undefined)} onConfirm={save} />}
    </form>}
  </>;
}

export function GroupMembers({ group, topic, partitions, sessionId, readOnly, request, onReset }: Tools & {
  group: string; topic: string; partitions: number[]; onReset: () => void;
}) {
  const [detail, setDetail] = useState<GroupDetail>();
  const [partition, setPartition] = useState<number | 'all'>(partitions[0] ?? 'all');
  const [start, setStart] = useState('earliest');
  const [offset, setOffset] = useState('');
  const [at, setAt] = useState('');
  const [confirm, setConfirm] = useState(false);
  const [receipt, setReceipt] = useState<ResetOffset[]>();
  const inactive = detail?.state === 'Empty' && detail.members.length === 0;
  const blocked = readOnly || request.pending || !inactive || !topic || !partitions.length;
  const target = start === 'earliest' ? '最早位置' : start === 'latest' ? '末端位置'
    : start === 'offset' ? `Offset ${offset}` : `本地时间 ${at.replace('T', ' ')}`;

  function load() {
    void request.execute(id => runAction<GroupDetail>(sessionId, 'groupDetail', { group }, id), setDetail);
  }
  useEffect(load, [group]);

  function review() {
    if (blocked) return;
    if (start === 'offset' && !/^\d+$/.test(offset)) {
      request.setError('请输入非负整数 Offset。'); return;
    }
    if (start === 'timestamp' && !(new Date(at).valueOf() >= 0)) {
      request.setError('请选择有效的时间。'); return;
    }
    request.setError('');
    setConfirm(true);
  }

  function reset() {
    if (blocked) return;
    setConfirm(false);
    setReceipt(undefined);
    void request.execute(id => runAction<ResetOffset[]>(sessionId, 'resetOffsets', {
      group, topic, partition, start, offset: start === 'offset' ? offset : undefined,
      timestamp: start === 'timestamp' ? new Date(at).valueOf() : undefined,
    }, id), next => { setReceipt(next); onReset(); toast.success(`已重置 ${next.length} 个分区的 Offset。`); });
  }

  return <section className="scroll kafka-group">
    <div className="pane-heading">
      <h2>消费组详情</h2><Button size="sm" onClick={load} disabled={request.pending}><RefreshCw size={13} />刷新详情</Button>
    </div>
    {detail && <>
      <div className="kafka-partition-meta">{detail.id} · {detail.state} · {detail.members.length} 个成员
        {detail.protocolType && ` · ${detail.protocolType}`}{detail.protocol && ` / ${detail.protocol}`}</div>
      <div className="kafka-members"><Table headers={['客户端', '主机', '成员 ID', '分区分配']} empty="当前没有消费组成员。"
        rows={detail.members.map(member => [member.clientId, member.clientHost, member.id,
          member.assignments.map(item => `${item.topic} [${item.partitions.join(', ')}]`).join(' · ') || '—'])} /></div>
      <form className="detail-stack kafka-reset" onSubmit={event => { event.preventDefault(); review(); }}>
        <h2>重置 Offset{topic && ` · ${topic}`}</h2>
        {readOnly && <ReadOnlyNotice />}
        {!inactive && <Notice kind="warning" inline>只有状态为 Empty 且没有成员的消费组才能重置 Offset。</Notice>}
        <div className="controls">
          <label className="controls">分区 <select disabled={blocked} value={partition}
            onChange={event => setPartition(event.target.value === 'all' ? 'all' : Number(event.target.value))}>
            <option value="all">全部分区</option>
            {partitions.map(id => <option key={id} value={id}>{id}</option>)}
          </select></label>
          <select aria-label="重置位置" disabled={blocked} value={start} onChange={event => setStart(event.target.value)}>
            <option value="earliest">最早位置</option><option value="latest">末端位置</option>
            <option value="offset">指定 Offset</option><option value="timestamp">指定时间</option>
          </select>
          {start === 'offset' && <input className="input offset-input" aria-label="目标 Offset" inputMode="numeric" disabled={blocked}
            required value={offset} onChange={event => setOffset(event.target.value)} />}
          {start === 'timestamp' && <input className="input" aria-label="目标时间（本地时区）" type="datetime-local" step="0.001"
            disabled={blocked} required value={at} onChange={event => setAt(event.target.value)} />}
          <Button kind="danger" type="submit" disabled={blocked}><RotateCcw size={13} />重置 Offset</Button>
        </div>
        {receipt && <Table headers={['分区', '重置后的 Offset']} rows={receipt.map(row => [row.partition, row.offset])} />}
      </form>
      {confirm && !blocked && <Confirm title="重置消费组 Offset"
        text={`确认将消费组「${group}」在「${topic}」${partition === 'all' ? '全部分区' : '分区 ' + partition}的消费位置重置为${target}？这可能导致重复消费或跳过消息。`}
        confirmLabel="确认重置" onCancel={() => setConfirm(false)} onConfirm={reset} />}
    </>}
  </section>;
}
