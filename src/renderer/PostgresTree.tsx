import { createContext, useContext, useEffect, useMemo, useState, type MouseEvent } from 'react';
import { ChevronRight, Copy, FileCode2, LoaderCircle, RefreshCw } from 'lucide-react';
import type { ConnectionSummary } from '../shared/contracts';
import { bridge, IconButton, useRequest } from './ui';
import type { ObjectStructure } from './postgres/ObjectDetails';
import { NodeIcon, type NodeKind, type TreeInspection } from './postgres/TreeInspection';
import { tableInspectionGroups } from './postgres/table-inspection';
import { copyShortcut, useContextMenu } from './ContextMenu';
import { nameEntry, tableEntries, tableNameEntries, useTableMenu, type TableCommand } from './postgres/TableMenu';

export const postgresKinds = {
  table: '表', view: '视图', 'materialized view': '物化视图',
  function: '函数', sequence: '序列', index: '索引',
} as const;

export type WorkspaceCommand = TableCommand | 'browseTables';

export interface PgTreeObject {
  schema: string;
  name: string;
  kind: keyof typeof postgresKinds;
  identity: string;
}

export function visibleDatabaseNames(names: string[], connection: Pick<ConnectionSummary, 'visibleDatabases'>) {
  const visible = connection.visibleDatabases;
  return visible?.length ? names.filter(name => visible.includes(name)) : names;
}

type OpenDatabase = (database: string, schema?: string, object?: PgTreeObject, command?: WorkspaceCommand) => void;
const InspectionContext = createContext<{
  pattern?: RegExp;
  selectedKey?: string;
  inspect: (selection: TreeInspection) => void;
  showMenu: ReturnType<typeof useContextMenu>['show'];
}>({ inspect() {}, showMenu() {} });
const keyOf = (...parts: string[]) => JSON.stringify(parts);
const inspectObject = (database: string, object: PgTreeObject): TreeInspection => ({
  key: keyOf(database, object.schema, object.kind, object.name, object.identity),
  database, schema: object.schema, kind: object.kind, title: object.name, object,
});


function ObjectName({ name }: { name: string }) {
  const { pattern } = useContext(InspectionContext);
  if (!pattern) return name;
  return name.split(pattern).map((part, index) => index % 2 ? <mark key={index}>{part}</mark> : part);
}

export function PostgresTree({ connection, filter, matchCase, expanded, connectedDatabases, disconnectRevision, onOpen, onDisconnect, selectedKey, onInspect }: {
  connection: ConnectionSummary;
  filter?: string;
  matchCase: boolean;
  expanded: boolean;
  connectedDatabases: Set<string>;
  disconnectRevision: number;
  onDisconnect: (database: string) => void;
  onOpen: OpenDatabase;
  selectedKey?: string;
  onInspect: (selection: TreeInspection) => void;
}) {
  const menu = useContextMenu('数据库对象操作');
  const pattern = useMemo(() => {
    if (!filter) return;
    const literal = filter.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp('(' + literal + ')', matchCase ? 'u' : 'iu');
  }, [filter, matchCase]);
  const [names, setNames] = useState<string[]>();
  const request = useRequest();
  function load() {
    void request.execute(id => bridge().listPostgresDatabases(connection.id, id), setNames);
  }
  const listDatabases = expanded && !filter;
  useEffect(() => { if (listDatabases) load(); }, [listDatabases, connection.id]);
  useEffect(() => { if (disconnectRevision) request.setError(''); }, [disconnectRevision]);
  if (pattern) return <InspectionContext.Provider value={{ pattern, selectedKey, inspect: onInspect, showMenu: menu.show }}>
    <div className="pg-connection-tree" hidden={!expanded}>
      {visibleDatabaseNames([...connectedDatabases], connection).map(database =>
        <FilteredDatabase key={database} connectionId={connection.id} database={database} pattern={pattern}
          readOnly={connection.environment === 'production'} onOpen={onOpen} onDisconnect={() => onDisconnect(database)} />)}
    </div>
    {menu.element}
  </InspectionContext.Provider>;
  const visible = names && visibleDatabaseNames(names, connection);
  return <InspectionContext.Provider value={{ selectedKey, inspect: onInspect, showMenu: menu.show }}><div className="pg-connection-tree" hidden={!expanded} aria-busy={request.pending}>
    {request.pending && <p className="pg-tree-message" role="status">正在读取数据库…</p>}
    {request.error && <div className="pg-tree-load-error">
      <p className="pg-tree-message tree-error" role="alert">{request.error}</p>
      <IconButton icon={RefreshCw} label="重试读取数据库" onClick={load} />
    </div>}
    {visible?.length === 0 && <p className="pg-tree-message">没有可显示的数据库</p>}
    {visible?.map(name => <DatabaseBranch key={`${disconnectRevision}:${name}`} connected={connectedDatabases.has(name)} onDisconnect={() => onDisconnect(name)} connectionId={connection.id} database={name} readOnly={connection.environment === 'production'} onOpen={onOpen} />)}
  </div>{menu.element}</InspectionContext.Provider>;
}

