import { useEffect, useRef, useState } from 'react';
import { ArrowLeft, ArrowRight, Check, Download, FolderOpen, Square } from 'lucide-react';
import type { TableCsvOptions, TableExportDestination } from '../../shared/contracts';
import { bridge, Button, CheckBox, Field, Notice, runAction, toast, useRequest } from '../ui';
import { relation, type Criteria, type DbObject } from './types';

const steps = ['范围与格式', '文件与字段', '核对并导出'];
type Column = { name: string; type: string };
type ColumnMode = 'visible' | 'all' | 'custom';

export function TableExport({ sessionId, object, criteria, visibleColumns, onBusyChange }: {
  sessionId: string;
  object: DbObject;
  criteria: Criteria;
  visibleColumns?: string[];
  onBusyChange: (busy: boolean) => void;
}) {
  const metadata = useRequest();
  const destinationRequest = useRequest();
  const request = useRequest();
  const [step, setStep] = useState(0);
  const [scope, setScope] = useState(criteria.filters.length ? 'filtered' : 'all');
  const [mode, setMode] = useState<ColumnMode>(visibleColumns ? 'visible' : 'all');
  const [columns, setColumns] = useState<Column[]>([]);
  const [custom, setCustom] = useState<string[]>([]);
  const [destination, setDestination] = useState<TableExportDestination>();
  const [options, setOptions] = useState<TableCsvOptions>({ header: true, bom: true, lineEnding: 'crlf' });
  const [written, setWritten] = useState(0);
  const [rate, setRate] = useState(0);
  const [finished, setFinished] = useState<number>();
  const [cancelling, setCancelling] = useState(false);
  const startedAt = useRef(0);

  const chosen = mode === 'all' ? columns : columns.filter(column =>
    (mode === 'visible' ? visibleColumns : custom)?.includes(column.name));
  const scopeName = scope === 'all' ? '全部记录' : '当前筛选结果';
  const order = criteria.sort.map(sort => sort.column + (sort.direction === 'asc' ? ' ↑' : ' ↓')).join('、');
  const busy = destinationRequest.pending || request.pending;
  useEffect(() => { onBusyChange(busy || metadata.pending); }, [busy, metadata.pending, onBusyChange]);
  useEffect(() => () => onBusyChange(false), [onBusyChange]);

  function loadColumns() {
    void metadata.execute(id => runAction<{ columns: Column[] }>(sessionId, 'completionColumns',
      { relations: [{ schema: object.schema, name: object.name }] }, id), ({ columns }) => {
      setColumns(columns);
      setCustom(columns.filter(column => !visibleColumns || visibleColumns.includes(column.name)).map(column => column.name));
    });
  }
  useEffect(loadColumns, []);

  function chooseDestination() {
    void destinationRequest.execute(() => bridge().chooseTableExport(sessionId, object.name),
      next => { if (next) setDestination(next); });
  }

  function startExport() {
    if (!destination || !chosen.length) return;
    setWritten(0);
    setRate(0);
    setCancelling(false);
    startedAt.current = performance.now();
    void request.execute(async key => {
      const desktop = bridge();
      const unsubscribe = desktop.onTableExportProgress((id, rows) => {
        if (id !== key) return;
        setWritten(rows);
        const sec = Math.max(0.1, (performance.now() - startedAt.current) / 1000);
        setRate(Math.round(rows / sec));
      });
      try {
        return await desktop.exportTableCsv(sessionId, destination.id, {
          ...relation(object), sort: criteria.sort,
          ...(scope === 'filtered' ? { filters: criteria.filters, match: criteria.match } : {}),
          columns: chosen.map(column => column.name),
        }, options, key);
      } finally {
        unsubscribe();
      }
    }, (count) => {
      setFinished(count);
      toast.success(`已导出 ${count.toLocaleString()} 条记录`);
    });
  }

  function goTo(next: number) {
    request.setError('');
    if (finished !== undefined) setDestination(undefined);
    setFinished(undefined);
    setStep(next);
  }

  return (
    <section className="pg-export" aria-label="表数据导出向导">
      <header className="pg-export-heading">
        <h2>导出向导</h2>
        <code>{object.schema}.{object.name}</code>
      </header>

      <div className="pg-export-layout">
        <ol className="pg-export-steps vertical" aria-label="导出步骤">
          {steps.map((name, index) => (
            <li key={name} aria-current={step === index ? 'step' : undefined} className={index < step ? 'is-done' : undefined}>
              <span>{index < step ? <Check size={12} aria-hidden /> : index + 1}</span>
              <div>{name}</div>
            </li>
          ))}
        </ol>

        <div className="pg-export-main">
          <div className="pg-export-content" key={step}>
            {step === 0 && (
              <>
                <Field label="导出范围">
                  <select value={scope} onChange={event => setScope(event.target.value)}>
                    <option value="all">全部记录</option>
                    <option value="filtered" disabled={!criteria.filters.length}>
                      当前筛选结果{criteria.filters.length ? `（${criteria.filters.length} 条条件）` : ''}
                    </option>
                  </select>
                </Field>
                <p className="meta">{scope === 'all' ? '导出整张表。' : '导出所有匹配行，包含其他页。'}</p>
                {order && <p className="meta">保留当前排序 · {order}</p>}
                <dl className="pg-export-summary"><div><dt>文件格式</dt><dd>CSV (.csv)</dd></div></dl>
              </>
            )}

            {step === 1 && (
              <>
                <div className="pg-export-location">
                  <div>
                    <strong>保存位置</strong>
                    <div className="meta" title={destination?.path}>{destination?.path ?? '请选择文件夹和文件名'}</div>
                  </div>
                  <Button onClick={chooseDestination} disabled={busy}>
                    <FolderOpen size={15} aria-hidden />{destination ? '更改位置' : '选择位置'}
                  </Button>
                </div>
                {destinationRequest.error && <Notice kind="error">{destinationRequest.error}</Notice>}
                <Field label="导出字段">
                  <select value={mode} disabled={!columns.length} onChange={event => setMode(event.target.value as ColumnMode)}>
                    <option value="all">全部列</option>
                    {visibleColumns && <option value="visible">可见列</option>}
                    <option value="custom">自选列</option>
                  </select>
                </Field>
                {metadata.pending && <p role="status" className="meta">正在读取字段…</p>}
                {metadata.error && <><Notice kind="error">{metadata.error}</Notice><Button onClick={loadColumns}>重新读取字段</Button></>}
                {!metadata.pending && !metadata.error && !columns.length && <p className="meta">此对象没有可导出的字段。</p>}
                {!!columns.length && (
                  <>
                    <div className="pg-export-column-tools">
                      <span className="meta">{chosen.length} / {columns.length} 列</span>
                      {mode === 'custom' && (
                        <>
                          <Button size="sm" onClick={() => setCustom(columns.map(column => column.name))}>全选</Button>
                          <Button size="sm" onClick={() => setCustom([])}>取消全选</Button>
                        </>
                      )}
                    </div>
                    <div className="pg-export-columns" aria-label="字段列表">
                      {(mode === 'custom' ? columns : chosen).map(column => (
                        <div key={column.name}>
                          {mode === 'custom' ? (
                            <CheckBox checked={custom.includes(column.name)} onChange={event => {
                              const checked = event.target.checked;
                              setCustom(previous => checked ? [...previous, column.name] : previous.filter(name => name !== column.name));
                            }}>{column.name}</CheckBox>
                          ) : <span>{column.name}</span>}
                          <small title={column.type}>{column.type}</small>
                        </div>
                      ))}
                    </div>
                  </>
                )}
              </>
            )}

            {step === 2 && (
              <>
                <dl className="pg-export-summary">
                  <div><dt>保存位置</dt><dd title={destination?.path}>{destination?.path}</dd></div>
                  <div><dt>导出范围</dt><dd>{scopeName} · {chosen.length} 列{order && ` · 排序 ${order}`}</dd></div>
                </dl>
                <fieldset className="pg-export-options" disabled={busy || finished !== undefined}>
                  <legend>CSV 选项</legend>
                  <CheckBox checked={options.header} onChange={event => setOptions({ ...options, header: event.target.checked })}>包含列标题</CheckBox>
                  <CheckBox checked={options.bom} onChange={event => setOptions({ ...options, bom: event.target.checked })}>UTF-8 BOM（便于 Excel 识别中文）</CheckBox>
                  <Field label="换行符">
                    <select value={options.lineEnding} onChange={event => setOptions({ ...options, lineEnding: event.target.value === 'lf' ? 'lf' : 'crlf' })}>
                      <option value="crlf">CRLF</option><option value="lf">LF</option>
                    </select>
                  </Field>
                </fieldset>
                {request.pending && (
                  <div className="pg-export-progress" role="status">
                    <span>{cancelling ? '正在取消…' : `已写入 ${written.toLocaleString()} 行${rate ? ` · ${rate.toLocaleString()} 行/秒` : ''}`}</span>
                    <progress aria-label="导出进度" />
                  </div>
                )}
                {request.error && (request.error === '操作已取消。'
                  ? <p role="status" className="meta">导出已取消。</p> : <Notice kind="error">{request.error}</Notice>)}
                {finished !== undefined && <Notice kind="success">已导出 {finished.toLocaleString()} 条记录。</Notice>}
              </>
            )}
          </div>

          <footer className="pg-export-footer">
            {step > 0 && <Button disabled={busy} onClick={() => goTo(step - 1)}><ArrowLeft size={14} aria-hidden />上一步</Button>}
            {step < 2 ? (
              <Button kind="primary" disabled={busy || (step === 1 && (!destination || !chosen.length))} onClick={() => goTo(step + 1)}>
                下一步<ArrowRight size={14} aria-hidden />
              </Button>
            ) : request.pending ? (
              <Button disabled={cancelling} onClick={() => { setCancelling(true); void request.cancel(); }}>
                <Square size={13} aria-hidden />取消导出
              </Button>
            ) : (
              <Button kind="primary" disabled={finished !== undefined} onClick={startExport}>
                <Download size={15} aria-hidden />开始导出
              </Button>
            )}
          </footer>
        </div>
      </div>
    </section>
  );
}
