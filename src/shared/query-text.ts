export function formatQueryCell(value: unknown): string {
  if (value === null) return 'NULL';
  const text = typeof value === 'object' ? JSON.stringify(value) : String(value ?? '');
  return text.replace(/[\r\n\t]/g, char => char === '\t' ? '\\t' : char === '\n' ? '\\n' : '\\r');
}

export function formatQueryText(headers: readonly string[], rows: readonly (readonly unknown[])[]): string {
  const lines = [headers.map(formatQueryCell).join('\t')];
  for (const row of rows) lines.push(row.map(formatQueryCell).join('\t'));
  return lines.join('\r\n');
}
