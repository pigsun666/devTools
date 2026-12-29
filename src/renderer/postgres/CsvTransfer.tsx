import { useEffect, useMemo, useState } from 'react';
import { Download, FileUp, Sparkles, Square, Trash2 } from 'lucide-react';
import { parseCsv, type CsvDelimiter } from '../../shared/csv';
import { bridge, Button, CheckBox, errorMessage, Field, Notice, runAction, Table, toast, useRequest } from '../ui';
import { relation, type Criteria, type DbObject } from './types';
import { TableExport } from './TableExport';

type Encoding = 'utf-8' | 'gb18030';
type ImportColumn = { name: string; type: string; generated: string; identity: string };
type ImportResult = { inserted: number; failed?: { line: number; message: string } };

export function CsvTransfer({ sessionId, object, criteria, visibleColumns, readOnly, onImported, initialMode, onBusyChange, onDraftChange }: {
  initialMode?: 'import' | 'export';
  sessionId: string;
  object: DbObject;
  criteria: Criteria;
  visibleColumns?: string[];
  readOnly: boolean;
  onImported: () => void;
  onBusyChange: (busy: boolean) => void;
  onDraftChange: (dirty: boolean) => void;
}) {
  const request = useRequest();
  const [exportBusy, setExportBusy] = useState(false);
  const busy = request.pending || exportBusy;
  useEffect(() => { onBusyChange(busy); }, [busy, onBusyChange]);
  useEffect(() => () => onBusyChange(false), [onBusyChange]);
  const [mode, setMode] = useState<'export' | 'import'>(initialMode ?? 'export');
  const [file, setFile] = useState<{ name: string; text: string }>();
  useEffect(() => { onDraftChange(!!file); }, [file, onDraftChange]);
  useEffect(() => () => onDraftChange(false), [onDraftChange]);
  const [columns, setColumns] = useState<ImportColumn[]>();
  const [encoding, setEncoding] = useState<Encoding>('utf-8');
  const [delimiter, setDelimiter] = useState<CsvDelimiter>(',');
  const [headers, setHeaders] = useState(true);
  const [emptyAsNull, setEmptyAsNull] = useState(false);
  const [choices, setChoices] = useState<Record<string, number>>({});
  const [message, setMessage] = useState('');
  const [importError, setImportError] = useState('');
  const mayImport = object.kind === 'table' && !readOnly;
  const activeMode = mayImport ? mode : 'export';

  const csv = useMemo(() => {
    if (!file) return undefined;
    try { return { content: parseCsv(file.text, delimiter, headers) }; }
    catch (error) { return { error: errorMessage(error) }; }
  }, [file, delimiter, headers]);
  const preview = csv?.content;
  const mapping = (columns ?? []).flatMap((column) => {
    const source = choices[column.name] ?? preview?.headers.findIndex(name => name === column.name) ?? -1;
    return source >= 0 && source < (preview?.headers.length ?? 0) ? [{ column: column.name, source }] : [];
  });

  function clearFeedback() {
    setMessage('');
    setImportError('');
    request.setError('');
  }

  function browse() {
    clearFeedback();
    void request.execute(async (id) => {
      const source = await bridge().readCsv(encoding);
      if (!source) return undefined;
      const details = await runAction<{ columns: ImportColumn[] }>(sessionId, 'details', { ...object }, id);
      const editable = details.columns.filter(column => !column.generated && column.identity !== 'a');
      return { source, editable };
    }, (result) => {
      if (!result) return;
      const { source, editable } = result;
      setFile(source);
      setColumns(editable);
      setChoices({});
      setDelimiter(/\.tsv$/i.test(source.name) ? '\t' : ',');
    });
  }

  function autoMatchColumns() {
    if (!preview || !columns) return;
    const next: Record<string, number> = {};
    for (const col of columns) {
      const idx = preview.headers.findIndex(h => h.trim().toLowerCase() === col.name.toLowerCase());
      next[col.name] = idx;
    }
    setChoices(next);
    toast.info('已按列名自动匹配');
  }

  function clearMappings() {
    if (!columns) return;
    const next: Record<string, number> = {};
    for (const col of columns) next[col.name] = -1;
    setChoices(next);
  }

  function importRows() {
    if (!mayImport || !preview || !mapping.length) return;
    clearFeedback();
    void request.execute((id) => runAction<ImportResult>(sessionId, 'importCsv', {
      ...relation(object), mapping,
      rows: preview.rows.map(({ line, values }) => ({
        line, values: emptyAsNull ? values.map(value => value === '' ? null : value) : values,
      })),
    }, id), (result) => {
      if (result.failed) {
        setImportError(`第 ${result.failed.line} 行写入失败。${result.failed.message} 本次导入已回滚。`);
        return;
      }
      setMessage(`已导入 ${result.inserted} 条记录。`);
      toast.success(`成功导入 ${result.inserted} 条记录`);
      setFile(undefined);
      setChoices({});
      onImported();
    });
  }

  return (
    <div className="pg-detail-scroll pg-transfer">
      <div className="pg-commandbar" aria-label="CSV 操作">
        <Button aria-pressed={activeMode === 'export'} disabled={busy} onClick={() => { clearFeedback(); setMode('export'); }}>
          <Download size={14} aria-hidden />导出 CSV
        </Button>
        {mayImport && (
          <Button aria-pressed={activeMode === 'import'} disabled={busy} onClick={() => { clearFeedback(); setMode('import'); }}>
            <FileUp size={14} aria-hidden />导入 CSV
          </Button>
        )}
        {request.pending && <Button onClick={() => void request.cancel()}><Square size={13} aria-hidden />取消数据库操作</Button>}
      </div>

      {(request.error || importError) && <Notice kind="error">{request.error || importError}</Notice>}
      {message && <Notice kind="success">{message}</Notice>}

      {activeMode === 'export' ? (
        <TableExport sessionId={sessionId} object={object} criteria={criteria} visibleColumns={visibleColumns} onBusyChange={setExportBusy} />
      ) : (
        <div className="pg-import-stack">
          <div className="pg-form-grid">
            <Field label="文件编码">
              <select value={encoding} disabled={request.pending} onChange={(event) => {
                setEncoding(event.target.value === 'gb18030' ? 'gb18030' : 'utf-8');
                setFile(undefined);
                setChoices({});
                clearFeedback();
              }}><option value="utf-8">UTF-8</option><option value="gb18030">GB18030</option></select>
            </Field>
            <Field label="分隔符">
              <select value={delimiter} disabled={request.pending} onChange={(event) => {
                setDelimiter(event.target.value as CsvDelimiter); setChoices({}); clearFeedback();
              }}><option value=",">逗号 (,)</option><option value=";">分号 (;)</option><option value="\t">制表符 (Tab)</option></select>
            </Field>
            <CheckBox checked={headers} disabled={request.pending} onChange={(event) => { setHeaders(event.target.checked); setChoices({}); clearFeedback(); }}>首行为列名</CheckBox>
            <CheckBox checked={emptyAsNull} disabled={request.pending} onChange={(event) => { setEmptyAsNull(event.target.checked); clearFeedback(); }}>空字段写为 NULL</CheckBox>
          </div>

          <div className="pg-commandbar">
            <Button onClick={browse} disabled={request.pending}><FileUp size={14} aria-hidden />选择文件</Button>
            {file && <span className="meta" title={file.name}>{file.name}</span>}
          </div>

          {csv?.error && <Notice kind="error">{csv.error}</Notice>}

          {preview && (
            <>
              <div className="pane-heading">
                <h2>预览前 {Math.min(10, preview.rows.length)} 条记录</h2>
                <span className="meta">共 {preview.rows.length} 条</span>
              </div>
              <Table headers={['文件行号', ...preview.headers]} rows={preview.rows.slice(0, 10).map(row => [row.line, ...row.values])} empty="文件仅包含列名。" />

              <div className="pane-heading">
                <h2>列映射（已匹配 {mapping.length} / {columns?.length ?? 0}）</h2>
                <div className="controls">
                  <Button size="sm" onClick={autoMatchColumns} disabled={busy}><Sparkles size={12} />自动匹配同名列</Button>
                  <Button size="sm" onClick={clearMappings} disabled={busy}><Trash2 size={12} />清空映射</Button>
                </div>
              </div>

              <div className="pg-mapping-table">
                {columns?.map(column => (
                  <div key={column.name} className="pg-mapping-row">
                    <div className="pg-mapping-target">
                      <strong>{column.name}</strong>
                      <small>{column.type}</small>
                    </div>
                    <span className="pg-muted">←</span>
                    <select
                      aria-label={`${column.name} · ${column.type}`}
                      disabled={request.pending}
                      value={choices[column.name] ?? preview.headers.findIndex(name => name === column.name)}
                      onChange={event => { setChoices(current => ({ ...current, [column.name]: Number(event.target.value) })); clearFeedback(); }}
                    >
                      <option value={-1}>跳过（使用默认值）</option>
                      {preview.headers.map((name, index) => <option key={index} value={index}>{index + 1} · {name || '（空列名）'}</option>)}
                    </select>
                  </div>
                ))}
              </div>

              <div className="pg-commandbar">
                <Button kind="primary" disabled={request.pending || !preview.rows.length || !mapping.length} onClick={importRows}>
                  <FileUp size={14} aria-hidden />{request.pending ? '正在导入…' : `导入 ${preview.rows.length} 条记录`}
                </Button>
              </div>
            </>
          )}
        </div>
      )}
    </div>
  );
}
