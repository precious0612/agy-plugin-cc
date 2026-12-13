// SPDX-License-Identifier: Apache-2.0
/** @file Runs ten concurrent writers against one state root, with fault injection, an aged-fixture run and a negative control on an unlocked shared index. */

import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { basename, join, sep } from 'node:path';
import { test } from 'node:test';
import { createStartRecord, listHalves } from '../plugins/agy/scripts/lib/state-sessions.mjs';
import { prune } from '../plugins/agy/scripts/lib/state-prune.mjs';
import { ensureWorkspace, listTemporaries, openRoot } from '../plugins/agy/scripts/lib/state.mjs';
import { workspaceKey } from '../plugins/agy/scripts/lib/workspace.mjs';
import { REPO_ROOT } from './helpers.mjs';
import { seeded } from './generators.mjs';
import { lowPriority } from './fixtures/state/A-hook-inputs.mjs';
import { STRESS_SOURCES, finalViews } from './fixtures/state/A-stress-harness.mjs';
import { settleLeaks } from './B-hermetic.test.mjs';
import { COMPANION, alive, jobDirs, makeRuntime, readJson, waitFor } from './runtime-fixture.mjs';

const HARNESS = join(REPO_ROOT, 'tests', 'fixtures', 'state', 'A-stress-harness.mjs');
const WRITERS = 10;
const DAY = 24 * 3_600_000;
const POSIX = process.platform !== 'win32';

const readLog = (path) =>
  existsSync(path)
    ? readFileSync(path, 'utf8')
        .split('\n')
        .filter(Boolean)
        .flatMap((line) => {
          try {
            return [JSON.parse(line)];
          } catch {
            return [];
          }
        })
    : [];

const exited = (child) => (child.exitCode !== null || child.signalCode !== null ? Promise.resolve() : new Promise((resolve) => child.once('exit', resolve)));

const agedJobs = (root, key, count) =>
  Array.from({ length: count }, (_, n) => {
    const completedMs = Date.now() - (31 + n) * DAY;
    const id = `review-${completedMs.toString(36)}-aged0${n}`;
    const dir = join(root, 'workspaces', key, 'jobs', id);
    mkdirSync(dir, { recursive: true });
    const stamp = new Date(completedMs).toISOString();
    writeFileSync(join(dir, 'request.json'), JSON.stringify({ kind: 'review', sessionId: null, createdAt: stamp }));
    writeFileSync(join(dir, 'result.json'), JSON.stringify({ outcome: { state: 'completed' }, completedAt: stamp, folderBytes: 1024 }));
    writeFileSync(join(dir, 'state.json'), JSON.stringify({ state: 'completed', completedAt: stamp }));
    utimesSync(dir, completedMs / 1000, completedMs / 1000);
    return dir;
  });

const RESCUE_SESSION = '0c0d0e0f-1a2b-4c3d-8e4f-5a6b7c8d9e0f';
const TERMINAL = new Set(['completed', 'degraded', 'partial', 'failed', 'cancelled']);

const companionCall = (runtime, args, env) =>
  new Promise((resolve) => {
    const child = spawn(process.execPath, [COMPANION, ...args], { cwd: runtime.repo, env, stdio: ['ignore', 'pipe', 'pipe'] });
    const out = [];
    const err = [];
    child.stdout.on('data', (chunk) => out.push(chunk));
    child.stderr.on('data', (chunk) => err.push(chunk));
    child.once('close', (status) => resolve({ status, stdout: Buffer.concat(out).toString(), stderr: Buffer.concat(err).toString() }));
  });

/**
 * Runs rescue flows through the companion while the store writers run: a ticket and its launch each, a real cancel of the first job and a reaper start after the second.
 *
 * @param {ReturnType<typeof makeRuntime>} runtime - The runtime of the writers.
 * @param {{key: string}} workspace - The workspace of the writers.
 * @param {number} count - The count of rescue jobs.
 * @returns {Promise<{jobIds: string[], cancelled: string}>} The launched job ids and the one that the flow cancelled.
 */
