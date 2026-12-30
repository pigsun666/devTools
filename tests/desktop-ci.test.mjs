import assert from 'node:assert/strict';
import { test } from 'node:test';
import { selectArm64 } from '../scripts/ci/arm64.mjs';
import { plan, releaseTag } from '../scripts/ci/plan.mjs';
import { matches } from '../scripts/ci/check-release.mjs';

const main = 'refs/heads/main';
const tag = 'refs/tags/v1.2.3';

test('PR and branch checks do not build installers, only tags and explicit retries publish', () => {
  const cases = [
    ['pull_request', 'refs/pull/1/merge', '[retry-release]', false, false, false],
    ['push', main, 'merge feature', false, false, false],
    ['push', 'refs/heads/feature', '[retry-release]', false, false, false],
    ['push', tag, '', true, true, false],
    ['push', tag, '[reuse-installers] [cross-arm64]', true, true, true],
    ['workflow_dispatch', tag, '[retry-release]', true, false, false],
    ['push', main, '[retry-release]', true, true, false],
    ['push', main, '[reuse-installers]', false, false, false],
    ['push', main, '[retry-release] [reuse-installers] [cross-arm64]', false, true, true],
  ];
  for (const [event, ref, message, build, publish, cross] of cases) {
    assert.deepEqual(plan(event, ref, message), { build, publish, cross }, [event, ref, message].join(' '));
  }
});

test('release versions must agree with the tag and both lockfile versions', () => {
  const version = '1.2.3';
  const lock = { version, packages: { '': { version } } };
  for (const ref of [main, tag]) assert.equal(releaseTag(version, lock, ref), 'v1.2.3');
  assert.throws(() => releaseTag(version, lock, 'refs/tags/v1.2.4'), /Expected tag/);
  assert.throws(() => releaseTag(version, { ...lock, version: '1.2.4' }, tag), /matching/);
  assert.throws(() => releaseTag(version, { ...lock, packages: { '': { version: '1.2.4' } } }, tag), /matching/);
  assert.throws(() => releaseTag('1.2.3-rc', lock, main), /matching/);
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
  const expected = ['win.exe', 'arm64.dmg', 'intel.dmg', 'SHA256SUMS.txt'].map((name, i) =>
    ({ name, size: 123 + i, digest: 'sha256:' + String(i).repeat(64) }));
  const assets = expected.map(file => ({ ...file, state: 'uploaded' })).reverse();
  const valid = changes => matches({ tag_name: 'v1.2.3', assets, ...changes }, 'v1.2.3', expected);
  assert.equal(valid({}), true);
  for (const changes of [{ tag_name: 'v1.2.4' }, { draft: true }, { prerelease: true }, { assets: assets.slice(1) }]) {
    assert.equal(valid(changes), false);
  }
  for (const patch of [{ name: 'other' }, { state: 'open' }, { size: 0 }, { digest: null }]) {
    assert.equal(valid({ assets: [{ ...assets[0], ...patch }, ...assets.slice(1)] }), false);
  }
});
