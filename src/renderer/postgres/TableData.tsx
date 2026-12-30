import { isPgPrototype } from '../tauri-bridge';
import { useEffect, useRef, useState } from 'react';
import {
  ArrowDown,
  ArrowDownUp,
  ArrowDownWideNarrow,
  ArrowUp,
  ChevronDown,
  ChevronFirst,
  ChevronLeft,
  ChevronRight,
  Clipboard,
  Columns3,
  Copy,
  FileText,
  Filter as FilterIcon,
  List,
  ListChecks,
  Pin,
  Plus,
  RefreshCw,
  Save,
  Search,
  Square,
  Table2,
  Trash2,
  X,
} from 'lucide-react';
import { parseCsv } from '../../shared/csv';
import { useContextMenu } from '../ContextMenu';
import { copyTableName } from './TableMenu';
import { Button, Confirm, copyText, IconButton, json, Notice, runAction, Skeleton, toast, useRequest } from '../ui';
import { emptyCriteria, filterOperators, relation, type Criteria, type DbObject, type Filter, type Rows } from './types';

const pageSize = 100;
type Data = Record<string, string | null>;
type Draft = { id: string; index?: number; values: Data; removed?: boolean };
type Edit = { draft: Draft; column: string; text: string };
type Cell = { id: string; column: string };

const quoteIdent = (name: string) => '"' + name.replaceAll('"', '""') + '"';
const sqlLiteral = (value: string | null | undefined) =>
  value === null || value === undefined ? 'NULL' : "'" + String(value).replaceAll("'", "''") + "'";

