import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { ArrowDownUp, FileCode2, FolderTree, PanelRight, PencilRuler, Plus, RefreshCw, Search, Table2 } from 'lucide-react';
import { bridge, Button, Confirm, IconButton, Notice, runAction, Skeleton, toast, useRequest } from './ui';
import { TableData } from './postgres/TableData';
import { QueryEditor } from './postgres/QueryEditor';
import { ObjectDetails } from './postgres/ObjectDetails';
import { NodeIcon, TreeInspectionPanel, type SidebarInspection } from './postgres/TreeInspection';
import { TableDesigner } from './postgres/TableDesigner';
import { CsvTransfer } from './postgres/CsvTransfer';
import { canBrowse, emptyCriteria, kinds, type Criteria, type DbObject } from './postgres/types';
import { tableEntries, useTableMenu, type TableCommand } from './postgres/TableMenu';
import type { WorkspaceCommand } from './PostgresTree';
import { TableOperation, type TableOperationName } from './postgres/TableOperation';
import './postgres/postgres.css';

type View = 'objects' | 'query' | 'data' | 'design' | 'transfer' | 'operation';
type Schema = { name: string; owner: string };

export interface WorkspaceRuntimeInfo {
  database?: string;
  schema?: string;
  transaction?: boolean;
  lastDurationMs?: number;
  lastRows?: number;
}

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
  onDirtyChange?: (dirty: boolean) => void;
  onStatusChange?: (info: WorkspaceRuntimeInfo) => void;
  inspectorVisible: boolean;
  initialInspectorWidth?: number;
  onInspectorWidthChange?: (width: number) => void;
  revealInspector: () => void;
  active: boolean;
  ddlRequest?: number;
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
  onStatusChange,
  inspectorVisible,
  initialInspectorWidth = 294,
  onInspectorWidthChange,
  revealInspector,
  active,
  ddlRequest,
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
  const clipboard = useRequest();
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
  const [view, setView] = useState<View>(() => {
    if (tableCatalog) return 'objects';
    if (initialCommand === 'create' || initialCommand === 'design') return 'design';
    if (initialCommand === 'ddl') return initialObject && canBrowse(initialObject) ? 'data' : 'objects';
    if (initialCommand === 'copyName' || initialCommand === 'copyDdl') return 'objects';
    if (initialCommand === 'import' || initialCommand === 'export') return initialObject ? 'transfer' : 'objects';
    if (initialCommand && initialCommand !== 'data') return 'operation';
    return initialObject ? (canBrowse(initialObject) ? 'data' : 'objects') : initialSchema ? 'objects' : 'query';
  });
  const [create, setCreate] = useState(initialCommand === 'create');
  const [operation, setOperation] = useState<TableOperationName>();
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
  const [dataBusy, setDataBusy] = useState(false);
  const activeOperation = queryBusy || dataBusy;
  const [pendingNavigation, setPendingNavigation] = useState<(() => void)>();
  const [transaction, setTransaction] = useState(false);
  const [newQuerySignal, setNewQuerySignal] = useState(0);
  const [lastQueryMetrics, setLastQueryMetrics] = useState<{ durationMs?: number; rows?: number }>({});
  const dirtyCallback = useRef(onDirtyChange);
  useEffect(() => { dirtyCallback.current = onDirtyChange; }, [onDirtyChange]);
  useEffect(() => { dirtyCallback.current?.(dirty || designDirty || queryDirty || transaction); }, [dirty, designDirty, queryDirty, transaction]);
  useEffect(() => () => { dirtyCallback.current?.(false); }, []);

  useEffect(() => {
    if (!active) return;
    onStatusChange?.({
      database: catalogDatabase,
      schema: selected?.schema || schema || undefined,
      transaction,
      lastDurationMs: lastQueryMetrics.durationMs,
      lastRows: lastQueryMetrics.rows,
    });
  }, [active, catalogDatabase, selected?.schema, schema, transaction, lastQueryMetrics]);

  useEffect(() => {
    if (!active || tableCatalog) return;
    function onNewQuery(event: Event) {
      const detail = (event as CustomEvent<{ tabId?: string }>).detail;
      if (detail?.tabId && detail.tabId !== tabId) return;
      navigate(() => {
        setView('query');
        setNewQuerySignal(value => value + 1);
      });
    }
    window.addEventListener('devtools:new-query', onNewQuery);
    return () => window.removeEventListener('devtools:new-query', onNewQuery);
  }, [active, tableCatalog, tabId, designDirty, dirty, selectionKeyOrEmpty(selected)]);

  const needle = filter.trim().toLowerCase();
  const matches = objects.filter(item => [`${item.schema}.${item.name}`, item.comment ?? '']
    .some(value => value.toLowerCase().includes(needle)));
  const selectionKey = selected && objectKey(selected);
  const inspectionKey = inspected && objectKey(inspected);
  const showInspector = inspectorVisible && (!!sidebarInspection || !!inspected);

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
    if (view !== 'objects' || request.pending || (tableCatalog && !active)) return;
    const key = JSON.stringify([schema, kind, revision, catalogRevision]);
    if (catalogKey.current === key) return;
    catalogKey.current = key;
    load();
  }, [view, schema, kind, revision, catalogRevision, request.pending, tableCatalog, active]);

  useEffect(() => {
    if (!tableCatalog) return;
    function changed(event: Event) {
      const scope = (event as CustomEvent).detail;
      if (scope?.connectionId === connectionId && scope?.database === database) setCatalogRevision(value => value + 1);
    }
    window.addEventListener('postgres-table-changed', changed);
    return () => window.removeEventListener('postgres-table-changed', changed);
  }, [tableCatalog, connectionId, database]);

  useEffect(() => {
    if (initialCommand === 'browseTables') return;
    if (initialCommand) { selectCommand(initialCommand, initialObject); return; }
    if (!initialObject) {
      if (initialSchema) {
        setSchema(initialSchema); setView('objects');
      }
      return;
    }
    navigate(() => openObject(initialObject), objectKey(initialObject));
  }, [initialObject?.schema, initialObject?.name, initialObject?.kind, initialObject?.identity, initialSchema, initialCommand]);

  useEffect(() => { if (ddlRequest && initialObject) inspectDdl(initialObject); }, [ddlRequest]);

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
    if (designDirty || (dirty && nextObject !== undefined && nextObject !== selectionKey)) {
      setPendingNavigation(() => change);
    } else change();
  }

  function catalogChanged(changedSchema: string) {
    setRevision(current => current + 1);
    window.dispatchEvent(new CustomEvent('postgres-table-changed', { detail: { connectionId, database, schema: changedSchema } }));
  }

  function inspectDdl(item: DbObject) {
    setInspected(item);
    if (active) clearSidebarInspection();
    setDdlFirst(true);
    setDdlRevision(value => value + 1);
    revealInspector();
  }

  function openCatalogItem(item: DbObject) {
    if (pickTransfer) selectCommand(pickTransfer, item);
    else if (tableCatalog && onOpenCatalogObject) onOpenCatalogObject(item);
    else navigate(() => openObject(item), objectKey(item));
  }

  function selectCommand(command: TableCommand, item?: DbObject) {
    if (activeOperation) return;
    if ((command === 'copyName' || command === 'copyDdl') && item) {
      void clipboard.execute(async id => {
        const quote = (name: string) => '"' + name.replaceAll('"', '""') + '"';
        const text = command === 'copyName' ? [item.schema, item.name].map(quote).join('.')
          : (connectionId && database
            ? await bridge().postgresCatalog(connectionId, database, 'details', { ...item }, id) as { sql: string }
            : await runAction<{ sql: string }>(sessionId, 'ddl', { ...item }, id)).sql;
        await bridge().writeClipboard(text);
      }, () => toast.success(command === 'copyName' ? '已复制限定表名' : '已复制 DDL'));
      return;
    }
    if (command === 'ddl') {
      if (item) inspectDdl(item);
      return;
    }
    if (tableCatalog && onOpenCatalogObject) {
      onOpenCatalogObject(item, command, schema || undefined);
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
        else if (command !== 'copyName' && command !== 'copyDdl') { setOperation(command); chooseObject(item, 'operation'); }
      }
    };
    navigate(change, item ? objectKey(item) : '');
  }

  function applied(schema: string, name: string) {
    catalogChanged(schema);
    openObject({ schema, name, kind: 'table', identity: '' });
    revealInspector();
  }

  function jump(schema: string, name: string, kind: string, identity = '') {
    if (!Object.hasOwn(kinds, kind)) return;
    const object: DbObject = { schema, name, kind: kind as DbObject['kind'], identity };
    setInspected(object);
    revealInspector();
  }

  return (
    <div className="pg-workspace" ref={split} style={{ '--pg-inspector-width': `${inspectorWidth}px` } as CSSProperties}>
      <div className="pg-main">
        <div className="pg-viewbar toolbar">
          <nav className="command-group pg-segmented" aria-label="PostgreSQL 工作区">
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
                disabled={dirty || activeOperation}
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
          </nav>
          {(selected || inspected) && (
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

        {(request.error || clipboard.error) && <Notice kind="error">{request.error || clipboard.error}</Notice>}

        <QueryEditor
          sessionId={sessionId}
          database={catalogDatabase}
          connectionId={connectionId}
          visibleDatabases={visibleDatabases}
          schema={initialObject?.schema ?? initialSchema}
          catalogRevision={revision}
          readOnly={readOnly}
          transaction={transaction}
          setTransaction={setTransaction}
          visible={view === 'query'}
          newQuerySignal={newQuerySignal}
          onMetricsChange={setLastQueryMetrics}
          onBusyChange={setQueryBusy}
          onDirtyChange={setQueryDirty}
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
              <IconButton icon={RefreshCw} label="刷新对象列表" disabled={request.pending} onClick={() => load()} />
              <Button kind="primary" size="sm" disabled={readOnly} onClick={() => selectCommand('create')}>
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
                          onClick={() => { setInspected(item); setDdlFirst(false); clearSidebarInspection(); }}
                          onContextMenu={item.kind === 'table' && !activeOperation
                            ? event => menu.show(event, tableEntries(true, readOnly,
                              command => selectCommand(command, command === 'create' ? undefined : item), () => load()))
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

        {selected && canBrowse(selected) && (
          <div className="pg-tab-panel" hidden={view !== 'data'}>
            <TableData
              key={`${selectionKey}-${revision}`}
              sessionId={sessionId}
              object={selected}
              readOnly={readOnly}
              onDirty={setDirty}
              visible={view === 'data'}
              onBusyChange={setDataBusy}
              openTransfer={(criteria, columns) => {
                setCriteria(criteria); setExportVisibleColumns(columns); setTransferMode('export'); setView('transfer');
              }}
            />
          </div>
        )}

        {view === 'design' && (
          <TableDesigner
            key={create ? `create-${schema || 'public'}` : `alter-${selectionKey}-${revision}`}
            sessionId={sessionId}
            connectionId={connectionId}
            database={catalogDatabase}
            schemas={schemas.map(item => item.name)}
            object={create ? undefined : selected}
            initialSchema={schema || undefined}
            readOnly={readOnly}
            onApplied={applied}
            onDirtyChange={setDesignDirty}
          />
        )}

        {view === 'transfer' && selected && (
          <CsvTransfer
            key={`${selectionKey}-${transferMode}`}
            initialMode={transferMode}
            sessionId={sessionId}
            object={selected}
            criteria={criteria}
            visibleColumns={exportVisibleColumns}
            readOnly={readOnly || selected.kind !== 'table'}
            onImported={() => setRevision((current) => current + 1)}
          />
        )}

        {view === 'operation' && operation && selected && (
          <TableOperation
            key={`${selectionKey}-${operation}`}
            database={catalogDatabase}
            sessionId={sessionId}
            object={selected}
            operation={operation}
            disabled={readOnly || transaction}
            onDone={next => {
              catalogChanged(selected.schema);
              if (next) openObject(next);
              else { setSelected(undefined); setInspected(undefined); setView('objects'); }
            }}
          />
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
