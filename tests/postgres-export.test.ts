import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { withScriptCsv, writeTableCsv } from '../src/main/pg-export-file';

test('CSV exports retain output options and publish only complete files', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'workbench-export-'));
  const target = join(dir, 'table.csv');
  const options = { header: true, bom: true, lineEnding: 'lf' } as const;
  try {
    const result = await writeTableCsv(target, ['金额', '备注'], options, new AbortController().signal,
      write => write([['-1234567890123456789.01', null], ['0', ''], ['42', '=1+1'], ['3', 'a"\nb']], [1700, 25]), () => {});
    assert.equal(result, 4);
    assert.equal(await readFile(target, 'utf8'),
      '\ufeff"金额","备注"\n"-1234567890123456789.01",\n"0",""\n"42","\'=1+1"\n"3","a""\nb"\n');

    await writeFile(target, 'existing');
    const cancel = new AbortController();
    await assert.rejects(writeTableCsv(target, ['id'], options, cancel.signal, async write => {
      await write([['1']], [23]);
      cancel.abort(new Error('cancelled'));
    }, () => {}), /cancelled/);
    assert.equal(await readFile(target, 'utf8'), 'existing');
    await assert.rejects(writeTableCsv(target, ['id'], options, new AbortController().signal, async write => {
      await write([['1']], [23]);
      throw new Error('read failed');
    }, () => {}), /read failed/);
    assert.equal(await readFile(target, 'utf8'), 'existing');
    assert.deepEqual(await readdir(dir), ['table.csv']);
  } finally {
    await rm(dir, { force: true, recursive: true });
  }
});

test('script CSV publishes all batches only after commit and discards failed exports', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'workbench-script-'));
  const target = join(dir, 'result.csv');
  const fields = [{ name: '序号', dataTypeID: 23 }, { name: '详情', dataTypeID: 25 }];
  const { signal } = new AbortController();
  try {
    await writeFile(target, 'previous');
    await assert.rejects(withScriptCsv(target, signal, async (write, seal) => {
      await write([['1', 'test']], fields);
      await seal();
      throw new Error('commit failed');
    }), /commit failed/);
    assert.equal(await readFile(target, 'utf8'), 'previous');
    assert.deepEqual(await readdir(dir), ['result.csv']);

    const count = await withScriptCsv(target, signal, async (write, seal) => {
      for (let i = 0; i < 101; i++) {
        await write(Array.from({ length: 100 }, (_, j) => [String(i * 100 + j), '值']), fields);
      }
      await seal();
      assert.equal(await readFile(target, 'utf8'), 'previous');
      return 10100;
    });
    const lines = (await readFile(target, 'utf8')).trimEnd().split('\r\n');
    assert.equal(lines.length, count + 1);
    assert.equal(lines[0], '\ufeff"序号","详情"');
    assert.equal(lines.at(-1), '"10099","值"');
    await withScriptCsv(target, signal, async (write, seal) => {
      await write([], fields);
      await seal();
    });
    assert.equal(await readFile(target, 'utf8'), '\ufeff"序号","详情"\r\n');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
