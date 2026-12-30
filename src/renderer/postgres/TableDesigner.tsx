import { useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  Code2,
  Columns3,
  Copy,
  FileText,
  KeyRound,
  Link2,
  ListTree,
  Plus,
  RefreshCw,
  RotateCcw,
  Save,
  ShieldCheck,
  Sparkles,
  Trash2,
} from 'lucide-react';
import { bridge, Button, Confirm, copyText, IconButton, Notice, runAction, Skeleton, toast, useRequest } from '../ui';
import { ColumnPickerField } from './ColumnPickerPopover';
import type { ObjectStructure } from './ObjectDetails';
import { Highlight } from './sql';
import {
  cloneDraft,
  createEmptyColumn,
  createEmptyDraft,
  DEFAULT_SHORTCUTS,
  diffTableDraft,
  FK_ACTIONS,
  getTypeMeta,
  INDEX_METHODS,
  newUid,
  normalizePrimaryKeyOrder,
  PG_TYPES,
  structureToDraft,
  togglePrimaryKey,
  validateTableDraft,
  type CheckDraft,
  type ColumnDraft,
  type DesignTab,
  type DesignValidationError,
  type FkAction,
  type ForeignKeyDraft,
  type IdentityMode,
  type IndexDraft,
  type IndexMethod,
  type TableDraft,
  type UniqueDraft,
} from './table-design-model';
import type { DbObject } from './types';

