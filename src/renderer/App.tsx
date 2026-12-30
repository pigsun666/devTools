import { isPgPrototype } from './tauri-bridge';
import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import {
  ArrowUpRight,
  CaseSensitive,
  ChevronDown,
  ChevronRight,
  Clock3,
  Database,
  Ellipsis,
  FileDown,
  FileUp,
  Folder,
  FolderTree,
  LockKeyhole,
  PanelLeft,
  PanelRight,
  Plug,
  PlugZap,
  Plus,
  RefreshCw,
  Search,
  Settings2,
  Square,
  Table2,
  X,
} from 'lucide-react';
import { blankConnection, toolOrder, type Connection, type ConnectionSummary, type PostgresSessionInfo, type Tool } from '../shared/contracts';
import { ConnectionForm } from './ConnectionForm';
import { nameEntry, tableCommands, tableNameEntries, tableNameShortcut, type TableCommand } from './postgres/TableMenu';
import { PostgresTree, visibleDatabaseNames, type PgTreeObject, type WorkspaceCommand } from './PostgresTree';
import { PostgresWorkspace, type TableRequest, type WorkspaceRuntimeInfo } from './PostgresWorkspace';
import { TreeInspectionPanel, type SidebarInspection } from './postgres/TreeInspection';
import { copyShortcut, useContextMenu } from './ContextMenu';
import { ThemeControl } from './ThemeControl';
import { CommandPalette } from './CommandPalette';
import { tabCloseEntries } from './tab-actions';
import { RedisWorkspace } from './RedisWorkspace';
import { KafkaWorkspace } from './KafkaWorkspace';
import {
  loadLayoutState,
  renameTableDrafts,
  saveLayoutState,
  type PersistedTab,
} from './layout-store';
import {
  bridge,
  copyText,
  Button,
  Confirm,
  Empty,
  environments,
  errorMessage,
  formatShortcut,
  IconButton,
  Kbd,
  Notice,
  Skeleton,
  StatusMessage,
  toast,
  ToastViewport,
  toolIcons,
  toolLabels,
  useRequest,
} from './ui';

type Tab = { id: string; tool: Tool } & (
  | { type: 'connection'; summary: ConnectionSummary; revision: number; activated?: boolean; sessionState?: 'open' | 'lost'; queryLost?: boolean; baseDisconnected?: boolean; queryRevision?: number; database?: string; schema?: string; object?: PgTreeObject; command?: WorkspaceCommand; tableRequest?: TableRequest }
  | { type: 'form'; draft: Connection }
);

function tableKey(id: string, database: string | undefined, table: PgTreeObject) {
  return JSON.stringify([id, database, table.schema, table.name]);
}

function disconnectedTab(tab: Tab & { type: 'connection' }): Tab {
  return { ...tab, activated: false, baseDisconnected: false, queryLost: false, sessionState: undefined, tableRequest: undefined };
}

