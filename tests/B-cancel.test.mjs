// SPDX-License-Identifier: Apache-2.0
/** @file Checks the stop side of the cancel chain: the acknowledgment, the stop sequence, escalation, takeover, a dead worker, fan-out and a cancel before agy. */

import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { identity } from '../plugins/agy/scripts/lib/process.mjs';
import { takeLease } from '../plugins/agy/scripts/lib/state-leases.mjs';
import { createExclusive, openRoot } from '../plugins/agy/scripts/lib/state.mjs';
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

const requestCancel = (dir) => createExclusive(join(dir, 'cancel.json'), { schemaVersion: 1, requestedAt: new Date().toISOString(), requestedBy: SESSION });

const toolRunning = async (dir) => {
  const found = await waitFor(() => ledgerOf(dir).some((entry) => entry.origin === 'tool'), 20_000);
  assert.ok(found, `the census recorded the tool process; ledger origins: ${JSON.stringify(ledgerOf(dir).map((entry) => entry.origin))}`);
};

const reap = (runtime, dir) => {
  const request = readJson(join(dir, 'request.json'));
  return runCompanion(runtime, ['reap', '--state-root', runtime.stateRoot, '--workspace', request.workspaceKey, '--job', request.jobId], { timeout: 60_000 });
};

test('IT3 check Cancel on POSIX (stop part): SIGINT first, containment ends the tool group, 0 survivors in 45 s', { skip: !POSIX }, async (t) => {
  const runtime = bRuntime(t, { fixture: '1.5.20/cancel-sp09a', mode: null, shorter: FAST });
  const { dir } = launchReview(runtime);
  await toolRunning(dir);
  // WHY: the fake agy appends its call record only after spawn() returns, which can follow the census that saw the process.
  assert.ok(await waitFor(() => callsOf(runtime).some((call) => call.kind === 'survivor'), 5000), 'the fake recorded the survivor call');
  const survivor = callsOf(runtime).find((call) => call.kind === 'survivor').pid;
  const requested = Date.now();
  requestCancel(dir);
  assert.ok(await waitFor(() => readJson(join(dir, 'state.json'))?.cancelAcknowledgedAt, 1500), 'the worker acknowledges within 1 s');
  const result = await terminalResult(dir, 45_000);
  assert.ok(Date.now() - requested < 45_000);
  assert.deepEqual([result.slot, result.outcome.state], ['6', 'cancelled']);
  assert.deepEqual([result.supervision.stop.trigger, result.supervision.stop.signals[0].signal], ['cancel', 'SIGINT']);
  const drain = readJson(join(dir, 'drain.json'));
  assert.ok(drain.signals.some((signal) => signal.signal === 'SIGTERM' && signal.pid === survivor && signal.sent), 'containment signalled the tool group');
  assert.deepEqual(drain.survivors, []);
  assert.ok(await waitFor(() => !alive(survivor), 5000), 'the survivor ended');
  assert.deepEqual(await settleLeaks(runtime), []);
});

test('IT3 check Escalation: SIGTERM after the interrupt grace, SIGKILL after the terminate grace, drain.json lists every signal', { skip: !POSIX }, async (t) => {
  const runtime = bRuntime(t, { fixture: '1.5.25/B-e26-unknown-open', shorter: FAST });
  const { dir } = launchReview(runtime);
  assert.ok(await waitFor(() => readJson(join(dir, 'state.json'))?.phase === 'review', 10_000));
  requestCancel(dir);
  const result = await terminalResult(dir);
  assert.equal(result.outcome.state, 'cancelled');
  const signals = readJson(join(dir, 'drain.json')).signals;
  assert.deepEqual(signals.slice(0, 3).map((signal) => signal.signal), ['SIGINT', 'SIGTERM', 'SIGKILL']);
  const [interrupt, terminate, kill] = signals.map((signal) => Date.parse(signal.at));
  assert.ok(terminate - interrupt >= 950 && kill - terminate >= 750, `graces ${terminate - interrupt} and ${kill - terminate}`);
  assert.equal(result.facts.exit.signal, 'SIGKILL');
  assert.deepEqual(await settleLeaks(runtime), []);
});