const rescueFlows = async (runtime, workspace, count) => {
  const scratch = join(runtime.base, 'rescue-scratch');
  mkdirSync(scratch);
  createStartRecord(runtime.stateRoot, RESCUE_SESSION, { schemaVersion: 1, sessionId: RESCUE_SESSION, source: 'startup', transcriptPath: null, scratchpadDir: scratch, cwd: runtime.repo, workspaceKey: workspace.key, hostPid: process.pid, at: new Date().toISOString() });
  const env = { ...runtime.env, FAKE_AGY_FIXTURE: '1.5.20/D-t1-inside-write', FAKE_AGY_DELAY_MS: '100' };
  const base = ['--state-root', runtime.stateRoot, '--session', RESCUE_SESSION];
  const jobIds = [];
  for (let n = 0; n < count; n += 1) {
    const argsFile = join(scratch, `agy-args-rescue${n}.txt`);
    writeFileSync(argsFile, `fix item ${n}`);
    const minted = await companionCall(runtime, ['task-ticket', ...base, '--args-file', argsFile, '--fresh', '--json'], env);
    assert.equal(minted.status, 0, minted.stderr + minted.stdout);
    const ticket = JSON.parse(minted.stdout).ticket.jobId;
    const launched = await companionCall(runtime, ['task', ...base, '--ticket', ticket, '--json'], env);
    assert.equal(launched.status, 0, launched.stderr + launched.stdout);
    jobIds.push(ticket);
    if (n === 0) {
      const cancelled = await companionCall(runtime, ['cancel', ...base, '--args', ticket, '--json'], env);
      assert.equal(cancelled.status, 0, cancelled.stderr + cancelled.stdout);
    }
    if (n === 1) {
      const reaped = await companionCall(runtime, ['reap', '--state-root', runtime.stateRoot, '--workspace', workspace.key], env);
      assert.equal(reaped.status, 0, reaped.stderr);
    }
  }
  return { jobIds, cancelled: jobIds[0] };
};

const runStress = async (t, { faults, aged, rescue = 0 }) => {
  const runtime = makeRuntime(t);
  assert.equal(openRoot(runtime.stateRoot, { create: true }).ok, true);
  const workspace = workspaceKey(runtime.repo);
  ensureWorkspace(runtime.stateRoot, workspace);
  const agedDirs = aged ? agedJobs(runtime.stateRoot, workspace.key, 5) : [];
  const logs = Array.from({ length: WRITERS }, (_, n) => join(runtime.base, `writer-${n}.ndjson`));
  const writers = logs.map((logPath, n) =>
    lowPriority(
      spawn(process.execPath, [HARNESS, 'writer', runtime.stateRoot, workspace.key, runtime.repo, runtime.data, String(4242 + n * 97 + (faults ? 1 : 0)), logPath], {
        stdio: ['ignore', 'ignore', 'pipe'],
        env: runtime.env,
      }),
    ),
  );
  const stderr = writers.map((child) => {
    const chunks = [];
    child.stderr.on('data', (chunk) => chunks.push(chunk));
    return chunks;
  });
  const killed = { writers: [], workers: [] };
  const rescued = rescue > 0 ? rescueFlows(runtime, workspace, rescue) : Promise.resolve(null);
  if (faults) {
    const random = seeded(77);
    await new Promise((resolve) => setTimeout(resolve, 400 + Math.floor(random() * 800)));
    const victim = Math.floor(random() * WRITERS);
    writers[victim].kill('SIGKILL');
    killed.writers.push(victim);
    const launched = await waitFor(() => logs.flatMap(readLog).filter((entry) => entry.type === 'launch').length >= 4, 20_000);
    assert.ok(launched, 'the writers launched jobs');
    const workers = logs.flatMap(readLog).filter((entry) => entry.type === 'launch').map((entry) => entry.workerPid);
    workers.slice(0, 2).forEach((pid) => {
      try {
        process.kill(pid, 'SIGKILL');
        killed.workers.push(pid);
      } catch (error) {
        assert.equal(error.code, 'ESRCH');
      }
    });
  }
  await Promise.all(writers.map(exited));
  const rescueRun = await rescued;
  writers.forEach((child, n) => {
    if (!killed.writers.includes(n)) assert.equal(child.exitCode, 0, Buffer.concat(stderr[n]).toString());
  });
  const entries = logs.flatMap(readLog);
  const workerPids = entries.filter((entry) => entry.type === 'launch').map((entry) => entry.workerPid);
  assert.ok(await waitFor(() => workerPids.every((pid) => !alive(pid)), 20_000), 'every worker has ended');
  return { runtime, workspace, entries, agedDirs, killed, logs, rescue: rescueRun };
};