export function App() {
  const initialLayout = useRef(loadLayoutState());
  const [tool, setTool] = useState<Tool>(initialLayout.current.tool);
  const [tabs, setTabs] = useState<Tab[]>([]);
  const [active, setActive] = useState<string | null>(null);
  const [sessions, setSessions] = useState<PostgresSessionInfo[]>([]);
  const [summaries, setSummaries] = useState<ConnectionSummary[]>([]);
  const [ready, setReady] = useState(false);
  const [error, setError] = useState('');
  const [status, setStatus] = useState('正在读取连接配置…');
  const [workspaceInfo, setRuntimeInfo] = useState<WorkspaceRuntimeInfo>({});
  const [confirm, setConfirm] = useState<ConnectionSummary | null>(null);
  const [sidebarWidth, setSidebarWidth] = useState(initialLayout.current.sidebarWidth);
  const [inspectorWidth, setInspectorWidth] = useState(initialLayout.current.inspectorWidth);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [navigationVisible, setNavigationVisible] = useState(initialLayout.current.navigationVisible);
  const [inspectorVisible, setInspectorVisible] = useState(initialLayout.current.inspectorVisible);
  const [sidebarInspection, setSidebarInspection] = useState<SidebarInspection>();
  const [sidebarFilter, setSidebarFilter] = useState('');
  const [objectFilter, setObjectFilter] = useState('');
  const [matchCase, setMatchCase] = useState(false);
  const [collapsedResults, setCollapsedResults] = useState<Record<string, boolean>>({});
  const filterInput = useRef<HTMLInputElement>(null);
  const filterResults = useRef<HTMLDivElement>(null);
  const objectQuery = tool === 'postgres' ? objectFilter.trim() : '';
  const [expandedConnections, setExpandedConnections] = useState<Record<string, boolean>>({});
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [draggingTabId, setDraggingTabId] = useState<string | null>(null);
  const lastTab = useRef<Partial<Record<Tool, string>>>({});
  const closedStack = useRef<Tab[]>([]);
  const activeTabElement = useRef<HTMLDivElement>(null);
  const dirtyTabs = useRef(new Set<string>());
  const latestTabs = useRef(tabs);
  useEffect(() => { latestTabs.current = tabs; }, [tabs]);
  const reservations = useRef(new Map<string, string>());
  const [locks, setLocks] = useState(() => new Map<string, string>());
  const queryTargets = useRef(new Map<string, string>());
  const disconnecting = useRef(new Set<string>());
  const [disconnectRevision, setDisconnectRevision] = useState<Record<string, number>>({});
  const restoredLayout = useRef(false);
  const [discardAction, setDiscardAction] = useState<{ run: () => void; disconnect?: string }>();
  const dragging = useRef<{ x: number; width: number } | null>(null);
  const request = useRequest();
  const tabMenu = useContextMenu('标签操作');
  const rowMenu = useContextMenu('连接操作');

  const current = tabs.find((tab) => tab.id === active);
  function isConnected(id: string, database?: string) {
    return sessions.some(item => item.connectionId === id && (database === undefined || item.database === database));
  }
  const activeDatabase = current?.type === 'connection' && current.tool === 'postgres' && current.activated &&
    current.database && !current.queryLost && (current.baseDisconnected ? !!workspaceInfo.database && isConnected(current.summary.id, workspaceInfo.database) :
      current.sessionState === 'open' && isConnected(current.summary.id, current.database)) ? current : undefined;
  const runtimeInfo: WorkspaceRuntimeInfo = activeDatabase ? workspaceInfo : {};
  const connectedCount = new Set(sessions.map(item => JSON.stringify([item.connectionId, item.database]))).size;
  const isProductionActive = current?.type === 'connection' && current.summary.environment === 'production';

  const visible = summaries.filter((summary) => summary.tool === tool && (tool !== 'postgres' ||
    [summary.name, summary.host, summary.group].some(value => value.toLowerCase().includes(sidebarFilter.trim().toLowerCase()))));
  const showResults = !!objectQuery && visible.some(item => isConnected(item.id));
  const recent = visible.length > 5
    ? [...visible].filter((summary) => summary.lastUsed).sort((a, b) => (b.lastUsed ?? 0) - (a.lastUsed ?? 0)).slice(0, 3)
    : [];
  const emptyRecent = [...summaries]
    .filter(item => item.tool === tool)
    .sort((a, b) => (b.lastUsed ?? 0) - (a.lastUsed ?? 0))
    .slice(0, 4);

  const groups = new Map<string, ConnectionSummary[]>();
  for (const summary of visible) {
    const group = summary.group || '默认';
    const entries = groups.get(group) ?? [];
    entries.push(summary);
    groups.set(group, entries);
  }

  async function refresh() {
    try {
      const list = await bridge().list();
      setSummaries(list);
      setReady(true);
      setStatus('就绪');
      setError('');
      if (!restoredLayout.current) {
        restoredLayout.current = true;
        restoreTabs(list);
      }
    } catch (reason) {
      setError(errorMessage(reason));
      setStatus('连接配置暂不可用');
    }
  }

  function restoreTabs(list: ConnectionSummary[]) {
    const byId = new Map(list.map(item => [item.id, item]));
    const restored: Tab[] = [];
    let targetIndex = 0;
    for (const [index, saved] of initialLayout.current.tabs.entries()) {
      if (saved?.type === 'connection' && saved.connectionId) {
        const summary = byId.get(saved.connectionId);
        if (!summary) continue;
        const tab = databaseTab(
          summary,
          saved.database,
          saved.schema,
          saved.object,
          saved.command === 'copyDdl' || saved.command === 'copyName' || saved.command === 'rename' || saved.command === 'drop'
            ? undefined : saved.command as WorkspaceCommand | undefined,
        );
        const previous = restored.findIndex(item => item.id === tab.id);
        if (index === initialLayout.current.activeTabIndex) targetIndex = previous < 0 ? restored.length : previous;
        if (previous < 0) restored.push(tab);
      }
    }
    if (restored.length) {
      setTabs(restored);
      const targetTab = restored[targetIndex];
      if (targetTab) {
        setTool(targetTab.tool);
        setActive(targetTab.id);
      }
    }
  }

  useEffect(() => { void refresh(); }, []);
  useEffect(() => { activeTabElement.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' }); }, [active]);

  useEffect(() => bridge().onPostgresSessionsChanged(setSessions), []);

  useEffect(() => {
    function confirmLeave(event: BeforeUnloadEvent) {
      if (!dirtyTabs.current.size && !reservations.current.size) return;
      event.preventDefault();
      event.returnValue = true;
    }
    window.addEventListener('beforeunload', confirmLeave);
    return () => window.removeEventListener('beforeunload', confirmLeave);
  }, []);

  useEffect(() => {
    if (!ready) return;
    const connections = tabs.filter(tab => tab.type === 'connection');
    const persistable: PersistedTab[] = connections.map(tab => ({
      type: 'connection',
      connectionId: tab.summary.id,
      database: tab.database,
      schema: tab.schema,
      object: tab.object,
      command: tab.command,
    }));
    const activeTabIndex = connections.findIndex(tab => tab.id === active);
    saveLayoutState({
      tool,
      sidebarWidth,
      inspectorWidth,
      navigationVisible,
      inspectorVisible,
      expandedConnections,
      tabs: persistable,
      activeTabIndex,
    });
  }, [ready, tool, sidebarWidth, inspectorWidth, navigationVisible, inspectorVisible, expandedConnections, tabs, active]);

  function afterDiscard(changes: boolean, next: () => void, disconnect?: string) {
    if (changes) setDiscardAction({ run: next, disconnect });
    else next();
  }

  function hasConnectionChanges(id: string) {
    const pending = new Set(reservations.current.values());
    return latestTabs.current.some(tab => tab.type === 'connection' && tab.summary.id === id &&
      (dirtyTabs.current.has(tab.id) || pending.has(tab.id)));
  }

  function disconnectPostgres(summary: ConnectionSummary, database?: string) {
    const id = summary.id;
    if (disconnecting.current.has(id) || reservations.current.has(id)) return;
    const changes = database === undefined ? hasConnectionChanges(id) : tabs.some(tab =>
      tab.type === 'connection' && tab.summary.id === id && dirtyTabs.current.has(tab.id) &&
      (tab.database === database || queryTargets.current.get(tab.id) === database));
    afterDiscard(changes, () => {
      disconnecting.current.add(id);
      const close = database === undefined
        ? bridge().disconnectPostgresConnection(id)
        : bridge().disconnectPostgresDatabase(id, database);
      void close.then(() => {
        setSidebarInspection(item => item?.connectionId === id &&
          (database === undefined || item.database === database) ? undefined : item);
        if (database === undefined) {
          setDisconnectRevision(current => ({ ...current, [id]: (current[id] ?? 0) + 1 }));
        }
        const targets = new Map(queryTargets.current);
        setTabs(items => items.map(tab => {
          if (tab.type !== 'connection' || tab.summary.id !== id || !tab.activated) return tab;
          if (database === undefined) return disconnectedTab(tab);
          const target = targets.get(tab.id);
          if (tab.database === database && target && target !== database) {
            // A query can own a session in another database. Keep that editor mounted.
            return { ...tab, baseDisconnected: true, sessionState: undefined, tableRequest: undefined };
          }
          if (tab.database === database || (tab.baseDisconnected && target === database)) return disconnectedTab(tab);
          if (target === database) return { ...tab, queryRevision: (tab.queryRevision ?? 0) + 1 };
          return tab;
        }));
        const message = database === undefined
          ? `已断开「${summary.name}」下的所有数据库` : `已断开 ${summary.name} / ${database}`;
        setStatus(message);
        toast.success(message);
      }, reason => toast.error(errorMessage(reason))).finally(() => disconnecting.current.delete(id));
    }, database === undefined ? summary.name : undefined);
  }

  function focus(tab: Tab, activate = true) {
    if (activate && tab.type === 'connection' && tab.tool === 'postgres') {
      setTabs(items => items.map(item => item.id === tab.id && item.type === 'connection' && !item.activated
        ? { ...item, activated: true, sessionState: undefined, queryLost: false } : item));
    }
    setSidebarInspection(undefined);
    lastTab.current[tab.tool] = tab.id;
    setTool(tab.tool);
    setActive(tab.id);
    setSidebarOpen(false);
  }

  function add(tab: Tab) {
    setTabs((current) => current.some((item) => item.id === tab.id) ? current : [...current, tab]);
    focus(tab);
  }

  function create() {
    const existing = tabs.find((tab) => tab.type === 'form' && !tab.draft.id && tab.tool === tool);
    if (existing) focus(existing);
    else add({ type: 'form', id: crypto.randomUUID(), draft: blankConnection(tool), tool });
  }

  function switchTool(next: Tool) {
    setSidebarInspection(undefined);
    setTool(next);
    setSidebarFilter('');
    setObjectFilter('');
    const nextTab = tabs.find((tab) => tab.id === lastTab.current[next]) ?? tabs.findLast(tab => tab.tool === next);
    setActive(nextTab?.id ?? null);
    setSidebarOpen(false);
  }

  function close(id: string) {
    closeTabs([id]);
  }

  function closeTabs(ids: string[]) {
    const targets = new Set(ids);
    if (tabs.some(tab => targets.has(tab.id) && tab.type === 'form' && tab.draft.id && reservations.current.has(tab.draft.id))) {
      toast.info('正在保存连接设置，请稍后再关闭。');
      return;
    }
    afterDiscard(ids.some(id => dirtyTabs.current.has(id)), () => {
      const tabs = latestTabs.current;
      const closedItems = tabs.filter(item => targets.has(item.id) && item.type !== 'form');
      if (closedItems.length) {
        closedStack.current = [...closedStack.current, ...closedItems].slice(-12);
      }
      const remaining = tabs.filter(item => !targets.has(item.id));
      setTabs(items => items.filter(item => !targets.has(item.id)));
      for (const name of toolOrder) {
        const last = lastTab.current[name];
        if (last && targets.has(last)) lastTab.current[name] = remaining.findLast(item => item.tool === name)?.id;
      }
      if (active && targets.has(active)) {
        const index = tabs.findIndex(item => item.id === active);
        const replacement = tabs.slice(index + 1).find(item => !targets.has(item.id) && item.tool === tool)
          ?? remaining.findLast(item => item.tool === tool) ?? remaining.at(-1);
        if (replacement) focus(replacement, false);
        else setActive(null);
      }
    });
  }

  function reopenLastClosedTab() {
    const restored = closedStack.current.at(-1);
    if (!restored || restored.type !== 'connection' || blocked(restored)) return;
    closedStack.current.pop();
    add(databaseTab(restored.summary, restored.database, restored.schema, restored.object, restored.command));
  }

  function matchesTable(tab: Tab, connectionId: string, database: string | undefined, table: PgTreeObject) {
    return tab.type === 'connection' && tab.summary.id === connectionId && tab.database === database &&
      tab.object?.kind === 'table' && tab.object.schema === table.schema && tab.object.name === table.name;
  }

  function reserve(keys: string[], owner: string) {
    if (keys.some(key => reservations.current.has(key))) {
      toast.info('请等待当前操作完成后再试。');
      return;
    }
    for (const key of keys) reservations.current.set(key, owner);
    setLocks(new Map(reservations.current));
    return () => {
      for (const key of keys) reservations.current.delete(key);
      setLocks(new Map(reservations.current));
    };
  }

  function blocked(tab: Tab) {
    if (tab.type !== 'connection') return false;
    if (locks.has(tab.summary.id)) return true;
    if (tab.object?.kind !== 'table') return false;
    const owner = locks.get(tableKey(tab.summary.id, tab.database, tab.object));
    return !!owner && owner !== tab.id;
  }

  function beforeSave(id: string) {
    if (hasConnectionChanges(id) || disconnecting.current.has(id)) {
      toast.error('该连接有未保存的修改、未提交的事务或进行中的操作，请先处理再保存连接设置。');
      return;
    }
    return reserve([id], `edit-${id}`);
  }

  function beginTableChange(source: Tab & { type: 'connection' }, table?: PgTreeObject, target?: PgTreeObject) {
    const id = source.summary.id;
    if (reservations.current.has(id) || disconnecting.current.has(id)) return;
    const matches = (tab: Tab, item: PgTreeObject) => matchesTable(tab, id, source.database, item);
    if (table && latestTabs.current.some(tab => tab.id !== source.id && matches(tab, table) && dirtyTabs.current.has(tab.id))) {
      toast.error('该表的其他标签有未保存的修改、未提交的事务或进行中的操作，请先处理。');
      return;
    }
    if (target && latestTabs.current.some(tab => tab.id !== source.id && matches(tab, target))) {
      toast.error('目标表已有打开的标签，请先核对表名并关闭相关标签。');
      return;
    }
    const keys = [table, target].flatMap(item => item ? [tableKey(id, source.database, item)] : []);
    return reserve(keys, source.id);
  }

  function tableChanged(source: Tab & { type: 'connection' }, previous: PgTreeObject | undefined, next: PgTreeObject | undefined, duplicate: boolean) {
    const id = source.summary.id;
    const matches = (tab: Tab) => !!previous && matchesTable(tab, id, source.database, previous);
    if (previous && !duplicate) {
      if (next) {
        try { renameTableDrafts(id, source.database, previous, next); }
        catch { toast.error('表已重命名，部分本地查询草稿迁移失败。'); }
      }
      closedStack.current = next ? closedStack.current.map(update) : closedStack.current.filter(tab => !matches(tab));
      setSidebarInspection(item => item?.connectionId === id && item.database === source.database && item.schema === previous.schema &&
        (item.parent === previous.name || (item.kind === 'table' && item.title === previous.name)) ? undefined : item);
    }
    function update(tab: Tab): Tab {
      if (tab.type !== 'connection' || (tab.id !== source.id && (duplicate || !matches(tab)))) return tab;
      return {
        ...tab, object: next, schema: next?.schema ?? previous?.schema, tableRequest: undefined,
        command: !next || tab.id === source.id ? undefined : tab.command,
      };
    }
    if (previous && !next) {
      const existing = latestTabs.current.find(tab => tab.type === 'connection' && tab.summary.id === id &&
        tab.database === source.database && tab.schema === previous.schema && !tab.object && !tab.command);
      const affected = new Set(latestTabs.current.filter(matches).map(tab => tab.id));
      setTabs(items => items.filter(tab => !matches(tab) || (!existing && tab.id === source.id)).map(update));
      setActive(current => current && affected.has(current) ? existing?.id ?? source.id : current);
    } else setTabs(items => items.map(update));
  }

  function databaseTab(summary: ConnectionSummary, database?: string, schema?: string, object?: PgTreeObject, command?: WorkspaceCommand): Tab {
    schema = object?.schema ?? schema;
    const id = database === undefined
      ? `connection-${summary.id}`
      : `database-${JSON.stringify([summary.id, database, schema ?? null, object?.kind ?? null, object?.name ?? null, object?.identity ?? null, command && command !== 'data' ? command : null])}`;
    // A tab keeps its React id after create, duplicate or rename. Match its current object first.
    const existing = tabs.find(tab => tab.type === 'connection' && tab.summary.id === summary.id &&
      tab.database === database && tab.schema === schema && tab.object?.kind === object?.kind &&
      tab.object?.name === object?.name && tab.object?.identity === object?.identity &&
      (tab.command ?? 'data') === (command ?? 'data'));
    const key = existing?.id ?? (tabs.some(tab => tab.id === id) ? crypto.randomUUID() : id);
    return { type: 'connection', id: key, tool: summary.tool, summary, revision: 0, database, schema, object, command };
  }

  function open(summary: ConnectionSummary, database?: string, schema?: string, object?: PgTreeObject, command?: WorkspaceCommand) {
    if (reservations.current.has(summary.id) || (object?.kind === 'table' &&
        reservations.current.has(tableKey(summary.id, database, object)))) {
      toast.info('请等待当前操作完成后再打开。');
      return;
    }
    if (command === 'copyDdl' && database && object) {
      copyText(async id => {
        const details = await bridge().postgresCatalog(summary.id, database, 'details', { ...object }, id) as { sql: string };
        return details.sql;
      }, '已复制 DDL');
      return;
    }
    if (object && (command === 'ddl' || (object.kind === 'table' &&
      (!command || command === 'data' || command === 'rename' || command === 'drop')))) {
      const tab = databaseTab(summary, database, schema, object);
      const tableRequest: TableRequest = { action: command ?? 'data' };
      setTabs(current => current.some(item => item.id === tab.id)
        ? current.map(item => item.id === tab.id && item.type === 'connection' ? { ...item, tableRequest } : item)
        : [...current, { ...tab, tableRequest }]);
      focus(tab);
      return;
    }
    const tab = databaseTab(summary, database, schema, object, command);
    if (!command || command === 'data' || command === 'ddl' || command === 'browseTables') { add(tab); return; }
    afterDiscard(dirtyTabs.current.has(tab.id), () => {
      setTabs(current => current.some(item => item.id === tab.id)
        ? current.map(item => item.id === tab.id && item.type === 'connection' ? { ...item, revision: item.revision + 1 } : item)
        : [...current, tab]);
      focus(tab);
    });
  }

  function autoOpen(summary: ConnectionSummary, names: string[]) {
    const targets = [...new Set(summary.autoOpenDatabases ?? [])].filter(name => names.includes(name))
      .map(database => databaseTab(summary, database));
    if (targets.length) setTabs(current => [...current, ...targets.filter(tab => !current.some(item => item.id === tab.id))]);
  }

  function importProfiles() {
    void request.execute(() => bridge().importConnections(), (results) => {
      if (!results.length) return;
      setSummaries(items => [...items, ...results]);
      setStatus(`已导入 ${results.length} 个连接，请检查认证设置。`);
      toast.success(`已导入 ${results.length} 个连接配置`);
    });
  }

  function exportProfiles() {
    void request.execute(() => bridge().exportConnections(), saved => {
      if (saved) {
        setStatus('已导出 PostgreSQL 连接配置');
        toast.success('已导出 PostgreSQL 连接配置（不含密码与私钥）');
      }
    });
  }

  function connected(summary: ConnectionSummary) {
    setStatus(`已连接 ${summary.name}`);
    setSummaries((items) => items.map((item) => item.id === summary.id ? { ...item, lastUsed: Date.now() } : item));
  }

  function edit(summary: ConnectionSummary) {
    const id = `edit-${summary.id}`;
    const existing = tabs.find((tab) => tab.id === id);
    if (existing) focus(existing);
    else void request.execute(() => bridge().get(summary.id), draft => add({ type: 'form', id, tool: draft.tool, draft }));
  }

  function saved(tabId: string, summary: ConnectionSummary) {
    setSummaries((items) => [...items.filter((item) => item.id !== summary.id), summary]);
    setTabs((items) => items.flatMap((item) => {
      if (item.id === tabId) return [];
      return item.type === 'connection' && item.summary.id === summary.id ? [disconnectedTab({ ...item, summary, revision: item.revision + 1 })] : [item];
    }));
    const message = isPgPrototype ? '已保存至本次会话' : '已加密保存';
    setStatus(`连接配置${message}`);
    toast.success(`「${summary.name}」${message}`);
    open(summary);
  }

  function remove(summary: ConnectionSummary) {
    setConfirm(null);
    void request.execute(() => bridge().remove(summary.id), () => {
      setSidebarInspection(value => value?.connectionId === summary.id ? undefined : value);
      setSummaries((items) => items.filter((item) => item.id !== summary.id));
      const ids = [`connection-${summary.id}`, `edit-${summary.id}`];
      const belongsToConnection = (tab: Tab) =>
        ids.includes(tab.id) || (tab.type === 'connection' && tab.summary.id === summary.id);
      setTabs((items) => items.filter((item) => !belongsToConnection(item)));
      if (current && belongsToConnection(current)) setActive(null);
      setStatus('已删除连接');
      toast.info(`已删除连接「${summary.name}」`);
    });
  }

  function handleTabBarPlus() {
    if (activeDatabase && activeDatabase.command !== 'browseTables') {
      window.dispatchEvent(new CustomEvent('devtools:new-query', { detail: { tabId: activeDatabase.id } }));
      return;
    }
    create();
  }

  function reorderTab(sourceId: string, targetId: string) {
    if (sourceId === targetId) return;
    setTabs(items => {
      const from = items.findIndex(item => item.id === sourceId);
      const to = items.findIndex(item => item.id === targetId);
      if (from < 0 || to < 0) return items;
      const copy = [...items];
      const [moved] = copy.splice(from, 1);
      copy.splice(to, 0, moved);
      return copy;
    });
  }

  useEffect(() => {
    function keyboard(event: KeyboardEvent) {
      if (document.querySelector('dialog[open]')) return;
      const mod = event.metaKey || event.ctrlKey;
      if (mod && !event.altKey && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        setPaletteOpen(open => !open);
        return;
      }
      if (event.ctrlKey && !event.metaKey && !event.altKey && event.key === 'Tab' && tabs.length > 1) {
        event.preventDefault();
        const idx = tabs.findIndex(item => item.id === active);
        const step = event.shiftKey ? -1 : 1;
        const nextTab = tabs[(idx + step + tabs.length) % tabs.length];
        if (nextTab) focus(nextTab);
        return;
      }
      if (!mod || event.altKey || event.repeat) return;
      const key = event.key.toLowerCase();
      if (!event.shiftKey && key === 'n') {
        event.preventDefault();
        create();
      } else if (!event.shiftKey && key === 't' && activeDatabase) {
        event.preventDefault();
        window.dispatchEvent(new CustomEvent('devtools:new-query', { detail: { tabId: activeDatabase.id } }));
      } else if (event.shiftKey && key === 't') {
        event.preventDefault();
        reopenLastClosedTab();
      } else if (!event.shiftKey && key === 'w' && active) {
        event.preventDefault();
        close(active);
      } else if (!event.shiftKey && /^[1-9]$/.test(key)) {
        const index = Number(key) - 1;
        const target = tabs[index];
        if (target) {
          event.preventDefault();
          focus(target);
        }
      }
    }
    window.addEventListener('keydown', keyboard);
    return () => window.removeEventListener('keydown', keyboard);
  }, [active, tabs, tool, activeDatabase]);

  const tabTitle = (tab: Tab) => {
    if (tab.type === 'connection') {
      if (tab.command === 'browseTables') return `表 · ${tab.database}`;
      const action = tab.command && tab.command !== 'data' && tableCommands.find(([key]) => key === tab.command)?.[1];
      if (action) return `${action.replace('…', '')} · ${tab.object?.name ?? tab.schema ?? tab.database}`;
      if (tab.object) return `${tab.object.name} · ${tab.database}`;
      if (tab.schema) return `${tab.schema} · ${tab.database}`;
      return tab.database ? `${tab.database} · ${tab.summary.name}` : tab.summary.name;
    }
    return tab.draft.id ? `编辑 ${tab.draft.name}` : '新建连接';
  };
  const shortTitle = (tab: Tab) => tab.type === 'connection' && (!tab.command || tab.command === 'data')
    ? tab.object?.name ?? tab.schema ?? tab.database ?? tab.summary.name : tabTitle(tab);

  function navigateSidebar(schema: string, name: string, kind: PgTreeObject['kind'], identity = '') {
    setSidebarInspection(current => current && {
      connectionId: current.connectionId, connectionName: current.connectionName, database: current.database,
      key: JSON.stringify([current.database, schema, kind, name, identity]), schema, title: name, kind,
      object: { schema, name, kind, identity },
    });
  }

  const overviewInspection = tool === 'postgres' && inspectorVisible && sidebarInspection;
  function withOverviewInspection(contents: ReactNode, shown = true) {
    return (
      <div className="pg-overview-split">
        <div className="pg-overview-main">{contents}</div>
        {shown && overviewInspection && (
          <aside className="pg-inspector" aria-label="对象检查器">
            <TreeInspectionPanel selection={overviewInspection} visible onNavigate={navigateSidebar} />
          </aside>
        )}
      </div>
    );
  }

  function openRowMenu(anchor: HTMLElement, summary: ConnectionSummary, fromEvent?: React.MouseEvent<HTMLElement>) {
    const entries = [
      { label: '打开连接', action: () => open(summary) },
      ...(summary.tool === 'postgres' ? [{
        label: '断开连接', action: () => disconnectPostgres(summary), disabled: disconnecting.current.has(summary.id),
      }] : []),
      nameEntry(summary.name, '复制连接名'),
      { label: '编辑连接设置', action: () => edit(summary) },
      { label: '删除连接', danger: true, separator: true, action: () => setConfirm(summary) },
    ];
    if (fromEvent) rowMenu.show(fromEvent, entries);
    else rowMenu.open(anchor, entries);
  }

  function summaryRow(summary: ConnectionSummary, recentRow = false, filtering = false) {
    const Icon = toolIcons[summary.tool];
    const overview = tabs.find(tab => tab.id === `connection-${summary.id}`);
    const expanded = filtering ? !collapsedResults[summary.id] : !!expandedConnections[summary.id];
    const postgres = summary.tool === 'postgres';
    const toggle = () => {
      const update = filtering ? setCollapsedResults : setExpandedConnections;
      update(items => ({ ...items, [summary.id]: !items[summary.id] }));
    };
    const isCurrent = current?.type === 'connection' && current.summary.id === summary.id;
    return (
      <div key={recentRow ? `recent-${summary.id}` : summary.id} className="connection-entry">
        <div
          className={`connection-row${isCurrent ? ' is-current' : ''}`}
          data-connected={postgres ? isConnected(summary.id) : undefined}
          onKeyDown={event => copyShortcut(event, [nameEntry(summary.name, '复制连接名')])}
          onContextMenu={postgres || !recentRow ? event => openRowMenu(event.currentTarget, summary, event) : undefined}
        >
          {postgres && !recentRow && (
            <IconButton
              className="pg-connection-toggle"
              icon={ChevronRight}
              label={`${expanded ? '折叠' : '展开'} ${summary.name} 的数据库`}
              aria-expanded={expanded}
              onClick={toggle}
            />
          )}
          <button
            type="button"
            className="connection-open"
            title={`${summary.host}:${summary.port}${postgres && !recentRow ? ' · 双击展开或折叠 · 回车打开连接' : ''}`}
            onClick={event => {
              if (!postgres || recentRow || event.detail === 0) open(summary);
            }}
            onDoubleClick={postgres && !recentRow ? toggle : undefined}
          >
            <Icon size={14} strokeWidth={1.65} />
            <span>{summary.name}</span>
            {summary.environment === 'production' && <small className="production-label">生产</small>}
          </button>
          {!recentRow && (
            <IconButton
              icon={Ellipsis}
              label={`管理 ${summary.name}`}
              aria-haspopup="menu"
              onClick={event => openRowMenu(event.currentTarget, summary)}
            />
          )}
        </div>
        {summary.tool === 'postgres' && !recentRow && (
          <PostgresTree
            key={overview?.type === 'connection' ? overview.revision : 0}
            connection={summary}
            filter={filtering ? objectQuery : undefined}
            matchCase={matchCase}
            expanded={expanded}
            connectedDatabases={new Set(sessions.filter(item => item.connectionId === summary.id).map(item => item.database))}
            disconnectRevision={disconnectRevision[summary.id] ?? 0}
            onDisconnect={database => disconnectPostgres(summary, database)}
            selectedKey={sidebarInspection?.connectionId === summary.id ? sidebarInspection.key : undefined}
            onInspect={target => {
              const selection = target.object && !isConnected(summary.id, target.database)
                ? { ...target, object: undefined, subtitle: '未连接' } : target;
              setSidebarInspection({ ...selection, connectionId: summary.id, connectionName: summary.name });
              setInspectorVisible(true);
            }}
            onOpen={(database, schema, object, command) => open(summary, database, schema, object, command)}
          />
        )}
      </div>
    );
  }

  function connectionGroups(filtering: boolean) {
    return Array.from(groups, ([name, entries]) => (
      <details className="connection-group" key={name} open>
        <summary className="group-name">
          <ChevronDown size={12} className="group-chevron" />
          <Folder size={12} />
          {name}
        </summary>
        {entries.map(entry => (!filtering || isConnected(entry.id)) && summaryRow(entry, false, filtering))}
      </details>
    ));
  }

  useEffect(() => {
    if (!showResults || !filterResults.current) return;
    setCollapsedResults({});
    filterResults.current.scrollTop = 0;
    for (const group of filterResults.current.querySelectorAll('details')) group.open = true;
  }, [objectQuery, matchCase, showResults]);

  return (
    <div className={`app${isProductionActive ? ' is-production-active' : ''}`}>
      <header className="titlebar" data-tauri-drag-region={isPgPrototype ? 'deep' : undefined}>
        <div className="titlebar-brand">
          <span className="brand-dot" aria-hidden="true" />
          <span>DevTools</span>
          <span className="pg-muted">· {isPgPrototype ? 'PG 原型' : toolLabels[tool]}</span>
        </div>

        <div className="titlebar-center">
          <button
            type="button"
            className="palette-trigger"
            aria-label="打开命令面板"
            title={`命令面板 (${formatShortcut(['mod', 'K'])})`}
            onClick={() => setPaletteOpen(true)}
          >
            <Search size={13} aria-hidden />
            <span>搜索连接、表或命令…</span>
            <Kbd keys={['mod', 'K']} />
          </button>
        </div>

        <div className="titlebar-actions">
          <Button className="mobile-connections" size="sm" onClick={() => setSidebarOpen((open) => !open)} aria-expanded={sidebarOpen}>连接</Button>
          <ThemeControl />
          {tool === 'postgres' && (
            <div className="pg-layout-controls" role="group" aria-label="工作区布局">
              <IconButton className="pg-navigation-toggle" icon={PanelLeft} label="连接导航" aria-pressed={navigationVisible} onClick={() => setNavigationVisible(value => !value)} />
              <IconButton icon={PanelRight} label="对象检查器" aria-pressed={inspectorVisible} disabled={!activeDatabase && !sidebarInspection} onClick={() => setInspectorVisible(value => !value)} />
            </div>
          )}
        </div>
      </header>

      <div
        className={`desktop with-rail${tool === 'postgres' ? ' pg-desktop' : ''}${tool === 'postgres' && !navigationVisible ? ' pg-nav-hidden' : ''}${sidebarOpen ? ' show-sidebar' : ''}`}
        style={{ '--sidebar-width': `${sidebarWidth}px` } as CSSProperties}
      >
        <nav className="tool-rail" aria-label="工具切换">
          {toolOrder.map(name => {
            const Icon = toolIcons[name];
            return (
              <button
                key={name}
                type="button"
                className="rail-item"
                aria-label={toolLabels[name]}
                aria-pressed={tool === name}
                disabled={isPgPrototype && name !== 'postgres'}
                title={isPgPrototype && name !== 'postgres' ? '此原型仅支持 PostgreSQL' : toolLabels[name]}
                onClick={() => switchTool(name)}
              >
                <Icon size={17} strokeWidth={1.65} />
              </button>
            );
          })}
        </nav>

        <aside className="connections" aria-label="连接列表" onKeyDown={event => {
          if (tool !== 'postgres' || event.nativeEvent.isComposing) return;
          if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'f') {
            event.preventDefault();
            filterInput.current?.select();
          } else if (event.key === 'Escape' && objectFilter && !event.defaultPrevented) {
            setObjectFilter('');
            filterInput.current?.focus();
          }
        }}>
          <div className="sidebar-heading">
            <h2>{toolLabels[tool]} 连接</h2>
            <div className="controls">
              {tool === 'postgres' && (
                <>
                  <IconButton icon={FileUp} label="导入 PostgreSQL 连接配置" disabled={isPgPrototype || request.pending} onClick={importProfiles} />
                  <IconButton icon={FileDown} label="导出 PostgreSQL 连接配置" disabled={isPgPrototype || request.pending || !summaries.some(item => item.tool === 'postgres')} onClick={exportProfiles} />
                </>
              )}
              <IconButton icon={Plus} label="新建连接" title={`新建连接 (${formatShortcut(['mod', 'N'])})`} onClick={create} />
            </div>
          </div>

          {tool === 'postgres' && (
            <div className="pg-sidebar-filter">
              <input className="input" aria-label="筛选连接" placeholder="筛选连接" value={sidebarFilter} onChange={event => setSidebarFilter(event.target.value)} />
            </div>
          )}

          <div className="sidebar-content" hidden={showResults}>
            {objectQuery && !showResults && visible.length > 0 && (
              <p className="sidebar-empty" role="status">请先双击数据库进行连接，再筛选对象。</p>
            )}
            {!ready && !error && <Skeleton rows={5} compact />}
            {ready && visible.length === 0 && <p className="sidebar-empty">{sidebarFilter ? '没有匹配的连接' : '还没有已保存的连接'}</p>}
            {error && <div className="sidebar-empty"><Button onClick={() => void refresh()}>重试读取</Button></div>}
            {!!recent.length && (
              <div className="connection-group">
                <div className="group-name"><Clock3 size={12} />最近使用</div>
                {recent.map((item) => summaryRow(item, true))}
              </div>
            )}
            {connectionGroups(false)}
          </div>

          {showResults && (
            <div className="sidebar-content pg-filter-results" ref={filterResults} aria-label="对象筛选结果">
              {connectionGroups(true)}
              <p className="sidebar-empty" role="status">没有匹配的对象</p>
            </div>
          )}
          {tool === 'postgres' ? (
            <div className="sidebar-footer pg-object-filter" role="search" aria-label="对象筛选">
              <Search size={14} aria-hidden />
              <input ref={filterInput} aria-label="筛选对象" placeholder="筛选表、视图等对象" spellCheck={false}
                title="按名称筛选已连接库中的对象 · Ctrl+F 聚焦 · Esc 清除"
                value={objectFilter} onChange={event => setObjectFilter(event.target.value)}
                onKeyDown={event => {
                  if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
                    event.preventDefault();
                    const results = filterResults.current?.querySelectorAll<HTMLButtonElement>('button:has(mark)');
                    Array.from(results ?? []).find(button => button.checkVisibility())?.focus();
                  }
                }} />
              {objectFilter && <IconButton icon={X} label="清除对象筛选" size={14} onClick={() => {
                setObjectFilter('');
                filterInput.current?.focus();
              }} />}
              <IconButton icon={CaseSensitive} label="区分大小写" size={16} aria-pressed={matchCase} onClick={() => setMatchCase(value => !value)} />
              {isPgPrototype ? <span title="仅限本机只读连接"><LockKeyhole size={12} aria-label="仅限本机只读连接" /></span>
                : <span title="本地加密存储"><LockKeyhole size={12} aria-label="本地加密存储" /></span>}
            </div>
          ) : <div className="sidebar-footer"><LockKeyhole size={12} />本地加密存储</div>}
        </aside>

        <div
          className="divider"
          role="separator"
          tabIndex={0}
          aria-label="调整连接列表宽度"
          aria-orientation="vertical"
          aria-valuemin={175}
          aria-valuemax={390}
          aria-valuenow={sidebarWidth}
          onKeyDown={(event) => {
            if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
            event.preventDefault();
            setSidebarWidth((width) => Math.min(390, Math.max(175, width + (event.key === 'ArrowRight' ? 12 : -12))));
          }}
          onPointerDown={(event) => {
            dragging.current = { x: event.clientX, width: sidebarWidth };
            event.currentTarget.setPointerCapture(event.pointerId);
          }}
          onPointerMove={(event) => {
            if (!dragging.current) return;
            setSidebarWidth(Math.min(390, Math.max(175, dragging.current.width + event.clientX - dragging.current.x)));
          }}
          onPointerUp={() => { dragging.current = null; }}
          onLostPointerCapture={() => { dragging.current = null; }}
        />

        <main className="workspace">
          <div className="workspace-tabbar">
            <div
              className="tabs"
              role="group"
              aria-label="工作区标签"
              onKeyDown={event => {
                if (!(event.target instanceof HTMLButtonElement) || !event.target.classList.contains('tab-name')) return;
                const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('.tab-name'));
                const index = buttons.indexOf(event.target);
                const next = { ArrowLeft: index - 1, ArrowRight: index + 1, Home: 0, End: buttons.length - 1 }[event.key];
                if (next === undefined) return;
                event.preventDefault();
                buttons[Math.max(0, Math.min(next, buttons.length - 1))]?.focus();
              }}
            >
              {tabs.map((tab) => {
                const Icon = tab.type === 'connection' && tab.tool === 'postgres'
                  ? tab.object?.kind === 'table' || tab.command === 'browseTables' ? Table2 : tab.schema && !tab.object ? FolderTree : Database
                  : toolIcons[tab.tool];
                const name = shortTitle(tab);
                const table = tab.type === 'connection' && tab.tool === 'postgres' && tab.object?.kind === 'table' ? tab.object : undefined;
                const database = tab.type === 'connection' && tab.tool === 'postgres' ? tab.database : undefined;
                const menuEntries = () => [
                  ...(table ? tableNameEntries(table) : []),
                  ...(tab.type === 'connection' && database && isConnected(tab.summary.id, database) ? [{
                    label: `断开数据库连接 · ${database}`, action: () => disconnectPostgres(tab.summary, database),
                  }] : []),
                  ...tabCloseEntries(tabs.map(item => item.id), tab.id, closeTabs),
                ];
                const target = tab.type === 'connection' ? [tab.summary.name, tab.database, tab.schema, tab.object?.name].filter(Boolean).join(' / ') : tabTitle(tab);
                const duplicate = tabs.some(item => item.id !== tab.id && shortTitle(item) === name);
                const context = duplicate && tab.type === 'connection' && tab.database
                  ? [tab.summary.name, tab.object || tab.schema ? tab.database : undefined, tab.object && tab.schema].filter(Boolean).join(' / ') : '';
                return (
                  <div
                    key={tab.id}
                    ref={active === tab.id ? activeTabElement : undefined}
                    className={`tab${active === tab.id ? ' active' : ''}`}
                    data-connected={tab.type === 'connection' && tab.tool === 'postgres'
                      ? !!tab.activated && !tab.baseDisconnected && !tab.queryLost &&
                        (!tab.database || tab.sessionState === 'open') && isConnected(tab.summary.id, tab.database)
                      : undefined}
                    draggable
                    onDragStart={() => setDraggingTabId(tab.id)}
                    onDragOver={event => {
                      if (draggingTabId && draggingTabId !== tab.id) event.preventDefault();
                    }}
                    onDrop={event => {
                      event.preventDefault();
                      if (draggingTabId) reorderTab(draggingTabId, tab.id);
                      setDraggingTabId(null);
                    }}
                    onDragEnd={() => setDraggingTabId(null)}
                    onAuxClick={event => {
                      if (event.button === 1) {
                        event.preventDefault();
                        close(tab.id);
                      }
                    }}
                  >
                    <button
                      type="button"
                      className="tab-name"
                      aria-label={tabTitle(tab)}
                      aria-pressed={active === tab.id}
                      onClick={() => focus(tab)}
                      title={target}
                      onContextMenu={event => tabMenu.show(event, menuEntries())}
                      onKeyDown={event => {
                        if (table) tableNameShortcut(event, table);
                        if (event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10')) return;
                        event.preventDefault();
                        tabMenu.open(event.currentTarget, menuEntries());
                      }}
                    >
                      <Icon size={13} />
                      <span className="tab-label">{context ? `${name} · ${context}` : name}</span>
                    </button>
                    <IconButton icon={X} label={`关闭标签 ${tabTitle(tab)}`} onClick={() => close(tab.id)} />
                  </div>
                );
              })}
            </div>
            <IconButton
              className="tab-plus"
              icon={Plus}
              label={activeDatabase && activeDatabase.command !== 'browseTables' ? '新建 SQL 查询' : '新建连接标签'}
              title={activeDatabase && activeDatabase.command !== 'browseTables' ? `新建查询 (${formatShortcut(['mod', 'T'])})` : `新建连接 (${formatShortcut(['mod', 'N'])})`}
              onClick={handleTabBarPlus}
            />
          </div>

          {(error || request.error) && (
            <StatusMessage text={error || request.error} onDismiss={() => { setError(''); request.setError(''); }} />
          )}

          {!current && withOverviewInspection(
            <Empty
              tool={tool}
              onNew={create}
              recentConnections={emptyRecent}
              onOpenConnection={summary => open(summary)}
              onOpenPalette={() => setPaletteOpen(true)}
            />,
          )}

          {current && blocked(current) && <Notice kind="warning">正在更新连接或表，请等待操作完成后再编辑。</Notice>}
          {tabs.map((tab) => (
            <section key={tab.id} className="work-panel" hidden={tab.id !== active} inert={blocked(tab)} aria-label={tabTitle(tab)}>
              {tab.type === 'form' && <ConnectionForm initial={tab.draft} beforeSave={beforeSave} onSaved={(summary) => saved(tab.id, summary)} onCancel={() => close(tab.id)} />}
              {tab.type === 'connection' && (tab.tool === 'postgres' && !tab.activated ? (
                <div className="workspace-empty">
                  <div className="empty-panel">
                    <div className="empty-header"><Plug size={18} className="empty-tool-icon" /><h1>{tabTitle(tab)}</h1></div>
                    <p className="empty-desc">尚未连接。打开后再加载数据库内容。</p>
                    <Button kind="primary" onClick={() => focus(tab)}><PlugZap size={14} />打开连接</Button>
                  </div>
                </div>
              ) : tab.tool === 'postgres' && tab.database === undefined
                ? withOverviewInspection(
                  <PostgresDatabases
                    key={tab.revision}
                    summary={tab.summary}
                    onEdit={() => edit(tab.summary)}
                    isConnected={database => isConnected(tab.summary.id, database)}
                    onDisconnect={database => disconnectPostgres(tab.summary, database)}
                    onLoaded={(names, first) => { if (first) autoOpen(tab.summary, names); }}
                    onOpen={(database) => open(tab.summary, database)}
                  />,
                  tab.id === active,
                )
                : (
                  <ConnectionWorkspace
                    key={tab.revision}
                    tabId={tab.id}
                    baseDisconnected={tab.baseDisconnected}
                    baseLost={tab.sessionState === 'lost'}
                    queryRevision={tab.queryRevision}
                    summary={tab.summary}
                    database={tab.database}
                    schema={tab.schema}
                    object={tab.object}
                    command={tab.command}
                    sidebarInspection={tab.id === active ? sidebarInspection : undefined}
                    onNavigateSidebar={navigateSidebar}
                    clearSidebarInspection={() => setSidebarInspection(undefined)}
                    inspectorVisible={inspectorVisible}
                    initialInspectorWidth={inspectorWidth}
                    onInspectorWidthChange={setInspectorWidth}
                    revealInspector={() => setInspectorVisible(true)}
                    active={tab.id === active && !blocked(tab)}
                    tableRequest={tab.tableRequest}
                    onStatusChange={setRuntimeInfo}
                    onEdit={() => edit(tab.summary)}
                    onOpenCatalogObject={(item, action, scope) => open(tab.summary, tab.database, item?.schema ?? scope, item, action)}
                    beginTableChange={(table, target) => beginTableChange(tab, table, target)}
                    onTableChanged={(previous, next, duplicate) => tableChanged(tab, previous, next, duplicate)}
                    onDirtyChange={(dirty, target, lost) => {
                      if (!!tab.queryLost !== !!lost) {
                        setTabs(items => items.map(item => item.id === tab.id && item.type === 'connection'
                          ? { ...item, queryLost: !!lost } : item));
                      }
                      if (target) queryTargets.current.set(tab.id, target);
                      else queryTargets.current.delete(tab.id);
                      if (dirty) dirtyTabs.current.add(tab.id);
                      else dirtyTabs.current.delete(tab.id);
                    }}
                    onBeforeDisconnect={(action) => afterDiscard(dirtyTabs.current.has(tab.id), action)}
                    onConnected={() => {
                      connected(tab.summary);
                      if (tab.tool === 'postgres') setTabs(items => items.map(item =>
                        item.type === 'connection' && item.id === tab.id ? { ...item, sessionState: 'open', baseDisconnected: false } : item));
                    }}
                    onSessionLost={() => {
                      const keepQuery = queryTargets.current.has(tab.id);
                      setTabs(items => items.map(item => item.type === 'connection' && item.id === tab.id && item.activated
                        ? { ...item, sessionState: 'lost', baseDisconnected: keepQuery } : item));
                      toast.error(`${tab.summary.name} / ${tab.database} 工作区连接已断开，请核对未完成的操作。`);
                    }}
                    onDisconnected={() => {
                      setStatus(`已断开 ${tab.summary.name}`);
                      if (tab.tool === 'postgres') setTabs(items => items.map(item =>
                        item.type === 'connection' && item.id === tab.id ? disconnectedTab(item) : item));
                    }}
                  />
                ))}
            </section>
          ))}
        </main>
      </div>

      <footer className="statusbar">
        <div className="statusbar-left">
          {current?.type === 'connection' ? (
            <>
              <span>
                <strong>{current.summary.name}</strong>
                {(runtimeInfo.database || current.database) && <> · {runtimeInfo.database || current.database}</>}
                {runtimeInfo.schema && <> / {runtimeInfo.schema}</>}
              </span>
              {current.summary.environment === 'production' && <span className="status-pill prod">生产</span>}
              {runtimeInfo.transaction && <span className="status-pill tx">事务中</span>}
              {runtimeInfo.lastDurationMs !== undefined && (
                <span>{runtimeInfo.lastDurationMs} ms{runtimeInfo.lastRows !== undefined ? ` · ${runtimeInfo.lastRows} 行` : ''}</span>
              )}
            </>
          ) : (
            <span className="status-message" role="status">{status}</span>
          )}
        </div>
        <div className="statusbar-right">
          <span>
            <i className={`status-dot ${error ? 'error' : ready && (tool !== 'postgres' || connectedCount) ? 'ready' : ''}`} />
            {ready && tool === 'postgres' && `已连接 ${connectedCount} 个数据库 · `}
            {isPgPrototype ? '本机只读 · 仅保存至本次会话' : ready ? `${summaries.length} 个本地配置` : '本地配置'}
          </span>
        </div>
      </footer>

      {tabMenu.element}
      {rowMenu.element}
      <ToastViewport />

      {discardAction && (
        <Confirm
          title={discardAction.disconnect ? `断开「${discardAction.disconnect}」下的所有数据库？` : '丢弃未提交的修改？'}
          text="未保存的 SQL、数据草稿和未提交的事务可能丢失。正在进行的导入、导出或表操作可能被中断，请先确认操作结果。"
          confirmLabel={discardAction.disconnect ? '断开所有数据库' : '丢弃并继续'}
          onCancel={() => setDiscardAction(undefined)}
          onConfirm={() => { setDiscardAction(undefined); discardAction.run(); }}
        />
      )}
      {confirm && (
        <Confirm
          title="删除连接"
          text={`删除「${confirm.name}」及其本地配置？相应的工作区会关闭，未提交的修改会丢弃。`}
          confirmLabel="删除连接"
          onConfirm={() => remove(confirm)}
          onCancel={() => setConfirm(null)}
        />
      )}

      <CommandPalette
        open={paletteOpen}
        onClose={() => setPaletteOpen(false)}
        connections={summaries}
        activeDatabase={activeDatabase && activeDatabase.database ? { summary: activeDatabase.summary, database: runtimeInfo.database ?? activeDatabase.database } : undefined}
        onOpenConnection={summary => open(summary)}
        onOpenObject={(summary, db, obj) => open(summary, db, obj.schema, obj)}
        onNewConnection={create}
        onNewQuery={activeDatabase && activeDatabase.command !== 'browseTables'
          ? () => window.dispatchEvent(new CustomEvent('devtools:new-query', { detail: { tabId: activeDatabase.id } }))
          : undefined}
        onSwitchTool={switchTool}
        onToggleNavigation={() => setNavigationVisible(value => !value)}
        onToggleInspector={() => setInspectorVisible(value => !value)}
      />
    </div>
  );
}

