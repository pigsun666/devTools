import { isPgPrototype } from './tauri-bridge';
import { toolOrder, type Tool } from '../shared/contracts';

// Keep SQL, history and open tabs out of persistent storage in the session-only prototype.
function workspaceStorage() { return isPgPrototype ? sessionStorage : localStorage; }

const LAYOUT_KEY = 'devtools.layout.v2';
const QUERY_DRAFT_PREFIX = 'devtools.queryDrafts.v2:';

export interface PersistedTab {
  type: 'connection';
  connectionId: string;
  database?: string;
  schema?: string;
  object?: { schema: string; name: string; kind: 'table' | 'view' | 'materialized view' | 'function' | 'sequence' | 'index'; identity: string };
  command?: string;
}

export interface LayoutState {
  tool: Tool;
  sidebarWidth: number;
  inspectorWidth: number;
  navigationVisible: boolean;
  inspectorVisible: boolean;
  expandedConnections: Record<string, boolean>;
  tabs: PersistedTab[];
  activeTabIndex: number;
}

const defaultLayout: LayoutState = {
  tool: 'postgres',
  sidebarWidth: 245,
  inspectorWidth: 294,
  navigationVisible: true,
  inspectorVisible: false,
  expandedConnections: {},
  tabs: [],
  activeTabIndex: -1,
};

export function loadLayoutState(): LayoutState {
  try {
    const raw = workspaceStorage().getItem(LAYOUT_KEY);
    if (!raw) return defaultLayout;
    const parsed = JSON.parse(raw) as Partial<LayoutState>;
    const tool = parsed.tool && toolOrder.includes(parsed.tool) ? parsed.tool : 'postgres';
    return {
      tool,
      sidebarWidth: typeof parsed.sidebarWidth === 'number' ? Math.min(390, Math.max(175, parsed.sidebarWidth)) : defaultLayout.sidebarWidth,
      inspectorWidth: typeof parsed.inspectorWidth === 'number' ? Math.min(510, Math.max(200, parsed.inspectorWidth)) : defaultLayout.inspectorWidth,
      navigationVisible: typeof parsed.navigationVisible === 'boolean' ? parsed.navigationVisible : true,
      inspectorVisible: typeof parsed.inspectorVisible === 'boolean' ? parsed.inspectorVisible : false,
      expandedConnections: parsed.expandedConnections && typeof parsed.expandedConnections === 'object' ? parsed.expandedConnections : {},
      tabs: Array.isArray(parsed.tabs) ? parsed.tabs.slice(0, 24) : [],
      activeTabIndex: typeof parsed.activeTabIndex === 'number' ? parsed.activeTabIndex : -1,
    };
  } catch {
    return defaultLayout;
  }
}

export function saveLayoutState(state: LayoutState) {
  try {
    workspaceStorage().setItem(LAYOUT_KEY, JSON.stringify(state));
  } catch {
    /* Ignore storage quota errors */
  }
}

export interface PersistedQueryTab {
  id: string;
  name: string;
  sql: string;
  savedId?: string;
  savedSql?: string;
  savedDatabase?: string;
}

export type QueryHistoryEntry = { createdAt: number; sql: string };

export interface PersistedQueryStore {
  activeId?: string;
  queries: PersistedQueryTab[];
}

export function queryDraftScope(schema?: string, object?: { schema: string; kind: string; name: string; identity: string }, command?: string) {
  return JSON.stringify([object?.schema ?? schema ?? null, object?.kind ?? null, object?.name ?? null,
    object?.identity ?? null, command && command !== 'data' ? command : null]);
}

function draftPrefix(connectionId: string, database: string) {
  return `devtools.queryDrafts.v3:${JSON.stringify([connectionId, database])}:`;
}

