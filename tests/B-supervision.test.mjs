// SPDX-License-Identifier: Apache-2.0
/** @file Checks the pure supervision policy: bounds, liveness, stop plans, containment plans, ledger origins, provenance and parentage. */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  bounds,
  containmentPlan,
  ledgerAdditions,
  livenessVerdict,
  liveToolCount,
  parentageTie,
  parseShorterBounds,
  printTimeoutOf,
  sameIdentity,
  stopPlan,
  workerProvenance,
} from '../plugins/agy/scripts/lib/supervision.mjs';
import { forAll } from './generators.mjs';

const MIN = 60_000;
const id = (pid, startedAt = `t${pid}`, command = 'node') => ({ pid, startedAt, command });
const entry = (pid, parentPid, pgid, startedAtMs = 0, precision = 1000) => ({ identity: id(pid), parentPid, pgid, startedAtMs, startPrecisionMs: precision });
const censusOf = (entries, platform = 'darwin', takenAtMs = 100_000) => ({ platform, source: 'ps', takenAtMs, entries, error: null });
const ledgerEntry = (pid, origin, pgid = pid, openStep = null) => ({ identity: id(pid), parentPid: 1, pgid, origin, firstSeenAt: '2026-12-09T00:00:00.000Z', openStep });

test('bounds give each job class its quiet threshold, class cap, turn limit and backstop', () => {
  const cases = [
    [['review', 'review-read-only'], 'review', 8, 30],
    [['task', 'task-read-only'], 'task-read-only', 8, 30],
    [['task', 'task-write'], 'task-write', 12, 60],
    [['gate', 'review-read-only'], 'stop-gate', 8, 9],
    [['seed', 'transfer-seed'], 'transfer-seed', 8, 6],
  ];
  for (const [[kind, profile], jobClass, quiet, cap] of cases) {
    const limits = bounds(kind, profile);
    assert.equal(limits.jobClass, jobClass);
    assert.equal(limits.quietThresholdMs, quiet * MIN, jobClass);
    assert.equal(limits.classCapMs, cap * MIN, jobClass);
    assert.equal(limits.turnLimitMs, (cap - 3) * MIN, jobClass);
    assert.equal(limits.printTimeout, `${cap - 3}m`, jobClass);
    assert.equal(limits.backstopMs, limits.turnLimitMs + 2 * MIN, jobClass);
    assert.ok(limits.backstopMs < limits.classCapMs, `${jobClass}: the backstop leaves time for the stop sequence`);
  }
});

test('bounds give the startup, gate, queue, ticket, reaper and census entries', () => {
  const review = bounds('review', 'review-read-only');
  assert.deepEqual(review.startup, { boundMs: 35_000, localProbeBoundMs: 10_000, helperGraceMs: 5000, startupGraceMs: 5000, pipeDrainMs: 2000 });
  assert.deepEqual([review.queueBoundMs, review.gateSlotWaitMs, review.prepareBoundMs, review.waiterWatchMs, review.ticket], [30 * MIN, null, null, null, null]);
  const gate = bounds('gate', 'review-read-only');
  assert.deepEqual([gate.queueBoundMs, gate.gateSlotWaitMs, gate.prepareBoundMs, gate.waiterWatchMs], [null, 2000, 30_000, 5000]);
  assert.deepEqual(bounds('task', 'task-write').ticket, { expiryMs: 10 * MIN, retentionMs: 60 * MIN, launchGraceMs: 20_000 });
  assert.deepEqual(review.reaper, { passMs: 120_000, requestPollMs: 2000, leaseStaleMs: 150_000, attempts: 3 });
  assert.deepEqual([review.census.commandWorkMs, review.census.otherMs], [2000, 15_000]);
  const windows = bounds('review', 'review-read-only', { platform: 'win32' });
  assert.deepEqual([windows.census.commandWorkMs, windows.census.otherMs], [10_000, 30_000]);
  assert.deepEqual([review.interruptGraceMs, review.terminateGraceMs, review.descendantGraceMs, review.containmentWaitMs, review.resultToExitMs, review.pipeDrainMs], [10_000, 5000, 5000, 10_000, 35_000, 5000]);
  assert.deepEqual([review.heartbeatMs, review.heartbeatStaleMs, review.wedgeRereadMs, review.cancelWatchMs, review.cancelAckMs, review.cancelCompletionMs], [5000, 60_000, 15_000, 500, 5000, 45_000]);
});

