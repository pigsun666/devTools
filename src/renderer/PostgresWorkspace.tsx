import { isPgPrototype } from './tauri-bridge';
import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { ArrowDownUp, Copy, FileCode2, FolderTree, PanelRight, PencilRuler, Plus, RefreshCw, Search, Table2 } from 'lucide-react';
import { bridge, Button, Confirm, IconButton, Notice, runAction, Skeleton, toast, useRequest, copyText } from './ui';
import { queryDraftScope } from './layout-store';
import { TableData } from './postgres/TableData';
import { QueryEditor } from './postgres/QueryEditor';
import { ObjectDetails } from './postgres/ObjectDetails';
import { NodeIcon, TreeInspectionPanel, type SidebarInspection } from './postgres/TreeInspection';
import { TableDesigner } from './postgres/TableDesigner';
import { CsvTransfer } from './postgres/CsvTransfer';
import { canBrowse, emptyCriteria, kinds, type Criteria, type DbObject } from './postgres/types';
import { copyTableName, tableEntries, tableNameShortcut, useTableMenu, type TableCommand } from './postgres/TableMenu';
import type { WorkspaceCommand } from './PostgresTree';
import { TableOperation, type TableOperationName } from './postgres/TableOperation';
import './postgres/postgres.css';

type View = 'objects' | 'query' | 'data' | 'design' | 'transfer' | 'operation';
type Schema = { name: string; owner: string };

export interface WorkspaceRuntimeInfo {
  tabId?: string;
  database?: string;
  schema?: string;
  transaction?: boolean;
  lastDurationMs?: number;
  lastRows?: number;
}

export type TableRequest = { action: 'data' | 'ddl' | 'rename' | 'drop' };

type Props = {
  tabId: string;
  sessionId: string;
  readOnly: boolean;
  connectionId?: string;
  database?: string;
  initialSchema?: string;
  initialObject?: DbObject;
  initialCommand?: WorkspaceCommand;
  connectionName?: string;
  onOpenCatalogObject?: (object?: DbObject, command?: TableCommand, schema?: string) => void;
  onDirtyChange?: (dirty: boolean, queryDatabase?: string, queryLost?: boolean) => void;
  baseDisconnected?: boolean;
  baseLost?: boolean;
  beginTableChange: (table?: DbObject, target?: DbObject) => (() => void) | undefined;
  onTableChanged: (previous: DbObject | undefined, next: DbObject | undefined, duplicate: boolean) => void;
  queryRevision?: number;
  onStatusChange?: (info: WorkspaceRuntimeInfo) => void;
  inspectorVisible: boolean;
  initialInspectorWidth?: number;
  onInspectorWidthChange?: (width: number) => void;
  revealInspector: () => void;
  active: boolean;
  tableRequest?: TableRequest;
  connectionTools?: ReactNode;
  visibleDatabases?: string[];
  sidebarInspection?: SidebarInspection;
  onNavigateSidebar: (schema: string, name: string, kind: DbObject['kind'], identity?: string) => void;
  clearSidebarInspection: () => void;
};
const objectKey = (object: DbObject) => JSON.stringify([object.schema, object.name, object.kind, object.identity]);

