import { appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';

// A queued hosted job can already have started_at. Only the job's allocation
// and its steps tell us whether a build actually got a machine.
function assigned(job) {
  return job.status === 'in_progress' || !!job.runner_id || !!job.runner_name || !!job.steps?.length;
}

export async function selectArm64({ request, ref, sha, sign, queueSeconds = 180, now = Date.now, wait = sleep, onDispatch }) {
  if (!Number.isInteger(queueSeconds) || queueSeconds < 1 || queueSeconds > 900) {
    throw new Error('ARM64_QUEUE_SECONDS must be between 1 and 900');
  }
  const child = await request('POST', 'actions/workflows/installer.yml/dispatches', {
    ref, inputs: { expected_sha: sha, sign: String(sign) },
  });
  const id = child.workflow_run_id;
  if (!Number.isSafeInteger(id) || id <= 0) throw new Error('Missing native workflow run ID');
  onDispatch?.(id);
  console.log(`Native ARM64 run: ${child.html_url}`);
  const run = `actions/runs/${id}`;
  const deadline = now() + queueSeconds * 1000;
  let started = false;
  let cancelling = false;
  for (;;) {
    const state = await request('GET', run);
    if (state.head_sha !== sha || state.event !== 'workflow_dispatch' || state.run_attempt !== 1) {
      throw new Error('Unexpected native workflow revision, event or attempt');
    }
    if (state.status === 'completed' && state.conclusion === 'success') {
      return { mode: 'native', id };
    }
    if (!started || state.status === 'completed') {
      const { jobs } = await request('GET', `${run}/jobs`);
      if (jobs.length > 1) throw new Error('Expected a single ARM64 job');
      const job = jobs[0];
      if (job && assigned(job)) started = true;
      if (state.status === 'completed') {
        if (!started && state.conclusion === 'cancelled' && cancelling) return { mode: 'cross' };
        // A hosted runner can time out on GitHub before our cancellation request.
        // A user cancelling a queued build must not cause a release.
        if (!started && job && ['cancelled', 'timed_out', 'failure'].includes(state.conclusion)) {
          const annotations = await request('GET', `check-runs/${job.id}/annotations`);
          if (annotations.some(a => /job was not acquired by Runner/i.test(a.message))) return { mode: 'cross' };
        }
        throw new Error(`Native ARM64 run ${id} ended with ${state.conclusion}`);
      }
      if (!started && !cancelling && job?.status === 'queued' && now() >= deadline) {
        console.log(`ARM64 still queued after ${queueSeconds}s. Cancelling run ${id}.`);
        // Do not start the Intel build until cancellation is confirmed. A 409
        // can mean the native run just finished, so inspect its final state.
        const result = await request('POST', `${run}/cancel`);
        cancelling = !result?.conflict;
      }
    }
    await wait(cancelling ? 3000 : 10000);
  }
}

async function github(method, path, body) {
  const { GITHUB_API_URL, GITHUB_REPOSITORY, GH_TOKEN } = process.env;
  for (let attempt = 0; ; attempt++) {
    try {
      const response = await fetch(`${GITHUB_API_URL}/repos/${GITHUB_REPOSITORY}/${path}`, {
        method, signal: AbortSignal.timeout(20000),
        headers: {
          Authorization: `Bearer ${GH_TOKEN}`, Accept: 'application/vnd.github+json',
          'Content-Type': 'application/json', 'X-GitHub-Api-Version': '2026-03-10',
        },
        body: JSON.stringify(body),
      });
      if (path.endsWith('/cancel') && response.status === 409) return { conflict: true };
      if (!response.ok) throw new Error(`${method} ${path}: HTTP ${response.status}`);
      return response.status === 202 ? {} : await response.json();
    } catch (error) {
      // Never repeat a dispatch on an ambiguous network error.
      if (method !== 'GET' || attempt >= 2) throw error;
      await sleep(2000 * (attempt + 1));
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const env = process.env;
  const result = await selectArm64({
    request: github, ref: env.GITHUB_REF_NAME, sha: env.GITHUB_SHA, sign: env.SIGN === 'true',
    queueSeconds: Number(env.ARM64_QUEUE_SECONDS || 180),
    onDispatch: id => appendFileSync(env.GITHUB_OUTPUT, `run_id=${id}\n`),
  });
  appendFileSync(env.GITHUB_OUTPUT, `mode=${result.mode}\n`);
}
