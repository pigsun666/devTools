import { useEffect, useRef, useState } from 'react';
import { Copy, FolderTree, List, Play, Plus, RefreshCw, Search, Square, Trash2 } from 'lucide-react';
import { bridge, Button, Confirm, Field, IconButton, Notice, json, runAction, toast, useRequest } from './ui';

type RedisType = 'string' | 'hash' | 'list' | 'set' | 'zset';
interface RedisItem { key: string; type: string; ttl: number; value: unknown; editable: boolean; truncated?: boolean }
interface ScanPage { keys: string[]; cursor: string | null; truncated?: boolean }
interface Node { children: Map<string, Node>; key?: string }

const formats: Record<RedisType, string> = {
  string: '字符串',
  hash: '字段和值的 JSON 数组，例如 [["name","value"]]',
  list: 'JSON 字符串数组，例如 ["one","two"]',
  set: 'JSON 字符串数组，例如 ["one","two"]',
  zset: '成员和分数的 JSON 数组，例如 [["one",1]]',
};
const initialValues: Record<RedisType, string> = {
  string: '', hash: '[["field","value"]]', list: '["value"]', set: '["value"]', zset: '[["member",1]]',
};

function KeyTree({ keys, selected, onSelect }: { keys: string[]; selected?: string; onSelect: (key: string) => void }) {
  const root: Node = { children: new Map() };
  for (const key of keys) {
    let node = root;
    for (const segment of key.split(':')) {
      let child = node.children.get(segment);
      if (!child) {
        child = { children: new Map() };
        node.children.set(segment, child);
      }
      node = child;
    }
    node.key = key;
  }
  function button(key: string, label: string) {
    return <button type="button" title={key} className={key === selected ? 'selected' : undefined} onClick={() => onSelect(key)}>{label || '（空键）'}</button>;
  }
  function children(node: Node, depth: number): React.ReactNode {
    return Array.from(node.children, ([name, child]) => child.children.size > 0
      ? <details key={name} open={depth === 0}><summary>{name || '（空前缀）'}</summary>
        {child.key !== undefined && button(child.key, name)}{children(child, depth + 1)}
      </details>
      : <div key={name}>{child.key !== undefined && button(child.key, name)}</div>);
  }
  return <>{children(root, 0)}</>;
}

function parseRedisArgs(raw: string): string[] {
  const trimmed = raw.trim();
  if (!trimmed) return [];
  if (trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed) && parsed.length && parsed.every(item => typeof item === 'string')) {
        return parsed;
      }
    } catch {
      /* fallback to CLI token parser */
    }
  }
  const args: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  let hasToken = false;
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (quote) {
      if (ch === '\\' && i + 1 < trimmed.length) {
        const next = trimmed[++i];
        current += next === 'n' ? '\n' : next === 't' ? '\t' : next === 'r' ? '\r' : next;
      } else if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      hasToken = true;
    } else if (/\s/.test(ch)) {
      if (hasToken) {
        args.push(current);
        current = '';
        hasToken = false;
      }
    } else {
      current += ch;
      hasToken = true;
    }
  }
  if (quote) throw new Error('命令中存在未闭合的引号。');
  if (hasToken) args.push(current);
  return args;
}

