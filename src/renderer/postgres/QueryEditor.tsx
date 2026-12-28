import { useEffect, useMemo, useRef, useState, type MouseEvent } from 'react';
import {
  AlignLeft,
  ChartNoAxesCombined,
  Check,
  Clock3,
  Download,
  FileCode2,
  ListTree,
  Play,
  PlayCircle,
  Plus,
  RotateCcw,
  Save,
  Search,
  Square,
  Trash2,
  X,
} from 'lucide-react';
import { bridge, Button, Confirm, Field, formatShortcut, IconButton, Notice, runAction, Table, toast, useRequest } from '../ui';
import { useContextMenu } from '../ContextMenu';
import { visibleDatabaseNames } from '../PostgresTree';
import { loadQueryDrafts, saveQueryDrafts } from '../layout-store';
import { tabCloseEntries } from '../tab-actions';
import { referencedRelations, statementAt, statementCount, statementRange, type SuggestionColumn } from './sql';
import { SqlCodeEditor, type SqlCodeEditorHandle } from './SqlCodeEditor';
import type { DbObject, Result } from './types';

type Query = { id: string; name: string; sql: string; savedId?: string; savedSql?: string; savedDatabase?: string; result?: Result; durationMs?: number };
type Stored = { id: string; name: string; sql: string; updatedAt: number };
type History = { createdAt: number; sql: string };

const newQuery = (name: string, sql = '', savedId?: string): Query => ({ id: crypto.randomUUID(), name, sql, savedId, savedSql: savedId ? sql : undefined });
const hasDraft = (query: Query) => query.savedSql === undefined ? !!query.sql.trim() : query.sql !== query.savedSql;