const assertRun = ({ runtime, workspace, entries }) => {
  assert.deepEqual(entries.filter((entry) => entry.type === 'violation'), []);
  const launches = entries.filter((entry) => entry.type === 'launch');
  assert.ok(launches.length > 0);
  const views = new Map(finalViews(runtime.stateRoot, workspace.key, Date.now() + 31_000).map((view) => [view.id, view]));
  for (const { jobId, sessionId } of launches) {
    const request = readJson(join(runtime.stateRoot, 'workspaces', workspace.key, 'jobs', jobId, 'request.json'));
    assert.equal(request?.sessionId, sessionId, `${jobId} keeps its request and owner`);
    assert.equal(views.get(jobId)?.terminal, true, `${jobId} is terminal`);
  }
  for (const { sessionId, predecessorId, required } of entries.filter((entry) => entry.type === 'link')) {
    const link = readJson(join(runtime.stateRoot, 'sessions', sessionId, 'link.json'));
    if (link === undefined && !required) continue;
    assert.equal(link?.predecessorId, predecessorId, `the link of ${sessionId}`);
    assert.equal(link.clearedAtMs, Math.min(link.endHalfAtMs, link.startHalfAtMs));
  }
  for (const { sessionId } of entries.filter((entry) => entry.type === 'nolink')) {
    assert.equal(existsSync(join(runtime.stateRoot, 'sessions', sessionId, 'link.json')), false, `no link for ${sessionId}`);
  }
  const later = prune(runtime.stateRoot, null, Date.now() + 2 * 3_600_000, STRESS_SOURCES);
  assert.deepEqual(later.skipped, []);
  assert.deepEqual(listTemporaries(runtime.stateRoot), []);
  assert.deepEqual(listHalves(runtime.stateRoot), []);
  return launches;
};

const gitStatus = () => spawnSync('git', ['status', '--porcelain', '--untracked-files=all'], { cwd: REPO_ROOT, encoding: 'utf8' }).stdout;

test('Stress test: ten writers with the aged-fixture run lose no record, and the prune removes exactly the aged folders', { timeout: 180_000 }, async (t) => {
  const before = gitStatus();
  const run = await runStress(t, { faults: false, aged: true });
  const launches = assertRun(run);
  const removed = [...new Set(run.entries.filter((entry) => entry.type === 'prune').flatMap((entry) => entry.removed))];
  // WHY: a concurrent prune may delete the trash folder that another prune is still deleting, which the next-prune row allows.
  const trashed = removed.filter((path) => path.includes(`${sep}trash${sep}`));
  assert.deepEqual(removed.filter((path) => !trashed.includes(path)).sort(), run.agedDirs.toSorted());
  trashed.forEach((path) => assert.ok(run.agedDirs.some((dir) => basename(path).startsWith(`${basename(dir)}-`)), path));
  launches.forEach(({ jobId }) => assert.ok(existsSync(join(run.runtime.stateRoot, 'workspaces', run.workspace.key, 'jobs', jobId))));
  await t.test('Hermetic run: the store writers leave no process and write nothing into the repository', { skip: !POSIX }, () => {
    const census = spawnSync('ps', ['-A', '-o', 'pid=,command='], { encoding: 'utf8' }).stdout;
    assert.deepEqual(census.split('\n').filter((line) => line.includes(run.runtime.stateRoot) || line.includes(run.runtime.base)), []);
    assert.equal(gitStatus(), before);
  });
});

