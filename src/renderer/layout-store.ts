import { toolOrder, type Tool } from '../shared/contracts';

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
    const raw = localStorage.getItem(LAYOUT_KEY);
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
    localStorage.setItem(LAYOUT_KEY, JSON.stringify(state));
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

export interface PersistedQueryStore {
  activeId?: string;
  queries: PersistedQueryTab[];
  history: { createdAt: number; sql: string }[];
}

export function loadQueryDrafts(connectionId?: string, database?: string): PersistedQueryStore | null {
  if (!connectionId || !database) return null;
  try {
    const raw = localStorage.getItem(`${QUERY_DRAFT_PREFIX}${connectionId}:${database}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<PersistedQueryStore>;
    if (!Array.isArray(parsed.queries) || !parsed.queries.length) return null;
    return {
      activeId: typeof parsed.activeId === 'string' ? parsed.activeId : undefined,
      queries: parsed.queries.slice(0, 20),
      history: Array.isArray(parsed.history) ? parsed.history.slice(0, 100) : [],
    };
  } catch {
    return null;
  }
}

export function saveQueryDrafts(connectionId: string | undefined, database: string | undefined, store: PersistedQueryStore) {
  if (!connectionId || !database) return;
  try {
    localStorage.setItem(`${QUERY_DRAFT_PREFIX}${connectionId}:${database}`, JSON.stringify({
      activeId: store.activeId,
      queries: store.queries.slice(0, 20).map(q => ({
        id: q.id,
        name: q.name,
        sql: q.sql,
        savedId: q.savedId,
        savedSql: q.savedSql,
        savedDatabase: q.savedDatabase,
      })),
      history: store.history.slice(0, 100),
    }));
  } catch {
    /* Ignore storage quota errors */
  }
}
