// SPDX-License-Identifier: Apache-2.0
/** @file Checks the cancel command end to end against the fake agy: rescue and review jobs, takeover, a dead worker, a lease wait, a busy reaper and the sandbox name signal. */

import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { identity } from '../plugins/agy/scripts/lib/process.mjs';
import { takeLease } from '../plugins/agy/scripts/lib/state-leases.mjs';
import { listReapRequests } from '../plugins/agy/scripts/lib/state-live.mjs';
import { createStartRecord } from '../plugins/agy/scripts/lib/state-sessions.mjs';
import { openRoot } from '../plugins/agy/scripts/lib/state.mjs';
import { workspaceKey as workspaceOf } from '../plugins/agy/scripts/lib/workspace.mjs';
import { POSIX, SESSION, bRuntime, callsOf, launchReview, ledgerOf, settleLeaks, terminalResult } from './B-hermetic.test.mjs';
import { alive, readJson, runCompanion, waitFor } from './runtime-fixture.mjs';

const FAST = Object.freeze({
  heartbeatMs: 200,
  'census.otherMs': 1000,
  'census.commandWorkMs': 400,
  'census.survivorRecheckMs': 300,
  interruptGraceMs: 1000,
  terminateGraceMs: 800,
  descendantGraceMs: 800,
  containmentWaitMs: 1500,
  pipeDrainMs: 1000,
  cancelAckMs: 1000,
  'reaper.requestPollMs': 300,
});

/**
 * Mints a rescue ticket through the companion from an arguments file in the session scratchpad, and launches it.
 *
 * @param {object} runtime - The test runtime.
 * @param {string} text - The raw rescue arguments.
 * @param {string[]} [flags] - The flags of the task-ticket line; a write task when absent.
 * @returns {{jobId: string, dir: string}} The launched job.
 */
const launchRescue = (runtime, text, flags = ['--write']) => {
  openRoot(runtime.stateRoot, { create: true });
  const scratch = join(runtime.base, 'scratch');
  mkdirSync(scratch, { recursive: true });
  // WHY: the companion accepts an arguments file only from the scratchpad that a start record of the session names.
  createStartRecord(runtime.stateRoot, SESSION, { schemaVersion: 1, sessionId: SESSION, source: 'startup', transcriptPath: null, scratchpadDir: scratch, cwd: runtime.repo, workspaceKey: null, hostPid: process.pid, at: new Date().toISOString() });
  const argsFile = join(scratch, `agy-args-g${Date.now().toString(36)}.txt`);
  writeFileSync(argsFile, text);
  const minted = runCompanion(runtime, ['task-ticket', '--state-root', runtime.stateRoot, '--session', SESSION, '--args-file', argsFile, ...flags, '--json']);
  assert.equal(minted.status, 0, minted.stderr || minted.stdout);
  const { jobId } = JSON.parse(minted.stdout).ticket;
  const launched = runCompanion(runtime, ['task', '--state-root', runtime.stateRoot, '--session', SESSION, '--ticket', jobId, '--json']);
  assert.equal(launched.status, 0, launched.stderr || launched.stdout);
  const { key } = workspaceOf(runtime.repo);
  return { jobId, dir: join(runtime.stateRoot, 'workspaces', key, 'jobs', jobId) };
};

const cancelJob = (runtime, jobId, extra = {}) => runCompanion(runtime, ['cancel', '--state-root', runtime.stateRoot, '--session', SESSION, '--args', jobId], { env: { ...runtime.env, ...extra } });

const toolRunning = async (runtime, dir) => {
  const found = await waitFor(() => ledgerOf(dir).some((entry) => entry.origin === 'tool'), 20_000);
  assert.ok(found, `the census recorded the tool process; ledger origins: ${JSON.stringify(ledgerOf(dir).map((entry) => entry.origin))}`);
};

test('Cancel on POSIX: /agy:cancel of a running write task ends it cancelled with 0 survivors within 45 s', { skip: !POSIX }, async (t) => {
  const runtime = bRuntime(t, { fixture: '1.5.20/D-t3-cancel-write', mode: null, shorter: FAST });
  const { jobId, dir } = launchRescue(runtime, '--background fix the loop');
  await toolRunning(runtime, dir);
  // WHY: the fake agy appends its call record only after spawn() returns, which can follow the census that saw the process.
  assert.ok(await waitFor(() => callsOf(runtime).some((call) => call.kind === 'survivor'), 5000), 'the fake recorded the survivor call');
  const survivor = callsOf(runtime).find((call) => call.kind === 'survivor').pid;
  const requested = Date.now();
  const output = cancelJob(runtime, jobId);
  assert.equal(output.status, 0, output.stderr);
  assert.match(output.stdout, new RegExp(`^Cancel requested for ${jobId} \\(rescue\\)\\.`, 'm'));
  const result = await terminalResult(dir, 45_000);
  assert.ok(Date.now() - requested < 45_000);
  assert.deepEqual([result.slot, result.outcome.state], ['6', 'cancelled']);
  assert.equal(readJson(join(dir, 'cancel.json')).requestedBy, SESSION);
  assert.deepEqual(readJson(join(dir, 'drain.json')).survivors, []);
  assert.ok(await waitFor(() => !alive(survivor), 5000), 'the survivor ended');
  assert.deepEqual(await settleLeaks(runtime), []);
});