test('shorter bounds only ever shorten a bound', () => {
  forAll(300, 31, (random) => {
    const value = Math.floor(random() * 4 * 3_600_000) - 1000;
    const shorter = parseShorterBounds(JSON.stringify({ quietThresholdMs: value, 'startup.boundMs': value, 'reaper.leaseStaleMs': value, classCapMs: value }));
    const base = bounds('task', 'task-write');
    const limits = bounds('task', 'task-write', { shorter });
    for (const [left, right] of [
      [limits.quietThresholdMs, base.quietThresholdMs],
      [limits.startup.boundMs, base.startup.boundMs],
      [limits.reaper.leaseStaleMs, base.reaper.leaseStaleMs],
      [limits.classCapMs, base.classCapMs],
      [limits.turnLimitMs, base.turnLimitMs],
      [limits.backstopMs, base.backstopMs],
    ]) {
      assert.ok(left > 0 && left <= right, `${left} <= ${right}`);
    }
  });
  assert.deepEqual(parseShorterBounds('not json'), {});
  assert.deepEqual(parseShorterBounds('[1]'), {});
  assert.equal(printTimeoutOf(90_000), '90s');
  assert.equal(printTimeoutOf(27 * MIN), '27m');
});

const limits = bounds('review', 'review-read-only');
const running = (overrides = {}) => ({
  bounds: limits,
  agyAlive: true,
  spawnedAtMs: 0,
  promptSent: true,
  userInputAtMs: 1000,
  signInPrompt: false,
  lastEventAtMs: 2000,
  resultAtMs: null,
  openSteps: [],
  liveToolProcesses: 0,
  quietSinceMs: 0,
  roots: { rootMarker: true, jobFolder: true, workspaceRoot: true },
  waiterAlive: null,
  cancelRequested: false,
  ...overrides,
});
const commandStep = { index: 2, toolName: 'run_command', commandTool: true, openedAtMs: 1500 };
const readStep = { index: 3, toolName: 'read_file', commandTool: false, openedAtMs: 1500 };

test('liveness: an event within the threshold, an open non-command step and a live tool process each hold the run', () => {
  assert.equal(livenessVerdict(running(), 2000 + limits.quietThresholdMs - 1).busy, 'event');
  const open = livenessVerdict(running({ openSteps: [readStep] }), 20 * MIN);
  assert.deepEqual([open.busy, open.busyTool, open.quietSinceMs, open.stop], ['open_step', 'read_file', null, null]);
  const tool = livenessVerdict(running({ openSteps: [commandStep], liveToolProcesses: 1 }), 20 * MIN);
  assert.deepEqual([tool.busy, tool.stop], ['tool_process', null]);
});

test('liveness: a quiet run stalls after the threshold, counted from the later of the last event and the end of the last source', () => {
  const quiet = livenessVerdict(running(), 2000 + limits.quietThresholdMs);
  assert.deepEqual([quiet.busy, quiet.quietSinceMs, quiet.stop, quiet.stopSource], [null, 2000, 'stalled', 'quiet']);
  const deadCommand = livenessVerdict(running({ openSteps: [commandStep], liveToolProcesses: 0, quietSinceMs: 5000 }), 5000 + limits.quietThresholdMs);
  assert.equal(deadCommand.stop, 'stalled');
  const justReleased = livenessVerdict(running({ quietSinceMs: null }), 20 * MIN);
  assert.deepEqual([justReleased.quietSinceMs, justReleased.stop], [20 * MIN, null]);
});

test('liveness: startup, backstop, result wait, roots, cancel and waiter start their own stops', () => {
  assert.deepEqual(pick(livenessVerdict(running({ userInputAtMs: null, lastEventAtMs: 100 }), limits.startup.boundMs)), ['startup', 'startup_bound']);
  assert.deepEqual(pick(livenessVerdict(running({ userInputAtMs: null, signInPrompt: true }), 10)), ['startup', 'sign_in_prompt']);
  assert.deepEqual(pick(livenessVerdict(running({ openSteps: [readStep] }), limits.backstopMs)), ['timeout', 'backstop']);
  assert.deepEqual(pick(livenessVerdict(running({ resultAtMs: 3000, lastEventAtMs: 3000 }), 3000 + limits.resultToExitMs)), ['result_wait', 'result_wait']);
  assert.deepEqual(pick(livenessVerdict(running({ roots: { rootMarker: false, jobFolder: true, workspaceRoot: true } }), 3000)), ['root_vanished', 'root']);
  assert.deepEqual(pick(livenessVerdict(running({ roots: { rootMarker: true, jobFolder: true, workspaceRoot: false } }), 3000)), ['workspace_removed', 'workspace']);
  assert.deepEqual(pick(livenessVerdict(running({ cancelRequested: true }), 3000)), ['cancel', 'cancel']);
  assert.deepEqual(pick(livenessVerdict(running({ waiterAlive: false }), 3000)), ['gate_abandoned', 'waiter']);
  assert.deepEqual(pick(livenessVerdict(running({ agyAlive: false, cancelRequested: true }), 3000)), ['cancel', 'cancel']);
  assert.deepEqual(pick(livenessVerdict(running({ agyAlive: false }), 60 * MIN)), [null, null]);
});

