import { randomUUID } from 'node:crypto';
import { open, rename, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { TableCsvOptions } from '../shared/contracts';
import { encodeCsvRow } from '../shared/csv';

const numericOids = new Set([20, 21, 23, 700, 701, 1700]);
type WriteRows = (rows: (string | null)[][], typeIds: number[]) => Promise<void>;

async function openCsv(target: string, signal: AbortSignal, eol: string) {
  const temporary = join(dirname(target), `.devtools-export-${randomUUID()}.tmp`);
  signal.throwIfAborted();
  const file = await open(temporary, 'wx', 0o600);
  const writeRows: WriteRows = async (rows, typeIds) => {
    signal.throwIfAborted();
    const numeric = typeIds.map(type => numericOids.has(type));
    await file.writeFile(rows.map(row => encodeCsvRow(row, numeric) + eol).join(''));
  };
  return { temporary, file, writeRows };
}

export async function writeTableCsv(
  target: string, columns: string[], options: TableCsvOptions, signal: AbortSignal,
  read: (write: WriteRows) => Promise<void>, progress: (count: number) => void,
) {
  const eol = options.lineEnding === 'lf' ? '\n' : '\r\n';
  const { temporary, file, writeRows } = await openCsv(target, signal, eol);
  let published = false;
  let count = 0;
  let lastReport = 0;
  try {
    try {
      if (options.bom) await file.writeFile('\ufeff');
      if (options.header) await file.writeFile(encodeCsvRow(columns) + eol);
      await read(async (rows, typeIds) => {
        await writeRows(rows, typeIds);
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

export type ScriptCsvWriter = (
  rows: (string | null)[][], fields: readonly { name: string; dataTypeID: number }[],
) => Promise<void>;

export async function withScriptCsv<T>(
  target: string, signal: AbortSignal,
  run: (write: ScriptCsvWriter, seal: () => Promise<void>) => Promise<T>,
): Promise<T> {
  const eol = '\r\n';
  const { temporary, file, writeRows } = await openCsv(target, signal, eol);
  let typeIds: number[] | undefined;
  let sealed = false;
  const write: ScriptCsvWriter = async (rows, fields) => {
    signal.throwIfAborted();
    if (sealed) throw new Error('CSV 文件已结束写入。');
    if (!typeIds) {
      if (!fields.length) throw new Error('末条查询没有可导出的列。');
      typeIds = fields.map(field => field.dataTypeID);
      await file.writeFile('\ufeff' + encodeCsvRow(fields.map(field => field.name)) + eol);
    }
    if (rows.length) await writeRows(rows, typeIds);
  };
  async function seal() {
    signal.throwIfAborted();
    if (!typeIds) throw new Error('未收到要导出的查询结果。');
    if (sealed) return;
    await file.sync();
    await file.close();
    sealed = true;
    signal.throwIfAborted();
  }

  let result: T;
  try {
    signal.throwIfAborted();
    result = await run(write, seal);
    if (!sealed) throw new Error('CSV 文件尚未完成写入。');
  } catch (error) {
    try {
      if (!sealed) await file.close();
    } finally {
      await unlink(temporary);
    }
    throw error;
  }

  // run resolves only after COMMIT. A late cancellation must not discard the only copy.
  try {
    await rename(temporary, target);
  } catch (error) {
    throw new Error(`事务已提交，但 CSV 无法保存到目标位置。请勿重复执行脚本。可从以下临时文件找回结果：${temporary}`, { cause: error });
  }
  return result;
}
