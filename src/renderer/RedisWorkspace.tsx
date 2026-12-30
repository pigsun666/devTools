import { useEffect, useRef, useState } from 'react';
import { Copy, FolderTree, List, Play, Plus, RefreshCw, Search, Square, Trash2 } from 'lucide-react';
import { Button, Confirm, copyText, Field, IconButton, Notice, json, runAction, useRequest } from './ui';

import { isTauriWorkbench as native } from './tauri-bridge';
import { RedisDiagnostics, RedisMembers, type RedisItem, type Diagnostic } from './RedisTools';

type RedisType = 'string' | 'hash' | 'list' | 'set' | 'zset';
type Database = { database: number; cluster: boolean };
type BatchResult = { total: number; changed: number; failed: { key: string; reason: string }[] };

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
  const [mode, setMode] = useState<'keys' | 'command' | Diagnostic>('keys');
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

  const [db, setDb] = useState<Database>();
  const [target, setTarget] = useState('');
  const [renaming, setRenaming] = useState(false);
  const [memberView, setMemberView] = useState(true);
  const [batch, setBatch] = useState(false);
  const [checked, setChecked] = useState<string[]>([]);
  const [batchTtl, setBatchTtl] = useState('3600');
  const [operation, setOperation] = useState<'batchDelete' | 'batchTtl'>();
  const [failure, setFailure] = useState('');
  const [expireNow, setExpireNow] = useState(false);
  const databaseRequest = useRequest();
  const busy = request.pending || searchRequest.pending || databaseRequest.pending;
  const guarded = native && db ? { expectedDatabase: db.database } : {};

  function switchDb() {
    if (!db || busy || !/^\d{1,6}$/.test(target) || Number(target) === db.database) return;
    void databaseRequest.execute(id => runAction<Database>(sessionId, 'select', { ...guarded, database: Number(target) }, id), next => {
      setDb(next); setTarget(String(next.database)); setKeys([]); setItem(undefined); setCreate(false);
      setChecked([]); setBatch(false); setRenaming(false); setMessage(''); setFailure(''); request.setError('');
      setCommandLog([]); setCmdHistory([]); setCommand('PING'); setHistoryCursor(-1);
      scan();
    });
  }

  function batchChange() {
    if (!operation || readOnly || !checked.length) return;
    setOperation(undefined); setFailure(''); setMessage('');
    void request.execute(id => runAction<BatchResult>(sessionId, operation, { ...guarded, keys: checked, ttl: Number(batchTtl) }, id), result => {
      setMessage('已更改 ' + result.changed + ' / ' + result.total + ' 个键。');
      if (result.failed.length) setFailure(result.failed.length + ' 个键失败，首个错误为「' + result.failed[0].key + '」' + result.failed[0].reason);
      setChecked([]); setBatch(false); setItem(undefined); setCreate(false); scan();
    });
  }

  function rename() {
    if (!item || readOnly || newKey === item.key) return;
    void request.execute(async id => {
      await runAction(sessionId, 'rename', { ...guarded, key: item.key, newKey }, id);
      return runAction<RedisItem>(sessionId, 'get', { key: newKey }, id);
    }, next => { receive(next); setMessage('键名已更新。'); scan(); });
  }

  function scan(next = false) {
    const match = next ? searchedPattern : pattern.trim() || '*';
    if (!next) {
      setChecked([]);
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

  useEffect(() => {
    if (native) void databaseRequest.execute(id => runAction<Database>(sessionId, 'database', {}, id), next => {
      setDb(next); setTarget(String(next.database));
    });
    scan();
  }, []);

  function receive(value: RedisItem) {
    setRenaming(false);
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

  function open(key: string, cursor?: string) {
    if (!cursor) setMemberView(true);
    setMessage('');
    void request.execute((id) => runAction<RedisItem>(sessionId, 'get', { key, cursor, ...guarded }, id), receive);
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
      await runAction(sessionId, 'save', { ...guarded, key, type, value, create }, id);
      return runAction<RedisItem>(sessionId, 'get', { key }, id);
    }, (next) => {
      receive(next);
      setMessage('键值已保存。');
      if (create && searchedPattern === '*') setKeys((current) => current.includes(key) ? current : [key, ...current]);
    });
  }

  function changeTtl(permanent = false, confirmed = false) {
    if (!item || readOnly) return;
    const value = permanent ? -1 : Number(ttl);
    if ((!permanent && ttl.trim() === '') || !Number.isSafeInteger(value) || value < -1 || value > 2147483647) {
      request.setError('TTL 请输入 0–2147483647 秒，或输入 -1 取消过期。');
      return;
    }
    if (!confirmed && value === 0) { setExpireNow(true); return; }
    void request.execute(async (id) => {
      await runAction(sessionId, 'ttl', { ...guarded, key: item.key, ttl: value }, id);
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
    void request.execute((id) => runAction(sessionId, 'delete', { ...guarded, key: item.key }, id), () => {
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
    void request.execute((id) => runAction<{ result: unknown }>(sessionId, 'command', { ...guarded, args }, id), (value) => {
      const durationMs = Math.max(1, Math.round(performance.now() - started));
      setCommandLog(prev => [...prev.slice(-49), { id: crypto.randomUUID(), input: raw, output: value.result, durationMs }]);
      setCommand('');
      window.requestAnimationFrame(() => logEndRef.current?.scrollIntoView({ block: 'nearest' }));
    });
  }

  const type = create ? newType : item?.type;
  const canEdit = !readOnly && (create || item?.editable) && !request.pending;

  const collection = native && item?.total !== undefined;
  const validTtl = /^(-1|\d+)$/.test(batchTtl) && Number(batchTtl) <= 2147483647;
  return <>
    <div className="section-tabs redis-tabs" aria-label="Redis 视图">
      <button type="button" aria-pressed={mode === 'keys'} onClick={() => setMode('keys')}>键浏览器</button>
      <button type="button" aria-pressed={mode === 'command'} onClick={() => setMode('command')}>命令台</button>
      {native && <>
        {([['status', '服务状态'], ['slowlog', '慢查询'], ['memory', '内存分析']] as const).map(([id, name]) =>
          <button key={id} type="button" aria-pressed={mode === id} disabled={busy} onClick={() => { setMode(id); setMessage(''); }}>{name}</button>)}
        {db && <span className="redis-db-label">DB {db.database}{db.cluster ? ' · Cluster' : ''}</span>}
      </>}
    </div>
    {databaseRequest.error && <Notice kind="error">{databaseRequest.error}</Notice>}
    {failure && <Notice kind="error">{failure}</Notice>}
    {request.error && <Notice kind="error">{request.error}</Notice>}
    {message && <Notice kind="success">{message}</Notice>}
    {mode === 'keys' && <>
      {db && !db.cluster && <form className="toolbar redis-db" onSubmit={event => { event.preventDefault(); switchDb(); }}>
        <label className="controls">数据库<input aria-label="数据库编号" type="number" min={0} max={999999} step={1} required className="input"
          value={target} onChange={event => setTarget(event.target.value)} /></label>
        <Button type="submit" disabled={busy || !target || Number(target) === db.database}>切换数据库</Button>
        <span className="meta">仅切换当前会话</span>
      </form>}
      <form className="toolbar" onSubmit={(event) => { event.preventDefault(); scan(); }}>
        <input className="input fill" aria-label="键名匹配模式" value={pattern} onChange={(event) => setPattern(event.target.value)} placeholder="例如 users:*" />
        <Button type="submit" disabled={searchRequest.pending}><Search size={14} />搜索</Button>
        {searchRequest.pending && <Button onClick={() => void searchRequest.cancel()}><Square size={13} />取消扫描</Button>}
        <Button aria-pressed={tree} onClick={() => setTree((value) => !value)}>{tree ? <FolderTree size={14} /> : <List size={14} />}{tree ? '树视图' : '列表视图'}</Button>
        {native && <Button aria-pressed={batch} disabled={busy || readOnly} onClick={() => {
          setBatch(!batch); setChecked([]); setMessage(''); setFailure('');
        }}>{batch ? '退出批量' : '批量管理'}</Button>}
        <Button kind="primary" disabled={readOnly || busy || batch} onClick={() => {
          setCreate(true); setItem(undefined); setNewKey(''); setNewType('string'); setDraft(''); setMessage(''); request.setError('');
        }}><Plus size={14} />新建键</Button>
      </form>
      {batch && <div className="toolbar">
        <Button disabled={busy} onClick={() => setChecked(checked.length ? [] : keys.slice(0, 500))}>
          {checked.length ? '取消选择' : keys.length > 500 ? '选择前 500 个' : '全选已加载'}</Button>
        <span className="meta">已选 {checked.length} 个</span>
        <label className="controls">TTL（秒）<input aria-label="批量 TTL 秒数" className="input ttl-input" type="number" min={-1}
          max={2147483647} step={1} value={batchTtl} onChange={event => setBatchTtl(event.target.value)} /></label>
        <Button disabled={readOnly || busy || !checked.length || !validTtl} onClick={() => setOperation('batchTtl')}>批量 TTL</Button>
        <Button kind="danger" disabled={readOnly || busy || !checked.length} onClick={() => setOperation('batchDelete')}>批量删除</Button>
      </div>}
      {searchRequest.error && <Notice kind="error">{searchRequest.error}</Notice>}
      {scanTruncated && <Notice kind="warning">已达到本次扫描上限。可以缩小搜索范围。</Notice>}
      <div className="workspace-split">
        <aside className="pane" aria-label="Redis 键">
          <div className="pane-heading"><h2>键</h2><span className="meta">{keys.length} 个已加载</span></div>
          <div className="scroll tree">
            {keys.length === 0 && <p className="placeholder">{searchRequest.pending ? '正在扫描…' : searched && !cursor ? '没有匹配的键。' : '此批次没有匹配的键。'}</p>}
            {batch ? keys.map(key => <label className="redis-check" key={key}>
              <input type="checkbox" checked={checked.includes(key)} disabled={busy || (!checked.includes(key) && checked.length >= 500)}
                onChange={event => setChecked(event.target.checked ? [...checked, key] : checked.filter(k => k !== key))} />
              {key || '（空键）'}</label>) : tree ? <KeyTree keys={keys} selected={item?.key} onSelect={open} /> : keys.map((key) => <button type="button" key={key}
              className={item?.key === key ? 'selected' : undefined} onClick={() => open(key)}>{key || '（空键）'}</button>)}
            {cursor && <div className="key-load"><Button disabled={searchRequest.pending} onClick={() => scan(true)}>加载更多</Button></div>}
          </div>
        </aside>
        <section className="pane scroll">
          {!create && !item && <p className="placeholder">{request.pending ? '正在读取键…' : '选择一个键查看值和过期时间。'}</p>}
          {(create || item) && <div className="detail-stack">
            <div className="pane-heading redis-key-heading"><h2>{create ? '新建键' : item?.key || '（空键）'}</h2>
              {item && <div className="controls">
                {native && <Button disabled={readOnly || busy} onClick={() => { setNewKey(item.key); setRenaming(!renaming); }}>重命名</Button>}
                <Button disabled={request.pending} onClick={() => open(item.key)}><RefreshCw size={13} />刷新</Button>
                <Button kind="danger" disabled={readOnly || request.pending} onClick={() => setConfirmDelete(true)}><Trash2 size={13} />删除键</Button></div>}
            </div>
            {renaming && item && <form className="controls" onSubmit={event => { event.preventDefault(); rename(); }}>
              <input className="input fill" aria-label="新键名" autoFocus value={newKey} onChange={event => setNewKey(event.target.value)} />
              <Button type="submit" disabled={readOnly || busy || newKey === item.key || !newKey}>确认重命名</Button>
              <Button onClick={() => setRenaming(false)}>取消</Button>
            </form>}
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
            {collection && <div className="controls">
              <Button aria-pressed={memberView} onClick={() => setMemberView(true)}>成员表格</Button>
              <Button aria-pressed={!memberView} onClick={() => setMemberView(false)}>JSON 编辑</Button>
            </div>}
            {collection && memberView && item ? <RedisMembers item={item} disabled={readOnly} pending={busy} page={cursor => open(item.key, cursor)}
              update={mutation => {
                if (busy || readOnly) return;
                void request.execute(async id => {
                  await runAction(sessionId, 'member', { ...guarded, key: item.key, type: item.type, ...mutation }, id);
                  return runAction<RedisItem>(sessionId, 'get', { key: item.key, cursor: mutation.op === 'edit' && item.type === 'list' ? item.start : undefined }, id);
                }, next => { receive(next); if (next.type !== 'none') setMessage('成员已更新。'); });
              }} /> : <>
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
            </>}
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
                <IconButton icon={Copy} label="复制结果" onClick={() => copyText(json(entry.output), '已复制结果')} />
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
    {mode !== 'command' && mode !== 'keys' && <RedisDiagnostics key={mode} sessionId={sessionId} mode={mode} keys={keys}
      open={key => { setMode('keys'); open(key); }} />}
    {expireNow && <Confirm title="立即过期" text="TTL 为 0 会立即删除此键。" confirmLabel="立即过期"
      onConfirm={() => { setExpireNow(false); changeTtl(false, true); }} onCancel={() => setExpireNow(false)} />}
    {operation && <Confirm title={operation === 'batchDelete' ? '批量删除键' : '批量更新 TTL'}
      text={'对当前 DB ' + db?.database + ' 中选中的 ' + checked.length + ' 个键执行' +
        (operation === 'batchDelete' || Number(batchTtl) === 0 ? '立即删除' : Number(batchTtl) < 0 ? '取消过期' : '设置 ' + batchTtl + ' 秒后过期') +
        '？操作逐键生效，无法统一回滚。'}
      code={checked.slice(0, 5).join('\n') + (checked.length > 5 ? '\n…' : '')}
      confirmLabel="确认执行" onConfirm={batchChange} onCancel={() => setOperation(undefined)} />}
    {confirmDelete && item && <Confirm title="删除 Redis 键" text={`确定删除「${item.key}」及其值？`}
      confirmLabel="删除键" onConfirm={deleteKey} onCancel={() => setConfirmDelete(false)} />}
  </>;
}