export function TableData({ sessionId, object, readOnly, openTransfer, onDirty, visible, onBusyChange }: {
  sessionId: string;
  object: DbObject;
  readOnly: boolean;
  openTransfer: (criteria: Criteria, visibleColumns: string[]) => void;
  onDirty: (dirty: boolean) => void;
  visible: boolean;
  onBusyChange: (busy: boolean) => void;
}) {
  const request = useRequest();
  const cellMenu = useContextMenu('单元格操作');
  const [result, setResult] = useState<Rows>();
  const [page, setPage] = useState(0);
  const [offsets, setOffsets] = useState([0]);
  const [criteria, setCriteria] = useState<Criteria>(emptyCriteria);
  const [form, setForm] = useState<Criteria>(emptyCriteria);
  const [panel, setPanel] = useState<'filter' | 'sort' | 'columns'>();
  const [columnFilter, setColumnFilter] = useState('');
  const [pendingCriteria, setPendingCriteria] = useState<Criteria>();
  const [recordView, setRecordView] = useState(false);
  const [hidden, setHidden] = useState<string[]>([]);
  const [drafts, setDrafts] = useState<Draft[]>([]);
  const [selected, setSelected] = useState<string[]>([]);
  const [active, setActive] = useState<Cell>();
  const [anchor, setAnchor] = useState<Cell>();
  const [edit, setEdit] = useState<Edit>();
  const [confirm, setConfirm] = useState<'save' | 'discard'>();
  const [review, setReview] = useState(false);
  const [columnWidths, setColumnWidths] = useState<Record<string, number>>({});
  const [pinFirstColumn, setPinFirstColumn] = useState(false);
  const [inspectorCell, setInspectorCell] = useState<{ column: string; value: string | null | undefined; rowId: string }>();
  const colResizeRef = useRef<{ column: string; x: number; width: number } | null>(null);
  const input = useRef<HTMLInputElement>(null);

  const columns = result?.headers ?? [];
  const writable = !readOnly && !!result?.primaryKey.length && object.kind === 'table';
  const visibleColumns = columns.filter((column) => !hidden.includes(column));
  const rows = [
    ...(result?.rows.map((_, index) => drafts.find((item) => item.index === index)
      ?? { id: String(index), index, values: {} }) ?? []),
    ...drafts.filter((row) => row.index === undefined),
  ];
  const changed = drafts.length > 0;
  const editing = changed || !!edit;
  const recordIndex = Math.max(0, rows.findIndex(row => row.id === active?.id));
  const record = rows[recordIndex];
  const matchingColumns = columns.filter(column => column.toLowerCase().includes(columnFilter.trim().toLowerCase()));
  const hiddenCount = columns.length - visibleColumns.length;
  const toolItems = [
    { id: 'filter', label: '筛选', icon: FilterIcon, count: criteria.filters.length },
    { id: 'sort', label: '排序', icon: ArrowDownWideNarrow, count: criteria.sort.length },
    { id: 'columns', label: '显示列', icon: Columns3, count: hiddenCount },
  ] as const;
  const availableSort = columns.find(column => !form.sort.some(rule => rule.column === column));

  const inRange = (row: Draft, column: string) => {
    if (!active || !anchor) return false;
    const rowIndex = rows.indexOf(row);
    const activeRow = rows.findIndex((item) => item.id === active.id);
    const anchorRow = rows.findIndex((item) => item.id === anchor.id);
    const columnIndexes = [visibleColumns.indexOf(active.column), visibleColumns.indexOf(anchor.column)];
    const columnIndex = visibleColumns.indexOf(column);
    return rowIndex >= Math.min(activeRow, anchorRow) && rowIndex <= Math.max(activeRow, anchorRow)
      && columnIndex >= Math.min(...columnIndexes) && columnIndex <= Math.max(...columnIndexes);
  };

  function load(nextPage = 0, offset = 0, query = criteria) {
    void request.execute((id) => runAction<Rows>(sessionId, 'rows', {
      ...relation(object), ...query, offset, limit: pageSize,
    }, id), (next) => {
      setPage(nextPage);
      setOffsets((previous) => [...previous.slice(0, nextPage), offset]);
      setResult(next);
      setCriteria(query);
      setSelected([]);
      setActive(undefined);
      setAnchor(undefined);
    });
  }

  const loadedSession = useRef(sessionId);
  useEffect(() => {
    if (!visible || request.pending) return;
    if (loadedSession.current !== sessionId) {
      loadedSession.current = sessionId;
      if (!editing) load(page, offsets[page]);
    } else if (!result && !request.error) load();
  }, [visible, sessionId, request.pending]);
  useEffect(() => { onBusyChange(request.pending); }, [request.pending]);
  useEffect(() => () => onBusyChange(false), []);
  useEffect(() => { onDirty(changed || !!edit); }, [changed, edit]);
  useEffect(() => { input.current?.focus(); }, [edit?.draft.id, edit?.column]);

  function original(row: Draft, column: string) {
    return row.index === undefined ? undefined : result?.rows[row.index]?.[columns.indexOf(column)];
  }

  function valueAt(row: Draft, column: string) {
    return Object.hasOwn(row.values, column) ? row.values[column] : original(row, column);
  }

  function startEditing(row: Draft, column: string) {
    if (request.pending || !editable(row, column)) return;
    setEdit({ draft: row, column, text: valueAt(row, column) ?? '' });
  }

  function editable(row: Draft, column: string) {
    const meta = result?.columns.find((item) => item.name === column);
    return writable && !row.removed && !meta?.generated &&
      (row.index === undefined ? meta?.identity !== 'a' : !result?.primaryKey.includes(column) && !result?.generated.includes(column));
  }

  function setCell(row: Draft, column: string, value: string | null | undefined) {
    setDrafts((current) => {
      const previous = current.find((item) => item.id === row.id) ?? row;
      const values = { ...previous.values };
      if (value === original(row, column)) delete values[column];
      else if (value !== undefined) values[column] = value;
      const remaining = current.filter((item) => item.id !== row.id);
      if (!Object.keys(values).length && row.index !== undefined) return remaining;
      const next = { ...previous, values };
      return current.some((item) => item.id === row.id)
        ? current.map((item) => item.id === row.id ? next : item)
        : [...remaining, next];
    });
    setEdit(undefined);
  }

  function insert() {
    const row = { id: crypto.randomUUID(), values: {} };
    setDrafts((previous) => [...previous, row]);
    const column = visibleColumns.find((item) => editable(row, item));
    if (column) {
      setActive({ id: row.id, column });
      startEditing(row, column);
    }
  }

  function remove() {
    const selectedRows = rows.filter((row) => selected.includes(row.id));
    setEdit(undefined);
    setDrafts((current) => [
      ...current.filter((row) => !selected.includes(row.id)),
      ...selectedRows.filter((row) => row.index !== undefined).map((row) => ({ ...row, removed: true })),
    ]);
    setSelected([]);
  }

  function selectRecord(index: number) {
    if (!rows[index] || !columns.length) return;
    const cell = { id: rows[index].id, column: active?.column ?? columns[0] };
    setActive(cell);
    setAnchor(cell);
  }

  function formatCellPreview(val: string | null | undefined): { formatted: string; isJson: boolean } {
    if (val === null) return { formatted: 'NULL', isJson: false };
    if (val === undefined) return { formatted: 'DEFAULT', isJson: false };
    const trimmed = val.trim();
    if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
      try {
        return { formatted: json(JSON.parse(trimmed)), isJson: true };
      } catch {
        /* fallback */
      }
    }
    return { formatted: val, isJson: false };
  }

  function openCellContextMenu(event: React.MouseEvent<HTMLElement>, row: Draft, column: string) {
    const val = valueAt(row, column);
    setActive({ id: row.id, column });
    setAnchor({ id: row.id, column });
    const canWriteCell = editable(row, column);
    cellMenu.show(event, [
      {
        label: '查看完整内容 / JSON',
        action: () => setInspectorCell({ column, value: val, rowId: row.id }),
      },
      {
        label: '复制单元格值',
        action: () => copyText(val ?? '', '已复制单元格值'),
      },
      ...(object.kind === 'table' ? [{ label: '复制表名', action: () => copyTableName(object) }] : []),
      {
        label: '复制整行为 INSERT 语句',
        action: () => {
          const colsSql = visibleColumns.map(quoteIdent).join(', ');
          const valsSql = visibleColumns.map(col => sqlLiteral(valueAt(row, col))).join(', ');
          const sql = `INSERT INTO ${quoteIdent(object.schema)}.${quoteIdent(object.name)} (${colsSql}) VALUES (${valsSql});`;
          copyText(sql, '已复制 INSERT 语句');
        },
      },
      {
        label: val === null ? `筛选 ${column} IS NULL` : `按此值筛选 (${column})`,
        separator: true,
        disabled: editing,
        action: () => {
          const rule: Filter = val === null
            ? { column, op: 'isNull', join: 'and' }
            : { column, op: 'eq', value: val ?? '', join: 'and' };
          const nextCriteria: Criteria = { ...criteria, filters: [...criteria.filters, rule] };
          setForm(nextCriteria);
          applyCriteria(nextCriteria);
        },
      },
      {
        label: '设为 NULL',
        separator: true,
        disabled: !canWriteCell || request.pending || val === null,
        action: () => setCell(row, column, null),
      },
    ]);
  }

  function renderValue(row: Draft, column: string) {
    const value = valueAt(row, column);
    if (edit?.draft.id === row.id && edit.column === column) {
      return (
        <form
          className="pg-cell-editor"
          onBlur={event => {
            if (event.currentTarget.contains(event.relatedTarget)) return;
            if (edit.text === (value ?? '')) setEdit(undefined);
            else setCell(row, column, edit.text);
          }}
          onSubmit={event => { event.preventDefault(); setCell(row, column, edit.text); }}
        >
          <input
            ref={input}
            type={result?.columns.find(item => item.name === column)?.type === 'date' &&
              (!edit.text || /^\d{4}-\d{2}-\d{2}$/.test(edit.text)) ? 'date' : 'text'}
            value={edit.text}
            aria-label={`编辑 ${column}`}
            onChange={event => setEdit({ ...edit, text: event.target.value })}
            onKeyDown={event => { if (event.key === 'Escape') setEdit(undefined); }}
          />
          <Button type="submit" onMouseDown={event => event.preventDefault()} title="暂存值">暂存</Button>
          <Button onMouseDown={event => event.preventDefault()} onClick={() => setCell(row, column, null)}>NULL</Button>
          {row.index === undefined && <Button onMouseDown={event => event.preventDefault()} onClick={() => setCell(row, column, undefined)}>默认</Button>}
        </form>
      );
    }
    return (
      <button
        type="button"
        className="pg-cell"
        title={value ?? (value === null ? 'NULL' : 'DEFAULT')}
        onContextMenu={event => openCellContextMenu(event, row, column)}
        onClick={event => {
          const next = { id: row.id, column };
          if (!event.shiftKey || !anchor || recordView) setAnchor(next);
          setActive(next);
        }}
        onDoubleClick={() => startEditing(row, column)}
        onKeyDown={event => {
          if (event.key === 'Enter' && editable(row, column)) { event.preventDefault(); startEditing(row, column); }
        }}
      >
        {value === null ? <em>NULL</em> : value === undefined ? <em>DEFAULT</em> : value === '' ? <em>空字符串</em> : value}
      </button>
    );
  }

  function snapshot(row: Draft, names: string[]) {
    return Object.fromEntries(names.map((column) => [column, original(row, column)]));
  }

  function save(next?: Criteria) {
    if (!result || !writable) return;
    const operations = drafts.map((row) => {
      if (row.index === undefined) return { kind: 'insert', values: row.values };
      const keys = snapshot(row, result.primaryKey);
      if (row.removed) return { kind: 'delete', keys, original: snapshot(row, columns) };
      return { kind: 'update', keys, changes: row.values, original: snapshot(row, Object.keys(row.values)) };
    });
    setConfirm(undefined);
    setPendingCriteria(undefined);
    const query = next ?? criteria;
    const offset = next ? 0 : offsets[page];
    void request.execute(async (id) => {
      const { rowCount } = await runAction<{ rowCount: number }>(sessionId, 'mutate', {
        ...relation(object), operations,
      }, id);
      setDrafts([]);
      setReview(false);
      toast.success(`已提交 ${rowCount} 行变更`);
      return runAction<Rows>(sessionId, 'rows', { ...relation(object), ...query, offset, limit: pageSize }, id);
    }, (response) => {
      if (next) { setPage(0); setOffsets([0]); setCriteria(query); }
      setResult(response);
      setSelected([]);
      setAnchor(undefined);
      setActive(undefined);
    });
  }

  function addFilter() {
    if (!columns.length) return;
    setForm((previous) => ({
      ...previous, filters: [...previous.filters, { column: columns[0], op: 'eq', value: '', join: 'and' }],
    }));
  }

  function changeFilter(index: number, update: Partial<Filter>) {
    setForm((previous) => ({
      ...previous, filters: previous.filters.map((item, i) => i === index ? { ...item, ...update } : item),
    }));
  }

  function applyCriteria(next: Criteria) {
    if (!result || request.pending) return;
    const editedValue = edit && valueAt(edit.draft, edit.column);
    const hasEditedValue = !!edit && edit.text !== (editedValue ?? '');
    if (edit && hasEditedValue) setCell(edit.draft, edit.column, edit.text);
    else if (edit) setEdit(undefined);
    if (changed || hasEditedValue) setPendingCriteria(next);
    else load(0, 0, next);
  }

  function discardDrafts() {
    setEdit(undefined); setDrafts([]); setSelected([]); setReview(false);
  }

  function setColumnVisibility(next: string[]) {
    if (edit && next.includes(edit.column)) {
      if (edit.text === (valueAt(edit.draft, edit.column) ?? '')) setEdit(undefined);
      else setCell(edit.draft, edit.column, edit.text);
    }
    setHidden(next);
    if (active && next.includes(active.column)) setActive(undefined);
    if (anchor && (next.includes(anchor.column) || (active && next.includes(active.column)))) setAnchor(undefined);
  }

  function moveSort(index: number, step: number) {
    setForm(previous => {
      const sort = [...previous.sort];
      const [entry] = sort.splice(index, 1);
      sort.splice(index + step, 0, entry);
      return { ...previous, sort };
    });
  }

  function changeSort(column: string, append: boolean) {
    const direction = criteria.sort.find((item) => item.column === column)?.direction;
    const sort = append ? criteria.sort.filter((item) => item.column !== column) : [];
    if (direction !== 'desc' && sort.length < 20) sort.push({ column, direction: direction === 'asc' ? 'desc' : 'asc' });
    const next = { ...criteria, sort };
    setForm(current => ({ ...current, sort }));
    load(0, 0, next);
  }

  function copy() {
    if (!active) return;
    const picked = rows.filter((row) => visibleColumns.some((column) => inRange(row, column)));
    const text = picked.map((row) => visibleColumns.filter((column) => inRange(row, column))
      .map((column) => {
        const value = valueAt(row, column) ?? '';
        return /[\r\n\t"]/.test(value) ? '"' + value.replaceAll('"', '""') + '"' : value;
      }).join('\t')).join('\n');
    copyText(text, '已复制所选单元格');
  }

  function paste(text: string) {
    if (!active || !writable || request.pending || !text) return;
    const top = rows.findIndex((row) => row.id === active.id);
    const left = visibleColumns.indexOf(active.column);
    let matrix: string[][];
    try {
      matrix = parseCsv(text, '\t', false).rows.map((row) => row.values);
    } catch {
      toast.error('无法识别粘贴的数据，请复制一段规整的表格');
      return;
    }
    if (top < 0 || left < 0 || matrix.length > 500 || matrix.some((row) => row.length > visibleColumns.length - left)) {
      toast.error('粘贴内容超出当前可见列或 500 行限制');
      return;
    }
    const next = new Map(drafts.map((row) => [row.id, row]));
    let count = 0;
    for (const [index, values] of matrix.entries()) {
      const row = rows[top + index] ?? { id: crypto.randomUUID(), values: {} };
      const additions: Data = {};
      for (const [offset, value] of values.entries()) {
        const column = visibleColumns[left + offset];
        if (editable(row, column)) {
          additions[column] = value;
          count++;
        }
      }
      if (Object.keys(additions).length) next.set(row.id, { ...row, values: { ...row.values, ...additions } });
    }
    setDrafts([...next.values()]);
    if (count) toast.success(`已暂存 ${count} 个单元格`);
    else toast.info('所选列不可编辑');
  }

  const activeRowObj = active ? rows.find(r => r.id === active.id) : undefined;
  const activeValue = active && activeRowObj ? valueAt(activeRowObj, active.column) : undefined;

  return (
    <div className="pg-table-data pane">
      <div className="pg-commandbar toolbar" role="group" aria-label="表数据工具栏">
        <div className="command-group">
          {object.kind === 'table' && <IconButton icon={Copy} label="复制表名" onClick={() => copyTableName(object)} />}
          {toolItems.map(({ id, label, icon: Icon, count }) => (
            <Button
              key={id}
              className={`pg-filter-toggle${count ? ' has-rules' : ''}`}
              onClick={() => setPanel(panel === id ? undefined : id)}
              aria-label={label}
              title={label}
              aria-expanded={panel === id}
            >
              <Icon size={14} />
              {!!count && <span className="pg-active-rule">{id === 'columns' ? '隐藏' : label} {count}</span>}
              <ChevronDown size={11} className="pg-filter-chevron" />
            </Button>
          ))}
        </div>
        <div className="command-group">
          <IconButton icon={Copy} label="复制" disabled={recordView || !active} onClick={copy} />
          <IconButton icon={Clipboard} label="粘贴" disabled={recordView || !active || !writable || request.pending} onClick={() => void navigator.clipboard.readText()
            .then(paste).catch(() => toast.info('请使用系统粘贴快捷键'))} />
          <IconButton
            icon={Pin}
            label={pinFirstColumn ? '取消冻结首列' : '冻结首列'}
            aria-pressed={pinFirstColumn}
            disabled={recordView || !visibleColumns.length}
            onClick={() => setPinFirstColumn(v => !v)}
          />
          {active && !recordView && (
            <IconButton
              icon={FileText}
              label="查看单元格详情"
              aria-pressed={!!inspectorCell}
              onClick={() => setInspectorCell(curr => curr ? undefined : { column: active.column, value: activeValue, rowId: active.id })}
            />
          )}
        </div>
        <div className="command-group">
          <IconButton icon={ArrowDownUp} label="导入／导出" disabled={isPgPrototype || !result || editing || request.pending} onClick={() => openTransfer(criteria, visibleColumns)} />
        </div>
      </div>

      {(panel === 'filter' || panel === 'sort') && (
        <form
          className="pg-filter-panel"
          aria-label={panel === 'filter' ? '筛选条件' : '排序规则'}
          onSubmit={event => {
            event.preventDefault();
            applyCriteria(panel === 'filter' ? { ...criteria, filters: form.filters, match: form.match } : { ...criteria, sort: form.sort });
          }}
        >
          {panel === 'filter' ? (
            <>
              <div className="pg-filter-header">
                <strong>筛选条件</strong>
                <Button disabled={!columns.length || form.filters.length >= 20} onClick={addFilter}><Plus size={13} />添加条件</Button>
                {form.filters.length > 2 && <span className="pg-muted">AND 优先于 OR</span>}
              </div>
              {form.filters.map((filter, index) => (
                <div key={index} className="pg-condition">
                  {index ? (
                    <select aria-label={`条件连接 ${index + 1}`} value={filter.join ?? (form.match === 'all' ? 'and' : 'or')}
                      onChange={event => changeFilter(index, { join: event.target.value as Filter['join'] })}>
                      <option value="and">AND</option><option value="or">OR</option>
                    </select>
                  ) : <span className="pg-rule-prefix">WHERE</span>}
                  <select aria-label={`筛选列 ${index + 1}`} value={filter.column} onChange={event => changeFilter(index, { column: event.target.value })}>
                    {columns.map(column => <option key={column}>{column}</option>)}
                  </select>
                  <select aria-label={`比较方式 ${index + 1}`} value={filter.op} onChange={event => changeFilter(index, { op: event.target.value as Filter['op'] })}>
                    {Object.entries(filterOperators).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
                  </select>
                  {filter.op !== 'isNull' && filter.op !== 'notNull' && (
                    <input className="input" aria-label={`筛选值 ${index + 1}`}
                      value={filter.value ?? ''} maxLength={8192} onChange={event => changeFilter(index, { value: event.target.value })} />
                  )}
                  <IconButton className="pg-rule-remove" icon={X} label={`移除条件 ${index + 1}`} onClick={() => setForm({ ...form, filters: form.filters.filter((_, i) => i !== index) })} />
                </div>
              ))}
            </>
          ) : (
            <>
              <div className="pg-filter-header">
                <strong>排序优先级</strong>
                <Button disabled={!availableSort || form.sort.length >= 20} onClick={() => {
                  if (availableSort) setForm({ ...form, sort: [...form.sort, { column: availableSort, direction: 'asc' }] });
                }}><Plus size={13} />添加排序</Button>
              </div>
              {form.sort.map((rule, index) => (
                <div className="pg-condition pg-sort-rule" key={rule.column}>
                  <span className="pg-rule-prefix">{index + 1}</span>
                  <select aria-label={`排序列 ${index + 1}`} value={rule.column} onChange={event => setForm({
                    ...form, sort: form.sort.map((item, i) => i === index ? { ...item, column: event.target.value } : item),
                  })}>
                    {columns.filter(column => column === rule.column || !form.sort.some(item => item.column === column))
                      .map(column => <option key={column}>{column}</option>)}
                  </select>
                  <select aria-label={`排序方向 ${index + 1}`} value={rule.direction} onChange={event => setForm({
                    ...form, sort: form.sort.map((item, i) => i === index ? { ...item, direction: event.target.value as 'asc' | 'desc' } : item),
                  })}><option value="asc">升序</option><option value="desc">降序</option></select>
                  <div className="controls pg-sort-actions">
                    <IconButton icon={ArrowUp} label={`上移排序 ${index + 1}`} disabled={index === 0} onClick={() => moveSort(index, -1)} />
                    <IconButton icon={ArrowDown} label={`下移排序 ${index + 1}`} disabled={index === form.sort.length - 1} onClick={() => moveSort(index, 1)} />
                    <IconButton icon={X} label={`移除排序 ${index + 1}`} onClick={() => setForm({ ...form, sort: form.sort.filter((_, i) => i !== index) })} />
                  </div>
                </div>
              ))}
            </>
          )}
          <div className="pg-filter-actions">
            {editing && <span className="pg-muted" role="status">有数据草稿，应用时可先提交或丢弃。</span>}
            <Button disabled={request.pending || !result || !(panel === 'filter' ? criteria.filters.length + form.filters.length : criteria.sort.length + form.sort.length)}
              onClick={() => {
                if (panel === 'filter') {
                  setForm({ ...form, filters: [], match: 'all' });
                  applyCriteria({ ...criteria, filters: [], match: 'all' });
                } else {
                  setForm({ ...form, sort: [] });
                  applyCriteria({ ...criteria, sort: [] });
                }
              }}>清空</Button>
            <Button type="submit" kind="primary" disabled={request.pending || !result}>应用</Button>
          </div>
        </form>
      )}

      {panel === 'columns' && (
        <section className="pg-filter-panel pg-column-panel" aria-label="显示列设置">
          <div className="pg-filter-header">
            <strong>显示列</strong><span className="pg-muted">{visibleColumns.length} / {columns.length}</span>
            <label className="pg-search"><Search size={14} /><input className="input" type="search" aria-label="搜索列" placeholder="搜索列"
              value={columnFilter} onChange={event => setColumnFilter(event.target.value)} /></label>
            <Button disabled={!hiddenCount} onClick={() => setColumnVisibility([])}>显示全部</Button>
          </div>
          <div className="pg-column-options">
            {!matchingColumns.length && <p className="placeholder">没有匹配的列。</p>}
            {matchingColumns.map(column => {
              const shown = visibleColumns.includes(column);
              return (
                <div key={column} className="pg-column-option">
                  <label className="checkbox"><input className="input" type="checkbox" checked={shown}
                    disabled={shown && visibleColumns.length === 1} onChange={event =>
                      setColumnVisibility(event.target.checked ? hidden.filter(item => item !== column) : [...hidden, column])} />{column}</label>
                  <IconButton icon={Columns3} label={`仅显示 ${column}`} onClick={() => setColumnVisibility(columns.filter(item => item !== column))} />
                </div>
              );
            })}
          </div>
        </section>
      )}

      {request.error && <Notice kind="error">{request.error}</Notice>}
      {!result && !request.error && (request.pending ? <Skeleton rows={8} /> : <p className="placeholder">刷新以读取表数据。</p>)}

      {result && recordView && (
        <section className="pg-record-form scroll" aria-label="单条记录">
          {record ? (
            <>
              <div className="pg-record-heading">
                <strong>{record.index === undefined ? '新增记录' : `第 ${offsets[page] + record.index + 1} 行`}</strong>
                {writable && (
                  <label className="checkbox">
                    <input type="checkbox" checked={selected.includes(record.id)}
                      disabled={record.removed || request.pending} onChange={event => setSelected(current =>
                        event.target.checked ? [...current, record.id] : current.filter(id => id !== record.id))} />选中此行
                  </label>
                )}
                <IconButton icon={ChevronLeft} label="上一行" disabled={recordIndex === 0 || !!edit} onClick={() => selectRecord(recordIndex - 1)} />
                <IconButton icon={ChevronRight} label="下一行" disabled={recordIndex >= rows.length - 1 || !!edit} onClick={() => selectRecord(recordIndex + 1)} />
              </div>
              <dl className={record.removed ? 'pg-record-removed' : undefined}>
                {visibleColumns.map(column => (
                  <div key={column}>
                    <dt>{column}<small>{result.columns.find(item => item.name === column)?.type}</small></dt>
                    <dd className={Object.hasOwn(record.values, column) ? 'pg-cell-changed' : undefined}>{renderValue(record, column)}</dd>
                  </div>
                ))}
              </dl>
            </>
          ) : <p className="placeholder">没有符合条件的数据。</p>}
        </section>
      )}

      {result && !recordView && (
        <div
          className="scroll pg-grid-scroll"
          onPaste={(event) => {
            if (event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement || !writable || !active) return;
            event.preventDefault(); paste(event.clipboardData.getData('text/plain'));
          }}
          onKeyDown={(event) => {
            if ((event.metaKey || event.ctrlKey) && event.key === 'c' && !(event.target instanceof HTMLInputElement)) {
              event.preventDefault(); copy();
            }
          }}
        >
          <table className="data-table pg-data-grid">
            <thead>
              <tr>
                <th className="pg-row-number pg-sticky-row">#</th>
                {visibleColumns.map((column, colIdx) => {
                  const sort = criteria.sort.find((item) => item.column === column);
                  const w = columnWidths[column];
                  const pinned = pinFirstColumn && colIdx === 0;
                  return (
                    <th
                      key={column}
                      scope="col"
                      className={pinned ? 'pg-sticky-col' : undefined}
                      style={w ? { width: `${w}px`, minWidth: `${w}px`, maxWidth: `${w}px` } : undefined}
                      aria-sort={sort?.direction === 'asc' ? 'ascending' : sort?.direction === 'desc' ? 'descending' : undefined}
                    >
                      <button
                        type="button"
                        disabled={editing || request.pending}
                        title="点击排序，Shift + 点击追加排序"
                        onClick={(event) => changeSort(column, event.shiftKey)}
                      >
                        {column}
                        {sort?.direction === 'asc' ? <ArrowUp size={12} /> : sort?.direction === 'desc' ? <ArrowDown size={12} /> : null}
                      </button>
                      <span
                        className="pg-col-resizer"
                        role="presentation"
                        title="拖拽调整列宽（双击恢复默认）"
                        onDoubleClick={() => setColumnWidths(prev => {
                          const next = { ...prev };
                          delete next[column];
                          return next;
                        })}
                        onPointerDown={event => {
                          event.stopPropagation();
                          const th = event.currentTarget.parentElement;
                          colResizeRef.current = { column, x: event.clientX, width: th?.offsetWidth ?? 140 };
                          event.currentTarget.setPointerCapture(event.pointerId);
                        }}
                        onPointerMove={event => {
                          if (!colResizeRef.current || colResizeRef.current.column !== column) return;
                          const nextWidth = Math.min(640, Math.max(72, colResizeRef.current.width + event.clientX - colResizeRef.current.x));
                          setColumnWidths(prev => ({ ...prev, [column]: nextWidth }));
                        }}
                        onPointerUp={() => { colResizeRef.current = null; }}
                        onLostPointerCapture={() => { colResizeRef.current = null; }}
                      />
                    </th>
                  );
                })}
              </tr>
            </thead>
            <tbody>
              {rows.map((row, index) => (
                <tr key={row.id} className={row.removed ? 'pg-deleted' : undefined}>
                  <td className="pg-row-number pg-sticky-row">
                    {writable && (
                      <input type="checkbox" aria-label={`选择第 ${index + 1} 行`} checked={selected.includes(row.id)}
                        disabled={row.removed || request.pending} onChange={(event) => setSelected((current) => event.target.checked ? [...current, row.id] : current.filter((id) => id !== row.id))} />
                    )}
                    {row.index === undefined ? '+' : offsets[page] + row.index + 1}
                  </td>
                  {visibleColumns.map((column, colIdx) => {
                    const w = columnWidths[column];
                    const pinned = pinFirstColumn && colIdx === 0;
                    return (
                      <td
                        key={column}
                        style={w ? { width: `${w}px`, minWidth: `${w}px`, maxWidth: `${w}px` } : undefined}
                        className={`${pinned ? 'pg-sticky-col ' : ''}${inRange(row, column) ? 'pg-cell-selected ' : ''}${Object.hasOwn(row.values, column) ? 'pg-cell-changed' : ''}`}
                      >
                        {renderValue(row, column)}
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
          {!rows.length && <p className="placeholder">没有符合条件的数据。</p>}
        </div>
      )}

      {inspectorCell && !recordView && (() => {
        const { formatted, isJson } = formatCellPreview(inspectorCell.value);
        return (
          <section className="pg-value-drawer" aria-label="单元格详情">
            <div className="pg-value-drawer-head">
              <strong>{inspectorCell.column}</strong>
              {isJson && <span className="data-type">JSON</span>}
              <span className="spacer" />
              <IconButton icon={Copy} label="复制内容" onClick={() => copyText(formatted, '已复制完整内容')} />
              <IconButton icon={X} label="关闭单元格详情" onClick={() => setInspectorCell(undefined)} />
            </div>
            <pre className="code-block compact">{formatted}</pre>
          </section>
        );
      })()}

      {review && changed && (
        <div className="pg-change-review">
          {drafts.map((row) => (
            <div key={row.id} className="pg-library-row">
              <strong>{row.removed ? '删除' : row.index === undefined ? '新增' : '修改'}
                {row.index !== undefined && ` · 第 ${offsets[page] + row.index + 1} 行`}</strong>
              {!row.removed && (
                <div>
                  {Object.entries(row.values).map(([column, value]) => (
                    <p key={column}><b>{column}</b> {row.index !== undefined &&
                      <del>{JSON.stringify(original(row, column))}</del>} <code>{JSON.stringify(value)}</code></p>
                  ))}
                </div>
              )}
            </div>
          ))}
        </div>
      )}

      <footer className="pg-grid-footer toolbar pg-record-footer">
        {changed && (
          <div className="pg-record-feedback">
            <span className="pg-muted">{drafts.length} 行待提交</span>
            <IconButton icon={ListChecks} label="查看改动" onClick={() => setReview(!review)} aria-expanded={review} />
            <IconButton icon={X} label="丢弃草稿" disabled={request.pending} onClick={() => setConfirm('discard')} />
            <IconButton className="command-primary" icon={Save} label="提交更改" disabled={!writable || request.pending || !!edit} onClick={() => setConfirm('save')} />
          </div>
        )}
        <div className="pg-record-actions" role="group" aria-label="数据行操作">
          <IconButton icon={Plus} label="新增行" disabled={!writable || request.pending} onClick={insert} />
          <IconButton icon={Trash2} label="删除选中行" disabled={!writable || !selected.length || request.pending} onClick={remove} />
          {request.pending
            ? <IconButton icon={Square} label="取消操作" onClick={() => void request.cancel()} />
            : <IconButton icon={RefreshCw} label="刷新表数据" disabled={editing} onClick={() => load(page, offsets[page])} />}
        </div>
        <div className="pg-record-pagination" role="group" aria-label="数据分页">
          <span className="pg-muted">{result ? `第 ${page + 1} 页 · ${result.rows.length} 行` : ''}{result && !writable ? ' · 只读' : ''}</span>
          <IconButton icon={ChevronFirst} label="第一页" disabled={!result || page === 0 || editing || request.pending} onClick={() => load(0, 0)} />
          <IconButton icon={ChevronLeft} label="上一页" disabled={!result || page === 0 || editing || request.pending} onClick={() => load(page - 1, offsets[page - 1])} />
          <IconButton icon={ChevronRight} label="下一页" disabled={!result?.hasMore || editing || request.pending}
            onClick={() => load(page + 1, offsets[page] + (result?.rows.length ?? 0))} />
        </div>
        <div className="pg-record-layout" role="group" aria-label="数据视图">
          <IconButton icon={Table2} label="网格视图" aria-pressed={!recordView} disabled={!!edit} onClick={() => setRecordView(false)} />
          <IconButton icon={List} label="记录表单" aria-pressed={recordView} disabled={!result || !!edit} onClick={() => setRecordView(true)} />
        </div>
      </footer>

      {cellMenu.element}

      {pendingCriteria && (
        <Confirm
          title="应用前处理数据草稿"
          text="筛选或排序会重新加载表数据。你可以提交草稿，或丢弃草稿后继续。"
          confirmLabel="丢弃并应用"
          onCancel={() => setPendingCriteria(undefined)}
          alternative={writable ? { label: '提交并应用', action: () => save(pendingCriteria) } : undefined}
          onConfirm={() => { const next = pendingCriteria; discardDrafts(); setPendingCriteria(undefined); load(0, 0, next); }}
        />
      )}

      {confirm && (
        <Confirm
          title={confirm === 'save' ? '提交表数据变更' : '丢弃表数据草稿'}
          text={confirm === 'save' ? `在 ${object.schema}.${object.name} 提交 ${drafts.length} 行变更，其中 ${drafts.filter((row) => row.removed).length} 行删除。`
            : `丢弃 ${drafts.length} 行未提交的变更？`}
          confirmLabel={confirm === 'save' ? '确认提交' : '丢弃'}
          onCancel={() => setConfirm(undefined)}
          onConfirm={confirm === 'save' ? () => save() : () => { setConfirm(undefined); discardDrafts(); }}
        />
      )}
    </div>
  );
}