test('Cancel of a read-only task: /agy:cancel ends it cancelled with read_only_violation as a qualification', { skip: !POSIX }, async (t) => {
  const runtime = bRuntime(t, { fixture: '1.5.20/D-t23-readonly-cancel', mode: null, shorter: FAST });
  const { jobId, dir } = launchRescue(runtime, '--background explain the loop', ['--read-only']);
  await toolRunning(runtime, dir);
  const output = cancelJob(runtime, jobId);
  assert.equal(output.status, 0, output.stderr);
  const result = await terminalResult(dir, 45_000);
  assert.deepEqual([result.slot, result.outcome.state, result.outcome.failureClass], ['6', 'cancelled', null]);
  assert.deepEqual(result.outcome.qualifications, ['read_only_violation']);
  assert.equal(readJson(join(dir, 'request.json')).profile, 'task-read-only');
  assert.deepEqual(readJson(join(dir, 'drain.json')).survivors, []);
  assert.deepEqual(await settleLeaks(runtime), []);
});

test('Cancel during fan-out: /agy:cancel of a write task with an open subagent step ends cancelled with 0 survivors within 45 s', { skip: !POSIX }, async (t) => {
  const runtime = bRuntime(t, { fixture: '1.5.25/G-fanout-cancel-write', shorter: FAST });
  const { jobId, dir } = launchRescue(runtime, '--background split the work');
  assert.ok(await waitFor(() => callsOf(runtime).some((call) => call.kind === 'child') && ledgerOf(dir).length >= 2, 15_000), 'the subagent child joined the ledger');
  const child = callsOf(runtime).find((call) => call.kind === 'child').pid;
  const requested = Date.now();
  const output = cancelJob(runtime, jobId);
  assert.equal(output.status, 0, output.stderr);
  const result = await terminalResult(dir, 45_000);
  assert.ok(Date.now() - requested < 45_000);
  assert.equal(result.outcome.state, 'cancelled');
  assert.equal(readJson(join(dir, 'request.json')).profile, 'task-write');
  assert.equal(readJson(join(dir, 'state.json')).subagents.seen, 1);
  assert.deepEqual(readJson(join(dir, 'drain.json')).survivors, []);
  assert.ok(await waitFor(() => !alive(child), 5000), 'the child ended');
  assert.deepEqual(await settleLeaks(runtime), []);
});

test('Cancel takeover: without an acknowledgment /agy:cancel starts the reaper, which writes reap.json with cancelled and stops the run', { skip: !POSIX }, async (t) => {
  const runtime = bRuntime(t, { fixture: '1.5.25/B-tool-group', shorter: FAST });
  const { jobId, dir } = launchReview(runtime);
  await toolRunning(runtime, dir);
  const { workerPid } = readJson(join(dir, 'launch.json'));
  const agyPid = readJson(join(dir, 'state.json')).agy.pid;
  const tool = callsOf(runtime).find((call) => call.kind === 'child').pid;
  process.kill(workerPid, 'SIGSTOP');
  const output = cancelJob(runtime, jobId);
  assert.equal(output.status, 0, output.stderr);
  assert.ok(await waitFor(() => readJson(join(dir, 'reap-drain.json')), 20_000), 'the reaper that the cancel started wrote its drain record');
  assert.deepEqual([readJson(join(dir, 'reap.json')).state, readJson(join(dir, 'reap.json')).failureClass], ['cancelled', null]);
  assert.ok(await waitFor(() => !alive(workerPid) && !alive(agyPid) && !alive(tool), 5000), 'the worker, agy and the tool process ended');
  assert.deepEqual(readJson(join(dir, 'reap-drain.json')).survivors, []);
  assert.deepEqual(await settleLeaks(runtime), []);
});

