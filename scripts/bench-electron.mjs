// Instrument only a disposable copy of the packaged baseline, never the installed app.
import asar from '@electron/asar';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, mkdtempSync, realpathSync, renameSync } from 'node:fs';
import { join, resolve } from 'node:path';

const services = process.argv.includes('--services');
const root = resolve(services ? '.cache/bench/services' : '.cache/bench');
const contents = join(root, 'DevTools Workbench.app', 'Contents');
const file = join(contents, 'Resources', 'app.asar');
if (realpathSync(file) !== file) throw new Error('Use an independent .app copy');
const source = join(root, 'original.asar');
const base = readFileSync('scripts/bench-renderer.js', 'utf8');
const script = services
  ? "(async function(){return (" + base + ")('idle').then(" + readFileSync('scripts/bench-services.js', 'utf8') + ")})"
  : base;
const manifest = JSON.parse(asar.extractFile(file, 'package.json'));
if (manifest.version !== '0.2.16' || manifest.main !== 'dist/desktop/main/index.js') throw new Error('Expected an unmodified v0.2.16 copy');
const expanded = mkdtempSync(join(root, 'baseline-'));
console.log('Baseline ASAR SHA-256', createHash('sha256').update(readFileSync(file)).digest('hex'));
asar.extractAll(file, expanded);
writeFileSync(join(expanded, 'package.json'), JSON.stringify({ ...manifest, main: 'benchmark.cjs' }));
writeFileSync(join(expanded, 'benchmark.cjs'), `
const {app} = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const folder = process.env.DEVTOOLS_BENCH_DIR;
if (!folder || path.join(folder,'ready.json') !== process.env.DEVTOOLS_BENCH_FILE) throw Error('Expected a fresh benchmark profile');
app.setName('DevTools PG Benchmark');
app.setPath('userData',folder);
app.setPath('sessionData',folder);
app.commandLine.appendSwitch('use-mock-keychain');
const observer = ${JSON.stringify(script)};
const port = Number(process.env.PGPORT || 56413);
const scenario = JSON.stringify(process.env.DEVTOOLS_BENCH_SCENARIO || 'idle');
app.once('browser-window-created',(_event,window)=>{
  window.webContents.once('did-finish-load',async()=>{
    const result = await window.webContents.executeJavaScript(observer+'('+scenario+','+port+')')
      .catch(error=>({stage:'error',error:String(error)}));
    fs.writeFileSync(process.env.DEVTOOLS_BENCH_FILE,JSON.stringify(result));
  });
});
require('./dist/desktop/main/index.js');
`);
const dist = join(root, 'instrumented.asar');
await asar.createPackage(expanded, dist);
renameSync(file, source);
renameSync(dist, file);
execFileSync('/usr/libexec/PlistBuddy', ['-c', 'Set :CFBundleIdentifier dev.devtools.workbench.electronbenchmark', join(contents,'Info.plist')]);
console.log('Benchmark copy ready');