export function TableDesigner({
  sessionId,
  connectionId,
  database,
  schemas: initialSchemas = [],
  object,
  initialSchema,
  readOnly,
  beforeApply,
  onBusyChange,
  onApplied,
  onDirtyChange,
}: {
  sessionId: string;
  connectionId?: string;
  database?: string;
  schemas?: string[];
  object?: DbObject;
  initialSchema?: string;
  readOnly: boolean;
  onBusyChange: (busy: boolean) => void;
  beforeApply: (table: DbObject) => (() => void) | undefined;
  onApplied: (schema: string, table: string) => void;
  onDirtyChange: (dirty: boolean) => void;
}) {
  const mode = object ? 'alter' : 'create';
  const catalog = useRequest();
  const saveRequest = useRequest();
  const typeListId = useId();
  const rootRef = useRef<HTMLDivElement>(null);

  const [initialSnapshot, setInitialSnapshot] = useState<TableDraft>();
  const [draft, setDraft] = useState<TableDraft>(() => createEmptyDraft(object?.schema ?? initialSchema ?? 'public'));
  const [tab, setTab] = useState<DesignTab>('columns');
  const [selectedUid, setSelectedUid] = useState<string | undefined>(() => draft.columns[0]?.uid);
  const [errors, setErrors] = useState<DesignValidationError[]>([]);
  const [showErrors, setShowErrors] = useState(false);
  const [confirmSql, setConfirmSql] = useState<string>();

  // Reference metadata for schema selector & foreign keys
  const [schemaList, setSchemaList] = useState<string[]>(initialSchemas);
  const [dbTables, setDbTables] = useState<{ schema: string; name: string }[]>([]);
  const [refColumnCache, setRefColumnCache] = useState<Record<string, string[]>>({});
  const tablesLoaded = useRef(false);

  function loadStructure() {
    if (!object) return;
    void catalog.execute(
      id => runAction<ObjectStructure>(sessionId, 'details', { ...object }, id),
      structure => {
        const mapped = structureToDraft(object.schema, object.name, structure);
        setInitialSnapshot(cloneDraft(mapped));
        setDraft(mapped);
        setSelectedUid(mapped.columns[0]?.uid);
        setErrors([]);
        setShowErrors(false);
      },
    );
  }

  useEffect(loadStructure, []);

  // Load schema list if not provided
  useEffect(() => {
    if (schemaList.length) return;
    const id = crypto.randomUUID();
    void runAction<{ schemas: { name: string }[] }>(sessionId, 'schemas', {}, id)
      .then(res => setSchemaList(res.schemas.map(s => s.name)))
      .catch(() => undefined);
    return () => { void bridge().cancel(id).catch(() => undefined); };
  }, [sessionId]);

  // Load tables for foreign key pickers lazily when opening foreignKeys tab
  useEffect(() => {
    if (tab !== 'foreignKeys' || tablesLoaded.current) return;
    tablesLoaded.current = true;
    const id = crypto.randomUUID();
    const loadTables = connectionId && database
      ? bridge().postgresCatalog(connectionId, database, 'objects', { kind: 'table' }, id)
      : runAction(sessionId, 'objects', { kind: 'table' }, id);
    void (loadTables as Promise<{ objects: DbObject[] }>)
      .then(res => setDbTables(res.objects.map(o => ({ schema: o.schema, name: o.name }))))
      .catch(() => { tablesLoaded.current = false; });
  }, [tab, connectionId, database, sessionId]);

  // Ensure columns for referenced tables in FKs are loaded
  useEffect(() => {
    if (tab !== 'foreignKeys') return;
    const missing = new Set<string>();
    for (const fk of draft.foreignKeys) {
      if (!fk.deleted && fk.referenceSchema && fk.referenceTable) {
        const key = `${fk.referenceSchema}.${fk.referenceTable}`;
        if (!refColumnCache[key]) missing.add(key);
      }
    }
    if (!missing.size) return;
    for (const key of missing) {
      const [refSchema, refTable] = key.split('.');
      const id = crypto.randomUUID();
      const loadCols = connectionId && database
        ? bridge().postgresCatalog(connectionId, database, 'completionColumns', { relations: [{ schema: refSchema, name: refTable }] }, id)
        : runAction(sessionId, 'completionColumns', { relations: [{ schema: refSchema, name: refTable }] }, id);
      void (loadCols as Promise<{ columns: { name: string }[] }>)
        .then(res => {
          setRefColumnCache(prev => ({ ...prev, [key]: res.columns.map(c => c.name) }));
        })
        .catch(() => undefined);
    }
  }, [tab, draft.foreignKeys, refColumnCache, connectionId, database, sessionId]);

  const diff = useMemo(() => diffTableDraft(mode, initialSnapshot, draft), [mode, initialSnapshot, draft]);
  const isDirty = mode === 'create'
    ? Boolean(draft.table.trim() || diff.changeCount > 0 || draft.tableComment.trim())
    : diff.changeCount > 0;

  useEffect(() => { onBusyChange(saveRequest.pending); }, [saveRequest.pending, onBusyChange]);
  useEffect(() => () => onBusyChange(false), [onBusyChange]);
  useEffect(() => { onDirtyChange(isDirty); }, [isDirty]);
  useEffect(() => () => onDirtyChange(false), []);

  const activeColumnNames = useMemo(
    () => draft.columns.filter(c => !c.deleted && c.name.trim()).map(c => c.name.trim()),
    [draft.columns],
  );

  const selectedColumn = tab === 'columns'
    ? draft.columns.find(c => c.uid === selectedUid && !c.deleted)
    : undefined;

  const busy = catalog.pending || saveRequest.pending;
  const editable = !readOnly && !busy && (mode === 'create' || !!initialSnapshot);

  function rowStatus(tabKey: DesignTab, uid: string): 'added' | 'modified' | 'deleted' | undefined {
    if (tabKey === 'columns') {
      const col = draft.columns.find(c => c.uid === uid);
      if (!col) return undefined;
      if (col.deleted) return 'deleted';
      if (!col.originalName) return 'added';
      const orig = initialSnapshot?.columns.find(c => c.uid === uid);
      if (orig && JSON.stringify({ ...orig, uid: '' }) !== JSON.stringify({ ...col, uid: '' })) return 'modified';
    }
    if (tabKey === 'indexes') {
      const idx = draft.indexes.find(c => c.uid === uid);
      if (!idx) return undefined;
      if (idx.deleted) return 'deleted';
      if (!idx.originalName) return 'added';
      const orig = initialSnapshot?.indexes.find(c => c.uid === uid);
      if (orig && JSON.stringify({ ...orig, uid: '' }) !== JSON.stringify({ ...idx, uid: '' })) return 'modified';
    }
    if (tabKey === 'foreignKeys') {
      const fk = draft.foreignKeys.find(c => c.uid === uid);
      if (!fk) return undefined;
      if (fk.deleted) return 'deleted';
      if (!fk.originalName) return 'added';
      const orig = initialSnapshot?.foreignKeys.find(c => c.uid === uid);
      if (orig && JSON.stringify({ ...orig, uid: '' }) !== JSON.stringify({ ...fk, uid: '' })) return 'modified';
    }
    if (tabKey === 'uniques') {
      const uq = draft.uniques.find(c => c.uid === uid);
      if (!uq) return undefined;
      if (uq.deleted) return 'deleted';
      if (!uq.originalName) return 'added';
      const orig = initialSnapshot?.uniques.find(c => c.uid === uid);
      if (orig && JSON.stringify({ ...orig, uid: '' }) !== JSON.stringify({ ...uq, uid: '' })) return 'modified';
    }
    if (tabKey === 'checks') {
      const chk = draft.checks.find(c => c.uid === uid);
      if (!chk) return undefined;
      if (chk.deleted) return 'deleted';
      if (!chk.originalName) return 'added';
      const orig = initialSnapshot?.checks.find(c => c.uid === uid);
      if (orig && JSON.stringify({ ...orig, uid: '' }) !== JSON.stringify({ ...chk, uid: '' })) return 'modified';
    }
    return undefined;
  }

  function findError(tabKey: DesignTab, uid?: string, field?: string): DesignValidationError | undefined {
    if (!showErrors) return undefined;
    return errors.find(err => err.tab === tabKey && (uid === undefined || err.rowUid === uid) && (field === undefined || err.field === field));
  }

  function addRow() {
    if (!editable) return;
    if (tab === 'indexes') {
      const item: IndexDraft = { uid: newUid(), name: '', columns: [], method: 'btree', unique: false, comment: '' };
      setDraft(d => ({ ...d, indexes: [...d.indexes, item] }));
      setSelectedUid(item.uid);
    } else if (tab === 'foreignKeys') {
      const item: ForeignKeyDraft = {
        uid: newUid(), name: '', columns: [], referenceSchema: draft.schema || 'public',
        referenceTable: '', referenceColumns: [], onDelete: 'NO ACTION', onUpdate: 'NO ACTION', comment: '',
      };
      setDraft(d => ({ ...d, foreignKeys: [...d.foreignKeys, item] }));
      setSelectedUid(item.uid);
    } else if (tab === 'uniques') {
      const item: UniqueDraft = { uid: newUid(), name: '', columns: [], comment: '' };
      setDraft(d => ({ ...d, uniques: [...d.uniques, item] }));
      setSelectedUid(item.uid);
    } else if (tab === 'checks') {
      const item: CheckDraft = { uid: newUid(), name: '', expression: '', comment: '' };
      setDraft(d => ({ ...d, checks: [...d.checks, item] }));
      setSelectedUid(item.uid);
    } else {
      if (tab !== 'columns') setTab('columns');
      const item = createEmptyColumn({ baseType: 'varchar', length: '255' });
      setDraft(d => ({ ...d, columns: [...d.columns, item] }));
      setSelectedUid(item.uid);
    }
  }

  function removeOrRestoreRow(uid = selectedUid) {
    if (!editable || !uid) return;
    if (tab === 'columns') {
      setDraft(d => {
        const target = d.columns.find(c => c.uid === uid);
        if (!target) return d;
        const nextCols = target.originalName
          ? d.columns.map(c => c.uid === uid ? { ...c, deleted: !c.deleted } : c)
          : d.columns.filter(c => c.uid !== uid);
        return { ...d, columns: normalizePrimaryKeyOrder(nextCols) };
      });
    } else if (tab === 'indexes') {
      setDraft(d => {
        const target = d.indexes.find(i => i.uid === uid);
        if (!target) return d;
        return {
          ...d,
          indexes: target.originalName
            ? d.indexes.map(i => i.uid === uid ? { ...i, deleted: !i.deleted } : i)
            : d.indexes.filter(i => i.uid !== uid),
        };
      });
    } else if (tab === 'foreignKeys') {
      setDraft(d => {
        const target = d.foreignKeys.find(f => f.uid === uid);
        if (!target) return d;
        return {
          ...d,
          foreignKeys: target.originalName
            ? d.foreignKeys.map(f => f.uid === uid ? { ...f, deleted: !f.deleted } : f)
            : d.foreignKeys.filter(f => f.uid !== uid),
        };
      });
    } else if (tab === 'uniques') {
      setDraft(d => {
        const target = d.uniques.find(u => u.uid === uid);
        if (!target) return d;
        return {
          ...d,
          uniques: target.originalName
            ? d.uniques.map(u => u.uid === uid ? { ...u, deleted: !u.deleted } : u)
            : d.uniques.filter(u => u.uid !== uid),
        };
      });
    } else if (tab === 'checks') {
      setDraft(d => {
        const target = d.checks.find(c => c.uid === uid);
        if (!target) return d;
        return {
          ...d,
          checks: target.originalName
            ? d.checks.map(c => c.uid === uid ? { ...c, deleted: !c.deleted } : c)
            : d.checks.filter(c => c.uid !== uid),
        };
      });
    }
  }

  function updateColumn(uid: string, patch: Partial<ColumnDraft>) {
    setDraft(d => {
      const prevCol = d.columns.find(c => c.uid === uid);
      const oldName = prevCol?.name.trim();
      const nextCols = d.columns.map(c => {
        if (c.uid !== uid) return c;
        const merged = { ...c, ...patch };
        if (patch.primaryKeyOrder !== undefined && patch.primaryKeyOrder !== null) merged.notNull = true;
        if (patch.identity) merged.defaultExpression = '';
        return merged;
      });
      const newName = patch.name !== undefined ? patch.name.trim() : undefined;
      if (oldName && newName && oldName !== newName) {
        const replaceRef = (list: string[]) => list.map(n => n === oldName ? newName : n);
        return {
          ...d,
          columns: nextCols,
          indexes: d.indexes.map(i => ({ ...i, columns: replaceRef(i.columns) })),
          foreignKeys: d.foreignKeys.map(f => ({ ...f, columns: replaceRef(f.columns) })),
          uniques: d.uniques.map(u => ({ ...u, columns: replaceRef(u.columns) })),
        };
      }
      return { ...d, columns: nextCols };
    });
  }

  // Recompute live validation errors when showErrors is active
  useEffect(() => {
    if (showErrors) setErrors(validateTableDraft(draft));
  }, [draft, showErrors]);

  function handleSaveClick() {
    if (!editable) return;
    const found = validateTableDraft(draft);
    setErrors(found);
    setShowErrors(true);
    if (found.length) {
      const first = found[0];
      setTab(first.tab);
      if (first.rowUid) setSelectedUid(first.rowUid);
      toast.error(`表结构校验未通过（${found.length} 处问题）`);
      return;
    }
    if (!diff.operations.length) {
      toast.info('当前没有需要保存的变更');
      return;
    }
    void saveRequest.execute(
      id => runAction<{ sql: string }>(sessionId, 'design', {
        schema: draft.schema.trim(),
        table: draft.table.trim(),
        mode,
        operations: diff.operations,
        apply: false,
      }, id),
      res => setConfirmSql(res.sql),
    );
  }

  function confirmApply() {
    setConfirmSql(undefined);
    const release = beforeApply({ schema: draft.schema.trim(), name: draft.table.trim(), kind: 'table', identity: '' });
    if (!release) return;
    void saveRequest.execute(
      id => runAction<{ sql: string }>(sessionId, 'design', {
        schema: draft.schema.trim(),
        table: draft.table.trim(),
        mode,
        operations: diff.operations,
        apply: true,
      }, id),
      () => {
        toast.success(mode === 'create' ? `表「${draft.schema}.${draft.table}」已创建` : `已保存表「${draft.table}」结构变更`);
        onApplied(draft.schema.trim(), draft.table.trim());
      },
    ).finally(release);
  }

  // Keyboard shortcuts inside TableDesigner
  useEffect(() => {
    const el = rootRef.current;
    if (!el) return;
    function onKeyDown(event: KeyboardEvent) {
      if (!(event.metaKey || event.ctrlKey) || event.altKey) return;
      const key = event.key.toLowerCase();
      if (key === 's') {
        event.preventDefault();
        handleSaveClick();
      } else if (key === '=' || key === '+') {
        event.preventDefault();
        addRow();
      } else if (key === '-') {
        event.preventDefault();
        removeOrRestoreRow();
      }
    }
    el.addEventListener('keydown', onKeyDown);
    return () => el.removeEventListener('keydown', onKeyDown);
  });

  const tabItems: { id: DesignTab; label: string; icon: typeof Columns3; count?: number }[] = [
    { id: 'columns', label: '字段', icon: Columns3, count: draft.columns.filter(c => !c.deleted).length },
    { id: 'indexes', label: '索引', icon: ListTree, count: draft.indexes.filter(i => !i.deleted).length },
    { id: 'foreignKeys', label: '外键', icon: Link2, count: draft.foreignKeys.filter(f => !f.deleted).length },
    { id: 'uniques', label: '唯一键', icon: KeyRound, count: draft.uniques.filter(u => !u.deleted).length },
    { id: 'checks', label: '检查', icon: ShieldCheck, count: draft.checks.filter(c => !c.deleted).length },
    { id: 'comment', label: '表注释', icon: FileText },
    { id: 'sql', label: 'SQL 预览', icon: Code2 },
  ];

  const addButtonLabel: Partial<Record<DesignTab, string>> = {
    columns: '添加字段',
    indexes: '添加索引',
    foreignKeys: '添加外键',
    uniques: '添加唯一键',
    checks: '添加检查',
  };

  const tabErrorCount = (t: DesignTab) => showErrors ? errors.filter(e => e.tab === t).length : 0;

  return (
    <div className="pane pg-designer" ref={rootRef} tabIndex={-1}>
      <header className="pg-designer-topbar">
        <div className="pg-designer-identity">
          <span className="pg-designer-badge">{mode === 'create' ? '新建表' : '设计表'}</span>
          {mode === 'create' ? (
            <>
              <select
                aria-label="Schema"
                className={findError('columns', undefined, 'schema') ? 'has-error' : undefined}
                value={draft.schema}
                disabled={!editable}
                onChange={e => setDraft(d => ({ ...d, schema: e.target.value }))}
              >
                {[...new Set([draft.schema, ...schemaList].filter(Boolean))].map(s => <option key={s} value={s}>{s}</option>)}
              </select>
              <span className="pg-muted">.</span>
              <input
                aria-label="表名"
                className={`input pg-designer-tablename${findError('columns', undefined, 'table') ? ' has-error' : ''}`}
                placeholder="输入表名，如 users"
                value={draft.table}
                disabled={!editable}
                autoFocus
                onChange={e => setDraft(d => ({ ...d, table: e.target.value }))}
              />
            </>
          ) : (
            <strong className="pg-designer-title">{draft.schema}.{draft.table}</strong>
          )}
        </div>

        <div className="controls">
          {tab in addButtonLabel && (
            <Button size="sm" disabled={!editable} onClick={addRow}>
              <Plus size={13} />{addButtonLabel[tab]}
            </Button>
          )}
          {tab in addButtonLabel && selectedUid && (
            <Button size="sm" disabled={!editable} onClick={() => removeOrRestoreRow()}>
              <Trash2 size={13} />删除行
            </Button>
          )}
          {tab === 'columns' && selectedColumn && (
            <Button
              size="sm"
              aria-pressed={selectedColumn.primaryKeyOrder !== null}
              disabled={!editable}
              onClick={() => setDraft(d => ({ ...d, columns: togglePrimaryKey(d.columns, selectedColumn.uid) }))}
            >
              <KeyRound size={13} />{selectedColumn.primaryKeyOrder ? `主键 (${selectedColumn.primaryKeyOrder})` : '设为主键'}
            </Button>
          )}
          <Button
            kind="primary"
            size="sm"
            disabled={!editable || (mode === 'alter' && diff.changeCount === 0)}
            onClick={handleSaveClick}
          >
            <Save size={13} />{saveRequest.pending ? '保存中…' : '保存'}
          </Button>
        </div>
      </header>

      <div className="pg-design-tabs" role="tablist" aria-label="表结构分类">
        {tabItems.map(item => {
          const Icon = item.icon;
          const errCount = tabErrorCount(item.id);
          return (
            <button
              key={item.id}
              type="button"
              role="tab"
              aria-selected={tab === item.id}
              className={`pg-design-tab${tab === item.id ? ' is-active' : ''}`}
              onClick={() => setTab(item.id)}
            >
              <Icon size={13} aria-hidden />
              <span>{item.label}</span>
              {item.count !== undefined && <span className="pg-tab-count">{item.count}</span>}
              {errCount > 0 && <span className="pg-tab-err-dot" title={`${errCount} 项错误`} />}
            </button>
          );
        })}
      </div>

      {catalog.error && (
        <Notice kind="error">
          {catalog.error} <Button size="sm" onClick={loadStructure}><RefreshCw size={12} />重试</Button>
        </Notice>
      )}
      {saveRequest.error && <Notice kind="error">{saveRequest.error}</Notice>}

      {showErrors && errors.length > 0 && (
        <div className="pg-design-errors" role="alert">
          <AlertCircle size={14} aria-hidden />
          <div className="pg-design-error-list">
            {errors.slice(0, 3).map((err, i) => (
              <button
                key={i}
                type="button"
                className="pg-design-error-link"
                onClick={() => {
                  setTab(err.tab);
                  if (err.rowUid) setSelectedUid(err.rowUid);
                }}
              >
                {err.message}
              </button>
            ))}
            {errors.length > 3 && <span className="pg-muted">等共 {errors.length} 处问题</span>}
          </div>
        </div>
      )}

      <div className="pg-design-main scroll">
        {catalog.pending ? (
          <Skeleton rows={6} />
        ) : tab === 'columns' ? (
          <>
            <table className="data-table pg-design-sheet">
              <thead>
                <tr>
                  <th className="pg-sheet-idx">#</th>
                  <th>名称</th>
                  <th>类型</th>
                  <th style={{ width: 76 }}>长度</th>
                  <th style={{ width: 76 }}>小数点</th>
                  <th style={{ width: 58 }}>非空</th>
                  <th style={{ width: 74 }}>主键</th>
                  <th>默认值</th>
                  <th>注释</th>
                  <th style={{ width: 42 }} />
                </tr>
              </thead>
              <tbody>
                {draft.columns.map((col, idx) => {
                  const status = rowStatus('columns', col.uid);
                  const meta = getTypeMeta(col.baseType);
                  const allowLen = !col.deleted && (meta?.hasLength || !meta);
                  const allowScale = !col.deleted && !!meta?.hasScale;
                  const nameErr = findError('columns', col.uid, 'name');
                  const typeErr = findError('columns', col.uid, 'baseType');
                  const lenErr = findError('columns', col.uid, 'length');
                  const scaleErr = findError('columns', col.uid, 'scale');
                  const defErr = findError('columns', col.uid, 'defaultExpression');
                  return (
                    <tr
                      key={col.uid}
                      className={`${selectedUid === col.uid ? 'is-selected ' : ''}${status ? `is-${status}` : ''}`}
                      onClick={() => setSelectedUid(col.uid)}
                    >
                      <td className="pg-sheet-idx">{idx + 1}</td>
                      <td>
                        <input
                          aria-label={`第 ${idx + 1} 行字段名`}
                          className={`pg-sheet-input${nameErr ? ' has-error' : ''}`}
                          title={nameErr?.message}
                          placeholder="列名"
                          disabled={!editable || col.deleted}
                          value={col.name}
                          onChange={e => updateColumn(col.uid, { name: e.target.value })}
                          onKeyDown={e => {
                            if (e.key === 'Enter' && idx === draft.columns.length - 1) {
                              e.preventDefault();
                              addRow();
                            }
                          }}
                        />
                      </td>
                      <td>
                        <input
                          aria-label={`第 ${idx + 1} 行类型`}
                          list={typeListId}
                          className={`pg-sheet-input${typeErr ? ' has-error' : ''}`}
                          title={typeErr?.message}
                          placeholder="数据类型"
                          disabled={!editable || col.deleted}
                          value={col.baseType}
                          onChange={e => {
                            const nextBase = e.target.value;
                            const nextMeta = getTypeMeta(nextBase);
                            updateColumn(col.uid, {
                              baseType: nextBase,
                              ...(!nextMeta?.hasScale ? { scale: '' } : {}),
                              ...(nextMeta && !nextMeta.hasLength ? { length: '' } : {}),
                              ...(!nextMeta?.isInteger ? { identity: '' } : {}),
                            });
                          }}
                        />
                      </td>
                      <td>
                        <input
                          aria-label={`第 ${idx + 1} 行长度`}
                          className={`pg-sheet-input pg-num${lenErr ? ' has-error' : ''}`}
                          title={lenErr?.message}
                          disabled={!editable || col.deleted || !allowLen}
                          placeholder={allowLen ? '—' : ''}
                          value={col.length}
                          onChange={e => updateColumn(col.uid, { length: e.target.value })}
                        />
                      </td>
                      <td>
                        <input
                          aria-label={`第 ${idx + 1} 行小数点`}
                          className={`pg-sheet-input pg-num${scaleErr ? ' has-error' : ''}`}
                          title={scaleErr?.message}
                          disabled={!editable || col.deleted || !allowScale}
                          placeholder={allowScale ? '0' : ''}
                          value={col.scale}
                          onChange={e => updateColumn(col.uid, { scale: e.target.value })}
                        />
                      </td>
                      <td className="pg-sheet-center">
                        <input
                          type="checkbox"
                          aria-label={`第 ${idx + 1} 行非空`}
                          checked={col.notNull}
                          disabled={!editable || col.deleted || col.primaryKeyOrder !== null}
                          onChange={e => updateColumn(col.uid, { notNull: e.target.checked })}
                        />
                      </td>
                      <td className="pg-sheet-center">
                        <button
                          type="button"
                          aria-label={`第 ${idx + 1} 行主键`}
                          aria-pressed={col.primaryKeyOrder !== null}
                          disabled={!editable || col.deleted}
                          className={`pg-pk-toggle${col.primaryKeyOrder !== null ? ' is-pk' : ''}`}
                          title={col.primaryKeyOrder ? `联合主键顺序 #${col.primaryKeyOrder}，点击取消` : '设为主键 / 加入联合主键'}
                          onClick={e => {
                            e.stopPropagation();
                            setDraft(d => ({ ...d, columns: togglePrimaryKey(d.columns, col.uid) }));
                          }}
                        >
                          <KeyRound size={12} aria-hidden />
                          {col.primaryKeyOrder !== null && <span>{col.primaryKeyOrder}</span>}
                        </button>
                      </td>
                      <td>
                        <input
                          aria-label={`第 ${idx + 1} 行默认值`}
                          className={`pg-sheet-input pg-mono${defErr ? ' has-error' : ''}`}
                          title={defErr?.message || (col.identity ? '已启用自增 Identity' : '')}
                          disabled={!editable || col.deleted || !!col.identity}
                          placeholder={col.identity ? 'IDENTITY' : '无'}
                          value={col.identity ? '' : col.defaultExpression}
                          onChange={e => updateColumn(col.uid, { defaultExpression: e.target.value })}
                        />
                      </td>
                      <td>
                        <input
                          aria-label={`第 ${idx + 1} 行注释`}
                          className="pg-sheet-input"
                          disabled={!editable || col.deleted}
                          placeholder="注释"
                          value={col.comment}
                          onChange={e => updateColumn(col.uid, { comment: e.target.value })}
                        />
                      </td>
                      <td className="pg-sheet-center">
                        <IconButton
                          icon={col.deleted ? RotateCcw : Trash2}
                          label={col.deleted ? `恢复字段 ${col.name}` : `删除字段 ${col.name || idx + 1}`}
                          disabled={!editable}
                          onClick={e => { e.stopPropagation(); removeOrRestoreRow(col.uid); }}
                        />
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
            <datalist id={typeListId}>
              {PG_TYPES.map(t => <option key={t.name} value={t.name} />)}
            </datalist>
            <div className="pg-sheet-addbar">
              <Button size="sm" kind="ghost" disabled={!editable} onClick={addRow}><Plus size={13} />添加字段行</Button>
            </div>
          </>
        ) : tab === 'indexes' ? (
          <>
            <table className="data-table pg-design-sheet">
              <thead>
                <tr>
                  <th className="pg-sheet-idx">#</th>
                  <th>索引名（留空自动命名）</th>
                  <th>字段</th>
                  <th style={{ width: 110 }}>索引方法</th>
                  <th style={{ width: 64 }}>唯一</th>
                  <th>注释</th>
                  <th style={{ width: 42 }} />
                </tr>
              </thead>
              <tbody>
                {draft.indexes.map((idxItem, i) => {
                  const status = rowStatus('indexes', idxItem.uid);
                  const nameErr = findError('indexes', idxItem.uid, 'name');
                  const colsErr = findError('indexes', idxItem.uid, 'columns');
                  return (
                    <tr
                      key={idxItem.uid}
                      className={`${selectedUid === idxItem.uid ? 'is-selected ' : ''}${status ? `is-${status}` : ''}`}
                      onClick={() => setSelectedUid(idxItem.uid)}
                    >
                      <td className="pg-sheet-idx">{i + 1}</td>
                      <td>
                        <input
                          aria-label={`索引 ${i + 1} 名称`}
                          className={`pg-sheet-input${nameErr ? ' has-error' : ''}`}
                          title={nameErr?.message}
                          placeholder="自动生成"
                          disabled={!editable || idxItem.deleted}
                          value={idxItem.name}
                          onChange={e => setDraft(d => ({ ...d, indexes: d.indexes.map(x => x.uid === idxItem.uid ? { ...x, name: e.target.value } : x) }))}
                        />
                      </td>
                      <td>
                        <ColumnPickerField
                          ariaLabel={`索引 ${i + 1} 字段`}
                          value={idxItem.columns}
                          options={activeColumnNames}
                          disabled={!editable || idxItem.deleted}
                          hasError={!!colsErr}
                          errorTitle={colsErr?.message}
                          emptyMessage="请先在字段页签添加列名"
                          onChange={columns => setDraft(d => ({ ...d, indexes: d.indexes.map(x => x.uid === idxItem.uid ? { ...x, columns } : x) }))}
                        />
                      </td>
                      <td>
                        <select
                          aria-label={`索引 ${i + 1} 方法`}
                          className="pg-sheet-input"
                          disabled={!editable || idxItem.deleted}
                          value={idxItem.method}
                          onChange={e => setDraft(d => ({ ...d, indexes: d.indexes.map(x => x.uid === idxItem.uid ? { ...x, method: e.target.value as IndexMethod } : x) }))}
                        >
                          {INDEX_METHODS.map(m => <option key={m} value={m}>{m}</option>)}
                        </select>
                      </td>
                      <td className="pg-sheet-center">
                        <input
                          type="checkbox"
                          aria-label={`索引 ${i + 1} 唯一`}
                          checked={idxItem.unique}
                          disabled={!editable || idxItem.deleted}
                          onChange={e => setDraft(d => ({ ...d, indexes: d.indexes.map(x => x.uid === idxItem.uid ? { ...x, unique: e.target.checked } : x) }))}
                        />
                      </td>
                      <td>
                        <input
                          aria-label={`索引 ${i + 1} 注释`}
                          className="pg-sheet-input"
                          disabled={!editable || idxItem.deleted}
                          placeholder="注释"
                          value={idxItem.comment}
                          onChange={e => setDraft(d => ({ ...d, indexes: d.indexes.map(x => x.uid === idxItem.uid ? { ...x, comment: e.target.value } : x) }))}
                        />
                      </td>
                      <td className="pg-sheet-center">
                        <IconButton
                          icon={idxItem.deleted ? RotateCcw : Trash2}
                          label={idxItem.deleted ? '恢复索引' : '删除索引'}
                          disabled={!editable}
                          onClick={e => { e.stopPropagation(); removeOrRestoreRow(idxItem.uid); }}
                        />
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
            {!draft.indexes.length && <p className="placeholder">还没有索引，点击下方或顶栏「添加索引」。</p>}
            <div className="pg-sheet-addbar">
              <Button size="sm" kind="ghost" disabled={!editable} onClick={addRow}><Plus size={13} />添加索引</Button>
            </div>
          </>
        ) : tab === 'foreignKeys' ? (
          <>
            <table className="data-table pg-design-sheet">
              <thead>
                <tr>
                  <th className="pg-sheet-idx">#</th>
                  <th>约束名</th>
                  <th>本表字段</th>
                  <th>引用 Schema</th>
                  <th>引用表</th>
                  <th>引用字段</th>
                  <th style={{ width: 118 }}>删除时</th>
                  <th style={{ width: 118 }}>更新时</th>
                  <th style={{ width: 42 }} />
                </tr>
              </thead>
              <tbody>
                {draft.foreignKeys.map((fk, i) => {
                  const status = rowStatus('foreignKeys', fk.uid);
                  const schemaTables = dbTables.filter(t => t.schema === fk.referenceSchema).map(t => t.name);
                  const refCols = fk.referenceSchema && fk.referenceTable ? (refColumnCache[`${fk.referenceSchema}.${fk.referenceTable}`] ?? []) : [];
                  const colsErr = findError('foreignKeys', fk.uid, 'columns');
                  const refTableErr = findError('foreignKeys', fk.uid, 'referenceTable');
                  const refColsErr = findError('foreignKeys', fk.uid, 'referenceColumns');
                  return (
                    <tr
                      key={fk.uid}
                      className={`${selectedUid === fk.uid ? 'is-selected ' : ''}${status ? `is-${status}` : ''}`}
                      onClick={() => setSelectedUid(fk.uid)}
                    >
                      <td className="pg-sheet-idx">{i + 1}</td>
                      <td>
                        <input
                          aria-label={`外键 ${i + 1} 名称`}
                          className="pg-sheet-input"
                          placeholder="自动生成"
                          disabled={!editable || fk.deleted}
                          value={fk.name}
                          onChange={e => setDraft(d => ({ ...d, foreignKeys: d.foreignKeys.map(x => x.uid === fk.uid ? { ...x, name: e.target.value } : x) }))}
                        />
                      </td>
                      <td>
                        <ColumnPickerField
                          ariaLabel={`外键 ${i + 1} 本表字段`}
                          value={fk.columns}
                          options={activeColumnNames}
                          disabled={!editable || fk.deleted}
                          hasError={!!colsErr}
                          errorTitle={colsErr?.message}
                          onChange={columns => setDraft(d => ({ ...d, foreignKeys: d.foreignKeys.map(x => x.uid === fk.uid ? { ...x, columns } : x) }))}
                        />
                      </td>
                      <td>
                        <select
                          aria-label={`外键 ${i + 1} 引用 Schema`}
                          className="pg-sheet-input"
                          disabled={!editable || fk.deleted}
                          value={fk.referenceSchema}
                          onChange={e => setDraft(d => ({
                            ...d,
                            foreignKeys: d.foreignKeys.map(x => x.uid === fk.uid
                              ? { ...x, referenceSchema: e.target.value, referenceTable: '', referenceColumns: [] }
                              : x),
                          }))}
                        >
                          {[...new Set([fk.referenceSchema, ...schemaList].filter(Boolean))].map(s => <option key={s} value={s}>{s}</option>)}
                        </select>
                      </td>
                      <td>
                        <select
                          aria-label={`外键 ${i + 1} 引用表`}
                          className={`pg-sheet-input${refTableErr ? ' has-error' : ''}`}
                          title={refTableErr?.message}
                          disabled={!editable || fk.deleted}
                          value={fk.referenceTable}
                          onChange={e => setDraft(d => ({
                            ...d,
                            foreignKeys: d.foreignKeys.map(x => x.uid === fk.uid
                              ? { ...x, referenceTable: e.target.value, referenceColumns: [] }
                              : x),
                          }))}
                        >
                          <option value="">选择表…</option>
                          {[...new Set([fk.referenceTable, ...schemaTables].filter(Boolean))].map(t => <option key={t} value={t}>{t}</option>)}
                        </select>
                      </td>
                      <td>
                        <ColumnPickerField
                          ariaLabel={`外键 ${i + 1} 引用字段`}
                          value={fk.referenceColumns}
                          options={refCols}
                          disabled={!editable || fk.deleted || !fk.referenceTable}
                          hasError={!!refColsErr}
                          errorTitle={refColsErr?.message}
                          placeholder={fk.referenceTable ? '选择字段…' : '先选引用表'}
                          emptyMessage="未读取到引用表字段"
                          onChange={referenceColumns => setDraft(d => ({ ...d, foreignKeys: d.foreignKeys.map(x => x.uid === fk.uid ? { ...x, referenceColumns } : x) }))}
                        />
                      </td>
                      <td>
                        <select
                          aria-label={`外键 ${i + 1} 删除动作`}
                          className="pg-sheet-input"
                          disabled={!editable || fk.deleted}
                          value={fk.onDelete}
                          onChange={e => setDraft(d => ({ ...d, foreignKeys: d.foreignKeys.map(x => x.uid === fk.uid ? { ...x, onDelete: e.target.value as FkAction } : x) }))}
                        >
                          {FK_ACTIONS.map(a => <option key={a} value={a}>{a}</option>)}
                        </select>
                      </td>
                      <td>
                        <select
                          aria-label={`外键 ${i + 1} 更新动作`}
                          className="pg-sheet-input"
                          disabled={!editable || fk.deleted}
                          value={fk.onUpdate}
                          onChange={e => setDraft(d => ({ ...d, foreignKeys: d.foreignKeys.map(x => x.uid === fk.uid ? { ...x, onUpdate: e.target.value as FkAction } : x) }))}
                        >
                          {FK_ACTIONS.map(a => <option key={a} value={a}>{a}</option>)}
                        </select>
                      </td>
                      <td className="pg-sheet-center">
                        <IconButton
                          icon={fk.deleted ? RotateCcw : Trash2}
                          label={fk.deleted ? '恢复外键' : '删除外键'}
                          disabled={!editable}
                          onClick={e => { e.stopPropagation(); removeOrRestoreRow(fk.uid); }}
                        />
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
            {!draft.foreignKeys.length && <p className="placeholder">还没有外键约束，点击下方或顶栏「添加外键」。</p>}
            <div className="pg-sheet-addbar">
              <Button size="sm" kind="ghost" disabled={!editable} onClick={addRow}><Plus size={13} />添加外键</Button>
            </div>
          </>
        ) : tab === 'uniques' ? (
          <>
            <table className="data-table pg-design-sheet">
              <thead>
                <tr>
                  <th className="pg-sheet-idx">#</th>
                  <th>约束名（留空自动命名）</th>
                  <th>字段</th>
                  <th>注释</th>
                  <th style={{ width: 42 }} />
                </tr>
              </thead>
              <tbody>
                {draft.uniques.map((uq, i) => {
                  const status = rowStatus('uniques', uq.uid);
                  const colsErr = findError('uniques', uq.uid, 'columns');
                  return (
                    <tr
                      key={uq.uid}
                      className={`${selectedUid === uq.uid ? 'is-selected ' : ''}${status ? `is-${status}` : ''}`}
                      onClick={() => setSelectedUid(uq.uid)}
                    >
                      <td className="pg-sheet-idx">{i + 1}</td>
                      <td>
                        <input
                          aria-label={`唯一键 ${i + 1} 名称`}
                          className="pg-sheet-input"
                          placeholder="自动生成"
                          disabled={!editable || uq.deleted}
                          value={uq.name}
                          onChange={e => setDraft(d => ({ ...d, uniques: d.uniques.map(x => x.uid === uq.uid ? { ...x, name: e.target.value } : x) }))}
                        />
                      </td>
                      <td>
                        <ColumnPickerField
                          ariaLabel={`唯一键 ${i + 1} 字段`}
                          value={uq.columns}
                          options={activeColumnNames}
                          disabled={!editable || uq.deleted}
                          hasError={!!colsErr}
                          errorTitle={colsErr?.message}
                          onChange={columns => setDraft(d => ({ ...d, uniques: d.uniques.map(x => x.uid === uq.uid ? { ...x, columns } : x) }))}
                        />
                      </td>
                      <td>
                        <input
                          aria-label={`唯一键 ${i + 1} 注释`}
                          className="pg-sheet-input"
                          disabled={!editable || uq.deleted}
                          placeholder="注释"
                          value={uq.comment}
                          onChange={e => setDraft(d => ({ ...d, uniques: d.uniques.map(x => x.uid === uq.uid ? { ...x, comment: e.target.value } : x) }))}
                        />
                      </td>
                      <td className="pg-sheet-center">
                        <IconButton
                          icon={uq.deleted ? RotateCcw : Trash2}
                          label={uq.deleted ? '恢复唯一键' : '删除唯一键'}
                          disabled={!editable}
                          onClick={e => { e.stopPropagation(); removeOrRestoreRow(uq.uid); }}
                        />
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
            {!draft.uniques.length && <p className="placeholder">还没有唯一键约束，点击下方或顶栏「添加唯一键」。</p>}
            <div className="pg-sheet-addbar">
              <Button size="sm" kind="ghost" disabled={!editable} onClick={addRow}><Plus size={13} />添加唯一键</Button>
            </div>
          </>
        ) : tab === 'checks' ? (
          <>
            <table className="data-table pg-design-sheet">
              <thead>
                <tr>
                  <th className="pg-sheet-idx">#</th>
                  <th style={{ width: 200 }}>约束名</th>
                  <th>检查表达式（CHECK）</th>
                  <th>注释</th>
                  <th style={{ width: 42 }} />
                </tr>
              </thead>
              <tbody>
                {draft.checks.map((chk, i) => {
                  const status = rowStatus('checks', chk.uid);
                  const exprErr = findError('checks', chk.uid, 'expression');
                  return (
                    <tr
                      key={chk.uid}
                      className={`${selectedUid === chk.uid ? 'is-selected ' : ''}${status ? `is-${status}` : ''}`}
                      onClick={() => setSelectedUid(chk.uid)}
                    >
                      <td className="pg-sheet-idx">{i + 1}</td>
                      <td>
                        <input
                          aria-label={`检查 ${i + 1} 名称`}
                          className="pg-sheet-input"
                          placeholder="自动生成"
                          disabled={!editable || chk.deleted}
                          value={chk.name}
                          onChange={e => setDraft(d => ({ ...d, checks: d.checks.map(x => x.uid === chk.uid ? { ...x, name: e.target.value } : x) }))}
                        />
                      </td>
                      <td>
                        <input
                          aria-label={`检查 ${i + 1} 表达式`}
                          className={`pg-sheet-input pg-mono${exprErr ? ' has-error' : ''}`}
                          title={exprErr?.message}
                          placeholder="例如 amount >= 0"
                          disabled={!editable || chk.deleted}
                          value={chk.expression}
                          onChange={e => setDraft(d => ({ ...d, checks: d.checks.map(x => x.uid === chk.uid ? { ...x, expression: e.target.value } : x) }))}
                        />
                      </td>
                      <td>
                        <input
                          aria-label={`检查 ${i + 1} 注释`}
                          className="pg-sheet-input"
                          disabled={!editable || chk.deleted}
                          placeholder="注释"
                          value={chk.comment}
                          onChange={e => setDraft(d => ({ ...d, checks: d.checks.map(x => x.uid === chk.uid ? { ...x, comment: e.target.value } : x) }))}
                        />
                      </td>
                      <td className="pg-sheet-center">
                        <IconButton
                          icon={chk.deleted ? RotateCcw : Trash2}
                          label={chk.deleted ? '恢复检查约束' : '删除检查约束'}
                          disabled={!editable}
                          onClick={e => { e.stopPropagation(); removeOrRestoreRow(chk.uid); }}
                        />
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
            {!draft.checks.length && <p className="placeholder">还没有 CHECK 约束，点击下方或顶栏「添加检查」。</p>}
            <div className="pg-sheet-addbar">
              <Button size="sm" kind="ghost" disabled={!editable} onClick={addRow}><Plus size={13} />添加检查</Button>
            </div>
          </>
        ) : tab === 'comment' ? (
          <div className="pg-design-comment-box">
            <label className="field">
              <span>表注释（COMMENT ON TABLE）</span>
              <textarea
                rows={6}
                className="input"
                placeholder="描述该表的用途与业务含义…"
                disabled={!editable}
                value={draft.tableComment}
                onChange={e => setDraft(d => ({ ...d, tableComment: e.target.value }))}
              />
            </label>
          </div>
        ) : (
          <div className="pg-design-sql-preview">
            <div className="pg-detail-ddl-head">
              <h3>实时 DDL 预览</h3>
              <Button
                size="sm"
                onClick={() => copyText(diff.previewSql, '已复制 DDL')}
              >
                <Copy size={13} />复制 SQL
              </Button>
            </div>
            <pre className="code-block"><Highlight sql={diff.previewSql} /></pre>
          </div>
        )}
      </div>

      {tab === 'columns' && selectedColumn && (
        <section className="pg-field-inspector" aria-label="选中字段属性">
          <div className="pg-field-inspector-group">
            <span className="pg-muted">快捷默认值：</span>
            {DEFAULT_SHORTCUTS.map(sc => (
              <button
                key={sc.label}
                type="button"
                className="pg-chip"
                disabled={!editable || !!selectedColumn.identity}
                onClick={() => updateColumn(selectedColumn.uid, { defaultExpression: sc.value })}
              >
                <Sparkles size={11} aria-hidden />{sc.label}
              </button>
            ))}
          </div>
          <div className="pg-field-inspector-group">
            <label className="pg-inline-label">
              <span>自增 Identity：</span>
              <select
                aria-label="自增模式"
                disabled={!editable || !getTypeMeta(selectedColumn.baseType)?.isInteger}
                value={selectedColumn.identity}
                onChange={e => updateColumn(selectedColumn.uid, { identity: e.target.value as IdentityMode })}
              >
                <option value="">无</option>
                <option value="by_default">BY DEFAULT（默认自增）</option>
                <option value="always">ALWAYS（强制自增）</option>
              </select>
            </label>
            <label className="checkbox">
              <input
                type="checkbox"
                disabled={!editable}
                checked={selectedColumn.isArray}
                onChange={e => updateColumn(selectedColumn.uid, { isArray: e.target.checked })}
              />数组类型 []
            </label>
          </div>
        </section>
      )}

      <footer className="toolbar pg-design-footer">
        <span className="pg-muted" role="status">
          {busy ? '处理中…' : readOnly ? '只读连接' : diff.changeCount ? `${diff.changeCount} 项变更待保存` : '未修改'}
        </span>
        <span className="spacer" />
        <span className="pg-muted">
          字段 {draft.columns.filter(c => !c.deleted).length}
          {draft.columns.some(c => !c.deleted && c.primaryKeyOrder !== null)
            ? ` · 主键 (${draft.columns.filter(c => !c.deleted && c.primaryKeyOrder !== null).sort((a, b) => (a.primaryKeyOrder ?? 0) - (b.primaryKeyOrder ?? 0)).map(c => c.name || '?').join(', ')})`
            : ''}
        </span>
      </footer>

      {confirmSql !== undefined && (
        <Confirm
          title={mode === 'create' ? `创建表 ${draft.schema}.${draft.table}` : `保存表 ${draft.schema}.${draft.table} 结构变更`}
          text="将在单个事务内执行以下 DDL 变更："
          code={confirmSql}
          confirmLabel="确认保存"
          onCancel={() => setConfirmSql(undefined)}
          onConfirm={confirmApply}
        />
      )}
    </div>
  );
}