export function RedisWorkspace({ sessionId, readOnly }: { sessionId: string; readOnly: boolean }) {
  const searchRequest = useRequest();
  const request = useRequest();
  const [mode, setMode] = useState<'keys' | 'command'>('keys');
  const [pattern, setPattern] = useState('*');
  const [searchedPattern, setSearchedPattern] = useState('*');
  const [keys, setKeys] = useState<string[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [searched, setSearched] = useState(false);
  const [scanTruncated, setScanTruncated] = useState(false);
  const [tree, setTree] = useState(true);
  const [item, setItem] = useState<RedisItem>();
  const [draft, setDraft] = useState('');
  const [ttl, setTtl] = useState('');
  const [create, setCreate] = useState(false);
  const [newKey, setNewKey] = useState('');
  const [newType, setNewType] = useState<RedisType>('string');
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [command, setCommand] = useState('PING');
  const [cmdHistory, setCmdHistory] = useState<string[]>([]);
  const [historyCursor, setHistoryCursor] = useState(-1);
  const [commandLog, setCommandLog] = useState<{ id: string; input: string; output?: unknown; error?: string; durationMs: number }[]>([]);
  const logEndRef = useRef<HTMLDivElement>(null);
  const [message, setMessage] = useState('');

  function scan(next = false) {
    const match = next ? searchedPattern : pattern.trim() || '*';
    if (!next) {
      setSearchedPattern(match);
      setSearched(false);
      setScanTruncated(false);
      setCursor(null);
    }
    void searchRequest.execute((id) => runAction<ScanPage>(sessionId, 'scan', {
      pattern: match,
      ...(next && cursor ? { cursor } : {}),
    }, id), (value) => {
      setKeys((current) => next ? [...new Set([...current, ...value.keys])] : value.keys);
      setCursor(value.cursor);
      if (value.truncated) setScanTruncated(true);
      setSearched(true);
    });
  }

  useEffect(() => { scan(); }, []);

  function receive(value: RedisItem) {
    if (value.type === 'none') {
      setItem(undefined);
      setKeys((current) => current.filter((key) => key !== value.key));
      setMessage('键已不存在。');
      return;
    }
    setItem(value);
    setDraft(value.type === 'string' ? String(value.value ?? '') : json(value.value));
    setTtl(String(value.ttl));
    setCreate(false);
  }

  function open(key: string) {
    setMessage('');
    void request.execute((id) => runAction<RedisItem>(sessionId, 'get', { key }, id), receive);
  }

  function save() {
    if (readOnly) return;
    const key = create ? newKey : item?.key;
    const type = create ? newType : item?.type;
    if (key === undefined || type === undefined) return;
    let value: unknown = draft;
    if (type !== 'string') {
      try { value = JSON.parse(draft); }
      catch { request.setError('请输入符合当前类型的 JSON 数据。'); return; }
    }
    void request.execute(async (id) => {
      await runAction(sessionId, 'save', { key, type, value, create }, id);
      return runAction<RedisItem>(sessionId, 'get', { key }, id);
    }, (next) => {
      receive(next);
      setMessage('键值已保存。');
      if (create && searchedPattern === '*') setKeys((current) => current.includes(key) ? current : [key, ...current]);
    });
  }

  function changeTtl(permanent = false) {
    if (!item || readOnly) return;
    const value = permanent ? -1 : Number(ttl);
    if ((!permanent && ttl.trim() === '') || !Number.isSafeInteger(value) || value < -1 || value > 2147483647) {
      request.setError('TTL 请输入 0–2147483647 秒，或输入 -1 取消过期。');
      return;
    }
    void request.execute(async (id) => {
      await runAction(sessionId, 'ttl', { key: item.key, ttl: value }, id);
      if (value === 0) return null;
      return runAction<RedisItem>(sessionId, 'get', { key: item.key }, id);
    }, (next) => {
      if (next) receive(next);
      else {
        setItem(undefined);
        setKeys((current) => current.filter((key) => key !== item.key));
      }
      setMessage('TTL 已更新。');
    });
  }

  function deleteKey() {
    if (!item || readOnly) return;
    setConfirmDelete(false);
    void request.execute((id) => runAction(sessionId, 'delete', { key: item.key }, id), () => {
      setKeys((current) => current.filter((key) => key !== item.key));
      setItem(undefined);
      setMessage('键已删除。');
    });
  }

  function runCommand() {
    let args: string[];
    try {
      args = parseRedisArgs(command);
    } catch (err) {
      request.setError(err instanceof Error ? err.message : '命令语法有误。');
      return;
    }
    if (!args.length) {
      request.setError('请输入 Redis 命令，例如 GET users:1 或 SET "key" "value"。');
      return;
    }
    const raw = command.trim();
    const started = performance.now();
    setCmdHistory(prev => [raw, ...prev.filter(item => item !== raw)].slice(0, 60));
    setHistoryCursor(-1);
    void request.execute((id) => runAction<{ result: unknown }>(sessionId, 'command', { args }, id), (value) => {
      const durationMs = Math.max(1, Math.round(performance.now() - started));
      setCommandLog(prev => [...prev.slice(-49), { id: crypto.randomUUID(), input: raw, output: value.result, durationMs }]);
      setCommand('');
      window.requestAnimationFrame(() => logEndRef.current?.scrollIntoView({ block: 'nearest' }));
    });
  }

  const type = create ? newType : item?.type;
  const canEdit = !readOnly && (create || item?.editable) && !request.pending;

  return <>
    <div className="section-tabs" aria-label="Redis 视图">
      <button type="button" aria-pressed={mode === 'keys'} onClick={() => setMode('keys')}>键浏览器</button>
      <button type="button" aria-pressed={mode === 'command'} onClick={() => setMode('command')}>命令台</button>
    </div>
    {request.error && <Notice kind="error">{request.error}</Notice>}
    {message && <Notice kind="success">{message}</Notice>}
    {mode === 'keys' && <>
      <form className="toolbar" onSubmit={(event) => { event.preventDefault(); scan(); }}>
        <input className="input fill" aria-label="键名匹配模式" value={pattern} onChange={(event) => setPattern(event.target.value)} placeholder="例如 users:*" />
        <Button type="submit" disabled={searchRequest.pending}><Search size={14} />搜索</Button>
        {searchRequest.pending && <Button onClick={() => void searchRequest.cancel()}><Square size={13} />取消扫描</Button>}
        <Button aria-pressed={tree} onClick={() => setTree((value) => !value)}>{tree ? <FolderTree size={14} /> : <List size={14} />}{tree ? '树视图' : '列表视图'}</Button>
        <Button kind="primary" disabled={readOnly || request.pending} onClick={() => {
          setCreate(true); setItem(undefined); setNewKey(''); setNewType('string'); setDraft(''); setMessage(''); request.setError('');
        }}><Plus size={14} />新建键</Button>
      </form>
      {searchRequest.error && <Notice kind="error">{searchRequest.error}</Notice>}
      {scanTruncated && <Notice kind="warning">已达到本次扫描上限。可以缩小搜索范围。</Notice>}
      <div className="workspace-split">
        <aside className="pane" aria-label="Redis 键">
          <div className="pane-heading"><h2>键</h2><span className="meta">{keys.length} 个已加载</span></div>
          <div className="scroll tree">
            {keys.length === 0 && <p className="placeholder">{searchRequest.pending ? '正在扫描…' : searched && !cursor ? '没有匹配的键。' : '此批次没有匹配的键。'}</p>}
            {tree ? <KeyTree keys={keys} selected={item?.key} onSelect={open} /> : keys.map((key) => <button type="button" key={key}
              className={item?.key === key ? 'selected' : undefined} onClick={() => open(key)}>{key || '（空键）'}</button>)}
            {cursor && <div className="key-load"><Button disabled={searchRequest.pending} onClick={() => scan(true)}>加载更多</Button></div>}
          </div>
        </aside>
        <section className="pane scroll">
          {!create && !item && <p className="placeholder">{request.pending ? '正在读取键…' : '选择一个键查看值和过期时间。'}</p>}
          {(create || item) && <div className="detail-stack">
            <div className="pane-heading redis-key-heading"><h2>{create ? '新建键' : item?.key || '（空键）'}</h2>
              {item && <div className="controls"><Button disabled={request.pending} onClick={() => open(item.key)}><RefreshCw size={13} />刷新</Button>
                <Button kind="danger" disabled={readOnly || request.pending} onClick={() => setConfirmDelete(true)}><Trash2 size={13} />删除键</Button></div>}
            </div>
            {create && <>
              <Field label="键名"><input className="input" autoFocus value={newKey} onChange={(event) => setNewKey(event.target.value)} /></Field>
              <Field label="数据类型"><select value={newType} onChange={(event) => {
                const next = event.target.value as RedisType;
                setNewType(next); setDraft(initialValues[next]);
              }}>{Object.keys(formats).map((entry) => <option key={entry}>{entry}</option>)}</select></Field>
            </>}
            {item && <div className="controls"><span className="data-type">{item.type}</span>
              <label className="controls">TTL（秒） <input type="number" min={-1} max={2147483647} step={1} className="input ttl-input" disabled={readOnly || request.pending}
                value={ttl} onChange={(event) => setTtl(event.target.value)} /></label>
              <Button disabled={readOnly || request.pending} onClick={() => changeTtl()}>更新 TTL</Button>
              <Button disabled={readOnly || request.pending} onClick={() => changeTtl(true)}>取消过期</Button>
            </div>}
            {item?.truncated && <Notice kind="warning" inline>当前值过大，仅显示部分内容。</Notice>}
            <Field label={type && type in formats ? formats[type as RedisType] : '值'}>
              <textarea className="value-editor" rows={10} value={draft} readOnly={!canEdit} spellCheck={false} onChange={(event) => setDraft(event.target.value)} />
            </Field>
            <div className="controls">
              <Button kind="primary" disabled={!canEdit || (create && !newKey)} onClick={save}>保存键值</Button>
              {type === 'string' && <Button disabled={request.pending} onClick={() => {
                try { setDraft(json(JSON.parse(draft))); request.setError(''); }
                catch { request.setError('当前值不是有效的 JSON。'); }
              }}>格式化 JSON</Button>}
              {request.pending && <Button onClick={() => void request.cancel()}><Square size={13} />取消</Button>}
            </div>
          </div>}
        </section>
      </div>
    </>}
    {mode === 'command' && (
      <div className="redis-cli">
        <div className="redis-cli-log scroll">
          {!commandLog.length && (
            <p className="placeholder">直接输入 Redis 命令执行，例如 <code>GET users:1</code>、<code>HGETALL session:42</code>（仍兼容 JSON 数组格式）。</p>
          )}
          {commandLog.map(entry => (
            <div key={entry.id} className="redis-cli-entry">
              <div className="redis-cli-prompt">
                <span>&gt; {entry.input}</span>
                <span className="pg-muted">{entry.durationMs} ms</span>
                <IconButton icon={Copy} label="复制结果" onClick={() => void bridge().writeClipboard(json(entry.output)).then(() => toast.success('已复制结果'))} />
              </div>
              <pre className="code-block">{json(entry.output)}</pre>
            </div>
          ))}
          <div ref={logEndRef} />
        </div>
        <form
          className="redis-cli-inputbar"
          onSubmit={event => { event.preventDefault(); runCommand(); }}
        >
          <span className="redis-cli-caret" aria-hidden="true">&gt;</span>
          <input
            className="input fill"
            aria-label="Redis 命令输入"
            placeholder='例如 GET users:1 或 SET "key" "hello world" EX 60'
            spellCheck={false}
            value={command}
            onChange={(event) => setCommand(event.target.value)}
            onKeyDown={event => {
              if (event.key === 'ArrowUp' && cmdHistory.length) {
                event.preventDefault();
                const nextIdx = Math.min(cmdHistory.length - 1, historyCursor + 1);
                setHistoryCursor(nextIdx);
                setCommand(cmdHistory[nextIdx]);
              } else if (event.key === 'ArrowDown') {
                event.preventDefault();
                if (historyCursor <= 0) {
                  setHistoryCursor(-1);
                  setCommand('');
                } else {
                  const nextIdx = historyCursor - 1;
                  setHistoryCursor(nextIdx);
                  setCommand(cmdHistory[nextIdx]);
                }
              }
            }}
          />
          <Button type="submit" kind="primary" disabled={request.pending}><Play size={13} />执行</Button>
          {request.pending && <Button onClick={() => void request.cancel()}><Square size={13} />取消</Button>}
          {commandLog.length > 0 && <Button onClick={() => setCommandLog([])}>清空</Button>}
        </form>
      </div>
    )}
    {confirmDelete && item && <Confirm title="删除 Redis 键" text={`确定删除「${item.key}」及其值？`}
      confirmLabel="删除键" onConfirm={deleteKey} onCancel={() => setConfirmDelete(false)} />}
  </>;
}