function useTreeRequest<T>(revision: number, enabled: boolean, load: ((id: string) => Promise<T>) | undefined, done: (value: T) => void) {
  const request = useRequest();
  const [started, setStarted] = useState(revision);
  const queued = started !== revision;
  function refresh() {
    if (!load || request.pending) return;
    setStarted(revision);
    void request.execute(load, done);
  }
  useEffect(() => {
    if (enabled && queued && !request.pending) refresh();
  }, [enabled, queued, revision, request.pending]);
  return { request, refresh, queued };
}

function TreeBranch({ label, kind, selection, load, onOpen, onMenu, refreshKey = 0, connected, onDisconnect, defaultExpanded, onRefresh, count, children }: {
  label: string;
  kind: NodeKind;
  selection: TreeInspection;
  load?: (id: string) => Promise<void>;
  onOpen?: () => void;
  onMenu?: (event: MouseEvent<HTMLElement>, refresh: () => void) => void;
  refreshKey?: number;
  defaultExpanded?: boolean;
  onRefresh?: () => void;
  count?: number;
  connected?: boolean;
  onDisconnect?: () => void;
  children: React.ReactNode;
}) {
  const { selectedKey, inspect, showMenu, pattern } = useContext(InspectionContext);
  const selected = selectedKey === selection.key;
  const table = selection.object?.kind === 'table' ? selection.object : undefined;
  const names = table ? tableNameEntries(table)
    : kind === 'database' ? [nameEntry(label, '复制数据库名')]
    : kind === 'schema' ? [nameEntry(label, '复制模式名')] : [];
  const [expanded, setExpanded] = useState(!!defaultExpanded);
  const [loaded, setLoaded] = useState(false);
  const { request, refresh } = useTreeRequest(refreshKey, expanded && connected !== false, load, () => {
    setLoaded(true);
    if (kind === 'database') setExpanded(true);
  });
  const connecting = connected === false && request.pending;
  useEffect(() => { if (pattern && defaultExpanded) setExpanded(true); }, [pattern, defaultExpanded]);
  useEffect(() => { if (!expanded || request.error) setLoaded(false); }, [refreshKey, request.error]);
  useEffect(() => {
    if (connected !== false) return;
    setExpanded(false);
    setLoaded(false);
    request.setError('');
    if (request.pending) void request.cancel();
  }, [connected]);
  function toggle() {
    if (request.pending) return;
    if (!table) inspect(selection);
    if (load && kind === 'database' && !expanded && (!connected || !loaded)) {
      refresh();
      return;
    }
    setExpanded(!expanded);
    if (!expanded && !loaded) refresh();
  }
  const state = connected === undefined ? '' : connecting ? ' · 正在连接' : connected ? ' · 已连接' : ' · 未连接';
  const disclosure = expanded ? '折叠' : '展开';
  const doubleClick = table ? '打开表数据' : connected === false ? '连接并展开' : disclosure;
  return <div className="pg-tree-branch">
    <div className={`pg-tree-line${selected ? ' pg-tree-selected' : ''}`}
      data-connected={connected} aria-busy={request.pending}
      onKeyDown={names.length ? event => copyShortcut(event, names) : undefined}
      onContextMenu={onMenu || names.length ? event => {
        if (onMenu) onMenu(event, onRefresh ?? refresh);
        else showMenu(event, [
          ...names,
          ...(connected && onDisconnect ? [{ label: '断开连接', action: onDisconnect }] : []),
          { label: connected === false ? '连接并展开' : expanded ? '折叠' : '展开', action: toggle, disabled: request.pending },
          ...(onOpen ? [{ label: '打开工作区', action: onOpen }] : []),
        ]);
      } : undefined}>
      <IconButton className="pg-tree-disclosure" icon={ChevronRight}
        label={table ? `${disclosure} ${label} 表结构` : `${disclosure} ${label} 节点`}
        aria-expanded={expanded} onClick={toggle} />
      <button type="button" className="pg-tree-toggle" aria-label={label} aria-expanded={table ? undefined : expanded}
        title={`${label}${state} · 双击${doubleClick}${names.length ? ' · Ctrl+C ' + names[0].label : ''}`}
        aria-current={selected ? 'true' : undefined}
        onClick={event => {
          if (event.detail === 0) (onOpen ?? toggle)();
          else if (event.detail === 1) inspect(selection);
        }}
        onDoubleClick={table ? onOpen : toggle}>
        {connecting ? <LoaderCircle size={14} className="pg-tree-spinner" aria-hidden /> : <NodeIcon kind={kind} />}
        <span>{table ? <ObjectName name={label} /> : label}</span>
        {count !== undefined && <small className="pg-filter-count">{count}</small>}
      </button>
      {names.length > 0 && <IconButton className="pg-tree-copy" icon={Copy} label={names[0].label} onClick={names[0].action} />}
      {onOpen && <IconButton icon={FileCode2} label={`打开 ${label}`} onClick={onOpen} />}
      {expanded && (load || onRefresh) && <IconButton icon={RefreshCw} label={`刷新 ${label}`} disabled={request.pending} onClick={onRefresh ?? refresh} />}
    </div>
    {!expanded && request.error && <div className="pg-tree-load-error">
      <p className="pg-tree-message tree-error" role="alert">{request.error}</p>
      <IconButton icon={RefreshCw} label={`重试读取 ${label}`} onClick={toggle} disabled={request.pending} />
    </div>}
    {expanded && connected !== false && <div className="pg-tree-children" aria-busy={request.pending}>
      {request.pending && <p className="pg-tree-message" role="status">加载中…</p>}
      {request.error && <p className="pg-tree-message tree-error" role="alert" title={request.error}>{request.error}</p>}
      {(!load || (loaded && !request.error)) && children}
    </div>}
  </div>;
}

