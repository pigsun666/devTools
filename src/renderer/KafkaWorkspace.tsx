import { useEffect, useState } from 'react';
import { Layers3, Play, RefreshCw, Send, Square } from 'lucide-react';
import { Button, Field, Notice, json, runAction, Table, useRequest } from './ui';

type MessagePart = { text: string; base64: string; format: string; decodeError?: string };
type Partition = { id: number; leader: number; replicas: number[]; isr: number[] };
type Topic = { name: string; partitions: Partition[] };
type Message = {
  partition: number; offset: string; timestamp: string; key: MessagePart | null; value: MessagePart | null;
  headers: Record<string, MessagePart | MessagePart[] | null>;
};
type Group = { id: string; protocolType: string };
type Lag = { partition: number; committed: string | null; latest: string | null; lag: string | null };
type Start = 'earliest' | 'latest' | 'offset' | 'timestamp';

function timestamp(value: string) {
  if (!/^\d+$/.test(value)) return value;
  const date = new Date(Number(value));
  return Number.isNaN(date.valueOf()) ? value : date.toLocaleString('zh-CN', { hour12: false });
}

function MessageData({ title, value, raw }: { title: string; value: MessagePart | null; raw: boolean }) {
  return <section className="message-part">
    <div className="controls"><h2>{title}</h2>{value && <span className="data-type">{raw ? 'Base64' : value.format}</span>}</div>
    {value?.decodeError && <Notice kind="warning" inline>{value.decodeError}</Notice>}
    <pre className="code-block compact">{value === null ? 'NULL' : raw ? value.base64 : value.text}</pre>
  </section>;
}