test('IT3 check Cancel before agy (worker part): a cancel during a lease wait ends cancelled without an agy process', { skip: !POSIX }, async (t) => {
  const runtime = bRuntime(t, { fixture: '1.5.25/B-e25-quiet', shorter: FAST });
  openRoot(runtime.stateRoot, { create: true });
  const own = await identity(process.pid);
  for (const key of [1, 2, 3]) {
    takeLease(runtime.stateRoot, { kind: 'run-slot', workspaceKey: 'held-0000000000000000', key }, { jobId: `review-held-${key}`, reaperId: null, sessionId: null, workspaceKey: 'held-0000000000000000', holder: { pid: own.pid, startedAt: own.startedAt, command: own.command } });
  }
  const { dir } = launchReview(runtime);
  assert.ok(await waitFor(() => readJson(join(dir, 'state.json'))?.phase === 'waiting-for-slot', 10_000), 'the job waits in waiting-for-slot');
  requestCancel(dir);
  const result = await terminalResult(dir);
  assert.deepEqual([result.slot, result.outcome.state, result.facts], ['6', 'cancelled', null]);
  assert.ok(readJson(join(dir, 'state.json')).cancelAcknowledgedAt);
  assert.equal(readJson(join(dir, 'state.json')).agy, undefined);
  assert.equal(callsOf(runtime).filter((call) => call.kind === 'stream').length, 0, 'no agy run started');
  assert.deepEqual(await settleLeaks(runtime), []);
});

test('IT3 check Cancel during fan-out (stop part): the child of an open fan-out step ends, 0 survivors', { skip: !POSIX }, async (t) => {
  const runtime = bRuntime(t, { fixture: '1.5.25/B-fanout-cancel', shorter: FAST });
  const { dir } = launchReview(runtime);
  assert.ok(await waitFor(() => callsOf(runtime).some((call) => call.kind === 'child') && ledgerOf(dir).length >= 2, 10_000), 'the subagent child joined the ledger');
  const child = callsOf(runtime).find((call) => call.kind === 'child').pid;
  requestCancel(dir);
  const result = await terminalResult(dir, 45_000);
  assert.equal(result.outcome.state, 'cancelled');
  assert.equal(readJson(join(dir, 'state.json')).subagents.seen, 1);
  assert.deepEqual(readJson(join(dir, 'drain.json')).survivors, []);
  assert.ok(await waitFor(() => !alive(child), 5000), 'the child ended');
  assert.deepEqual(await settleLeaks(runtime), []);
});

test('IT3 check Cancel takeover (stop part): no acknowledgment lets the reaper write reap.json, kill the worker group and stop the run', { skip: !POSIX }, async (t) => {
  const runtime = bRuntime(t, { fixture: '1.5.25/B-tool-group', shorter: FAST });
  const { dir } = launchReview(runtime);
  await toolRunning(dir);
  const { workerPid } = readJson(join(dir, 'launch.json'));
  const agyPid = readJson(join(dir, 'state.json')).agy.pid;
  const tool = callsOf(runtime).find((call) => call.kind === 'child').pid;
  process.kill(workerPid, 'SIGSTOP');
  const requested = Date.now();
  requestCancel(dir);
  const run = reap(runtime, dir);
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual([readJson(join(dir, 'reap.json')).state, readJson(join(dir, 'reap.json')).failureClass], ['cancelled', null]);
  assert.ok(await waitFor(() => !alive(workerPid) && !alive(agyPid) && !alive(tool), 5000), 'the worker, agy and the tool process ended');
  const drain = readJson(join(dir, 'reap-drain.json'));
  assert.deepEqual([drain.owner, drain.survivors, drain.unverified], ['reaper', [], []]);
  assert.ok(drain.signals.some((signal) => signal.signal === 'SIGINT' && signal.pid === agyPid));
  assert.ok(Date.now() - requested < 45_000);
  assert.equal(readJson(join(runtime.stateRoot, 'live', `${readJson(join(dir, 'request.json')).jobId}.json`)), undefined, 'the reaper removed the live entry');
  assert.deepEqual(await settleLeaks(runtime), []);
});

test('IT3 check Cancel with a dead worker (stop part): the reaper verifies agy, stops it and contains its descendants, 0 survivors', { skip: !POSIX }, async (t) => {
  const runtime = bRuntime(t, { fixture: '1.5.25/B-tool-group', shorter: FAST });
  const { dir } = launchReview(runtime);
  await toolRunning(dir);
  const { workerPid } = readJson(join(dir, 'launch.json'));
  const agyPid = readJson(join(dir, 'state.json')).agy.pid;
  process.kill(workerPid, 'SIGKILL');
  assert.ok(await waitFor(() => !alive(workerPid), 3000));
  requestCancel(dir);
  createExclusive(join(dir, 'reap.json'), { schemaVersion: 1, state: 'cancelled', failureClass: null, at: new Date().toISOString(), evidence: { workerPid, workerAlive: false } });
  const run = reap(runtime, dir);
  assert.equal(run.status, 0, run.stderr);
  const drain = readJson(join(dir, 'reap-drain.json'));
  assert.deepEqual(drain.survivors, []);
  assert.ok(drain.signals.some((signal) => signal.pid === agyPid && signal.sent));
  assert.ok(await waitFor(() => !alive(agyPid), 5000), 'agy ended');
  assert.ok(readJson(join(dir, 'reap-attempt-1.json')), 'the attempt is recorded');
  assert.deepEqual(await settleLeaks(runtime), []);
});