function readDrafts(key: string, legacyKey?: string): PersistedQueryStore | undefined {
  const raw = workspaceStorage().getItem(key) ?? (legacyKey && workspaceStorage().getItem(legacyKey));
  if (!raw) return;
  const parsed = JSON.parse(raw) as Partial<PersistedQueryStore>;
  if (!Array.isArray(parsed.queries) || !parsed.queries.length ||
    parsed.queries.some(query => typeof query?.id !== 'string' || typeof query.name !== 'string' || typeof query.sql !== 'string')) {
    throw new Error('本地查询草稿格式错误。');
  }
  const queries = parsed.queries;
  return { activeId: queries.find(query => query.id === parsed.activeId)?.id ?? queries[0].id, queries };
}

export function loadQueryDrafts(connectionId: string, database: string, scope: string) {
  // 旧版只有数据库级草稿，保留给该库的主查询页，避免每张表重复恢复。
  const legacyKey = scope === queryDraftScope() ? `${QUERY_DRAFT_PREFIX}${connectionId}:${database}` : undefined;
  return readDrafts(draftPrefix(connectionId, database) + scope, legacyKey);
}

export function serializeQueryDrafts(activeId: string, queries: PersistedQueryTab[]) {
  return JSON.stringify({ activeId, queries: queries.map(({ id, name, sql, savedId, savedSql, savedDatabase }) =>
    ({ id, name, sql, savedId, savedSql, savedDatabase })) });
}

export function saveQueryDrafts(connectionId: string, database: string, scope: string, snapshot: string) {
  workspaceStorage().setItem(draftPrefix(connectionId, database) + scope, snapshot);
}

export function moveQueryDrafts(connectionId: string, database: string, from: string, to: string) {
  const source = loadQueryDrafts(connectionId, database, from);
  const target = loadQueryDrafts(connectionId, database, to);
  if (!source || from === to) return target;
  const queries = [...source.queries];
  for (const query of target?.queries ?? []) {
    const existing = queries.find(item => item.id === query.id);
    if (existing && existing.sql === query.sql) continue;
    queries.push(existing ? { ...query, id: crypto.randomUUID() } : query);
  }
  const activeId = source.activeId ?? queries[0].id;
  saveQueryDrafts(connectionId, database, to, serializeQueryDrafts(activeId, queries));
  workspaceStorage().removeItem(draftPrefix(connectionId, database) + from);
  return { activeId, queries };
}

export function renameTableDrafts(connectionId: string, database: string | undefined,
  previous: { schema: string; name: string }, next: { schema: string; name: string }) {
  if (!database) return;
  const prefix = draftPrefix(connectionId, database);
  const scopes = Object.keys(workspaceStorage()).filter(key => key.startsWith(prefix)).map(key => key.slice(prefix.length));
  for (const scope of scopes) {
    const [schema, kind, name, identity, command] = JSON.parse(scope);
    if (schema !== previous.schema || kind !== 'table' || name !== previous.name) continue;
    moveQueryDrafts(connectionId, database, scope, queryDraftScope(next.schema, { ...next, kind, identity }, command));
  }
}

function historyKey(connectionId: string, database: string) {
  return `devtools.queryHistory.v3:${JSON.stringify([connectionId, database])}`;
}

export function loadQueryHistory(connectionId: string, database: string): QueryHistoryEntry[] {
  const raw = workspaceStorage().getItem(historyKey(connectionId, database)) ??
    workspaceStorage().getItem(`${QUERY_DRAFT_PREFIX}${connectionId}:${database}`);
  if (!raw) return [];
  const { history } = JSON.parse(raw);
  if (history === undefined) return [];
  if (!Array.isArray(history) || history.some(entry => typeof entry?.sql !== 'string' || typeof entry.createdAt !== 'number')) {
    throw new Error('本地查询历史格式错误。');
  }
  return history.slice(0, 100);
}

export function appendQueryHistory(connectionId: string, database: string, entry: QueryHistoryEntry) {
  // 同库多个工作区共享历史，仅在实际新增时读取、追加，切库或编辑文本均不写入。
  const history = [entry, ...loadQueryHistory(connectionId, database)].slice(0, 100);
  workspaceStorage().setItem(historyKey(connectionId, database), JSON.stringify({ history }));
  return history;
}