type KindMatches = Map<PgTreeObject['kind'], PgTreeObject[]>;
type DatabaseProps = {
  connectionId: string; database: string; readOnly: boolean; onOpen: OpenDatabase; onDisconnect: () => void;
};

function FilteredDatabase({ pattern, ...props }: DatabaseProps & { pattern: RegExp }) {
  const { connectionId, database } = props;
  const [objects, setObjects] = useState<PgTreeObject[]>();
  const [revision, setRevision] = useState(0);
  const { request, refresh, queued } = useTreeRequest(revision, true, async id => {
    const catalog = await bridge().postgresCatalog(connectionId, database, 'objects', { search: '' }, id) as { objects: PgTreeObject[] };
    return catalog.objects;
  }, setObjects);
  useEffect(() => {
    const invalidate = () => setRevision(value => value + 1);
    const timer = window.setTimeout(invalidate, 160);
    function changed(event: Event) {
      const scope = (event as CustomEvent).detail;
      if (scope?.connectionId === connectionId && scope.database === database) {
        window.clearTimeout(timer);
        invalidate();
      }
    }
    window.addEventListener('postgres-table-changed', changed);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener('postgres-table-changed', changed);
    };
  }, [connectionId, database]);

  const matches = useMemo(() => {
    const schemas = new Map<string, KindMatches>();
    for (const object of objects ?? []) {
      if (!pattern.test(object.name)) continue;
      const kinds = schemas.get(object.schema) ?? new Map<PgTreeObject['kind'], PgTreeObject[]>();
      const items = kinds.get(object.kind) ?? [];
      items.push(object);
      kinds.set(object.kind, items);
      schemas.set(object.schema, kinds);
    }
    return schemas;
  }, [objects, pattern]);

  if (request.error && !queued) return <div className="pg-tree-load-error">
    <p className="pg-tree-message tree-error" role="alert">{database} · {request.error}</p>
    <IconButton icon={RefreshCw} label={`重试筛选 ${database}`} onClick={refresh} />
  </div>;
  if (!objects || request.pending || queued) return <p className="pg-tree-message" role="status">正在筛选 {database}…</p>;
  if (!matches.size) return null;
  return <DatabaseBranch {...props} connected matches={matches} onRefresh={refresh} />;
}