function pick(verdict) {
  return [verdict.stop, verdict.stopSource];
}

test('liveness: across generated fact combinations a holding source never stalls and a stall needs quiet past the threshold', () => {
  forAll(2000, 41, (random) => {
    const steps = [commandStep, readStep].filter(() => random() < 0.5);
    const lastEventAtMs = random() < 0.2 ? null : Math.floor(random() * 30 * MIN);
    const quietSinceMs = random() < 0.2 ? null : Math.floor(random() * 30 * MIN);
    const facts = running({ openSteps: steps, liveToolProcesses: random() < 0.5 ? 0 : 1, lastEventAtMs, quietSinceMs, userInputAtMs: 1000 });
    const now = Math.floor(random() * 40 * MIN);
    const verdict = livenessVerdict(facts, now);
    const holding = steps.some((step) => !step.commandTool) || (steps.some((step) => step.commandTool) && facts.liveToolProcesses > 0);
    if (holding) assert.notEqual(verdict.stop, 'stalled');
    if (verdict.stop === 'stalled') assert.ok(now - verdict.quietSinceMs >= limits.quietThresholdMs);
    if (!holding && verdict.stop === null && now < limits.backstopMs) assert.ok(now - verdict.quietSinceMs < limits.quietThresholdMs);
    assert.equal(verdict.quietSinceMs === null, holding);
  });
});

test('stop plans: POSIX graduates SIGINT, SIGTERM and SIGKILL with the graces; the startup stop starts at the leader; Windows kills the tree', () => {
  const posix = stopPlan({ protocolCancel: false }, 'darwin', limits);
  assert.deepEqual(posix.steps.map((step) => [step.method, step.target, step.signal, step.graceMs]), [
    ['interrupt', 'group', 'SIGINT', 10_000],
    ['terminate', 'group', 'SIGTERM', 5000],
    ['kill', 'group', 'SIGKILL', 0],
  ]);
  assert.deepEqual(posix.startupSteps.map((step) => [step.target, step.signal, step.graceMs]), [
    ['leader', 'SIGINT', 5000],
    ['group', 'SIGINT', 5000],
    ['group', 'SIGKILL', 0],
  ]);
  assert.equal(posix.containment, 'group');
  const windows = stopPlan({ protocolCancel: false }, 'win32', limits);
  assert.deepEqual([windows.steps.map((step) => step.target), windows.startupSteps.map((step) => step.target), windows.containment], [['tree'], ['tree'], 'tree']);
  assert.equal(stopPlan({ protocolCancel: true }, 'linux', limits).steps[0].method, 'protocol');
});

test('containment plans target only live entries with their recorded identity, one signal per group', () => {
  const ledger = [ledgerEntry(10, 'agy', 10), ledgerEntry(11, 'early', 10), ledgerEntry(12, 'tool', 12), ledgerEntry(13, 'tool', 13), ledgerEntry(14, 'other', 14)];
  const census = censusOf([entry(11, 1, 10), entry(12, 1, 12), { ...entry(13, 1, 13), identity: id(13, 'reused') }]);
  const plan = containmentPlan(ledger, census);
  assert.deepEqual(plan.groups.map((group) => group.pgid).toSorted(), [10, 12]);
  assert.deepEqual(plan.gone.map((gone) => gone.identity.pid).toSorted(), [10, 13, 14]);
  assert.deepEqual(plan.unverified, []);
  assert.deepEqual(plan.trees, []);
  const windows = containmentPlan(ledger, censusOf(census.entries.map((one) => ({ ...one, pgid: null })), 'win32'));
  assert.deepEqual([windows.groups, windows.trees.map((tree) => tree.pid).toSorted()], [[], [11, 12]]);
});

test('containment plans of a reaper signal only entries that its census ties to a verified agy process', () => {
  const agy = id(20);
  const census = censusOf([entry(20, 1, 20), entry(21, 20, 21), entry(22, 21, 22), entry(30, 1, 30)]);
  const ledger = [ledgerEntry(21, 'tool'), ledgerEntry(22, 'other'), ledgerEntry(30, 'tool')];
  const plan = containmentPlan(ledger, census, [agy]);
  assert.deepEqual(plan.live.map((one) => one.identity.pid).toSorted(), [21, 22]);
  assert.deepEqual(plan.unverified.map((one) => one.identity.pid), [30]);
  assert.deepEqual(containmentPlan(ledger, census, []).unverified.length, 3);
  assert.ok(parentageTie(census.entries[2], census, [agy]));
  assert.ok(!parentageTie(census.entries[3], census, [agy]));
  assert.ok(!parentageTie(census.entries[2], census, [id(20, 'other start')]), 'a reused agy pid ties nothing');
  const loop = censusOf([entry(40, 41, 40), entry(41, 40, 41)]);
  assert.ok(!parentageTie(loop.entries[0], loop, [agy]), 'a parent loop ends the walk');
});