export function QueryEditor({
  sessionId: initialSessionId,
  database: initialDatabase,
  connectionId,
  schema: initialSchema,
  catalogRevision,
  readOnly: initialReadOnly,
  transaction,
  setTransaction,
  visible,
  newQuerySignal,
  onMetricsChange,
  onBusyChange,
  onDirtyChange,
  visibleDatabases,
}: {
  sessionId: string;
  database: string;
  connectionId?: string;
  visibleDatabases?: string[];
  schema?: string;
  catalogRevision: number;
  readOnly: boolean;
  transaction: boolean;
  setTransaction: (value: boolean) => void;
  visible: boolean;
  newQuerySignal?: number;
  onMetricsChange?: (metrics: { durationMs?: number; rows?: number }) => void;
  onBusyChange: (busy: boolean) => void;
  onDirtyChange: (dirty: boolean) => void;
}) {
  const request = useRequest();
  const storage = useRequest();
  const targetRequest = useRequest();
  const editorMenu = useContextMenu('SQL 编辑器操作');
  const [target, setTarget] = useState<{ id: string; database: string; schema?: string; readOnly: boolean }>();
  const ownedSession = useRef<string | undefined>(undefined);
  const mounted = useRef(true);
  const [databases, setDatabases] = useState<string[]>([]);
  const [databaseError, setDatabaseError] = useState('');
  const sessionId = target?.id ?? initialSessionId;
  const database = target?.database ?? initialDatabase;
  const schema = target ? target.schema : initialSchema;
  const readOnly = target?.readOnly ?? initialReadOnly;
  const targetBusy = targetRequest.pending;
  const [hasSelection, setHasSelection] = useState(false);
  const [cursorPosition, setCursorPosition] = useState(0);
  const tabMenu = useContextMenu('查询标签操作');
  const initialDrafts = useRef(loadQueryDrafts(connectionId, initialDatabase));
  const [queries, setQueries] = useState<Query[]>(() => initialDrafts.current?.queries ?? [newQuery('查询 1')]);
  const [active, setActive] = useState(() => initialDrafts.current?.activeId ?? queries[0].id);
  const [history, setHistory] = useState<History[]>(() => initialDrafts.current?.history ?? []);
  const [saved, setSaved] = useState<Stored[]>([]);
  const [panel, setPanel] = useState<'history' | 'saved'>();
  const [saveName, setSaveName] = useState<string>();
  const [confirm, setConfirm] = useState<string>();
  const [closing, setClosing] = useState<string[]>();
  const [formatting, setFormatting] = useState(false);
  const [slowPending, setSlowPending] = useState(false);
  const [editorHeight, setEditorHeight] = useState(210);
  const [resultFilter, setResultFilter] = useState('');
  const [catalog, setCatalog] = useState<{ database: string; objects: DbObject[]; schemas: string[] }>();
  const [columnCatalog, setColumnCatalog] = useState<{ key: string; entries: SuggestionColumn[] }>();
  const [sqlCatalogRevision, setSqlCatalogRevision] = useState(0);

  const editorRef = useRef<SqlCodeEditorHandle>(null);
  const layoutRef = useRef<HTMLDivElement>(null);
  const splitDrag = useRef<{ y: number; height: number } | null>(null);
  const next = useRef(2);
  const query = queries.find((item) => item.id === active) ?? queries[0];
  const metadata = catalog?.database === database ? catalog : undefined;

  const references = useMemo(() => metadata
    ? referencedRelations(query.sql, cursorPosition, metadata.objects, schema)
    : [], [cursorPosition, query.sql, metadata, schema]);

  const relations = JSON.stringify([...new Map(references.map(({ schema, name }) => [JSON.stringify([schema, name]), { schema, name }])).values()]);
  const columnsKey = JSON.stringify([database, relations, catalogRevision, sqlCatalogRevision]);
  const columns = columnCatalog?.key === columnsKey ? columnCatalog.entries : undefined;
  const missingRelation = request.error.match(/relation "([^"]+)" does not exist/i)?.[1];
  const relationSchemas = missingRelation && !missingRelation.includes('.')
    ? [...new Set(metadata?.objects.filter(object => object.name === missingRelation).map(object => object.schema))]
    : [];

  const errorPositionMatch = request.error.match(/(?:位置|position)[:：\s]+(\d+)/i);
  const errorPosition = errorPositionMatch ? Number(errorPositionMatch[1]) : undefined;

  const filteredRows = useMemo(() => {
    const result = query.result;
    if (!result) return [];
    const needle = resultFilter.trim().toLowerCase();
    if (!needle) return result.rows;
    return result.rows.filter(row =>
      row.some(cellVal => String(cellVal ?? '').toLowerCase().includes(needle)),
    );
  }, [query.result, resultFilter]);

  useEffect(() => () => {
    mounted.current = false;
    if (ownedSession.current) void bridge().close(ownedSession.current).catch(() => undefined);
  }, []);

  useEffect(() => {
    if (!visible || !connectionId) return;
    const id = crypto.randomUUID();
    let disposed = false;
    void bridge().listPostgresDatabases(connectionId, id).then(values => {
      if (!disposed) { setDatabases(values); setDatabaseError(''); }
    }, error => { if (!disposed) setDatabaseError(error instanceof Error ? error.message : '无法读取数据库列表。'); });
    return () => { disposed = true; void bridge().cancel(id).catch(() => undefined); };
  }, [visible, connectionId]);

  useEffect(() => {
    if (!visible || !connectionId || !database) return;
    const id = crypto.randomUUID();
    let disposed = false;
    void bridge().postgresCatalog(connectionId, database, 'completion', {}, id).then(value => {
      const { objects, schemas } = value as { objects: DbObject[]; schemas: { name: string }[] };
      if (!disposed) setCatalog({ database, objects, schemas: schemas.map(item => item.name) });
    }).catch(() => undefined);
    return () => { disposed = true; void bridge().cancel(id).catch(() => undefined); };
  }, [visible, connectionId, database, catalogRevision, sqlCatalogRevision]);

  useEffect(() => {
    if (!visible || !connectionId || !database || relations === '[]' || columnCatalog?.key === columnsKey) return;
    const id = crypto.randomUUID();
    let disposed = false;
    const timeout = window.setTimeout(() => {
      void bridge().postgresCatalog(connectionId, database, 'completionColumns', { relations: JSON.parse(relations) }, id).then(value => {
        if (!disposed) setColumnCatalog({ key: columnsKey, entries: (value as { columns: SuggestionColumn[] }).columns });
      }).catch(() => undefined);
    }, 100);
    return () => { disposed = true; window.clearTimeout(timeout); void bridge().cancel(id).catch(() => undefined); };
  }, [visible, connectionId, database, relations, columnsKey, columnCatalog?.key]);

  function switchTarget(nextDatabase: string, nextSchema?: string) {
    if (!connectionId || transaction || request.pending || storage.pending || targetBusy ||
      (nextDatabase === database && nextSchema === schema)) return;
    void targetRequest.execute(async id => {
      const isOriginal = initialDatabase === nextDatabase && initialSchema === nextSchema;
      if (isOriginal) return undefined;
      const opened = await bridge().open(connectionId, id, nextDatabase, nextSchema);
      if (!mounted.current) await bridge().close(opened.id).catch(() => undefined);
      return { ...opened, database: nextDatabase, schema: nextSchema };
    }, next => {
      const previous = ownedSession.current;
      ownedSession.current = next?.id;
      if (previous) void bridge().close(previous).catch(() => undefined);
      setTarget(next);
      setQueries(items => items.map(item => ({ ...item, result: undefined, durationMs: undefined })));
      if (nextDatabase !== database) setSaved([]);
      setSaveName(undefined);
      setConfirm(undefined);
      request.setError('');
    });
  }

  function change(patch: Partial<Query>, id = query.id) {
    setQueries((current) => current.map((item) => item.id === id ? { ...item, ...patch } : item));
  }

  function add(sql = '', title?: string, savedId?: string) {
    const query = { ...newQuery(title ?? `查询 ${next.current++}`, sql, savedId), savedDatabase: savedId ? database : undefined };
    setQueries((current) => [...current, query]);
    setActive(query.id);
    window.requestAnimationFrame(() => editorRef.current?.focus());
  }

  function closeRequested(ids: string[]) {
    if (request.pending && ids.includes(active)) return;
    if (queries.some(item => ids.includes(item.id) && hasDraft(item))) setClosing(ids);
    else close(ids);
  }

  function close(ids: string[]) {
    const remaining = queries.filter(item => !ids.includes(item.id));
    if (remaining.length) {
      setQueries(remaining);
      if (ids.includes(active)) setActive(remaining.at(-1)!.id);
    } else {
      const blank = newQuery(`查询 ${next.current++}`);
      setQueries([blank]);
      setActive(blank.id);
    }
    setClosing(undefined);
  }

  function loadSaved() {
    if (!connectionId || !database) return;
    void storage.execute(() => bridge().listQueries(connectionId, database), setSaved);
  }

  const dirty = queries.some(hasDraft);
  useEffect(() => { onDirtyChange(dirty); }, [dirty]);
  useEffect(() => () => onDirtyChange(false), []);

  useEffect(() => { onBusyChange(request.pending || targetBusy); }, [request.pending, targetBusy]);
  useEffect(() => () => onBusyChange(false), []);

  useEffect(() => { if (panel === 'saved') loadSaved(); }, [panel, connectionId, database]);

  useEffect(() => {
    saveQueryDrafts(connectionId, database, { activeId: active, queries, history });
  }, [connectionId, database, active, queries, history]);

  useEffect(() => {
    if (!newQuerySignal) return;
    add();
  }, [newQuerySignal]);

  useEffect(() => {
    if (!request.pending) {
      setSlowPending(false);
      return;
    }
    const timer = window.setTimeout(() => setSlowPending(true), 300);
    return () => window.clearTimeout(timer);
  }, [request.pending]);

  useEffect(() => {
    if (!visible) return;
    onMetricsChange?.(query.result ? { durationMs: query.durationMs, rows: query.result.rowCount } : {});
  }, [visible, query.result, query.durationMs]);

  function save() {
    if (!connectionId || !database || !saveName?.trim()) return;
    void storage.execute(() => bridge().saveQuery({
      id: query.savedDatabase === database ? query.savedId : undefined, name: saveName.trim(), sql: query.sql, database, connectionId,
    }), (item) => {
      change({ name: item.name, savedId: item.id, savedSql: item.sql, savedDatabase: database });
      setSaved((items) => [item, ...items.filter((entry) => entry.id !== item.id)]);
      setSaveName(undefined);
      toast.success('查询已保存在本机');
    });
  }

  function remove(item: Stored) {
    void storage.execute(() => bridge().deleteQuery(item.id), () => {
      setSaved((list) => list.filter((entry) => entry.id !== item.id));
      setQueries((current) => current.map((query) => query.savedId === item.id ? { ...query, savedId: undefined, savedSql: undefined } : query));
    });
  }

  function selectedSql() {
    const range = editorRef.current?.getSelectionRange();
    if (!range) return query.sql.trim();
    if (range.start !== range.end) return query.sql.slice(range.start, range.end).trim();
    return statementAt(query.sql, range.start) || query.sql.trim();
  }

  function showEditorMenu(event: MouseEvent<HTMLDivElement>) {
    const range = editorRef.current?.getSelectionRange() ?? { start: 0, end: 0 };
    const selection = query.sql.slice(range.start, range.end);
    const text = selectedSql();
    const blocked = request.pending || targetBusy || !text;
    const select = (start: number, end: number) => {
      editorRef.current?.focus();
      editorRef.current?.setSelectionRange(start, end);
      setHasSelection(start !== end);
    };
    editorMenu.show(event, [
      { label: selection ? '运行所选 SQL' : '运行当前语句', shortcut: formatShortcut(['mod', 'Enter']), disabled: blocked, action: () => execute('query', text) },
      { label: selection ? '解释所选 SQL' : '解释当前语句', disabled: blocked, action: () => execute('explain', text) },
      { label: selection ? '格式化所选 SQL' : '格式化 SQL', shortcut: formatShortcut(['mod', 'shift', 'F']), disabled: !query.sql.trim() || formatting,
        separator: true, action: () => void formatSql(selection ? range : undefined) },
      { label: '复制选区', disabled: !selection, action: () => {
        void bridge().writeClipboard(selection).then(
          () => toast.success('已复制所选 SQL'),
          () => toast.error('无法复制所选 SQL'),
        );
      } },
      { label: '选择当前语句', separator: true, disabled: !text, action: () => {
        const statement = statementRange(query.sql, range.start);
        select(statement.start, statement.end);
      } },
      { label: '全选', disabled: !query.sql, action: () => select(0, query.sql.length) },
    ]);
  }

  function execute(action: 'query' | 'explain', text = selectedSql(), analyze = false) {
    if (!text || request.pending || targetBusy) return;
    if (statementCount(text) > 1) {
      request.setError('一次可以执行一条 SQL，请缩小选区或将光标移到要执行的语句。');
      return;
    }
    setConfirm(undefined);
    setResultFilter('');
    change({ result: undefined, durationMs: undefined });
    setHistory((entries) => [{ createdAt: Date.now(), sql: text }, ...entries].slice(0, 100));
    const started = performance.now();
    void request.execute((id) => runAction<Result>(sessionId, action, { sql: text, analyze, autoSchema: !schema }, id), (result) => {
      const durationMs = Math.max(1, Math.round(performance.now() - started));
      change({ result, durationMs });
      setTransaction(result.transaction);
      if (action === 'query' && (/^(?:CREATE|ALTER|DROP)\b/i.test(result.command) || /^\s*CREATE\b/i.test(text))) {
        setSqlCatalogRevision(value => value + 1);
        window.dispatchEvent(new CustomEvent('postgres-table-changed', { detail: { connectionId, database } }));
      }
    });
  }

  async function formatSql(range?: { start: number; end: number }) {
    if (!query.sql.trim()) return;
    setFormatting(true);
    try {
      const { format } = await import('sql-formatter');
      const input = range ? query.sql.slice(range.start, range.end) : query.sql;
      const formatted = format(input, { language: 'postgresql', keywordCase: 'upper' });
      const sql = range ? query.sql.slice(0, range.start) + formatted + query.sql.slice(range.end) : formatted;
      setQueries((current) => current.map((item) => item.id === query.id && item.sql === query.sql
        ? { ...item, sql } : item));
      if (range) {
        window.requestAnimationFrame(() => editorRef.current?.setSelectionRange(range.start, range.start + formatted.length));
      }
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '无法格式化此 SQL');
    } finally {
      setFormatting(false);
    }
  }

  function transact(operation: 'begin' | 'commit' | 'rollback') {
    void request.execute((id) => runAction<{ transaction: boolean }>(sessionId, 'transaction', { operation }, id),
      (response) => {
        setTransaction(response.transaction);
        toast.info(operation === 'begin' ? '已开启事务' : operation === 'commit' ? '事务已提交' : '事务已回滚');
      });
  }

  function exportResult() {
    const result = query.result;
    if (result) void request.execute(() => bridge().exportCsv(result.headers, result.rows),
      (saved) => { if (saved) toast.success('查询结果已导出为 CSV'); });
  }

  return (
    <div className="pg-query query-layout" hidden={!visible} ref={layoutRef}>
      <div className="pg-query-tabs" aria-label="查询标签">
        {queries.map(entry => {
          const entries = () => tabCloseEntries(queries.map(item => item.id), entry.id, closeRequested, request.pending ? active : undefined);
          return (
            <div className={entry.id === active ? 'pg-query-tab active' : 'pg-query-tab'} key={entry.id}>
              <button
                type="button"
                aria-pressed={entry.id === active}
                onContextMenu={event => tabMenu.show(event, entries())}
                onKeyDown={event => {
                  if (event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10')) return;
                  event.preventDefault();
                  tabMenu.open(event.currentTarget, entries());
                }}
                onClick={() => {
                  if (request.pending) return;
                  setActive(entry.id);
                }}
              >
                <FileCode2 size={13} />
                {entry.name}
                {hasDraft(entry) && <span className="pg-query-dirty" aria-label="未保存" />}
              </button>
              <IconButton icon={X} label={`关闭 ${entry.name}`} disabled={request.pending && entry.id === active} onClick={() => closeRequested([entry.id])} />
            </div>
          );
        })}
        <IconButton icon={Plus} label="新建查询" disabled={request.pending} onClick={() => add()} />
      </div>

      <div className="pg-commandbar toolbar" role="group" aria-label="SQL 工具栏">
        <div className="command-group">
          <Button
            kind="primary"
            size="sm"
            aria-label="运行 SQL"
            title={`${hasSelection ? '运行所选 SQL' : '运行 SQL'} (${formatShortcut(['mod', 'Enter'])})`}
            disabled={request.pending || targetBusy || !query.sql.trim()}
            onClick={() => execute('query')}
          >
            <Play size={13} />{hasSelection ? '运行选区' : '运行'}
          </Button>
          {request.pending && <Button size="sm" onClick={() => void request.cancel()}><Square size={12} />取消</Button>}
          <IconButton icon={ListTree} label="查看执行计划（EXPLAIN）" disabled={request.pending || targetBusy || !query.sql.trim()} onClick={() => execute('explain')} />
          <IconButton icon={ChartNoAxesCombined} label="执行并分析（ANALYZE）" disabled={request.pending || targetBusy || !query.sql.trim() || readOnly} onClick={() => setConfirm(selectedSql())} />
        </div>

        <div className="command-group">
          <IconButton icon={AlignLeft} label={`格式化 SQL (${formatShortcut(['mod', 'shift', 'F'])})`} disabled={formatting || !query.sql.trim()} onClick={() => void formatSql()} />
          <IconButton icon={Save} label={`保存查询 (${formatShortcut(['mod', 'S'])})`} disabled={!connectionId || !query.sql.trim()} onClick={() => setSaveName(query.name)} />
          <IconButton icon={Clock3} label="查询历史" aria-pressed={panel === 'history'} onClick={() => setPanel(panel === 'history' ? undefined : 'history')} />
          {connectionId && <IconButton icon={FileCode2} label="已保存的查询" aria-pressed={panel === 'saved'} onClick={() => setPanel(panel === 'saved' ? undefined : 'saved')} />}
        </div>

        <span className="spacer" />

        {connectionId && (
          <div className="pg-query-target" role="group" aria-label="查询目标">
            <select
              aria-label="查询数据库"
              title={databaseError || '查询数据库'}
              value={database}
              disabled={transaction || request.pending || targetBusy || storage.pending}
              onChange={event => switchTarget(event.target.value)}
            >
              {[...new Set([database, ...visibleDatabaseNames(databases, { visibleDatabases })])].map(name => <option key={name} value={name}>{name}</option>)}
            </select>
            <select
              aria-label="查询 Schema"
              title={transaction ? '请先结束当前事务' : '查询 Schema'}
              value={schema ?? ''}
              disabled={transaction || request.pending || targetBusy || storage.pending}
              onChange={event => switchTarget(database, event.target.value || undefined)}
            >
              <option value="">自动 Schema</option>
              {[...new Set([...(schema ? [schema] : []), ...metadata?.schemas ?? []])].map(name => <option key={name} value={name}>{name}</option>)}
            </select>
            {targetBusy && <span className="pg-muted" role="status">正在连接…</span>}
            {target && readOnly && <span className="pg-muted">只读</span>}
          </div>
        )}

        <div className="command-group">
          {transaction ? (
            <>
              <span className="status-pill tx">事务中</span>
              <IconButton icon={Check} label="提交事务" disabled={request.pending} onClick={() => transact('commit')} />
              <IconButton icon={RotateCcw} label="回滚事务" disabled={request.pending} onClick={() => transact('rollback')} />
            </>
          ) : (
            <IconButton icon={PlayCircle} label="开始事务" disabled={request.pending || targetBusy} onClick={() => transact('begin')} />
          )}
        </div>
      </div>

      {(targetRequest.error || request.error || storage.error) && (
        <Notice kind="error">
          {targetRequest.error || request.error || storage.error}
          {!!relationSchemas.length && (
            <span className="pg-schema-hint">
              可尝试 {relationSchemas.slice(0, 3).map(name => (
                <code key={name}>{[name, missingRelation!].map(value => '"' + value.replaceAll('"', '""') + '"').join('.')}</code>
              ))}
            </span>
          )}
        </Notice>
      )}

      {saveName !== undefined && (
        <form className="pg-inline-form" onSubmit={(event) => { event.preventDefault(); save(); }}>
          <Field label="查询名称"><input className="input" autoFocus maxLength={160} value={saveName} onChange={(event) => setSaveName(event.target.value)} /></Field>
          <Button type="submit" kind="primary" disabled={storage.pending || !saveName.trim()}>保存到本机</Button>
          <Button onClick={() => setSaveName(undefined)}>取消</Button>
        </form>
      )}

      {panel && (
        <div className="pg-query-library">
          {panel === 'history' && (history.length ? history.map((item, index) => (
            <div className="pg-library-row" key={index}>
              <button type="button" onClick={() => add(item.sql)}>{item.sql.slice(0, 200)}</button>
              <time>{new Date(item.createdAt).toLocaleTimeString()}</time>
            </div>
          )) : <p className="placeholder">此工作区还没有查询历史。</p>)}
          {panel === 'saved' && (saved.length ? saved.map((item) => (
            <div className="pg-library-row" key={item.id}>
              <button type="button" onClick={() => add(item.sql, item.name, item.id)}>{item.name}</button>
              <IconButton icon={Trash2} label={`删除保存的查询 ${item.name}`} disabled={storage.pending} onClick={() => remove(item)} />
            </div>
          )) : <p className="placeholder">{storage.pending ? '正在读取…' : '此数据库还没有保存的查询。'}</p>)}
        </div>
      )}

      <div className="pg-editor" style={{ height: `${editorHeight}px` }}>
        <SqlCodeEditor
          key={query.id}
          ref={editorRef}
          value={query.sql}
          onChange={sql => change({ sql })}
          onSelectionChange={(selected, pos) => {
            setHasSelection(selected);
            setCursorPosition(pos);
          }}
          onCursorContext={setCursorPosition}
          onExecute={() => execute('query')}
          onFormat={() => void formatSql()}
          onSave={() => { if (connectionId && query.sql.trim()) setSaveName(query.name); }}
          onContextMenu={showEditorMenu}
          objects={metadata?.objects ?? []}
          schemas={metadata?.schemas ?? []}
          schema={schema}
          columns={columns}
          errorPosition={errorPosition}
        />
      </div>

      <div
        className="pg-row-divider"
        role="separator"
        aria-orientation="horizontal"
        aria-label="调整编辑器高度"
        onPointerDown={event => {
          splitDrag.current = { y: event.clientY, height: editorHeight };
          event.currentTarget.setPointerCapture(event.pointerId);
        }}
        onPointerMove={event => {
          if (!splitDrag.current) return;
          const maxHeight = Math.max(180, (layoutRef.current?.clientHeight ?? 600) - 180);
          setEditorHeight(Math.min(maxHeight, Math.max(100, splitDrag.current.height + event.clientY - splitDrag.current.y)));
        }}
        onPointerUp={() => { splitDrag.current = null; }}
        onLostPointerCapture={() => { splitDrag.current = null; }}
      />

      <div className="pg-result-heading pane-heading">
        <h2>查询结果</h2>
        <div className="controls">
          {query.result && (
            <>
              <span className="pg-muted">
                {query.result.command} · {query.result.rowCount} 行
                {query.durationMs !== undefined ? ` · ${query.durationMs} ms` : ''}
                {query.result.truncated ? ' · 已截断' : ''}
              </span>
              {query.result.rows.length > 0 && (
                <label className="pg-result-filter">
                  <Search size={12} aria-hidden />
                  <input
                    className="input"
                    type="search"
                    aria-label="过滤查询结果"
                    placeholder="过滤当前结果…"
                    value={resultFilter}
                    onChange={event => setResultFilter(event.target.value)}
                  />
                </label>
              )}
            </>
          )}
          {query.result?.resolvedRelation && <span className="pg-muted" title={query.result.resolvedRelation}>已定位 {query.result.resolvedRelation}</span>}
          <IconButton icon={Download} label="导出查询结果为 CSV" disabled={request.pending || !query.result?.headers.length} onClick={exportResult} />
        </div>
      </div>

      <div className="scroll query-results">
        {query.result ? (
          <Table
            headers={query.result.headers}
            rows={filteredRows}
            empty={resultFilter ? '没有匹配过滤条件的结果行。' : '语句执行完成，没有返回数据行。'}
          />
        ) : (
          <p className="placeholder">{slowPending ? '正在执行查询…' : `运行 SQL 后，结果会显示在这里（${formatShortcut(['mod', 'Enter'])}）。`}</p>
        )}
      </div>

      {confirm !== undefined && (
        <Confirm
          title="执行并分析查询"
          text="PostgreSQL 会实际执行该语句。写入语句可能修改数据。"
          confirmLabel="执行并分析"
          onConfirm={() => execute('explain', confirm, true)}
          onCancel={() => setConfirm(undefined)}
        />
      )}
      {tabMenu.element}
      {editorMenu.element}
      {closing && (
        <Confirm
          title="关闭查询标签"
          text="关闭标签会丢弃所选标签内未保存的 SQL 和查询结果。"
          confirmLabel="关闭标签"
          onConfirm={() => close(closing)}
          onCancel={() => setClosing(undefined)}
        />
      )}
    </div>
  );
}
