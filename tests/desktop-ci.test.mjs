import assert from 'node:assert/strict';
import { test } from 'node:test';
import { selectArm64 } from '../scripts/ci/arm64.mjs';
import { authorize, plan, releaseTag } from '../scripts/ci/plan.mjs';
import { channel, releaseAssets } from '../scripts/ci/tauri-artifacts.mjs';
import { matches } from '../scripts/ci/check-release.mjs';

const main = 'refs/heads/main';
const tag = 'refs/tags/v1.2.3';

test('PRs, pushes, release tags and old retry markers cannot publish', () => {
  const prototype = 'refs/heads/prototype/tauri-postgres';
  for (const [event, ref] of [['pull_request', 'refs/pull/1/merge'], ['push', main], ['push', tag], ['push', prototype]]) {
    const message = '[reuse-installers] [retry-release] [cross-arm64]';
    assert.deepEqual(plan(event, ref, { message }), { build: false, publish: false });
    assert.throws(() => plan(event, ref, { publish: true, confirmation: 'v1.2.3' }), /manual dispatch/);
  }
  assert.deepEqual(plan('push', prototype, { message: '[tauri-stable-check]' }), { build: true, publish: false });
  assert.deepEqual(plan('push', main, { message: '[tauri-stable-check]' }), { build: false, publish: false });
  for (const ref of [main, prototype, tag]) {
    assert.deepEqual(plan('workflow_dispatch', ref), { build: true, publish: false });
  }
  const dispatch = (ref, confirmation) => plan('workflow_dispatch', ref, { publish: true, confirmation });
  for (const ref of [prototype, tag]) assert.throws(() => dispatch(ref, 'v1.2.3'), /manual dispatch/);
  for (const input of ['', 'yes', 'v1.2.3-rc', 'v1.2.3 ']) assert.throws(() => dispatch(main, input));
  assert.deepEqual(dispatch(main, 'v1.2.3'), { build: true, publish: true });
});

test('release requires matching Node, Tauri and Rust versions and a confirmed existing tag at the tip of main', () => {
  const version = '1.2.3';
  const lock = { version, packages: { '': { version } } };
  const cargo = '[package]\nname = "workbench"\nversion = "1.2.3"\n[dependencies]\nother = "1"';
  const rustLock = '[[package]]\nname = "other"\nversion = "9.0.0"\n[[package]]\nname = "workbench"\nversion = "1.2.3"\n';
  const other = '1.2.4';
  assert.equal(releaseTag(version, lock, { version }, cargo, rustLock), 'v1.2.3');
  for (const changes of [
    { 0: '1.2.3-beta' }, { 1: { ...lock, version: other } },
    { 1: { ...lock, packages: { '': { version: other } } } }, { 2: { version: other } },
    { 3: cargo.replace(version, other) }, { 4: rustLock.replace(version, other) },
  ]) {
    const args = Object.assign([version, lock, { version }, cargo, rustLock], changes);
    assert.throws(() => releaseTag(...args));
  }
  const sha = 'a'.repeat(40);
  const ok = { tag: 'v1.2.3', confirmation: 'v1.2.3', sha, main: sha, head: sha, tagged: sha, notes: 'Release notes' };
  authorize(ok);
  for (const changes of [{ confirmation: 'v1.2.4' }, { notes: ' \n' }, { main: 'b'.repeat(40) }, { head: '' }, { tagged: null }]) {
    assert.throws(() => authorize({ ...ok, ...changes }));
  }
});

test('the stable identity, signing key and feed remain separate from preview', () => {
  const stable = channel(true);
  const preview = channel(false);
  assert.equal(stable.productName, 'DevTools Workbench');
  assert.notEqual(stable.identifier, preview.identifier);
  assert.notEqual(stable.plugins.updater.pubkey, preview.plugins.updater.pubkey);
  assert.equal(stable.version, preview.version);
});

const queued = { status: 'queued', runner_id: 0, runner_name: '', steps: [], started_at: '2026-12-30T02:05:24Z' };
const assigned = { status: 'in_progress', runner_id: 42 };
const completed = (conclusion, job = {}) => ({ status: 'completed', conclusion, ...job });