test('Stress test: the fault-injection variant kills two workers and one writer and still loses no printed record', { skip: !POSIX, timeout: 180_000 }, async (t) => {
  const run = await runStress(t, { faults: true, aged: false });
  assert.equal(run.killed.writers.length, 1);
  assertRun(run);
  const jobs = join(run.runtime.stateRoot, 'workspaces', run.workspace.key, 'jobs');
  assert.ok(finalViews(run.runtime.stateRoot, run.workspace.key, Date.now() + 31_000).every((view) => view.terminal), 'every job folder, printed or not, is terminal');
  const killedJobs = run.entries.filter((entry) => entry.type === 'launch' && run.killed.workers.includes(entry.workerPid));
  assert.equal(killedJobs.length, run.killed.workers.length);
  killedJobs.forEach(({ jobId }) => {
    const result = readJson(join(jobs, jobId, 'result.json'));
    const reap = readJson(join(jobs, jobId, 'reap.json'));
    // WHY: a writer may have cancelled the job before its worker died, so the reap names cancelled then.
    const expected = existsSync(join(jobs, jobId, 'cancel.json')) ? 'cancelled' : 'failed';
    assert.ok(result?.outcome || (reap?.state === expected && (expected === 'cancelled' || reap.failureClass === 'worker_lost')), `${jobId} keeps its outcome or names its reap`);
  });
});

test('Stress test: rescue launches, real cancels and reaper starts among the 10 writers lose no record and leave no process', { skip: !POSIX, timeout: 180_000 }, async (t) => {
  const run = await runStress(t, { faults: false, aged: false, rescue: 3 });
  const folderOf = (jobId) => jobDirs(run.runtime.stateRoot).find((dir) => dir.endsWith(jobId));
  // WHY: the record checks end with a prune two hours ahead, which must not meet the temporary files of a rescue worker that still writes.
  for (const jobId of run.rescue.jobIds) {
    assert.ok(await waitFor(() => TERMINAL.has(readJson(join(folderOf(jobId) ?? run.runtime.base, 'state.json'))?.state), 30_000), `${jobId} is terminal`);
    assert.ok(await waitFor(() => !existsSync(join(run.runtime.stateRoot, 'live', `${jobId}.json`)), 10_000), `${jobId} left the live index`);
    const workerPid = readJson(join(folderOf(jobId), 'launch.json'))?.workerPid;
    assert.ok(Number.isInteger(workerPid) && workerPid > 0, `${jobId} names its worker`);
    assert.ok(await waitFor(() => !alive(workerPid), 10_000), `the worker of ${jobId} exited`);
  }
  assertRun(run);
  for (const jobId of run.rescue.jobIds) {
    const dir = folderOf(jobId);
    const outcomes = [readJson(join(dir, 'result.json')), readJson(join(dir, 'reap.json'))].filter(Boolean);
    assert.ok(outcomes.length >= 1, `${jobId} records its outcome`);
    assert.equal(readJson(join(dir, 'request.json')).sessionId, RESCUE_SESSION, `${jobId} keeps its owner`);
  }
  const cancelled = folderOf(run.rescue.cancelled);
  assert.ok(existsSync(join(cancelled, 'cancel.json')), 'the real cancel recorded its request');
  assert.equal(readJson(join(cancelled, 'state.json')).state, 'cancelled');
  assert.deepEqual(await settleLeaks(run.runtime, 10_000), []);
});

test('Stress test: the negative control on an unlocked shared index fails the record assertion', async (t) => {
  const runtime = makeRuntime(t);
  const barrier = join(runtime.base, 'barrier');
  mkdirSync(barrier);
  const index = join(runtime.base, 'index.json');
  const logPath = join(runtime.base, 'index.ndjson');
  await Promise.all(['a', 'b'].map((role) => exited(spawn(process.execPath, [HARNESS, 'index', index, role, barrier, logPath], { stdio: 'ignore' }))));
  const printed = readLog(logPath).map((entry) => entry.jobId).sort();
  assert.deepEqual(printed, ['review-a', 'review-b']);
  const stored = JSON.parse(readFileSync(index, 'utf8')).jobs;
  assert.throws(() => printed.forEach((id) => assert.ok(stored.includes(id), id)), /review-b/);
});