export function KafkaWorkspace({ sessionId, readOnly }: { sessionId: string; readOnly: boolean }) {
  const request = useRequest();
  const [tab, setTab] = useState<'messages' | 'lag' | 'produce'>('messages');
  const [topics, setTopics] = useState<Topic[]>([]);
  const [topic, setTopic] = useState('');
  const [partition, setPartition] = useState(0);
  const [start, setStart] = useState<Start>('latest');
  const [offset, setOffset] = useState('');
  const [at, setAt] = useState('');
  const [limit, setLimit] = useState(50);
  const [messages, setMessages] = useState<Message[]>();
  const [selected, setSelected] = useState(0);
  const [raw, setRaw] = useState(false);
  const [filter, setFilter] = useState('');
  const [groups, setGroups] = useState<Group[]>([]);
  const [group, setGroup] = useState('');
  const [lag, setLag] = useState<Lag[]>();
  const [key, setKey] = useState('');
  const [value, setValue] = useState('');
  const [headers, setHeaders] = useState('');
  const [sendPartition, setSendPartition] = useState('');
  const [receipt, setReceipt] = useState('');
  const topicInfo = topics.find((item) => item.name === topic);
  const shownTopics = topics.filter((item) => item.name.toLowerCase().includes(filter.toLowerCase()));
  const current = messages?.[selected];

  function loadTopics() {
    void request.execute((id) => runAction<Topic[]>(sessionId, 'topics', {}, id), (next) => {
      setTopics(next);
      if (!next.some((item) => item.name === topic)) chooseTopic(next[0]);
    });
  }

  function chooseTopic(next?: Topic) {
    setTopic(next?.name ?? '');
    setPartition(next?.partitions[0]?.id ?? 0);
    setMessages(undefined);
    setLag(undefined);
    setSelected(0);
    setSendPartition('');
    setReceipt('');
  }

  useEffect(loadTopics, []);

  function loadGroups() {
    void request.execute((id) => runAction<Group[]>(sessionId, 'groups', {}, id), (next) => {
      setGroups(next);
      if (!next.some((item) => item.id === group)) setGroup(next[0]?.id ?? '');
    });
  }

  function read() {
    if (!topic) return;
    const date = start === 'timestamp' ? new Date(at).valueOf() : undefined;
    if (start === 'offset' && !/^\d+$/.test(offset)) {
      request.setError('请输入非负整数 Offset。'); return;
    }
    if (date !== undefined && !Number.isFinite(date)) {
      request.setError('请选择有效的时间。'); return;
    }
    void request.execute((id) => runAction<Message[]>(sessionId, 'messages', {
      topic, partition, start, offset: start === 'offset' ? offset : undefined, timestamp: date, limit,
    }, id), (next) => { setMessages(next); setSelected(0); });
  }

  function readLag() {
    if (!topic || !group) return;
    void request.execute((id) => runAction<Lag[]>(sessionId, 'lag', { group, topic }, id), setLag);
  }

  function send() {
    if (!topic || readOnly) return;
    let headerValues: Record<string, string> | undefined;
    if (headers.trim()) {
      try {
        const parsed = JSON.parse(headers);
        if (!parsed || Array.isArray(parsed) || typeof parsed !== 'object' || Object.values(parsed).some((item) => typeof item !== 'string')) throw new Error();
        headerValues = parsed;
      } catch {
        request.setError('Headers 应是值为字符串的 JSON 对象。'); return;
      }
    }
    setReceipt('');
    void request.execute((id) => runAction<{ partition: number; baseOffset: string }[]>(sessionId, 'send', {
      topic, partition: sendPartition ? Number(sendPartition) : undefined, key: key || undefined, value, headers: headerValues,
    }, id), (sent) => setReceipt(sent[0] ? `消息已发送到分区 ${sent[0].partition}，Offset ${sent[0].baseOffset}。` : '消息已发送。'));
  }

  return <div className="workspace-split kafka">
    <aside className="pane" aria-label="Kafka Topics">
      <div className="pane-heading"><h2>Topics</h2><Button disabled={request.pending} onClick={loadTopics}><RefreshCw size={13} />刷新</Button></div>
      <div className="toolbar"><input className="input fill" aria-label="过滤 Topic" placeholder="过滤 Topic" value={filter} onChange={(event) => setFilter(event.target.value)} /></div>
      <div className="scroll tree">
        {!shownTopics.length && <p className="placeholder">{request.pending ? '正在读取 Topics…' : '没有可见的 Topic。'}</p>}
        {shownTopics.map((item) => <button className={item.name === topic ? 'selected' : undefined} type="button" key={item.name}
          disabled={request.pending} onClick={() => chooseTopic(item)}><Layers3 size={13} />{item.name}<small>{item.partitions.length}</small></button>)}
      </div>
    </aside>
    <section className="pane">
      <div className="section-tabs" aria-label="Kafka 视图">
        <button type="button" aria-pressed={tab === 'messages'} onClick={() => setTab('messages')}>消息浏览</button>
        <button type="button" aria-pressed={tab === 'lag'} onClick={() => { setTab('lag'); if (!groups.length) loadGroups(); }}>消费组 Lag</button>
        <button type="button" aria-pressed={tab === 'produce'} onClick={() => setTab('produce')}>发送消息</button>
        {request.pending && <button type="button" onClick={() => void request.cancel()}><Square size={12} /> 取消操作</button>}
      </div>
      {request.error && <Notice kind="error">{request.error}</Notice>}
      {tab === 'messages' && <>
        <form className="toolbar" onSubmit={(event) => { event.preventDefault(); read(); }}>
          <label className="controls">分区 <select value={partition} onChange={(event) => setPartition(Number(event.target.value))}>
            {(topicInfo?.partitions ?? []).map((item) => <option key={item.id} value={item.id}>{item.id}</option>)}
          </select></label>
          <select aria-label="起始位置" value={start} onChange={(event) => setStart(event.target.value as Start)}>
            <option value="latest">最新消息</option><option value="earliest">最早位置</option><option value="offset">指定 Offset</option><option value="timestamp">指定时间</option>
          </select>
          {start === 'offset' && <input aria-label="起始 Offset" className="input offset-input" inputMode="numeric" required value={offset} onChange={(event) => setOffset(event.target.value)} />}
          {start === 'timestamp' && <input aria-label="起始时间（本地时区）" className="input" type="datetime-local" required value={at} onChange={(event) => setAt(event.target.value)} />}
          <label className="controls">条数 <input className="input limit-input" type="number" min={1} max={200} step={1} required value={limit || ''}
            onChange={(event) => setLimit(Number(event.target.value))} /></label>
          <Button kind="primary" type="submit" disabled={!topic || request.pending}><Play size={13} />读取消息</Button>
        </form>
        {topicInfo && <div className="kafka-partition-meta">{topic} · {topicInfo.partitions.length} 个分区
          {topicInfo.partitions.find((item) => item.id === partition)?.leader !== undefined
            && ` · Leader ${topicInfo.partitions.find((item) => item.id === partition)?.leader}`}</div>}
        <div className={current ? 'scroll message-list' : 'scroll'}>
          {messages ? <Table headers={['Offset', '分区', '时间', 'Key', 'Value']} rows={messages.map((message) => [
            message.offset, message.partition, timestamp(message.timestamp), message.key?.text ?? null, message.value?.text ?? null,
          ])} selected={selected} onSelect={setSelected} empty="该范围没有可见消息。" />
            : <p className="placeholder">{request.pending ? '正在读取…' : '选择 Topic 和起始位置后读取消息。'}</p>}
        </div>
        {current && <section className="message-detail scroll" aria-label="消息详情">
          <div className="pane-heading"><h2>分区 {current.partition} / Offset {current.offset}</h2>
            <Button aria-pressed={raw} onClick={() => setRaw((value) => !value)}>{raw ? '查看解码值' : '查看原始字节'}</Button></div>
          <div className="detail-stack">
            <MessageData title="Key" value={current.key} raw={raw} />
            <MessageData title="Value" value={current.value} raw={raw} />
            <h2>Headers</h2>
            {Object.keys(current.headers).length === 0 ? <p className="meta">无 Headers</p>
              : Object.entries(current.headers).flatMap(([name, values]) => (Array.isArray(values) ? values : [values])
                .map((item, index) => <MessageData key={`${name}/${index}`} title={name} value={item} raw={raw} />))}
          </div>
        </section>}
      </>}
      {tab === 'lag' && <>
        <form className="toolbar" onSubmit={(event) => { event.preventDefault(); readLag(); }}>
          <label className="controls">消费组 <select value={group} onChange={(event) => { setGroup(event.target.value); setLag(undefined); }}>
            {!groups.length && <option value="">没有可见消费组</option>}
            {groups.map((item) => <option key={item.id} value={item.id}>{item.id}</option>)}
          </select></label>
          <Button onClick={loadGroups} disabled={request.pending}><RefreshCw size={13} />刷新消费组</Button>
          <Button type="submit" kind="primary" disabled={request.pending || !topic || !group}>查看 Lag</Button>
        </form>
        <div className="scroll">{lag ? <Table headers={['分区', '已提交 Offset', '末端 Offset', 'Lag']} rows={lag.map((item) => [item.partition, item.committed, item.latest, item.lag])} />
          : <p className="placeholder">选择 Topic 和消费组，查看各分区的积压。</p>}</div>
      </>}
      {tab === 'produce' && <form className="detail-stack" onSubmit={(event) => { event.preventDefault(); send(); }}>
        <h2>{topic || '选择发送目标 Topic'}</h2>
        {readOnly && <Notice kind="warning" inline>当前连接为只读。可在连接工具栏启用写入。</Notice>}
        <Field label="分区"><select value={sendPartition} disabled={readOnly} onChange={(event) => setSendPartition(event.target.value)}>
          <option value="">默认分区策略</option>{(topicInfo?.partitions ?? []).map((item) => <option key={item.id} value={item.id}>{item.id}</option>)}
        </select></Field>
        <Field label="Key（可选）"><input className="input" value={key} readOnly={readOnly} onChange={(event) => setKey(event.target.value)} /></Field>
        <Field label="Value"><textarea className="value-editor" rows={6} value={value} readOnly={readOnly} onChange={(event) => setValue(event.target.value)} /></Field>
        <Field label="Headers（可选，JSON 对象）"><textarea className="value-editor" rows={3} value={headers} readOnly={readOnly} onChange={(event) => setHeaders(event.target.value)} /></Field>
        <div className="controls"><Button type="submit" kind="primary" disabled={readOnly || request.pending || !topic}><Send size={14} />发送消息</Button></div>
        {receipt && <Notice kind="success" inline>{receipt}</Notice>}
      </form>}
    </section>
  </div>;
}
