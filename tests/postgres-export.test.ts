import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { writeTableCsv } from '../src/main/pg-export-file';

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