test('Cancel with a dead worker (reaper part): /agy:cancel writes reap.json with cancelled, and its reaper records 0 survivors in reap-drain.json', { skip: !POSIX }, async (t) => {
  const runtime = bRuntime(t, { fixture: '1.5.25/B-tool-group', shorter: FAST });
  const { jobId, dir } = launchReview(runtime);
  await toolRunning(runtime, dir);
  const { workerPid } = readJson(join(dir, 'launch.json'));
  const agyPid = readJson(join(dir, 'state.json')).agy.pid;
  process.kill(workerPid, 'SIGKILL');
  assert.ok(await waitFor(() => !alive(workerPid), 3000));
  const started = Date.now();
  const output = cancelJob(runtime, jobId);
  assert.equal(output.status, 0, output.stderr);
  assert.ok(Date.now() - started < 5000);
  assert.deepEqual([readJson(join(dir, 'reap.json')).state, readJson(join(dir, 'reap.json')).failureClass], ['cancelled', null]);
  assert.ok(await waitFor(() => readJson(join(dir, 'reap-drain.json')), 20_000), 'the reaper wrote its drain record');
  assert.deepEqual(readJson(join(dir, 'reap-drain.json')).survivors, []);
  assert.ok(await waitFor(() => !alive(agyPid), 5000), 'agy ended');
  assert.deepEqual(await settleLeaks(runtime), []);
});

const holdRunSlots = async (runtime) => {
  openRoot(runtime.stateRoot, { create: true });
  const own = await identity(process.pid);
  for (const key of [1, 2, 3]) {
    takeLease(runtime.stateRoot, { kind: 'run-slot', workspaceKey: 'held-0000000000000000', key }, { jobId: `review-held-${key}`, reaperId: null, sessionId: null, workspaceKey: 'held-0000000000000000', holder: { pid: own.pid, startedAt: own.startedAt, command: own.command } });
  }
};

test('Cancel before agy (lease-wait part): /agy:cancel during a run-slot wait ends the job cancelled without an agy process', { skip: !POSIX }, async (t) => {
  const runtime = bRuntime(t, { fixture: '1.5.25/B-e25-quiet', shorter: FAST });
  await holdRunSlots(runtime);
  const { jobId, dir } = launchReview(runtime);
  assert.ok(await waitFor(() => readJson(join(dir, 'state.json'))?.phase === 'waiting-for-slot', 5000));
  const output = cancelJob(runtime, jobId);
  assert.equal(output.status, 0, output.stderr);
  const result = await terminalResult(dir);
  assert.deepEqual([result.slot, result.outcome.state, result.facts], ['6', 'cancelled', null]);
  assert.equal(callsOf(runtime).filter((call) => call.kind === 'stream').length, 0, 'no agy run started');
  assert.deepEqual(await settleLeaks(runtime), []);
});

test('Busy reaper: a cancel without acknowledgment during a reaper pass files a reaper request and starts no second reaper', { skip: !POSIX }, async (t) => {
  const runtime = bRuntime(t, { fixture: '1.5.25/B-tool-group', shorter: FAST });
  const { jobId, dir } = launchReview(runtime);
  await toolRunning(runtime, dir);
  const { workerPid } = readJson(join(dir, 'launch.json'));
  const workspaceKey = readJson(join(dir, 'request.json')).workspaceKey;
  const own = await identity(process.pid);
  const taken = takeLease(runtime.stateRoot, { kind: 'reaper', workspaceKey, key: null }, { jobId: null, reaperId: 'reaper-test', sessionId: null, workspaceKey, holder: { pid: own.pid, startedAt: own.startedAt, command: own.command } });
  assert.ok(taken.taken, 'the test holds the reaper lease as a reaper in its pass would');
  process.kill(workerPid, 'SIGSTOP');
  const output = cancelJob(runtime, jobId);
  assert.equal(output.status, 0, output.stderr);
  const requests = listReapRequests(runtime.stateRoot, workspaceKey);
  assert.ok(requests.some((request) => request.jobId === jobId && request.workspaceKey === workspaceKey), JSON.stringify(requests));
  assert.equal(readJson(join(dir, 'reap.json')), undefined, 'no second reaper wrote a record while the lease was held');
  process.kill(workerPid, 'SIGCONT');
  assert.equal((await terminalResult(dir, 45_000)).outcome.state, 'cancelled', 'the resumed worker meets the cancel record');
  assert.deepEqual(await settleLeaks(runtime), []);
});

test('Sandbox stops (name-signal part): cancel with SANDBOX_RUNTIME=1 stops with sandbox_retry before cancel.json', { skip: !POSIX }, async (t) => {
  const runtime = bRuntime(t, { fixture: '1.5.25/B-e25-quiet', shorter: FAST });
  await holdRunSlots(runtime);
  const { jobId, dir } = launchReview(runtime);
  assert.ok(await waitFor(() => readJson(join(dir, 'state.json'))?.phase === 'waiting-for-slot', 5000));
  const output = cancelJob(runtime, jobId, { SANDBOX_RUNTIME: '1' });
  assert.equal(output.status, 1);
  assert.match(output.stdout, /^sandbox_retry: /);
  assert.equal(readJson(join(dir, 'cancel.json')), undefined, 'the stop came before the cancel record');
  const outside = cancelJob(runtime, jobId);
  assert.equal(outside.status, 0, outside.stderr);
  assert.equal((await terminalResult(dir)).outcome.state, 'cancelled');
  assert.deepEqual(await settleLeaks(runtime), []);
});