function ConnectionWorkspace({
  tabId,
  baseDisconnected,
  baseLost,
  queryRevision,
  summary,
  database,
  schema,
  object,
  command,
  inspectorVisible,
  initialInspectorWidth,
  onInspectorWidthChange,
  revealInspector,
  active,
  tableRequest,
  onStatusChange,
  onEdit,
  onConnected,
  onSessionLost,
  onDisconnected,
  onDirtyChange,
  onBeforeDisconnect,
  beginTableChange,
  onTableChanged,
  onOpenCatalogObject,
  sidebarInspection,
  onNavigateSidebar,
  clearSidebarInspection,
}: {
  tabId: string;
  baseDisconnected?: boolean;
  baseLost: boolean;
  onSessionLost: () => void;
  queryRevision?: number;
  summary: ConnectionSummary;
  database?: string;
  schema?: string;
  object?: PgTreeObject;
  command?: WorkspaceCommand;
  onEdit: () => void;
  onConnected: () => void;
  onDisconnected: () => void;
  onStatusChange: (info: WorkspaceRuntimeInfo) => void;
  sidebarInspection?: SidebarInspection;
  onNavigateSidebar: (schema: string, name: string, kind: PgTreeObject['kind'], identity?: string) => void;
  clearSidebarInspection: () => void;
  onOpenCatalogObject: (object?: PgTreeObject, command?: TableCommand, schema?: string) => void;
  onDirtyChange: (dirty: boolean, queryDatabase?: string, queryLost?: boolean) => void;
  onBeforeDisconnect: (action: () => void) => void;
  beginTableChange: (table?: PgTreeObject, target?: PgTreeObject) => (() => void) | undefined;
  onTableChanged: (previous: PgTreeObject | undefined, next: PgTreeObject | undefined, duplicate: boolean) => void;
  inspectorVisible: boolean;
  initialInspectorWidth: number;
  onInspectorWidthChange: (width: number) => void;
  revealInspector: () => void;
  active: boolean;
  tableRequest?: TableRequest;
}) {
  const [session, setSession] = useState<{ id: string; readOnly: boolean } | null>(null);
  const [confirm, setConfirm] = useState(false);
  const [working, setWorking] = useState(false);
  const request = useRequest();
  const sessionId = useRef<string | null>(null);
  const lostWhileOpening = useRef<Set<string> | undefined>(undefined);
  const notifyLoss = useRef(onSessionLost);
  useEffect(() => { notifyLoss.current = onSessionLost; }, [onSessionLost]);
  const mounted = useRef(true);
  const commands = useContextMenu('连接操作');

  useEffect(() => () => {
    mounted.current = false;
    if (sessionId.current && window.desktop) void window.desktop.close(sessionId.current).catch(() => undefined);
  }, []);

  useEffect(() => {
    if (summary.tool !== 'postgres') return;
    return bridge().onPostgresSessionLost(lost => {
      lostWhileOpening.current?.add(lost);
      if (sessionId.current !== lost) return;
      sessionId.current = null;
      setConfirm(false);
      notifyLoss.current();
    });
  }, [summary.tool]);

  function connect() {
    void request.execute(async (id) => {
      const losses = new Set<string>();
      lostWhileOpening.current = losses;
      try {
        const opened = await bridge().open(summary.id, id, database, object?.schema ?? schema);
        if (losses.has(opened.id)) throw new Error('工作区连接已中断，请重新连接。');
        if (!mounted.current) await bridge().close(opened.id);
        return opened;
      } finally {
        lostWhileOpening.current = undefined;
      }
    }, (opened) => {
      sessionId.current = opened.id;
      setSession(opened);
      onConnected();
    });
  }

  useEffect(() => {
    if (database === undefined || request.pending) return;
    if (!session || ((baseDisconnected || baseLost) && tableRequest)) connect();
  }, [database, tableRequest]);

  function disconnect() {
    if (!session) return;
    setWorking(true);
    void bridge().close(session.id).then(() => {
      sessionId.current = null;
      setSession(null);
      onDisconnected();
    }).catch((reason) => request.setError(errorMessage(reason))).finally(() => setWorking(false));
  }

  function setWritable() {
    if (!session) return;
    setConfirm(false);
    setWorking(true);
    void bridge().setWritable(session.id, session.readOnly).then(() => {
      setSession({ ...session, readOnly: !session.readOnly });
      toast.info(session.readOnly ? '已启用写入权限' : '已切回只读模式');
    }).catch((reason) => request.setError(errorMessage(reason))).finally(() => setWorking(false));
  }

  const compact = summary.tool === 'postgres' && !!session;
  const production = summary.environment === 'production';
  const identity = `${summary.name} · ${summary.host}:${summary.port} · ${environments[summary.environment]}`;
  const connectionTools = compact && (
    <div className="command-group">
      {(production || session?.readOnly) && (
        <Button
          className="session-mode"
          disabled={isPgPrototype || working}
          onClick={() => session?.readOnly ? setConfirm(true) : setWritable()}
          title={isPgPrototype ? '原型仅支持只读查询' : session?.readOnly ? '启用写入' : '切回只读'}
        >
          <LockKeyhole size={12} />{production ? '生产 · ' : ''}{session?.readOnly ? '只读' : '可写'}
        </Button>
      )}
      <IconButton
        icon={Ellipsis}
        label="连接操作"
        title={`连接操作 · ${identity}`}
        aria-haspopup="menu"
        onClick={event => commands.open(event.currentTarget, [
          { label: '编辑连接设置', action: onEdit },
          { label: '断开当前工作区', action: () => onBeforeDisconnect(disconnect), disabled: working },
        ])}
      />
    </div>
  );

  return (
    <>
      {!compact && (
        <header className="work-heading">
          <div><h1>{database ?? summary.name}</h1><p>{identity}</p></div>
          <div className="controls">
            {session && (summary.environment === 'production' || session.readOnly) && (
              <Button disabled={working} onClick={() => session.readOnly ? setConfirm(true) : setWritable()}>
                <LockKeyhole size={14} />{session.readOnly ? '只读 · 启用写入' : '切回只读'}
              </Button>
            )}
            <IconButton icon={Settings2} label="编辑连接设置" onClick={onEdit} />
            {session ? (
              <Button disabled={working} onClick={() => onBeforeDisconnect(disconnect)}><Plug size={14} />断开</Button>
            ) : request.pending ? (
              <Button onClick={() => void request.cancel()}><Square size={14} />取消连接</Button>
            ) : (
              <Button kind="primary" onClick={connect}><PlugZap size={14} />连接</Button>
            )}
          </div>
        </header>
      )}
      {request.error && (
        <div className="connection-error">
          <Notice kind="error" inline>{request.error}</Notice>
        </div>
      )}
      {(!session || (baseLost && !baseDisconnected)) && (
        <div className="workspace-empty">
          <div className="empty-panel">
            <div className="empty-header">
              <Plug size={18} className="empty-tool-icon" />
              <h1>{request.pending ? '正在连接…' : '连接已断开'}</h1>
            </div>
            <p className="empty-desc">{request.pending ? '正在等待服务响应。' : baseLost
              ? '当前工作区连接异常中断。请核对事务及写入结果，重新连接不会自动重试写入。'
              : '连接服务后可在此工作区浏览和操作数据。'}</p>
            {!request.pending && (
              <div className="controls">
                <Button kind="primary" onClick={connect}><PlugZap size={14} />{request.error ? '重试连接' : baseLost ? '重新连接' : '打开连接'}</Button>
              </div>
            )}
          </div>
        </div>
      )}
      {session && summary.tool === 'postgres' && (
        <PostgresWorkspace
          tabId={tabId}
          sessionId={session.id}
          readOnly={session.readOnly}
          connectionId={summary.id}
          database={database}
          initialSchema={schema}
          initialObject={object}
          initialCommand={command}
          onDirtyChange={onDirtyChange}
          onStatusChange={onStatusChange}
          connectionName={summary.name}
          onOpenCatalogObject={onOpenCatalogObject}
          beginTableChange={beginTableChange}
          onTableChanged={onTableChanged}
          visibleDatabases={summary.visibleDatabases}
          inspectorVisible={inspectorVisible}
          initialInspectorWidth={initialInspectorWidth}
          onInspectorWidthChange={onInspectorWidthChange}
          revealInspector={revealInspector}
          active={active}
          tableRequest={tableRequest}
          baseDisconnected={baseDisconnected}
          baseLost={baseLost}
          queryRevision={queryRevision}
          connectionTools={baseDisconnected
            ? <Button size="sm" disabled={request.pending} onClick={connect}><PlugZap size={14} />重新连接 {database}</Button>
            : connectionTools}
          sidebarInspection={sidebarInspection}
          onNavigateSidebar={onNavigateSidebar}
          clearSidebarInspection={clearSidebarInspection}
        />
      )}
      {session && summary.tool === 'redis' && <RedisWorkspace sessionId={session.id} readOnly={session.readOnly} />}
      {session && summary.tool === 'kafka' && <KafkaWorkspace sessionId={session.id} readOnly={session.readOnly} />}
      {commands.element}
      {confirm && (
        <Confirm
          title="启用生产写入"
          text={`此工作区将允许写入「${database ? `${database} · ${summary.name}` : summary.name}」。操作仍受服务端账号权限限制。`}
          confirmLabel="启用写入"
          onConfirm={setWritable}
          onCancel={() => setConfirm(false)}
        />
      )}
    </>
  );
}

