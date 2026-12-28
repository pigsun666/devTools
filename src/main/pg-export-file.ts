import { randomUUID } from 'node:crypto';
import { open, rename, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { TableCsvOptions } from '../shared/contracts';
import { encodeCsvRow } from '../shared/csv';

const numericOids = new Set([20, 21, 23, 700, 701, 1700]);
type WriteRows = (rows: (string | null)[][], typeIds: number[]) => Promise<void>;

export async function writeTableCsv(
  target: string, columns: string[], options: TableCsvOptions, signal: AbortSignal,
  read: (write: WriteRows) => Promise<void>, progress: (count: number) => void,
) {
  const eol = options.lineEnding === 'lf' ? '\n' : '\r\n';
  const temporary = join(dirname(target), `.devtools-export-${randomUUID()}.tmp`);
  signal.throwIfAborted();
  const file = await open(temporary, 'wx', 0o600);
  let published = false;
  let count = 0;
  let lastReport = 0;
  try {
    try {
      if (options.bom) await file.writeFile('\ufeff');
      if (options.header) await file.writeFile(encodeCsvRow(columns) + eol);
      await read(async (rows, typeIds) => {
        signal.throwIfAborted();
        const numeric = typeIds.map(type => numericOids.has(type));
        await file.writeFile(rows.map(row => encodeCsvRow(row, numeric) + eol).join(''));
        count += rows.length;
        const now = Date.now();
        if (now - lastReport >= 150) {
          progress(count);
          lastReport = now;
        }
      });
      signal.throwIfAborted();
      await file.sync();
    } finally {
      await file.close();
    }
    signal.throwIfAborted();
    await rename(temporary, target);
    published = true;
    return count;
  } finally {
    if (!published) await unlink(temporary).catch(() => undefined);
  }
}
