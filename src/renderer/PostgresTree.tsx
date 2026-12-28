import { createContext, useContext, useEffect, useState, type MouseEvent } from 'react';
import { ChevronRight, FileCode2, RefreshCw } from 'lucide-react';
import type { ConnectionSummary } from '../shared/contracts';
import { bridge, IconButton, useRequest } from './ui';
import type { ObjectStructure } from './postgres/ObjectDetails';
import { NodeIcon, type NodeKind, type TreeInspection } from './postgres/TreeInspection';
import { tableInspectionGroups } from './postgres/table-inspection';
import { tableEntries, useTableMenu, type TableCommand } from './postgres/TableMenu';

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
const InspectionContext = createContext<{ selectedKey?: string; inspect: (selection: TreeInspection) => void }>({ inspect() {} });
const keyOf = (...parts: string[]) => JSON.stringify(parts);
const inspectObject = (database: string, object: PgTreeObject): TreeInspection => ({
  key: keyOf(database, object.schema, object.kind, object.name, object.identity),
  database, schema: object.schema, kind: object.kind, title: object.name, object,
});


export function PostgresTree({ connection, expanded, onOpen, selectedKey, onInspect }: {
  connection: ConnectionSummary;
  expanded: boolean;
  onOpen: OpenDatabase;
  selectedKey?: string;
  onInspect: (selection: TreeInspection) => void;
}) {
  const [names, setNames] = useState<string[]>();
  const request = useRequest();
  function load() {
    void request.execute(id => bridge().listPostgresDatabases(connection.id, id), setNames);
  }
  useEffect(() => { if (expanded) load(); }, [expanded, connection.id]);
  const visible = names && visibleDatabaseNames(names, connection);
  return <InspectionContext.Provider value={{ selectedKey, inspect: onInspect }}><div className="pg-connection-tree" hidden={!expanded} aria-busy={request.pending}>
    {request.pending && <p className="pg-tree-message" role="status">正在读取数据库…</p>}
    {request.error && <div className="pg-tree-load-error">
      <p className="pg-tree-message tree-error" role="alert">{request.error}</p>
      <IconButton icon={RefreshCw} label="重试读取数据库" onClick={load} />
    </div>}
    {visible?.length === 0 && <p className="pg-tree-message">没有可显示的数据库</p>}
    {visible?.map(name => <DatabaseBranch key={name} connectionId={connection.id} database={name} readOnly={connection.environment === 'production'} onOpen={onOpen} />)}
  </div></InspectionContext.Provider>;
}

function TreeBranch({ label, kind, selection, load, onOpen, onMenu, refreshKey, separateDisclosure, children }: {
  label: string;
  kind: NodeKind;
  selection?: TreeInspection;
  load?: (id: string) => Promise<void>;
  onOpen?: () => void;
  onMenu?: (event: MouseEvent<HTMLButtonElement>, refresh: () => void) => void;
  refreshKey?: number;
  separateDisclosure?: boolean;
  children: React.ReactNode;
}) {
  const { selectedKey, inspect } = useContext(InspectionContext);
  const selected = !!selection && selectedKey === selection.key;
  const [expanded, setExpanded] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const request = useRequest();
  const refresh = () => { if (load) void request.execute(load, () => setLoaded(true)); };
  useEffect(() => { if (refreshKey && expanded) refresh(); }, [refreshKey]);
  function toggle() {
    if (selection) inspect(selection);
    setExpanded(!expanded);
    if (!expanded && !loaded) refresh();
  }
  return <div className="pg-tree-branch">
    <div className={`pg-tree-line${selected ? ' pg-tree-selected' : ''}`}>
      {separateDisclosure && <IconButton className="pg-tree-disclosure" icon={ChevronRight}
        label={`${expanded ? '折叠' : '展开'} ${label} 节点`} aria-expanded={expanded} onClick={toggle} />}
      <button type="button" className="pg-tree-toggle" aria-label={label} aria-expanded={separateDisclosure ? undefined : expanded}
        aria-current={selected ? 'true' : undefined}
        onClick={separateDisclosure ? event => {
          if (event.detail === 0 && onOpen) onOpen();
          else if (selection) inspect(selection);
        } : toggle}
        onDoubleClick={onOpen} onContextMenu={onMenu && (event => onMenu(event, refresh))}>
        {!separateDisclosure && <ChevronRight size={12} className="pg-chevron" />}<NodeIcon kind={kind} /><span>{label}</span>
      </button>
      {onOpen && !separateDisclosure && <IconButton icon={FileCode2} label={`打开 ${label}`} onClick={onOpen} />}
      {expanded && load && <IconButton icon={RefreshCw} label={`刷新 ${label}`} disabled={request.pending} onClick={refresh} />}
    </div>
    {expanded && <div className="pg-tree-children" aria-busy={request.pending}>
      {request.pending && <p className="pg-tree-message" role="status">加载中…</p>}
      {request.error && <p className="pg-tree-message tree-error" role="alert" title={request.error}>{request.error}</p>}
      {children}
    </div>}
  </div>;
}