test('the ledger takes descendants of agy and members of recorded groups with their origin', () => {
  const agy = id(50);
  const census = (entries, takenAtMs) => censusOf([entry(50, 9, 50, 0), ...entries], 'linux', takenAtMs);
  const run = (firstToolStepAtMs, openSteps = []) => ({ agy, firstToolStepAtMs, openSteps, at: '2026-12-09T00:00:00.000Z' });
  const atSpawn = ledgerAdditions([], census([entry(51, 50, 50, 100, 10)], 200), run(null));
  assert.deepEqual(atSpawn.map((one) => [one.identity.pid, one.origin]), [[50, 'agy'], [51, 'early']]);
  const command = { index: 2, toolName: 'run_command', commandTool: true, openedAtMs: 5000 };
  const tool = ledgerAdditions(atSpawn, census([entry(51, 50, 50, 100, 10), entry(52, 50, 52, 5100, 10), entry(53, 51, 53, 5200, 10)], 6000), run(4000, [command]));
  assert.deepEqual(tool.map((one) => [one.identity.pid, one.origin, one.openStep?.index ?? null]), [[52, 'tool', 2], [53, 'other', null]]);
  const adopted = ledgerAdditions([...atSpawn, ...tool], censusOf([entry(54, 1, 52, 7000, 10)], 'linux', 8000), run(4000, []));
  assert.deepEqual(adopted.map((one) => [one.identity.pid, one.origin]), [[54, 'other']], 'a process in a recorded group joins after pid 1 adopted it');
  const lateInit = ledgerAdditions(atSpawn, census([entry(51, 50, 50, 100, 10), entry(55, 50, 55, 5100, 10)], 4500), run(4000, [command]));
  assert.deepEqual(lateInit.map((one) => one.origin), ['tool'], 'a census that started before the step was read still judges by start time');
  const beforeRead = ledgerAdditions(atSpawn, census([entry(56, 50, 56, 4950, 10)], 6000), run(4000, [command]));
  assert.deepEqual(beforeRead.map((one) => one.origin), ['tool'], 'a tool process that starts just before its step event is read counts as a tool process');
  const beforeTools = ledgerAdditions(atSpawn, census([entry(57, 50, 57, 3000, 10)], 6000), run(4000, [command]));
  assert.deepEqual(beforeTools.map((one) => one.origin), ['early'], 'a process that started before the first tool step is early');
  assert.deepEqual(ledgerAdditions(atSpawn, { ...census([], 1), error: 'ps failed' }, run(null)), []);
  const stranger = ledgerAdditions(atSpawn, census([entry(60, 1, 60, 5100, 10)], 6000), run(4000, [command]));
  assert.deepEqual(stranger, [], 'an unrelated process never joins');
  assert.equal(liveToolCount([...atSpawn, ...tool], census([entry(52, 50, 52, 5100, 10)], 6000), [command]), 1);
  assert.equal(liveToolCount([...atSpawn, ...tool], census([], 6000), [command]), 0);
});

test('worker provenance needs the companion worker subcommand with the exact state root and job id', () => {
  const job = { stateRoot: '/data/agy-x/state', jobId: 'review-abc-1' };
  const line = (rest) => ({ identity: id(70), commandLine: `/usr/bin/node /plugin/scripts/agy-companion.mjs worker ${rest}` });
  assert.ok(workerProvenance(line('--state-root /data/agy-x/state --job review-abc-1'), job));
  assert.ok(!workerProvenance(line('--state-root /data/agy-x/state --job review-abc-12'), job), 'a longer job id is another job');
  assert.ok(!workerProvenance(line('--state-root /data/agy-y/state --job review-abc-1'), job));
  assert.ok(!workerProvenance({ identity: id(70), commandLine: 'sleep 100' }, job));
  assert.ok(!workerProvenance({ identity: id(70), commandLine: null }, job));
  assert.ok(sameIdentity(id(1, 'a', 'b'), id(1, 'a', 'b')));
  assert.ok(!sameIdentity(id(1, 'a', 'b'), id(1, 'a', 'c')));
  assert.ok(!sameIdentity(null, id(1)));
});
