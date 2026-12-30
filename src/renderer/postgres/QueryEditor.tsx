import { isPgPrototype } from '../tauri-bridge';
import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent } from 'react';
import {
  AlignLeft,
  ChartNoAxesCombined,
  Check,
  ChevronsRight,
  Clock3,
  Copy,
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
import { formatQueryCell, formatQueryText } from '../../shared/query-text';
import { bridge, Button, Confirm, Field, formatShortcut, IconButton, Notice, runAction, Table, toast, useRequest, writeClipboard } from '../ui';
import { useContextMenu } from '../ContextMenu';
import { visibleDatabaseNames } from '../PostgresTree';
import {
  appendQueryHistory, loadQueryDrafts, loadQueryHistory, moveQueryDrafts, saveQueryDrafts, serializeQueryDrafts, type QueryHistoryEntry,
} from '../layout-store';
import { tabCloseEntries } from '../tab-actions';
import { referencedRelations, statementAt, statementCount, statementRange, type SuggestionColumn } from './sql';
import { SqlCodeEditor, type SqlCodeEditorHandle } from './SqlCodeEditor';
import type { DbObject, Result, ScriptResult } from './types';

type QueryScript = Omit<ScriptResult, 'outcome'> & { outcome: ScriptResult['outcome'] | 'unknown' };
type Query = {
  id: string; name: string; sql: string; savedId?: string; savedSql?: string; savedDatabase?: string;
  result?: Result; script?: QueryScript; exported?: boolean; durationMs?: number;
};
type SqlSelection = { text: string; start: number };
type Stored = { id: string; name: string; sql: string; updatedAt: number };

const outcomeLabels = { committed: '已提交', rolledBack: '已回滚', pending: '事务待提交', unknown: '连接中断，事务状态未知' };
const newQuery = (name: string, sql = '', savedId?: string): Query => ({ id: crypto.randomUUID(), name, sql, savedId, savedSql: savedId ? sql : undefined });
const hasDraft = (query: Query) => query.savedSql === undefined ? !!query.sql.trim() : query.sql !== query.savedSql;

export function QueryEditor({
  sessionId: initialSessionId,
  baseDisconnected,
  baseLost,
  database: initialDatabase,
  draftScope,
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
  baseDisconnected?: boolean;
  baseLost?: boolean;
  database: string;
  draftScope: string;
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
  onDirtyChange: (dirty: boolean, target?: string, lost?: boolean) => void;
}) {
  const request = useRequest();
  const storage = useRequest();
  const targetRequest = useRequest();
  const editorMenu = useContextMenu('SQL 编辑器操作');
  const [target, setTarget] = useState<{ id: string; database: string; schema?: string; readOnly: boolean; lost?: boolean }>();
  const ownedSession = useRef<string | undefined>(undefined);
  const lostSession = useRef<string | undefined>(undefined);
  const lostDuringOpen = useRef<Set<string> | undefined>(undefined);
  const mounted = useRef(true);
  const [databases, setDatabases] = useState<string[]>([]);
  const [databaseError, setDatabaseError] = useState('');
  const sessionId = target?.id ?? initialSessionId;
  const database = target?.database ?? initialDatabase;
  const schema = target ? target.schema : initialSchema;
  const readOnly = target?.readOnly ?? initialReadOnly;
  const targetBusy = targetRequest.pending;
  const disconnected = target ? !!target.lost : !!baseLost;
  const executionBlocked = disconnected || request.pending || targetBusy;
  const [hasSelection, setHasSelection] = useState(false);
  const [cursorPosition, setCursorPosition] = useState(0);
  const tabMenu = useContextMenu('查询标签操作');
  const [initialDrafts] = useState(() => {
    if (!connectionId || !initialDatabase) return;
    try {
      return loadQueryDrafts(connectionId, initialDatabase, draftScope);
    } catch {
      return null;
    }
  });
  const [draftError, setDraftError] = useState(initialDrafts === null ? '无法读取本地查询草稿，已暂停自动保存，请另存当前内容。' : '');
  const [queries, setQueries] = useState<Query[]>(() => initialDrafts?.queries ?? [newQuery('查询 1')]);
  const [active, setActive] = useState(() => initialDrafts?.activeId ?? queries[0].id);
  const snapshot = useMemo(() => serializeQueryDrafts(active, queries), [active, queries]);
  const storedDraft = useRef({ scope: draftScope, snapshot });
  const [history, setHistory] = useState<QueryHistoryEntry[]>([]);
  const [saved, setSaved] = useState<Stored[]>([]);
  const [panel, setPanel] = useState<'history' | 'saved'>();
  const [saveName, setSaveName] = useState<string>();
  const [confirm, setConfirm] = useState<SqlSelection>();
  const [closing, setClosing] = useState<string[]>();
  const [formatting, setFormatting] = useState(false);
  const [slowPending, setSlowPending] = useState(false);
  const [editorHeight, setEditorHeight] = useState(210);
  const [resultFilter, setResultFilter] = useState('');
  const [catalog, setCatalog] = useState<{ database: string; objects: DbObject[]; schemas: string[] }>();
  const [columnCatalog, setColumnCatalog] = useState<{ key: string; entries: SuggestionColumn[] }>();
  const [sqlCatalogRevision, setSqlCatalogRevision] = useState(0);
  const pendingCatalogChange = useRef(false);

  const editorRef = useRef<SqlCodeEditorHandle>(null);
  const layoutRef = useRef<HTMLDivElement>(null);
  const splitDrag = useRef<{ y: number; height: number } | null>(null);
  const next = useRef((initialDrafts?.queries.length ?? 1) + 1);
  const query = queries.find((item) => item.id === active) ?? queries[0];
  const { script, result } = query;
  const resultIndex = script && result ? script.results.indexOf(result) : 0;
  const preview = !!script && !!result?.truncated;
  const exported = query.exported && script && resultIndex === script.results.length - 1;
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
  const scriptLine = request.error.match(/第\s*\d+\s*条（第\s*(\d+)\s*行）/)?.[1];
  const errorPosition = scriptLine
    ? query.sql.split(/\r\n|[\r\n]/, Number(scriptLine) - 1).reduce((offset, line) => offset + line.length + 1, 1)
    : errorPositionMatch ? Number(errorPositionMatch[1]) : undefined;

  const filteredRows = useMemo(() => {
    if (!result) return [];
    const needle = resultFilter.trim().toLowerCase();
    if (!needle) return result.rows;
    return result.rows.filter(row =>
      row.some(cellVal => String(cellVal ?? '').toLowerCase().includes(needle)),
    );
  }, [result, resultFilter]);

  useEffect(() => { setResultFilter(''); request.setError(''); }, [active]);

  useEffect(() => () => {
    mounted.current = false;
    if (ownedSession.current) void bridge().close(ownedSession.current).catch(() => undefined);
  }, []);

  useEffect(() => bridge().onPostgresSessionLost(id => {
    lostDuringOpen.current?.add(id);
    if (id !== (ownedSession.current ?? initialSessionId)) return;
    lostSession.current = id;
    if (ownedSession.current) setTarget(current => current?.id === id ? { ...current, lost: true } : current);
  }), [initialSessionId]);

  useEffect(() => {
    if (!disconnected) return;
    finishTransaction('unknown');
    setTransaction(false);
    setConfirm(undefined);
    setCatalog(undefined);
    setColumnCatalog(undefined);
  }, [disconnected]);

  useEffect(() => {
    if (!visible || !connectionId || disconnected) return;
    const id = crypto.randomUUID();
    let disposed = false;
    void bridge().listPostgresDatabases(connectionId, id).then(values => {
      if (!disposed) { setDatabases(values); setDatabaseError(''); }
    }, error => { if (!disposed) setDatabaseError(error instanceof Error ? error.message : '无法读取数据库列表。'); });
    return () => { disposed = true; void bridge().cancel(id).catch(() => undefined); };
  }, [visible, connectionId, disconnected]);

  useEffect(() => {
    if (!visible || !connectionId || disconnected || !database) return;
    const id = crypto.randomUUID();
    let disposed = false;
    void bridge().postgresCatalog(connectionId, database, 'completion', {}, id).then(value => {
      const { objects, schemas } = value as { objects: DbObject[]; schemas: { name: string }[] };
      if (!disposed) setCatalog({ database, objects, schemas: schemas.map(item => item.name) });
    }).catch(() => undefined);
    return () => { disposed = true; void bridge().cancel(id).catch(() => undefined); };
  }, [visible, connectionId, disconnected, database, catalogRevision, sqlCatalogRevision]);

  useEffect(() => {
    if (!visible || !connectionId || disconnected || !database || relations === '[]' || columnCatalog?.key === columnsKey) return;
    const id = crypto.randomUUID();
    let disposed = false;
    const timeout = window.setTimeout(() => {
      void bridge().postgresCatalog(connectionId, database, 'completionColumns', { relations: JSON.parse(relations) }, id).then(value => {
        if (!disposed) setColumnCatalog({ key: columnsKey, entries: (value as { columns: SuggestionColumn[] }).columns });
      }).catch(() => undefined);
    }, 100);
    return () => { disposed = true; window.clearTimeout(timeout); void bridge().cancel(id).catch(() => undefined); };
  }, [visible, connectionId, disconnected, database, relations, columnsKey, columnCatalog?.key]);

  function switchTarget(nextDatabase: string, nextSchema?: string) {
    if (!connectionId || transaction || request.pending || storage.pending || targetBusy ||
      (!disconnected && nextDatabase === database && nextSchema === schema)) return;
    void targetRequest.execute(async id => {
      const isOriginal = !baseDisconnected && !baseLost && initialDatabase === nextDatabase && initialSchema === nextSchema;
      if (isOriginal) return undefined;
      const losses = new Set<string>();
      lostDuringOpen.current = losses;
      try {
        const opened = await bridge().open(connectionId, id, nextDatabase, nextSchema);
        if (losses.has(opened.id)) throw new Error('查询连接已断开，请重新连接。');
        if (!mounted.current) await bridge().close(opened.id).catch(() => undefined);
        return { ...opened, database: nextDatabase, schema: nextSchema };
      } finally {
        lostDuringOpen.current = undefined;
      }
    }, next => {
      const previous = ownedSession.current;
      ownedSession.current = next?.id;
      if (previous) void bridge().close(previous).catch(() => undefined);
      setTarget(next);
      setQueries(items => items.map(item => ({ ...item, result: undefined, script: undefined, exported: undefined, durationMs: undefined })));
      setResultFilter('');
      if (nextDatabase !== database) {
        setSaved([]);
        setHistory([]);
      }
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
  useEffect(() => { onDirtyChange(dirty, target?.database, target?.lost); }, [dirty, target?.database, target?.lost]);
  useEffect(() => () => onDirtyChange(false), []);

  useEffect(() => { onBusyChange(request.pending || targetBusy); }, [request.pending, targetBusy]);
  useEffect(() => () => onBusyChange(false), []);

  useEffect(() => { if (panel === 'saved') loadSaved(); }, [panel, connectionId, database]);

  useEffect(() => {
    if (!visible || panel !== 'history' || !connectionId || !database) return;
    try {
      setHistory(loadQueryHistory(connectionId, database));
    } catch {
      setHistory([]);
      toast.error('无法读取该数据库的本地查询历史。');
    }
  }, [connectionId, database, panel, visible]);

  useEffect(() => {
    if (!connectionId || !initialDatabase || initialDrafts === null) return;
    // 草稿跟随编辑器，切换执行目标不改变草稿归属。
    const previous = storedDraft.current;
    if (previous.scope === draftScope && previous.snapshot === snapshot) return;
    try {
      if (previous.scope !== draftScope) {
        const moved = moveQueryDrafts(connectionId, initialDatabase, previous.scope, draftScope);
        if (moved) {
          const restored = serializeQueryDrafts(moved.activeId ?? moved.queries[0].id, moved.queries);
          if (restored !== previous.snapshot && snapshot === previous.snapshot) {
            storedDraft.current = { scope: draftScope, snapshot: restored };
            next.current = Math.max(next.current, moved.queries.length + 1);
            setQueries(current => moved.queries.map(item => current.find(q => q.id === item.id && q.sql === item.sql) ?? item));
            setActive(moved.activeId ?? moved.queries[0].id);
            setDraftError('');
            return;
          }
        }
      }
      if (previous.snapshot !== snapshot) saveQueryDrafts(connectionId, initialDatabase, draftScope, snapshot);
      storedDraft.current = { scope: draftScope, snapshot };
      setDraftError('');
    } catch {
      setDraftError('本地查询草稿未能保存，请另存当前内容后再关闭。');
    }
  }, [connectionId, initialDatabase, initialDrafts, draftScope, snapshot]);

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
      toast.success(isPgPrototype ? '查询已保存至本次会话' : '查询已保存在本机');
    });
  }

  function remove(item: Stored) {
    void storage.execute(() => bridge().deleteQuery(item.id), () => {
      setSaved((list) => list.filter((entry) => entry.id !== item.id));
      setQueries((current) => current.map((query) => query.savedId === item.id ? { ...query, savedId: undefined, savedSql: undefined } : query));
    });
  }

  function selectedSql(range = editorRef.current?.getSelectionRange()): SqlSelection {
    if (range && range.start !== range.end) return { text: query.sql.slice(range.start, range.end), start: range.start };
    const current = statementAt(query.sql, range?.start ?? 0);
    return { text: current || (statementCount(query.sql) === 1 ? query.sql.trim() : ''), start: 0 };
  }

  function showEditorMenu(event: MouseEvent<HTMLDivElement>) {
    const range = editorRef.current?.getSelectionRange() ?? { start: 0, end: 0 };
    const selection = query.sql.slice(range.start, range.end);
    const input = selectedSql(range);
    const blocked = executionBlocked || !input.text.trim();
    const scriptBlocked = executionBlocked || !query.sql.trim();
    const select = (start: number, end: number) => {
      editorRef.current?.focus();
      editorRef.current?.setSelectionRange(start, end);
      setHasSelection(start !== end);
    };
    editorMenu.show(event, [
      { label: selection ? '运行所选 SQL' : '运行当前语句', shortcut: formatShortcut(['mod', 'Enter']), disabled: blocked, action: () => execute('query', input) },
      { label: '运行整段 SQL', disabled: scriptBlocked, action: () => execute('script') },
      { label: '运行整段并导出末条查询为 CSV…', disabled: isPgPrototype || scriptBlocked || transaction, action: () => execute('exportScript') },
      { label: selection ? '解释所选 SQL' : '解释当前语句', disabled: blocked, action: () => execute('explain', input) },
      { label: selection ? '格式化所选 SQL' : '格式化 SQL', shortcut: formatShortcut(['mod', 'shift', 'F']), disabled: !query.sql.trim() || formatting,
        separator: true, action: () => void formatSql(selection ? range : undefined) },
      { label: '复制选区', disabled: !selection, action: () => {
        void writeClipboard(selection).then(
          copied => { if (copied) toast.success('已复制所选 SQL'); },
          () => toast.error('无法复制所选 SQL'),
        );
      } },
      { label: '选择当前语句', separator: true, disabled: !input.text, action: () => {
        const statement = statementRange(query.sql, range.start);
        select(statement.start, statement.end);
      } },
      { label: '全选', disabled: !query.sql, action: () => select(0, query.sql.length) },
    ]);
  }

  function refreshCatalog() {
    setSqlCatalogRevision(value => value + 1);
    window.dispatchEvent(new CustomEvent('postgres-table-changed', { detail: { connectionId, database } }));
  }

  function execute(action: 'query' | 'explain' | 'script' | 'exportScript', selection?: SqlSelection, analyze = false) {
    if (executionBlocked || lostSession.current === sessionId || (action === 'exportScript' && transaction)) return;
    setConfirm(undefined);
    const whole = action === 'script' || action === 'exportScript';
    const input = whole ? { text: query.sql, start: 0 } : selection ?? selectedSql();
    if (!input.text.trim()) {
      request.setError('请将光标移到要执行的语句，或选择“运行整段”。');
      return;
    }
    const asScript = whole || statementCount(input.text) > 1;
    if (action === 'explain' && asScript) {
      request.setError('执行计划一次只能分析一条 SQL，请缩小选区或将光标移到目标语句。');
      return;
    }
    const text = asScript ? input.text : input.text.trim();
    const lineOffset = query.sql.slice(0, input.start).match(/\r\n|[\r\n]/g)?.length ?? 0;
    void request.execute(async id => {
      const destination = action === 'exportScript' ? await bridge().chooseTableExport(sessionId, 'results') : undefined;
      if (destination === null || !mounted.current || lostSession.current === sessionId) return;
      setResultFilter('');
      change({ result: undefined, script: undefined, exported: undefined, durationMs: undefined });
      const entry = { createdAt: Date.now(), sql: text };
      if (connectionId && database) {
        try {
          setHistory(appendQueryHistory(connectionId, database, entry));
        } catch {
          toast.error('无法保存该数据库的本地查询历史。');
        }
      } else setHistory(entries => [entry, ...entries].slice(0, 100));
      const started = performance.now();
      const response = asScript
        ? await runAction<ScriptResult>(sessionId, 'script', { sql: text, lineOffset, ...(destination && { destinationId: destination.id }) }, id)
        : await runAction<Result>(sessionId, action, { sql: text, analyze, autoSchema: !schema }, id);
      return { response, durationMs: Math.max(1, Math.round(performance.now() - started)) };
    }, value => {
      if (!value || lostSession.current === sessionId) return;
      const { response, durationMs } = value;
      const exported = action === 'exportScript';
      if ('results' in response) {
        change({ result: response.results.at(-1), script: response, exported, durationMs });
        if (exported) toast.success('末条查询的完整结果已导出为 CSV');
      } else {
        change({ result: response, durationMs });
      }
      const catalogChanged = 'results' in response ? response.catalogChanged
        : action === 'query' && (/^(?:CREATE|ALTER|DROP)\b/i.test(response.command) || /^\s*CREATE\b/i.test(text));
      if (catalogChanged) {
        if (response.transaction) pendingCatalogChange.current = true;
        else refreshCatalog();
      }
      setTransaction(response.transaction);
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

  function finishTransaction(outcome: 'committed' | 'rolledBack' | 'unknown') {
    setQueries(items => items.map<Query>(item => item.script?.outcome === 'pending'
      ? { ...item, script: { ...item.script, transaction: false, outcome } } : item));
    if (outcome === 'committed' && pendingCatalogChange.current) refreshCatalog();
    pendingCatalogChange.current = false;
  }

  function transact(operation: 'begin' | 'commit' | 'rollback') {
    if (executionBlocked || lostSession.current === sessionId) return;
    void request.execute((id) => runAction<{ transaction: boolean; outcome?: 'rolledBack' }>(sessionId, 'transaction', { operation }, id),
      (response) => {
        if (lostSession.current === sessionId) return;
        setTransaction(response.transaction);
        if (operation !== 'begin' && !response.transaction) {
          finishTransaction(operation === 'commit' && response.outcome !== 'rolledBack' ? 'committed' : 'rolledBack');
          if (operation === 'commit' && response.outcome === 'rolledBack') {
            request.setError('事务此前已失败，PostgreSQL 已回滚变更。');
            return;
          }
        }
        toast.info(operation === 'begin' ? '已开启事务' : operation === 'commit' ? '事务已提交' : '事务已回滚');
      });
  }

  function exportResult() {
    if (!result?.headers.length || preview) return;
    void request.execute(() => bridge().exportCsv(result.headers, script ? filteredRows : result.rows),
      (saved) => { if (saved) toast.success('查询结果已导出为 CSV'); });
  }

  const copyLabel = result?.truncated ? '复制预览' : resultFilter.trim() ? '复制筛选结果' : '复制文本';
  const copyHint = `点击单元格后按 ${formatShortcut(['mod', 'C'])} 复制该格，按 ${formatShortcut(['mod', 'A'])} 全选后复制当前结果（含列名）`;

  async function copyResult(cell?: HTMLTableCellElement) {
    if (!result?.headers.length) return;
    try {
      if (cell && cell.parentElement instanceof HTMLTableRowElement) {
        const row = cell.tagName === 'TH' ? result.headers : filteredRows[cell.parentElement.sectionRowIndex];
        if (await writeClipboard(formatQueryCell(row[cell.cellIndex]))) toast.success('已复制单元格');
      } else {
        if (await writeClipboard(formatQueryText(result.headers, filteredRows))) {
          toast.success(`已复制${result.truncated ? '预览中的 ' : ' '}${filteredRows.length} 行（含列名）`);
        }
      }
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '无法写入剪贴板');
    }
  }

  function focusResult(event: MouseEvent<HTMLDivElement>) {
    if (!result?.headers.length || window.getSelection()?.isCollapsed === false) return;
    const target = event.target instanceof HTMLTableCellElement ? event.target : event.currentTarget;
    if (target instanceof HTMLTableCellElement) target.tabIndex = -1;
    target.focus({ preventScroll: true });
  }

  function resultKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (!result?.headers.length || event.defaultPrevented || event.altKey || event.shiftKey ||
      !(event.ctrlKey || event.metaKey) || event.nativeEvent.isComposing) return;
    const { target, currentTarget } = event;
    if (target !== currentTarget && !(target instanceof HTMLTableCellElement)) return;
    const key = event.key.toLowerCase();
    if (key === 'a') {
      event.preventDefault();
      window.getSelection()?.removeAllRanges();
      currentTarget.focus({ preventScroll: true });
      currentTarget.dataset.selected = 'all';
    } else if (key === 'c' && window.getSelection()?.isCollapsed !== false) {
      event.preventDefault();
      if (!event.repeat) void copyResult(target instanceof HTMLTableCellElement ? target : undefined);
    }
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
            disabled={executionBlocked || !query.sql.trim()}
            onClick={() => execute('query')}
          >
            <Play size={13} />{hasSelection ? '运行选区' : '运行'}
          </Button>
          <Button
            size="sm"
            title={transaction ? '运行整个编辑器中的 SQL，保留当前事务，不允许显式事务语句' : '运行整个编辑器中的 SQL，无显式事务时自动使用事务'}
            disabled={executionBlocked || !query.sql.trim()}
            onClick={() => execute('script')}
          >
            <ChevronsRight size={14} />运行整段
          </Button>
          {request.pending && <Button size="sm" onClick={() => void request.cancel()}><Square size={12} />取消</Button>}
          <IconButton icon={ListTree} label="查看执行计划（EXPLAIN）" disabled={executionBlocked || !query.sql.trim()} onClick={() => execute('explain')} />
          <IconButton icon={ChartNoAxesCombined} label="执行并分析（ANALYZE）" disabled={executionBlocked || !query.sql.trim() || readOnly} onClick={() => setConfirm(selectedSql())} />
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
              <IconButton icon={Check} label="提交事务" disabled={executionBlocked} onClick={() => transact('commit')} />
              <IconButton icon={RotateCcw} label="回滚事务" disabled={executionBlocked} onClick={() => transact('rollback')} />
            </>
          ) : (
            <IconButton icon={PlayCircle} label="开始事务" disabled={isPgPrototype || executionBlocked} onClick={() => transact('begin')} />
          )}
        </div>
      </div>

      {draftError && <Notice kind="error">{draftError}</Notice>}
      {target?.lost && (
        <Notice kind="warning">
          查询库 {database} 的连接已中断。草稿已保留，请核对未完成的操作后再运行。
          <Button size="sm" disabled={request.pending || targetBusy || storage.pending} onClick={() => switchTarget(database, schema)}>重新连接查询库</Button>
        </Notice>
      )}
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
          <Button type="submit" kind="primary" disabled={storage.pending || !saveName.trim()}>{isPgPrototype ? '保存到本次会话' : '保存到本机'}</Button>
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
          )) : <p className="placeholder">此数据库还没有查询历史。</p>)}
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
        {script && script.results.length > 1 ? (
          <div className="pg-query-target">
            <select
              aria-label="切换查询结果集"
              value={resultIndex}
              disabled={request.pending}
              onChange={event => {
                change({ result: script.results[Number(event.target.value)] });
                setResultFilter('');
              }}
            >
              {script.results.map((item, index) => (
                <option key={index} value={index}>结果 {index + 1} / {script.results.length} · {item.command}{item.truncated ? '（预览）' : ''}</option>
              ))}
            </select>
          </div>
        ) : <h2>查询结果</h2>}
        <div className="controls">
          {script && (
            <span className={script.outcome === 'pending' ? 'status-pill tx' : 'pg-muted'} role="status">
              已执行 {script.statementCount} 条 · {isPgPrototype && script.outcome === 'rolledBack' ? '只读查询完成' : outcomeLabels[script.outcome]}
            </span>
          )}
          {result && (
            <>
              <span className="pg-muted">
                {result.command} · {preview ? `预览 ${result.rows.length} / ${result.rowCount} 行` : `${result.rowCount} 行`}
                {query.durationMs !== undefined ? ` · ${query.durationMs} ms` : ''}
                {result.truncated && !preview ? ' · 已截断' : ''}
                {exported ? ' · 完整结果已导出' : ''}
              </span>
              {result.rows.length > 0 && (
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
          {result?.resolvedRelation && <span className="pg-muted" title={result.resolvedRelation}>已定位 {result.resolvedRelation}</span>}
          {result && result.headers.length > 0 && (
            <Button size="sm" aria-label={copyLabel} title={copyHint} onClick={() => void copyResult()}>
              <Copy size={13} />{copyLabel}
            </Button>
          )}
          <IconButton
            icon={Download}
            label={preview ? '当前仅有预览，不能导出完整结果' : script && resultFilter.trim() ? '导出筛选结果为 CSV' : '导出查询结果为 CSV'}
            disabled={isPgPrototype || request.pending || !result?.headers.length || preview}
            onClick={exportResult}
          />
        </div>
      </div>

      {preview && !exported && (
        <Notice kind="warning">
          {isPgPrototype ? '结果已截断。可使用 LIMIT 和 OFFSET 分批查看。'
            : '结果已截断。要导出完整数据，请将目标 SELECT 或 WITH 放在脚本末尾，结束手动事务后右键选择“运行整段并导出末条查询为 CSV…”。这会重新执行整个脚本。'}
        </Notice>
      )}

      <div
        className="scroll query-results"
        key={`${query.id}:${resultIndex}`}
        role="region"
        aria-label="查询结果表格"
        aria-description={copyHint}
        tabIndex={result?.headers.length ? 0 : undefined}
        onPointerDown={event => delete event.currentTarget.dataset.selected}
        onBlur={event => delete event.currentTarget.dataset.selected}
        onClick={focusResult}
        onKeyDown={resultKeyDown}
      >
        {result ? (
          <Table
            headers={result.headers}
            rows={filteredRows}
            empty={resultFilter ? '没有匹配过滤条件的结果行。' : preview ? '已达到脚本预览上限，此结果集没有可预览的行。' : '语句执行完成，没有返回数据行。'}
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