function DatabaseBranch({ connectionId, database, connected, readOnly, onOpen, onDisconnect, matches, onRefresh }: DatabaseProps & {
  connected: boolean; matches?: Map<string, KindMatches>; onRefresh?: () => void;
}) {
  const [schemas, setSchemas] = useState<{ name: string; owner: string }[]>([]);
  const [schemaRevision, setSchemaRevision] = useState(0);
  const filtering = !!matches;
  useEffect(() => {
    if (!connected) {
      setSchemas([]);
      setSchemaRevision(0);
      return;
    }
    if (filtering) return;
    function changed(event: Event) {
      const scope = (event as CustomEvent).detail;
      if (scope?.connectionId === connectionId && scope.database === database && !scope.schema) {
        setSchemaRevision(value => value + 1);
      }
    }
    window.addEventListener('postgres-table-changed', changed);
    return () => window.removeEventListener('postgres-table-changed', changed);
  }, [connectionId, database, connected, filtering]);
  const visible = matches ? Array.from(matches.keys(), name => ({ name, owner: undefined })) : schemas;
  return <TreeBranch label={database} kind="database" refreshKey={schemaRevision} connected={connected} onDisconnect={onDisconnect} defaultExpanded={!!matches} onRefresh={onRefresh}
    selection={{ key: keyOf(database), database, title: database, kind: 'database', subtitle: '数据库' }} onOpen={() => onOpen(database)}
    load={matches ? undefined : async id => {
      const catalog = connected && schemaRevision
        ? await bridge().postgresCatalog(connectionId, database, 'schemas', {}, id) as { schemas: typeof schemas }
        : await bridge().connectPostgresDatabase(connectionId, database, id);
      setSchemas(catalog.schemas);
    }}>
    {visible.map(({ name, owner }) => <SchemaBranch key={name} owner={owner} connectionId={connectionId} database={database} schema={name}
      matches={matches?.get(name)} onRefresh={onRefresh} readOnly={readOnly} onOpen={onOpen} />)}
  </TreeBranch>;
}

function SchemaBranch({ connectionId, database, schema, owner, readOnly, onOpen, matches, onRefresh }: {
  connectionId: string; database: string; schema: string; owner?: string; readOnly: boolean; onOpen: OpenDatabase;
  matches?: KindMatches; onRefresh?: () => void;
}) {
  return <TreeBranch label={schema} kind="schema" defaultExpanded={!!matches}
    selection={{ key: keyOf(database, schema), database, schema, title: schema, kind: 'schema', subtitle: 'Schema', facts: owner ? [['所有者', owner]] : undefined }} onOpen={() => onOpen(database, schema)}>
    {(Object.entries(postgresKinds) as [keyof typeof postgresKinds, string][]).map(([kind, name]) =>
      (!matches || matches.has(kind)) && <ObjectBranch key={kind} connectionId={connectionId} database={database} schema={schema} kind={kind} name={name}
        matches={matches?.get(kind)} onRefresh={onRefresh} readOnly={readOnly} onOpen={onOpen} />)}
  </TreeBranch>;
}