function DatabaseBranch({ connectionId, database, readOnly, onOpen }: { connectionId: string; database: string; readOnly: boolean; onOpen: OpenDatabase }) {
  const [schemas, setSchemas] = useState<{ name: string; owner: string }[]>([]);
  return <TreeBranch label={database} kind="database"
    selection={{ key: keyOf(database), database, title: database, kind: 'database', subtitle: '数据库' }} onOpen={() => onOpen(database)}
    load={async id => {
      const catalog = await bridge().postgresCatalog(connectionId, database, 'schemas', {}, id) as { schemas: { name: string; owner: string }[] };
      setSchemas(catalog.schemas);
    }}>
    {schemas.map(({ name, owner }) => <SchemaBranch key={name} owner={owner} connectionId={connectionId} database={database} schema={name} readOnly={readOnly} onOpen={onOpen} />)}
  </TreeBranch>;
}

function SchemaBranch({ connectionId, database, schema, owner, readOnly, onOpen }: {
  connectionId: string; database: string; schema: string; owner: string; readOnly: boolean; onOpen: OpenDatabase;
}) {
  return <TreeBranch label={schema} kind="schema"
    selection={{ key: keyOf(database, schema), database, schema, title: schema, kind: 'schema', subtitle: 'Schema', facts: [['所有者', owner]] }} onOpen={() => onOpen(database, schema)}>
    {(Object.entries(postgresKinds) as [keyof typeof postgresKinds, string][]).map(([kind, name]) =>
      <ObjectBranch key={kind} connectionId={connectionId} database={database} schema={schema} kind={kind} name={name} readOnly={readOnly} onOpen={onOpen} />)}
  </TreeBranch>;
}

function ObjectBranch({ connectionId, database, schema, kind, name, readOnly, onOpen }: {
  connectionId: string; database: string; schema: string; kind: PgTreeObject['kind']; name: string; readOnly: boolean; onOpen: OpenDatabase;
}) {
  const [objects, setObjects] = useState<PgTreeObject[]>();
  const [revision, setRevision] = useState(0);
  const menu = useTableMenu();
  const { inspect, selectedKey } = useContext(InspectionContext);
  useEffect(() => {
    function changed(event: Event) {
      const scope = (event as CustomEvent).detail;
      if (scope?.connectionId === connectionId && scope?.database === database && (!scope.schema || scope.schema === schema)) {
        setRevision(value => value + 1);
      }
    }
    window.addEventListener('postgres-table-changed', changed);
    return () => window.removeEventListener('postgres-table-changed', changed);
  }, [connectionId, database, schema]);

  return <><TreeBranch label={name} kind={kind}
    selection={{ key: keyOf(database, schema, kind), database, schema, title: name, kind, subtitle: '对象分类' }} refreshKey={revision} separateDisclosure={kind === 'table'}
    onOpen={kind === 'table' ? () => onOpen(database, undefined, undefined, 'browseTables') : undefined}
    onMenu={kind === 'table' ? (event, refresh) => menu.show(event, tableEntries(false, readOnly,
      command => onOpen(database, schema, undefined, command), refresh)) : undefined}
    load={async id => {
      const catalog = await bridge().postgresCatalog(connectionId, database, 'objects', { schema, kind }, id) as { objects: PgTreeObject[] };
      setObjects(catalog.objects);
    }}>
    {objects?.length === 0 && <p className="pg-tree-message">没有对象</p>}
    {objects?.map(object => {
      const key = JSON.stringify([object.name, object.identity]);
      return kind === 'table'
        ? <TableBranch key={key} object={object} connectionId={connectionId} database={database} readOnly={readOnly}
            onOpen={onOpen} onMenu={menu.show} refreshKey={revision} refresh={() => setRevision(value => value + 1)} />
        : <button className="pg-tree-object" type="button" key={key} title={object.name} aria-current={selectedKey === inspectObject(database, object).key ? 'true' : undefined}
            onClick={event => event.detail === 0 ? onOpen(database, schema, object) : inspect(inspectObject(database, object))}
            onDoubleClick={() => onOpen(database, schema, object)}>
            <NodeIcon kind={object.kind} /> <span>{object.name}{object.identity && `(${object.identity})`}</span>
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
  return <TreeBranch label={object.name} kind="table" separateDisclosure refreshKey={refreshKey}
    selection={inspectObject(database, object)} onOpen={() => onOpen(database, object.schema, object)}
    onMenu={event => onMenu(event, tableEntries(true, readOnly,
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