function PostgresDatabases({ summary, isConnected, onDisconnect, onEdit, onLoaded, onOpen }: {
  summary: ConnectionSummary;
  isConnected: (database: string) => boolean;
  onDisconnect: (database: string) => void;
  onEdit: () => void;
  onLoaded: (names: string[], first: boolean) => void;
  onOpen: (database: string) => void;
}) {
  const request = useRequest();
  const menu = useContextMenu('数据库操作');
  const [databases, setDatabases] = useState<string[]>();
  const [filter, setFilter] = useState('');
  const [selectedIndex, setSelectedIndex] = useState(0);
  const autoOpened = useRef(false);
  const shown = databases?.filter((name) => name.toLowerCase().includes(filter.trim().toLowerCase())) ?? [];

  function load() {
    void request.execute((id) => bridge().listPostgresDatabases(summary.id, id), (names) => {
      const visible = visibleDatabaseNames(names, summary);
      setDatabases(visible);
      onLoaded(visible, !autoOpened.current);
      autoOpened.current = true;
    });
  }

  useEffect(load, [summary.id]);

  return (
    <>
      <header className="work-heading">
        <div>
          <h1>{summary.name}</h1>
          <p>{summary.host}:{summary.port} · {environments[summary.environment]}{databases ? ` · ${databases.length} 个数据库` : ''}</p>
        </div>
        <div className="controls">
          {!!shown.length && (
            <Button kind="primary" onClick={() => onOpen(shown[0])}>
              <Database size={14} />打开 {shown[0]}
            </Button>
          )}
          <IconButton icon={Settings2} label="编辑连接设置" onClick={onEdit} />
          {request.pending
            ? <Button onClick={() => void request.cancel()}><Square size={14} />取消</Button>
            : <Button onClick={load}><RefreshCw size={14} />{request.error ? '重试连接' : '刷新数据库'}</Button>}
        </div>
      </header>
      <div className="toolbar pg-overview-toolbar">
        <strong>数据库</strong>
        <input
          className="input"
          aria-label="筛选数据库"
          placeholder="筛选数据库（↑↓ 选择，回车打开）"
          value={filter}
          onChange={(event) => { setFilter(event.target.value); setSelectedIndex(0); }}
          onKeyDown={event => {
            if (!shown.length) return;
            if (event.key === 'ArrowDown') {
              event.preventDefault();
              setSelectedIndex(i => Math.min(shown.length - 1, i + 1));
            } else if (event.key === 'ArrowUp') {
              event.preventDefault();
              setSelectedIndex(i => Math.max(0, i - 1));
            } else if (event.key === 'Enter') {
              event.preventDefault();
              onOpen(shown[selectedIndex] ?? shown[0]);
            }
          }}
        />
      </div>
      {request.error && (
        <div className="connection-error">
          <Notice kind="error" inline>{request.error}</Notice>
        </div>
      )}
      {menu.element}
      <div className="scroll pg-overview" aria-label="数据库列表" aria-busy={request.pending}>
        {request.pending && <Skeleton rows={5} />}
        {!request.pending && !request.error && shown.length === 0 && (
          <p className="placeholder">{databases?.length ? '没有匹配的数据库。' : '此账号没有可打开的数据库。'}</p>
        )}
        {!!shown.length && (
          <ul className="pg-overview-list">
            {shown.map((database, idx) => (
              <li key={database} className={idx === selectedIndex ? 'is-focused' : undefined}>
                <button type="button" data-connected={isConnected(database)}
                  title={`${database} · ${isConnected(database) ? '已连接' : '未连接'} · 双击打开 · Ctrl+C 复制数据库名`}
                  onKeyDown={event => copyShortcut(event, [nameEntry(database, '复制数据库名')])}
                  onClick={event => event.detail === 0 ? onOpen(database) : setSelectedIndex(idx)}
                  onDoubleClick={() => onOpen(database)}
                  onContextMenu={event => menu.show(event, [
                    nameEntry(database, '复制数据库名'),
                    ...(isConnected(database) ? [{ label: '断开连接', action: () => onDisconnect(database) }] : []),
                    { label: '打开工作区', action: () => onOpen(database) },
                  ])}>
                  <Database size={15} aria-hidden />
                  <span>{database}</span>
                  <ArrowUpRight size={14} aria-hidden />
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </>
  );
}