export function PostgresWorkspace({
  tabId,
  sessionId,
  readOnly,
  connectionId,
  database,
  initialSchema,
  initialObject,
  initialCommand,
  onDirtyChange,
  baseDisconnected,
  baseLost,
  beginTableChange,
  onTableChanged,
  queryRevision,
  onStatusChange,
  inspectorVisible,
  initialInspectorWidth = 294,
  onInspectorWidthChange,
  revealInspector,
  active,
  tableRequest,
  connectionTools,
  visibleDatabases,
  connectionName,
  onOpenCatalogObject,
  sidebarInspection,
  onNavigateSidebar,
  clearSidebarInspection,
}: Props) {
  const tableCatalog = initialCommand === 'browseTables';
  const request = useRequest();
  const menu = useTableMenu();
  const [schemas, setSchemas] = useState<Schema[]>([]);
  const [schema, setSchema] = useState(initialSchema ?? '');
  const [kind, setKind] = useState<DbObject['kind'] | ''>(tableCatalog ? 'table' : '');
  const [objects, setObjects] = useState<DbObject[]>([]);
  const [catalogDatabase, setCatalogDatabase] = useState(database ?? '');
  const [selected, setSelected] = useState(initialObject);
  const [inspected, setInspected] = useState(initialObject);
  const [inspectorWidth, setInspectorWidth] = useState(initialInspectorWidth);
  const inspectorPane = useRef<HTMLElement>(null);
  const split = useRef<HTMLDivElement>(null);
  const resizeStart = useRef<{ x: number; width: number } | null>(null);
  const [filter, setFilter] = useState('');
  const [selectedView, setView] = useState<View>(() => {
    if (tableCatalog) return 'objects';
    if (tableRequest?.action === 'rename' || tableRequest?.action === 'drop') return 'operation';
    if (initialCommand === 'create' || initialCommand === 'design') return 'design';
    if (initialCommand === 'ddl') return initialObject && canBrowse(initialObject) ? 'data' : 'objects';
    if (initialCommand === 'copyName' || initialCommand === 'copyDdl') return 'objects';
    if (initialCommand === 'import' || initialCommand === 'export') return initialObject ? 'transfer' : 'objects';
    if (initialCommand && initialCommand !== 'data') return 'operation';
    return initialObject ? (canBrowse(initialObject) ? 'data' : 'objects') : initialSchema ? 'objects' : 'query';
  });
  const [create, setCreate] = useState(initialCommand === 'create');
  const [operation, setOperation] = useState<TableOperationName>();
  const view = baseDisconnected ? 'query' : selectedView;
  const [transferMode, setTransferMode] = useState<'import' | 'export'>(initialCommand === 'import' ? 'import' : 'export');
  const [pickTransfer, setPickTransfer] = useState<'import' | 'export'>();
  const [ddlFirst, setDdlFirst] = useState(initialCommand === 'ddl');
  const [ddlRevision, setDdlRevision] = useState(0);
  const [criteria, setCriteria] = useState<Criteria>(emptyCriteria);
  const [exportVisibleColumns, setExportVisibleColumns] = useState<string[]>();
  const [revision, setRevision] = useState(0);
  const [catalogRevision, setCatalogRevision] = useState(0);
  const catalogKey = useRef<string | undefined>(undefined);
  const [dirty, setDirty] = useState(false);
  const [designDirty, setDesignDirty] = useState(false);
  const [queryBusy, setQueryBusy] = useState(false);
  const [queryDirty, setQueryDirty] = useState(false);
  const [queryDatabase, setQueryDatabase] = useState<string>();
  const [queryLost, setQueryLost] = useState(false);
  const [dataBusy, setDataBusy] = useState(false);
  const [tableBusy, setTableBusy] = useState(false);
  const [transferDirty, setTransferDirty] = useState(false);
  const [operationDirty, setOperationDirty] = useState(false);
  const [dataRevision, setDataRevision] = useState(0);
  const [dataStale, setDataStale] = useState(false);
  const handledRequest = useRef<TableRequest | undefined>(undefined);
  const activeOperation = queryBusy || dataBusy || tableBusy;
  const disconnected = !!baseLost && !baseDisconnected;
  const [pendingNavigation, setPendingNavigation] = useState<(() => void)>();
  const [transaction, setTransaction] = useState(false);
  const [newQuerySignal, setNewQuerySignal] = useState(0);
  const [lastQueryMetrics, setLastQueryMetrics] = useState<{ durationMs?: number; rows?: number }>({});
  const dirtyCallback = useRef(onDirtyChange);
  useEffect(() => { dirtyCallback.current = onDirtyChange; }, [onDirtyChange]);
  useEffect(() => {
    dirtyCallback.current?.(dirty || designDirty || transferDirty || operationDirty || queryDirty || transaction || activeOperation,
      queryDatabase, view === 'query' && queryLost);
  }, [dirty, designDirty, transferDirty, operationDirty, queryDirty, transaction, activeOperation, queryDatabase, queryLost, view]);
  useEffect(() => { if (queryRevision) setTransaction(false); }, [queryRevision]);
  useEffect(() => () => { dirtyCallback.current?.(false); }, []);

  useEffect(() => {
    if (!active) return;
    onStatusChange?.({
      tabId,
      database: view === 'query' && queryDatabase ? queryDatabase : catalogDatabase,
      schema: selected?.schema || schema || undefined,
      transaction,
      lastDurationMs: lastQueryMetrics.durationMs,
      lastRows: lastQueryMetrics.rows,
    });
  }, [active, catalogDatabase, queryDatabase, view, selected?.schema, schema, transaction, lastQueryMetrics]);

  useEffect(() => {
    if (!active || tableCatalog || disconnected) return;
    function onNewQuery(event: Event) {
      const detail = (event as CustomEvent<{ tabId?: string }>).detail;
      if (detail?.tabId && detail.tabId !== tabId) return;
      if (activeOperation) {
        toast.info('请等待当前操作完成后再新建查询。');
        return;
      }
      if (baseDisconnected) {
        setNewQuerySignal(value => value + 1);
        return;
      }
      navigate(() => {
        setView('query');
        setNewQuerySignal(value => value + 1);
      });
    }
    window.addEventListener('devtools:new-query', onNewQuery);
    return () => window.removeEventListener('devtools:new-query', onNewQuery);
  }, [active, tableCatalog, tabId, designDirty, transferDirty, operationDirty, dirty, activeOperation, baseDisconnected, disconnected, selectionKeyOrEmpty(selected)]);

  const needle = filter.trim().toLowerCase();
  const matches = objects.filter(item => [`${item.schema}.${item.name}`, item.comment ?? '']
    .some(value => value.toLowerCase().includes(needle)));
  const selectionKey = selected && objectKey(selected);
  const inspectionKey = inspected && objectKey(inspected);
  const catalogTable = inspected?.kind === 'table' && matches.some(item => objectKey(item) === inspectionKey) ? inspected : undefined;
  const showInspector = !disconnected && !baseDisconnected && inspectorVisible && (!!sidebarInspection || !!inspected);

  function resizeInspector(width: number) {
    const maximum = Math.max(200, Math.min(510, (split.current?.clientWidth ?? 720) - 300));
    const nextWidth = Math.min(maximum, Math.max(200, width));
    setInspectorWidth(nextWidth);
    onInspectorWidthChange?.(nextWidth);
  }

  function load(scope = schema, category = kind) {
    void request.execute(async (id) => {
      const catalogAction = <T,>(action: 'schemas' | 'objects', input: Record<string, unknown>) =>
        connectionId && database
          ? bridge().postgresCatalog(connectionId, database, action, input, id) as Promise<T>
          : runAction<T>(sessionId, action, input, id);
      const catalog = await catalogAction<{ database: string; schemas: Schema[] }>('schemas', {});
      const entries = await catalogAction<{ objects: DbObject[] }>('objects',
        { ...(scope ? { schema: scope } : {}), ...(category ? { kind: category } : {}), search: '' });
      return { catalog, objects: entries.objects };
    }, ({ catalog, objects }) => {
      setSchemas(catalog.schemas); setCatalogDatabase(catalog.database); setObjects(objects);
    });
  }

  useEffect(() => {
    if (disconnected || view !== 'objects' || request.pending || !active) return;
    const key = JSON.stringify([sessionId, schema, kind, revision, catalogRevision]);
    if (catalogKey.current === key) return;
    catalogKey.current = key;
    load();
  }, [view, schema, kind, revision, catalogRevision, request.pending, active, sessionId, disconnected]);

  useEffect(() => {
    function changed(event: Event) {
      const scope = (event as CustomEvent).detail;
      if (!scope || scope.connectionId !== connectionId || scope.database !== database) return;
      setCatalogRevision(value => value + 1);
      if (scope.source !== tabId && scope.table && selected?.kind === 'table' &&
          scope.schema === selected.schema && scope.table === selected.name) setDataStale(true);
    }
    window.addEventListener('postgres-table-changed', changed);
    return () => window.removeEventListener('postgres-table-changed', changed);
  }, [connectionId, database, tabId, selected]);

  useEffect(() => {
    if (!dataStale || dirty || dataBusy) return;
    setDataStale(false);
    setDataRevision(value => value + 1);
  }, [dataStale, dirty, dataBusy]);

  const discardBase = baseDisconnected && !baseLost;
  useEffect(() => {
    if (!discardBase) return;
    setDirty(false);
    setPendingNavigation(undefined);
    setPickTransfer(undefined);
    setOperation(undefined);
    setCreate(false);
    setView(selected && canBrowse(selected) ? 'data' : 'objects');
  }, [discardBase]);

  useEffect(() => {
    if (initialCommand === 'browseTables' || tableRequest) return;
    if (initialCommand) { selectCommand(initialCommand, initialObject); return; }
    if (!initialObject) {
      setSelected(undefined);
      setInspected(undefined);
      if (initialSchema) {
        setSchema(initialSchema); setView('objects');
      }
      return;
    }
    navigate(() => openObject(initialObject), objectKey(initialObject));
  }, [initialObject?.schema, initialObject?.name, initialObject?.kind, initialObject?.identity, initialSchema, initialCommand]);

  useEffect(() => {
    if (!tableRequest || handledRequest.current === tableRequest || !initialObject || baseDisconnected || disconnected) return;
    handledRequest.current = tableRequest;
    if (activeOperation) {
      toast.info('请等待当前操作完成后再切换。');
      return;
    }
    if (tableRequest.action === 'ddl') inspectDdl(initialObject);
    else selectCommand(tableRequest.action, initialObject);
  }, [tableRequest, baseDisconnected, disconnected]);

  function chooseObject(object: DbObject, next: View) {
    setSelected(object);
    setInspected(object);
    setView(next);
  }

  function openObject(object: DbObject) {
    setDdlFirst(false);
    const browsable = canBrowse(object);
    chooseObject(object, browsable ? 'data' : 'objects');
    if (!browsable) revealInspector();
  }

  function navigate(change: () => void, nextObject?: string) {
    if (designDirty || transferDirty || operationDirty || (dirty && nextObject !== undefined && nextObject !== selectionKey)) {
      setPendingNavigation(() => change);
    } else change();
  }

  function catalogChanged(changedSchema: string, table?: string) {
    setRevision(current => current + 1);
    window.dispatchEvent(new CustomEvent('postgres-table-changed', { detail: { connectionId, database, schema: changedSchema, table, source: tabId } }));
  }

  function inspectDdl(item: DbObject) {
    setInspected(item);
    if (active) clearSidebarInspection();
    setDdlFirst(true);
    setDdlRevision(value => value + 1);
    revealInspector();
  }

  function openCatalogItem(item: DbObject) {
    if (onOpenCatalogObject && (canBrowse(item) || pickTransfer)) {
      onOpenCatalogObject(item, pickTransfer);
    } else navigate(() => openObject(item), objectKey(item));
  }

  function selectCommand(command: TableCommand, item?: DbObject) {
    if (activeOperation) return;
    if (operationDirty && view === 'operation' && operation === command && item && objectKey(item) === selectionKey) return;
    if (dirty && (command === 'rename' || command === 'drop' || command === 'delete' || command === 'truncate' || command === 'duplicate')) {
      toast.error('当前表有未提交的数据，请先提交或丢弃草稿。');
      return;
    }
    if (command === 'copyName') {
      if (item) copyTableName(item);
      return;
    }
    if (command === 'copyDdl') {
      if (!item) return;
      copyText(async id => {
        const details = connectionId && database
          ? await bridge().postgresCatalog(connectionId, database, 'details', { ...item }, id) as { sql: string }
          : await runAction<{ sql: string }>(sessionId, 'ddl', { ...item }, id);
        return details.sql;
      }, '已复制 DDL');
      return;
    }
    if (command === 'ddl') {
      if (item) inspectDdl(item);
      return;
    }
    const change = () => {
      setDdlFirst(false);
      setPickTransfer(undefined);
      if (command === 'create') {
        setCreate(true); setView('design');
      } else if (command === 'import' || command === 'export') {
        if (!item) { setKind('table'); setPickTransfer(command); setView('objects'); return; }
        setPickTransfer(undefined); setTransferMode(command); setCriteria(emptyCriteria); setExportVisibleColumns(undefined);
        chooseObject(item, 'transfer');
      } else if (item) {
        setCreate(false);
        if (command === 'design') chooseObject(item, 'design');
        else if (command === 'data') chooseObject(item, 'data');
        else { setOperation(command); chooseObject(item, 'operation'); }
      }
    };
    navigate(change, item ? objectKey(item) : '');
  }

  function catalogCommand(command: TableCommand, item?: DbObject) {
    if (activeOperation) return;
    if (onOpenCatalogObject && command !== 'copyName' && command !== 'copyDdl' && command !== 'ddl') {
      onOpenCatalogObject(item, command, schema || undefined);
    } else selectCommand(command, item);
  }

  function applied(schema: string, name: string) {
    const table: DbObject = { schema, name, kind: 'table', identity: '' };
    setDesignDirty(false);
    if (create) {
      setCreate(false);
      onTableChanged(undefined, table, false);
    }
    catalogChanged(schema, name);
    openObject(table);
    revealInspector();
  }

  function jump(schema: string, name: string, kind: string, identity = '') {
    if (!Object.hasOwn(kinds, kind)) return;
    const object: DbObject = { schema, name, kind: kind as DbObject['kind'], identity };
    setInspected(object);
    revealInspector();
  }

  return (
    <div className="pg-workspace" hidden={disconnected} ref={split} style={{ '--pg-inspector-width': `${inspectorWidth}px` } as CSSProperties}>
      <div className="pg-main">
        <div className="pg-viewbar toolbar">
          {!baseDisconnected && <nav className="command-group pg-segmented" aria-label="PostgreSQL 工作区">
            {!tableCatalog && (
              <Button
                kind="ghost"
                size="sm"
                aria-pressed={view === 'query'}
                disabled={activeOperation && view !== 'query'}
                onClick={() => navigate(() => setView('query'))}
              >
                <FileCode2 size={14} />SQL 查询
              </Button>
            )}
            <Button
              kind="ghost"
              size="sm"
              aria-pressed={view === 'objects'}
              disabled={activeOperation && view !== 'objects'}
              onClick={() => navigate(() => { setPickTransfer(undefined); setView('objects'); })}
            >
              <FolderTree size={14} />对象
            </Button>
            {selected && canBrowse(selected) && (
              <Button
                kind="ghost"
                size="sm"
                aria-pressed={view === 'data'}
                disabled={activeOperation && view !== 'data'}
                onClick={() => navigate(() => { setView('data'); setInspected(selected); clearSidebarInspection(); })}
              >
                <Table2 size={14} />表数据
              </Button>
            )}
            {view === 'data' && selected?.kind === 'table' && (
              <Button
                kind="ghost"
                size="sm"
                disabled={isPgPrototype || dirty || activeOperation}
                onClick={() => { setCreate(false); setView('design'); }}
              >
                <PencilRuler size={14} />设计表
              </Button>
            )}
            {view === 'design' && (
              <Button kind="ghost" size="sm" aria-pressed>
                <PencilRuler size={14} />{create ? '新建表' : '设计表'}
              </Button>
            )}
            {view === 'transfer' && (
              <Button kind="ghost" size="sm" aria-pressed>
                <ArrowDownUp size={14} />导入／导出
              </Button>
            )}
          </nav>}
          {baseDisconnected && <span className="pg-muted">{database} 已断开 · 保留 {queryDatabase} 的查询连接</span>}
          {!baseDisconnected && (selected || inspected) && (
            <div className="command-group">
              <Button
                kind="ghost"
                size="sm"
                aria-pressed={showInspector && !sidebarInspection && inspected === (inspected ?? selected)}
                onClick={() => {
                  const target = inspected ?? selected;
                  if (target) setInspected(target);
                  clearSidebarInspection();
                  revealInspector();
                }}
              >
                <PanelRight size={14} />详情
              </Button>
            </div>
          )}
          <span className="spacer" />
          {connectionTools}
        </div>

        {request.error && <Notice kind="error">{request.error}</Notice>}

        <QueryEditor
          key={queryRevision}
          draftScope={queryDraftScope(initialSchema, initialObject, initialCommand)}
          baseDisconnected={baseDisconnected}
          baseLost={baseLost}
          sessionId={sessionId}
          database={catalogDatabase}
          connectionId={connectionId}
          visibleDatabases={visibleDatabases}
          schema={initialObject?.schema ?? initialSchema}
          catalogRevision={revision}
          readOnly={readOnly}
          transaction={transaction}
          setTransaction={setTransaction}
          visible={!disconnected && view === 'query'}
          newQuerySignal={newQuerySignal}
          onMetricsChange={setLastQueryMetrics}
          onBusyChange={setQueryBusy}
          onDirtyChange={(dirty, target, lost) => { setQueryDirty(dirty); setQueryDatabase(target); setQueryLost(!!lost); }}
        />

        {view === 'objects' && (
          <section className="pane pg-object-browser" aria-label={tableCatalog ? '数据库表目录' : '数据库对象'}>
            <div className="pg-commandbar toolbar pg-catalog-toolbar">
              {tableCatalog && (
                <div className="pg-catalog-scope" title={`${connectionName} / ${catalogDatabase}`}>
                  <strong>{catalogDatabase}</strong><span>{connectionName}</span>
                </div>
              )}
              <select
                aria-label="选择 Schema"
                value={schema}
                disabled={request.pending}
                onChange={event => { setSchema(event.target.value); setObjects([]); setInspected(undefined); }}
              >
                <option value="">所有 Schema</option>
                {schemas.map(item => <option key={item.name}>{item.name}</option>)}
              </select>
              {!tableCatalog && (
                <select
                  aria-label="对象类型"
                  value={kind}
                  disabled={request.pending}
                  onChange={event => { setKind(event.target.value as DbObject['kind'] | ''); setObjects([]); }}
                >
                  <option value="">全部类型</option>
                  {Object.entries(kinds).map(([key, label]) => <option value={key} key={key}>{label}</option>)}
                </select>
              )}
              <IconButton icon={Copy} label="复制表名" disabled={!catalogTable} onClick={() => catalogTable && copyTableName(catalogTable)} />
              <IconButton icon={RefreshCw} label="刷新对象列表" disabled={request.pending} onClick={() => load()} />
              <Button kind="primary" size="sm" disabled={readOnly || activeOperation} onClick={() => catalogCommand('create')}>
                <Plus size={13} />新建表
              </Button>
              <span className="spacer" />
              <label className="pg-search">
                <Search size={14} />
                <input
                  className="input"
                  type="search"
                  aria-label={tableCatalog ? '搜索当前数据库的表' : '搜索对象'}
                  placeholder={tableCatalog ? '搜索表名或 Schema' : '搜索对象'}
                  value={filter}
                  onChange={event => setFilter(event.target.value)}
                  onKeyDown={event => {
                    if (event.key === 'Escape') setFilter('');
                    if (event.key === 'Enter' && !activeOperation && matches.length === 1) openCatalogItem(matches[0]);
                  }}
                />
              </label>
            </div>
            {pickTransfer && (
              <div className="toolbar">
                <span>{pickTransfer === 'import' ? '选择要导入的表' : '选择要导出的表'}</span>
                <Button size="sm" onClick={() => setPickTransfer(undefined)}>取消</Button>
              </div>
            )}
            <div className="scroll pg-grid-scroll">
              {request.pending && !objects.length ? (
                <Skeleton rows={7} />
              ) : (
                <>
                  <table className="data-table pg-catalog-grid">
                    <thead>
                      <tr>
                        <th scope="col">名称</th>
                        <th scope="col">Schema</th>
                        {!tableCatalog && <th scope="col">类型</th>}
                        <th scope="col">所有者</th>
                        <th scope="col">注释</th>
                      </tr>
                    </thead>
                    <tbody>
                      {matches.map((item) => (
                        <tr
                          key={objectKey(item)}
                          className={inspectionKey === objectKey(item) ? 'pg-catalog-selected' : undefined}
                          tabIndex={item.kind === 'table' ? -1 : undefined}
                          onKeyDown={item.kind === 'table' ? event => tableNameShortcut(event, item) : undefined}
                          onClick={event => {
                            if (item.kind === 'table' && !event.currentTarget.contains(document.activeElement)) {
                              event.currentTarget.focus({ preventScroll: true });
                            }
                            setInspected(item); setDdlFirst(false); clearSidebarInspection();
                          }}
                          onContextMenu={item.kind === 'table' && !activeOperation
                            ? event => menu.show(event, tableEntries(item, readOnly,
                              command => catalogCommand(command, command === 'create' ? undefined : item), () => load()))
                            : undefined}
                          onDoubleClick={() => { if (!activeOperation) openCatalogItem(item); }}
                        >
                          <td>
                            <button
                              type="button"
                              aria-pressed={inspectionKey === objectKey(item)}
                              onClick={event => {
                                if (activeOperation) return;
                                if (pickTransfer || event.detail === 0) {
                                  event.stopPropagation();
                                  openCatalogItem(item);
                                }
                              }}
                            >
                              <NodeIcon kind={item.kind} />
                              {item.name}
                              {item.identity && <span className="pg-muted">({item.identity})</span>}
                            </button>
                          </td>
                          <td>{item.schema}</td>
                          {!tableCatalog && <td>{kinds[item.kind]}</td>}
                          <td>{item.owner ?? ''}</td>
                          <td title={item.comment ?? undefined}>{item.comment ?? ''}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                  {!matches.length && (
                    <p className="placeholder">
                      {tableCatalog ? (filter ? '没有匹配的表。' : '没有可显示的表。') : '没有匹配的数据库对象。'}
                    </p>
                  )}
                </>
              )}
            </div>
            <div className="pg-grid-footer toolbar"><span className="pg-muted">{matches.length} {tableCatalog ? '张表' : '个对象'}</span></div>
          </section>
        )}

        {!discardBase && selected && canBrowse(selected) && (
          <div className="pg-tab-panel" hidden={view !== 'data'}>
            <TableData
              key={`${selectionKey}-${revision}-${dataRevision}`}
              sessionId={sessionId}
              object={selected}
              readOnly={readOnly}
              onDirty={setDirty}
              visible={!disconnected && view === 'data'}
              onBusyChange={setDataBusy}
              openTransfer={(criteria, columns) => {
                setCriteria(criteria); setExportVisibleColumns(columns); setTransferMode('export'); setView('transfer');
              }}
            />
          </div>
        )}

        {!discardBase && selectedView === 'design' && (
          <div className="pg-tab-panel" hidden={baseDisconnected}>
            <TableDesigner
              key={create ? `create-${schema || 'public'}` : `alter-${selectionKey}-${revision}`}
              sessionId={sessionId}
              connectionId={connectionId}
              database={catalogDatabase}
              schemas={schemas.map(item => item.name)}
              object={create ? undefined : selected}
              initialSchema={schema || undefined}
              readOnly={readOnly}
              onBusyChange={setTableBusy}
              beforeApply={table => create ? beginTableChange(undefined, table) : beginTableChange(table)}
              onApplied={applied}
              onDirtyChange={setDesignDirty}
            />
          </div>
        )}

        {!discardBase && selectedView === 'transfer' && selected && (
          <div className="pg-tab-panel" hidden={baseDisconnected}>
            <CsvTransfer
              key={`${selectionKey}-${transferMode}`}
              initialMode={transferMode}
              sessionId={sessionId}
              object={selected}
              criteria={criteria}
              visibleColumns={exportVisibleColumns}
              readOnly={readOnly || selected.kind !== 'table'}
              onBusyChange={setTableBusy}
              onDraftChange={setTransferDirty}
              onImported={() => catalogChanged(selected.schema, selected.name)}
            />
          </div>
        )}

        {!discardBase && selectedView === 'operation' && operation && selected && (
          <div className="pg-tab-panel" hidden={baseDisconnected}>
            <TableOperation
              key={`${selectionKey}-${operation}`}
              database={catalogDatabase}
              sessionId={sessionId}
              object={selected}
              operation={operation}
              disabled={readOnly || transaction}
              onBusyChange={setTableBusy}
              onDraftChange={setOperationDirty}
              beforeExecute={target => {
                if (operation === 'drop' && queryDirty) {
                  toast.error('请先保存或关闭当前标签的查询草稿，再删除表。');
                  return;
                }
                return beginTableChange(operation === 'duplicate' ? undefined : selected, target);
              }}
              onDone={next => {
                setOperationDirty(false);
                catalogChanged(selected.schema, operation === 'delete' || operation === 'truncate' ? selected.name : undefined);
                if (operation === 'rename' || operation === 'duplicate' || operation === 'drop') {
                  onTableChanged(selected, next, operation === 'duplicate');
                }
                if (next) openObject(next);
                else { setSelected(undefined); setInspected(undefined); setView('objects'); }
              }}
            />
          </div>
        )}
      </div>

      <div
        className="pg-inspector-divider"
        hidden={!showInspector}
        role="separator"
        tabIndex={0}
        aria-label="调整对象检查器宽度"
        aria-orientation="vertical"
        aria-valuemin={200}
        aria-valuemax={510}
        aria-valuenow={inspectorWidth}
        onKeyDown={event => {
          if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
          event.preventDefault();
          resizeInspector((inspectorPane.current?.offsetWidth ?? inspectorWidth) + (event.key === 'ArrowLeft' ? 12 : -12));
        }}
        onPointerDown={event => {
          resizeStart.current = { x: event.clientX, width: inspectorPane.current?.offsetWidth ?? inspectorWidth };
          event.currentTarget.setPointerCapture(event.pointerId);
        }}
        onPointerMove={event => {
          if (resizeStart.current) resizeInspector(resizeStart.current.width + resizeStart.current.x - event.clientX);
        }}
        onLostPointerCapture={() => { resizeStart.current = null; }}
      />

      <aside className="pg-inspector" ref={inspectorPane} hidden={!showInspector} aria-label="对象检查器">
        {sidebarInspection ? (
          <TreeInspectionPanel selection={sidebarInspection} visible={active && showInspector} onNavigate={onNavigateSidebar} />
        ) : inspected ? (
          <ObjectDetails
            key={`${inspectionKey}-${revision}-${ddlFirst}-${ddlRevision}`}
            initialPage={ddlFirst ? 'ddl' : 'structure'}
            sessionId={sessionId}
            connectionId={connectionId}
            database={database}
            visible={active && showInspector}
            object={inspected}
            onNavigate={jump}
          />
        ) : null}
      </aside>

      {menu.element}
      {pendingNavigation && (
        <Confirm
          title="切换工作区"
          text="当前有未提交的变更。继续切换会丢弃草稿。"
          confirmLabel="丢弃并切换"
          onCancel={() => setPendingNavigation(undefined)}
          onConfirm={() => { setPendingNavigation(undefined); pendingNavigation(); }}
        />
      )}
    </div>
  );
}

function selectionKeyOrEmpty(object?: DbObject) {
  return object ? objectKey(object) : '';
}