function ObjectBranch({ connectionId, database, schema, kind, name, readOnly, onOpen, matches, onRefresh }: {
  connectionId: string; database: string; schema: string; kind: PgTreeObject['kind']; name: string; readOnly: boolean; onOpen: OpenDatabase;
  matches?: PgTreeObject[]; onRefresh?: () => void;
}) {
  const [loadedObjects, setObjects] = useState<PgTreeObject[]>();
  const objects = matches ?? loadedObjects;
  const [revision, setRevision] = useState(0);
  const menu = useTableMenu();
  const { inspect, selectedKey } = useContext(InspectionContext);
  const filtering = !!matches;
  useEffect(() => {
    if (filtering) return;
    function changed(event: Event) {
      const scope = (event as CustomEvent).detail;
      if (scope?.connectionId === connectionId && scope?.database === database && (!scope.schema || scope.schema === schema)) {
        setRevision(value => value + 1);
      }
    }
    window.addEventListener('postgres-table-changed', changed);
    return () => window.removeEventListener('postgres-table-changed', changed);
  }, [connectionId, database, schema, filtering]);

  return <><TreeBranch label={name} kind={kind} defaultExpanded={!!matches} count={matches?.length} onRefresh={onRefresh}
    selection={{ key: keyOf(database, schema, kind), database, schema, title: name, kind, subtitle: '对象分类' }} refreshKey={revision}
    onOpen={kind === 'table' ? () => onOpen(database, undefined, undefined, 'browseTables') : undefined}
    onMenu={kind === 'table' ? (event, refresh) => menu.show(event, tableEntries(undefined, readOnly,
      command => onOpen(database, schema, undefined, command), refresh)) : undefined}
    load={matches ? undefined : async id => {
      const catalog = await bridge().postgresCatalog(connectionId, database, 'objects', { schema, kind }, id) as { objects: PgTreeObject[] };
      setObjects(catalog.objects);
    }}>
    {objects?.length === 0 && <p className="pg-tree-message">没有对象</p>}
    {objects?.map(object => {
      const key = JSON.stringify([object.name, object.identity]);
      return kind === 'table'
        ? <TableBranch key={key} object={object} connectionId={connectionId} database={database} readOnly={readOnly}
            onOpen={onOpen} onMenu={menu.show} refreshKey={revision} refresh={onRefresh ?? (() => setRevision(value => value + 1))} />
        : <button className="pg-tree-object" type="button" key={key} title={object.name} aria-current={selectedKey === inspectObject(database, object).key ? 'true' : undefined}
            onClick={event => event.detail === 0 ? onOpen(database, schema, object) : inspect(inspectObject(database, object))}
            onDoubleClick={() => onOpen(database, schema, object)}>
            <NodeIcon kind={object.kind} /> <span><ObjectName name={object.name} />{object.identity && `(${object.identity})`}</span>
          </button>;
    })}
  </TreeBranch>{menu.element}</>;
}

function TableBranch({ object, connectionId, database, readOnly, onOpen, onMenu, refresh, refreshKey }: {
  object: PgTreeObject; connectionId: string; database: string; readOnly: boolean; onOpen: OpenDatabase;
  onMenu: ReturnType<typeof useTableMenu>['show']; refresh: () => void; refreshKey: number;
}) {
  const [details, setDetails] = useState<ObjectStructure>();
  const { inspect, selectedKey } = useContext(InspectionContext);
  return <TreeBranch label={object.name} kind="table" refreshKey={refreshKey}
    selection={inspectObject(database, object)} onOpen={() => onOpen(database, object.schema, object, 'data')}
    onMenu={event => onMenu(event, tableEntries(object, readOnly,
      command => onOpen(database, object.schema, command === 'create' ? undefined : object, command), refresh))}
    load={async id => {
      const value = await bridge().postgresCatalog(connectionId, database, 'details', { ...object }, id);
      setDetails(value as NonNullable<typeof details>);
    }}>
    {details && tableInspectionGroups(details).map(group => {
      const path = [database, object.schema, object.name, group.kind];
      const selection: TreeInspection = {
        key: keyOf(...path), database, schema: object.schema, parent: object.name,
        title: object.name, kind: group.kind, subtitle: group.label, facts: [['数量', group.entries.length]],
      };
      return <TreeBranch key={group.kind} label={`${group.label} · ${group.entries.length}`} kind={group.kind} selection={selection}>
        {!group.entries.length && <p className="pg-tree-message">没有{group.label}</p>}
        {group.entries.map(entry => {
          const target: TreeInspection = {
            ...selection, ...entry, key: keyOf(...path, entry.title), kind: entry.kind ?? group.kind, subtitle: group.label,
          };
          return <button key={target.key} type="button" className="pg-tree-object" title={entry.title}
            aria-current={selectedKey === target.key ? 'true' : undefined} onClick={() => inspect(target)}>
            <NodeIcon kind={target.kind} size={13} /><span>{entry.title}</span>
          </button>;
        })}
      </TreeBranch>;
    })}
  </TreeBranch>;
}
