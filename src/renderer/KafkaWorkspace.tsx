import { useEffect, useEffectEvent, useRef, useState } from 'react';
import { CalendarRange, Download, Layers3, Play, Plus, RefreshCw, Send, Square, Users } from 'lucide-react';
import { bridge, Button, Field, Notice, runAction, Table, toast, useRequest } from './ui';
import { isTauriWorkbench } from './tauri-bridge';
import { CreateTopic, GroupMembers, TopicConfig } from './KafkaTools';

type MessagePart = { text: string; base64: string; format: string; decodeError?: string };
type Partition = { id: number; leader: number; replicas: number[]; isr: number[] };
type Topic = { name: string; partitions: Partition[] };
type Message = {
  partition: number; offset: string; timestamp: string; key: MessagePart | null; value: MessagePart | null;
  headers: Record<string, MessagePart | MessagePart[] | null>;
};
type Group = { id: string; protocolType: string };
type Lag = { partition: number; committed: string | null; latest: string | null; lag: string | null };
type View = 'messages' | 'lag' | 'produce' | 'config' | 'create';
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
  const [tab, setTab] = useState<View>('messages');
  const container = useRef<HTMLDivElement>(null);
  const [search, setSearch] = useState('');
  const [showDates, setShowDates] = useState(false);
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [live, setLive] = useState(false);
  const [updated, setUpdated] = useState('');
  const [members, setMembers] = useState(false);
  const [topics, setTopics] = useState<Topic[]>([]);
  const [topic, setTopic] = useState('');
  const [partition, setPartition] = useState<number | 'all'>(0);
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

  const tools = { sessionId, readOnly, request };

  function switchTab(next: View) {
    if (isTauriWorkbench) {
      setLive(false);
      request.setError('');
    }
    setTab(next);
    if (next === 'lag' && !groups.length) loadGroups();
  }

  function loadTopics(created?: string) {
    void request.execute((id) => runAction<Topic[]>(sessionId, 'topics', {}, id), (next) => {
      setTopics(next);
      const selectedTopic = next.find(item => item.name === (created ?? topic));
      if (created || !selectedTopic) chooseTopic(selectedTopic ?? next[0]);
      else if (isTauriWorkbench && partition !== 'all' && !selectedTopic.partitions.some(item => item.id === partition)) chooseTopic(selectedTopic);
    });
  }

  function chooseTopic(next?: Topic) {
    setLive(false);
    setUpdated('');
    if (isTauriWorkbench) request.setError('');
    setTopic(next?.name ?? '');
    setPartition(next?.partitions[0]?.id ?? 0);
    setMessages(undefined);
    setLag(undefined);
    setSelected(0);
    setSendPartition('');
    setReceipt('');
  }

  useEffect(() => loadTopics(), []);

  function loadGroups() {
    if (isTauriWorkbench) {
      setMembers(false);
      setLag(undefined);
    }
    void request.execute((id) => runAction<Group[]>(sessionId, 'groups', {}, id), (next) => {
      setGroups(next);
      if (!next.some((item) => item.id === group)) setGroup(next[0]?.id ?? '');
    });
  }

  function read(repeat = false) {
    if (!topic || request.pending) return;
    const date = start === 'timestamp' ? new Date(at).valueOf() : undefined;
    const fromTimestamp = showDates && from ? new Date(from).valueOf() : undefined;
    const toTimestamp = showDates && to ? new Date(to).valueOf() : undefined;
    if (start === 'offset' && !/^\d+$/.test(offset)) {
      request.setError('请输入非负整数 Offset。'); return;
    }
    if ([date, fromTimestamp, toTimestamp].some(t => t !== undefined && (!Number.isFinite(t) || (isTauriWorkbench && t < 0)))) {
      request.setError('请选择有效的时间。'); return;
    }
    if (fromTimestamp !== undefined && toTimestamp !== undefined && fromTimestamp > toTimestamp) {
      request.setError('开始时间不能晚于结束时间。'); return;
    }
    if (isTauriWorkbench && (!Number.isInteger(limit) || limit < 1 || limit > 200)) {
      request.setError('请输入 1 到 200 之间的整数条数。'); return;
    }
    void request.execute((id) => runAction<Message[]>(sessionId, 'messages', {
      topic, partition, start, offset: start === 'offset' ? offset : undefined, timestamp: date, limit,
      ...(isTauriWorkbench ? { search: search || undefined, fromTimestamp, toTimestamp } : {}),
    }, id), (next) => {
      setMessages(next);
      setSelected(index => {
        const previous = repeat && messages?.[index];
        return previous ? Math.max(0, next.findIndex(item => item.partition === previous.partition && item.offset === previous.offset)) : 0;
      });
      if (isTauriWorkbench) setUpdated(new Date().toLocaleTimeString('zh-CN', { hour12: false }));
    });
  }

  // Wait until the current request completes and skip hidden workspaces.
  const refresh = useEffectEvent(() => {
    if (!document.hidden && container.current?.getClientRects().length) read(true);
  });
  useEffect(() => {
    if (!live || request.pending) return;
    if (request.error) { setLive(false); return; }
    const timer = window.setInterval(refresh, 5000);
    return () => window.clearInterval(timer);
  }, [live, request.pending, request.error]);

  function exportMessages() {
    if (!messages?.length) return;
    const headers = ['Topic', 'Partition', 'Offset', 'Timestamp (ms)', 'Key', 'Value', 'Headers'];
    const rows = messages.map(message => [
      topic, message.partition, message.offset, message.timestamp, message.key?.text ?? null, message.value?.text ?? null,
      JSON.stringify(Object.fromEntries(Object.entries(message.headers).map(([key, parts]) => [
        key, Array.isArray(parts) ? parts.map(part => part?.text ?? null) : parts?.text ?? null,
      ]))),
    ]);
    void request.execute(() => bridge().exportCsv(headers, rows), saved => {
      if (saved) toast.success(`已导出 ${rows.length} 条消息。`);
    });
  }

  function readLag() {
    if (!topic || !group) return;
    setMembers(false);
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

  const tabDisabled = isTauriWorkbench && request.pending;
  return <div ref={container} className={isTauriWorkbench ? 'workspace-split kafka kafka-native' : 'workspace-split kafka'}>
    <aside className="pane" aria-label="Kafka Topics">
      <div className="pane-heading"><h2>Topics</h2><Button disabled={request.pending} onClick={() => loadTopics()}><RefreshCw size={13} />刷新</Button></div>
      <div className="toolbar"><input className="input fill" aria-label="过滤 Topic" placeholder="过滤 Topic" value={filter} onChange={(event) => setFilter(event.target.value)} /></div>
      <div className="scroll tree">
        {!shownTopics.length && <p className="placeholder">{request.pending ? '正在读取 Topics…' : '没有可见的 Topic。'}</p>}
        {shownTopics.map((item) => <button className={item.name === topic ? 'selected' : undefined} type="button" key={item.name}
          disabled={request.pending} onClick={() => chooseTopic(item)}><Layers3 size={13} />{item.name}<small>{item.partitions.length}</small></button>)}
      </div>
    </aside>
    <section className="pane">
      <div className="section-tabs" aria-label="Kafka 视图">
        <button type="button" aria-pressed={tab === 'messages'} disabled={tabDisabled} onClick={() => switchTab('messages')}>消息浏览</button>
        <button type="button" aria-pressed={tab === 'lag'} disabled={tabDisabled} onClick={() => switchTab('lag')}>消费组 Lag</button>
        <button type="button" aria-pressed={tab === 'produce'} disabled={tabDisabled} onClick={() => switchTab('produce')}>发送消息</button>
        {isTauriWorkbench && <>
          <button type="button" aria-pressed={tab === 'config'} disabled={tabDisabled} onClick={() => switchTab('config')}>Topic 配置</button>
          <button type="button" aria-pressed={tab === 'create'} disabled={tabDisabled} onClick={() => switchTab('create')}><Plus size={13} /> 新建 Topic</button>
        </>}
        {request.pending && <button type="button" className="kafka-cancel" onClick={() => { setLive(false); void request.cancel(); }}><Square size={12} /> 取消操作</button>}
      </div>
      {request.error && <Notice kind="error">{request.error}</Notice>}
      {isTauriWorkbench && tab === 'create' && <CreateTopic {...tools} onCreated={name => {
        setFilter(''); switchTab('messages'); loadTopics(name);
      }} />}
      {isTauriWorkbench && tab === 'config' && <TopicConfig key={topic} topic={topic} {...tools} />}
      {tab === 'messages' && <>
        <form className="kafka-message-form" onChange={() => setLive(false)} onSubmit={(event) => { event.preventDefault(); read(); }}>
          <div className="toolbar">
          <label className="controls">分区 <select value={partition} onChange={(event) => setPartition(event.target.value === 'all' ? 'all' : Number(event.target.value))}>
            {isTauriWorkbench && <option value="all">全部分区</option>}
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
          </div>
          {isTauriWorkbench && <div className="toolbar kafka-search">
            <input className="input fill" type="search" aria-label="搜索消息" placeholder="搜索 Key、Value 和 Headers" value={search}
              onChange={event => setSearch(event.target.value)} />
            <Button aria-pressed={showDates} onClick={() => { setLive(false); setShowDates(!showDates); }}>
              <CalendarRange size={13} />时间范围</Button>
            <Button aria-pressed={live} disabled={!topic || (!live && request.pending)} title="每 5 秒重新读取，调整检索条件时停止"
              onClick={() => { if (!live) read(); setLive(!live); }}>
              {live ? <><Square size={13} />停止刷新</> : <><RefreshCw size={13} />持续刷新</>}
            </Button>
            <Button disabled={!messages?.length || request.pending} onClick={exportMessages}><Download size={13} />导出 CSV</Button>
            {showDates && <div className="controls kafka-dates">
              <label className="controls">从 <input className="input" aria-label="开始时间（本地时区）" type="datetime-local" step="0.001"
                value={from} onChange={event => setFrom(event.target.value)} /></label>
              <label className="controls">至 <input className="input" aria-label="结束时间（本地时区）" type="datetime-local" step="0.001"
                value={to} onChange={event => setTo(event.target.value)} /></label>
              <Button kind="ghost" size="sm" onClick={() => { setLive(false); setFrom(''); setTo(''); }}>清除时间</Button>
            </div>}
          </div>}
        </form>
        {topicInfo && <div className="kafka-partition-meta">{topic} · {topicInfo.partitions.length} 个分区
          {topicInfo.partitions.find((item) => item.id === partition)?.leader !== undefined
            && ` · Leader ${topicInfo.partitions.find((item) => item.id === partition)?.leader}`}
          {isTauriWorkbench && messages && ` · ${messages.length} 条消息 · ${updated} 更新`}{live && ' · 每 5 秒刷新'}</div>}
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
          <label className="controls">消费组 <select value={group} disabled={tabDisabled} onChange={(event) => { setGroup(event.target.value); setLag(undefined); }}>
            {!groups.length && <option value="">没有可见消费组</option>}
            {groups.map((item) => <option key={item.id} value={item.id}>{item.id}</option>)}
          </select></label>
          <Button onClick={loadGroups} disabled={request.pending}><RefreshCw size={13} />刷新消费组</Button>
          <Button type="submit" kind="primary" disabled={request.pending || !topic || !group}>查看 Lag</Button>
          {isTauriWorkbench && <Button aria-pressed={members} disabled={request.pending || !group}
            onClick={() => { request.setError(''); setMembers(!members); }}><Users size={13} />消费组详情</Button>}
        </form>
        {isTauriWorkbench && members && group ? <GroupMembers key={JSON.stringify([group, topic])} {...tools}
          group={group} topic={topic} partitions={topicInfo?.partitions.map(item => item.id) ?? []} onReset={() => setLag(undefined)} />
          : <div className="scroll">{lag ? <Table headers={['分区', '已提交 Offset', '末端 Offset', 'Lag']} rows={lag.map((item) => [item.partition, item.committed, item.latest, item.lag])} />
          : <p className="placeholder">选择 Topic 和消费组，查看各分区的积压。</p>}</div>}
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
