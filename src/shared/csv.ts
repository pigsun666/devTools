export interface CsvRow { line: number; values: string[] }
export type CsvDelimiter = ',' | ';' | '\t';

/** Parses delimited text, preserving empty fields and physical source line numbers. */
export function parseCsv(text: string, delimiter: CsvDelimiter = ',', header = true) {
  if (![',', ';', '\t'].includes(delimiter)) throw new Error('请选择逗号、分号或制表符。');
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  if (!text) throw new Error('文件没有内容。');

  const rows: CsvRow[] = [];
  let fields: string[] = [];
  let field = '';
  let line = 1;
  let rowLine = 1;
  let state: 'plain' | 'quoted' | 'closed' = 'plain';
  const finishField = () => {
    fields.push(field);
    if (fields.length > 500) throw new Error(`第 ${rowLine} 行超过 500 列。`);
    field = '';
    state = 'plain';
  };
  const finishRow = () => {
    finishField();
    rows.push({ line: rowLine, values: fields });
    if (rows.length > 10000 + Number(header)) throw new Error('CSV 最多可导入 10,000 条记录。');
    fields = [];
  };

  for (let index = 0; index < text.length; index++) {
    const char = text[index];
    const next = text[index + 1];
    if (char === '"') {
      if (state === 'quoted') {
        if (next === '"') { field += '"'; index++; }
        else state = 'closed';
      } else if (state === 'plain' && field === '') state = 'quoted';
      else throw new Error(`第 ${line} 行的引号位置无效。`);
    } else if (char === '\r' || char === '\n') {
      const newline = char === '\r' && next === '\n' ? '\r\n' : char;
      if (state === 'quoted') field += newline;
      else { finishRow(); rowLine = line + 1; }
      if (newline.length === 2) index++;
      line++;
    } else if (state !== 'quoted' && char === delimiter) {
      finishField();
    } else if (state === 'closed') {
      throw new Error(`第 ${line} 行在关闭引号后包含多余字符。`);
    } else {
      field += char;
    }
  }
  if (state === 'quoted') throw new Error(`第 ${rowLine} 行的引号字段未闭合。`);
  if (fields.length || field.length || state === 'closed') finishRow();
  if (!rows.length) throw new Error('文件没有可导入的记录。');
  const width = rows[0].values.length;
  for (const row of rows) {
    if (row.values.length !== width) throw new Error(`第 ${row.line} 行有 ${row.values.length} 列，预期 ${width} 列。`);
  }
  const headers = header ? rows.shift()!.values : Array.from({ length: width }, (_, index) => `第 ${index + 1} 列`);
  return { headers, rows };
}

export function encodeCsvRow(row: readonly unknown[], numeric?: readonly boolean[]) {
  return row.map((value, index) => {
    if (value == null) return '';
    const display = typeof value === 'object' ? JSON.stringify(value) : String(value);
    // Protect spreadsheets from formulas while preserving exact PostgreSQL numbers.
    const number = numeric?.[index] && /^-?\d+(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(display);
    const safe = !number && typeof value === 'string' && /^(?:[\s\u0000]*[=+@-]|[\t\r\n])/.test(display)
      ? "'" + display : display;
    return '"' + safe.replaceAll('"', '""') + '"';
  }).join(',');
}

export function encodeCsv(headers: readonly string[], rows: readonly (readonly unknown[])[]) {
  return [headers, ...rows].map(row => encodeCsvRow(row)).join('\r\n') + '\r\n';
}