// Each GET of the dispatched run advances the timeline. No real clock or network is used.
function simulation(timeline, { conflict = false, annotations = [], revision = 'abc' } = {}) {
  let time = 0;
  let index = -1;
  const cancelledAt = [];
  const request = async (method, path, body) => {
    switch (`${method} ${path}`) {
      case 'POST actions/workflows/installer.yml/dispatches':
        assert.deepEqual(body, { ref: 'v1.2.3', inputs: { expected_sha: 'abc', sign: 'true' } });
        return { workflow_run_id: 123, html_url: 'https://example.org/runs/123' };
      case 'GET actions/runs/123': {
        const job = timeline[++index];
        assert.ok(job, 'unexpected extra poll');
        return { head_sha: revision, event: 'workflow_dispatch', run_attempt: 1,
          status: job.status, conclusion: job.conclusion };
      }
      case 'GET actions/runs/123/jobs':
        return { jobs: [{ id: 456, ...timeline[index] }] };
      case 'GET check-runs/456/annotations':
        return annotations;
      case 'POST actions/runs/123/cancel':
        cancelledAt.push(time);
        return { conflict };
      default:
        assert.fail(`unexpected request: ${method} ${path}`);
    }
  };
  const run = () => selectArm64({
    request, ref: 'v1.2.3', sha: 'abc', sign: true, queueSeconds: 10,
    now: () => time, wait: async ms => { time += ms; },
  });
  return { run, cancelledAt, polls: () => index + 1 };
}

test('a runner arriving at the deadline keeps the native build even if it runs longer', async () => {
  const sim = simulation([queued, assigned, assigned, completed('success')]);
  assert.deepEqual(await sim.run(), { mode: 'native', id: 123 });
  assert.deepEqual(sim.cancelledAt, []);
});

test('cancel only the dispatched run at the queue deadline and wait for confirmation', async () => {
  const sim = simulation([queued, queued, queued, completed('cancelled')]);
  assert.deepEqual(await sim.run(), { mode: 'cross' });
  assert.deepEqual(sim.cancelledAt, [10000]);
  assert.equal(sim.polls(), 4);
});

test('an allocation race must not trigger two builds', async () => {
  const sim = simulation([queued, queued, completed('success')], { conflict: true });
  assert.deepEqual(await sim.run(), { mode: 'native', id: 123 });
  await assert.rejects(simulation([queued, queued, completed('cancelled', { runner_id: 42 })]).run(), /cancelled/);
});

test('GitHub runner acquisition timeout permits fallback, user cancellation does not', async () => {
  const annotations = [{ message: 'The job was not acquired by Runner of type hosted even after multiple attempts' }];
  const sim = simulation([completed('failure')], { annotations });
  assert.deepEqual(await sim.run(), { mode: 'cross' });
  assert.deepEqual(sim.cancelledAt, []);
  await assert.rejects(simulation([completed('cancelled')]).run(), /cancelled/);
});

test('never mask native execution failures or accept an unrelated commit', async () => {
  await assert.rejects(simulation([assigned, completed('failure')]).run(), /failure/);
  await assert.rejects(simulation([completed('failure', { steps: [{ name: 'Build' }] })]).run(), /failure/);
  await assert.rejects(simulation([completed('success')], { revision: 'def' }).run(), /revision/);
});

test('release verification requires a complete uploaded set with matching names, sizes and digests', () => {
  const expected = releaseAssets('1.2.3').map((name, i) =>
    ({ name, size: 123 + i, digest: 'sha256:' + String(i).repeat(64) }));
  const assets = expected.map(file => ({ ...file, state: 'uploaded' })).reverse();
  const valid = changes => matches({ tag_name: 'v1.2.3', draft: false, assets, ...changes }, 'v1.2.3', expected);
  assert.equal(valid({}), true);
  assert.equal(matches({ tag_name: 'v1.2.3', draft: true, assets }, 'v1.2.3', expected, true), true);
  assert.equal(matches({ tag_name: 'v1.2.3', draft: false, assets }, 'v1.2.3', expected, true), false);
  for (const changes of [{ tag_name: 'v1.2.4' }, { draft: true }, { prerelease: true }, { assets: assets.slice(1) }]) {
    assert.equal(valid(changes), false);
  }
  for (const patch of [{ name: 'other' }, { state: 'open' }, { size: 0 }, { digest: null }]) {
    assert.equal(valid({ assets: [{ ...assets[0], ...patch }, ...assets.slice(1)] }), false);
  }
});
