import { splitStatements, statementWords } from '../shared/pg-sql';
import type { QueryOutput } from './postgres';

type ScriptOptions = {
  sql: string;
  lineOffset: number;
  readOnly: boolean;
  transaction: 'readOnly' | 'writable' | null;
  exportLast: boolean;
};

interface ScriptSession {
  begin: (statement: string | undefined) => Promise<void>;
  execute: (statement: string, exportRows: boolean) => Promise<QueryOutput>;
  finish: (statement: string) => Promise<string>;
  rollback: () => Promise<void>;
}

const boundaries = new Set(['BEGIN', 'START', 'COMMIT', 'END', 'ABORT', 'ROLLBACK', 'PREPARE']);
const readCommands = new Set(['SELECT', 'WITH', 'VALUES', 'TABLE', 'SHOW']);

function plan({ sql, lineOffset, readOnly, transaction, exportLast }: ScriptOptions) {
  const all = splitStatements(sql);
  if (!all.length) throw new Error('请输入要执行的 SQL 语句。');
  const last = all.at(-1)!;
  const explicit = all[0].keyword === 'BEGIN' || all[0].keyword === 'START';
  const location = (index: number) => `第 ${index + 1} 条（第 ${all[index].line + lineOffset} 行）`;
  if (transaction && explicit) throw new Error('已有手动事务。请先提交或回滚，再运行带事务的脚本。');
  if (transaction === 'writable' && readOnly) throw new Error('请先回滚已打开的写事务。');
  if (explicit) {
    if (!/^(COMMIT|END|ABORT|ROLLBACK)( (WORK|TRANSACTION))?$/.test(statementWords(last.text).join(' '))) {
      throw new Error('事务脚本必须以 COMMIT 或 ROLLBACK 结束，请选中完整的事务。');
    }
  }
  const start = explicit ? 1 : 0;
  const end = all.length - start;
  if (start === end) throw new Error('事务中没有可执行的语句。');
  // Validate the entire batch before sending anything, including transaction boundaries in a selection.
  for (let i = start; i < end; i++) {
    const { keyword } = all[i];
    if (!keyword) throw new Error(`${location(i)}无法识别语句类型。`);
    if (boundaries.has(keyword)) throw new Error(`${location(i)}事务控制语句只能成对放在脚本首尾。`);
    if ((readOnly || transaction === 'readOnly') && !readCommands.has(keyword)) {
      throw new Error(`${location(i)}只读模式不允许执行 ${keyword}。`);
    }
  }
  const rollBack = explicit && (last.keyword === 'ROLLBACK' || last.keyword === 'ABORT');
  if (exportLast && (transaction || rollBack || !['SELECT', 'WITH'].includes(all[end - 1].keyword))) {
    throw new Error('请在手动事务外导出，脚本的最后一条查询必须是 SELECT 或 WITH，且不能以回滚结束。');
  }
  return { all, start, end, location, rollBack };
}

export async function runScript(options: ScriptOptions, session: ScriptSession, signal: AbortSignal) {
  const { all, start, end, location, rollBack } = plan(options);
  const owned = !options.transaction;
  const results: QueryOutput[] = [];
  let last: QueryOutput | undefined;
  let index = 0;
  let catalogChanged = false;
  let finishing = false;
  let serverRolledBack = false;
  signal.throwIfAborted();
  try {
    if (owned) await session.begin(start ? all[0].text : undefined);
    for (index = start; index < end; index++) {
      signal.throwIfAborted();
      const statement = all[index];
      last = await session.execute(statement.text, options.exportLast && index === end - 1);
      if (last.headers.length) results.push(last);
      if (['CREATE', 'ALTER', 'DROP'].includes(statement.keyword)) catalogChanged = true;
    }
    signal.throwIfAborted();
    if (owned) {
      finishing = true;
      const command = await session.finish(start ? all[end].text : 'COMMIT');
      if (command !== (rollBack ? 'ROLLBACK' : 'COMMIT')) {
        serverRolledBack = command === 'ROLLBACK';
        throw new Error(serverRolledBack ? '提交时服务器返回了 ROLLBACK。' : '未收到预期的事务结束状态。');
      }
    }
  } catch (error) {
    const where = index < all.length ? location(index) : owned ? '提交事务时' : '脚本结束时';
    const cause = signal.aborted && !finishing ? '操作已取消。' : error instanceof Error ? error.message : '执行失败。';
    let recovery = '请回滚当前手动事务。';
    if (serverRolledBack) {
      recovery = '已回滚。';
    } else if (owned) {
      try {
        await session.rollback();
        recovery = finishing ? '请核对事务最终状态，避免重复执行。' : '已回滚。';
      } catch (rollbackError) {
        recovery = `回滚未确认，请重新连接并核对事务状态。${rollbackError instanceof Error ? rollbackError.message : ''}`;
      }
    }
    throw new Error(`${where}执行失败，${recovery} ${cause}`, { cause: error });
  }
  // A trailing COMMIT or a command with no fields must not hide the preceding result set.
  if (!results.length) results.push(last!);
  return {
    results, statementCount: all.length, transaction: !owned, catalogChanged: catalogChanged && !rollBack,
    outcome: !owned ? 'pending' : rollBack ? 'rolledBack' : 'committed',
  };
}
