// SPDX-License-Identifier: Apache-2.0
/** @file Checks the pure supervision policy: bounds, liveness, stop plans, containment plans, ledger origins and parentage. */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bounds, containmentPlan, ledgerAdditions, livenessVerdict, liveToolCount, parentageTie, sameIdentity, stopPlan } from '../plugins/agy/scripts/lib/supervision.mjs';
import { forAll } from './generators.mjs';

const MIN = 60_000;
const id = (pid, startedAt = `t${pid}`, command = 'node') => ({ pid, startedAt, command });
const entry = (pid, parentPid, pgid, startedAtMs = 0, precision = 1000) => ({ identity: id(pid), parentPid, pgid, startedAtMs, startPrecisionMs: precision });
const censusOf = (entries, platform = 'darwin', takenAtMs = 100_000) => ({ platform, source: 'ps', takenAtMs, entries, error: null });
const ledgerEntry = (pid, origin, pgid = pid, openStep = null) => ({ identity: id(pid), parentPid: 1, pgid, origin, firstSeenMs: 0, openStep });

test('each class of run gets its quiet threshold, and a backstop that leaves the stop sequence time before its cap', () => {
  const classes = [['review', 'review-read-only', 8, 30], ['task', 'task-read-only', 8, 30], ['task', 'task-write', 12, 60], ['gate', 'review-read-only', 8, 9], ['seed', 'transfer-seed', 8, 6]];
  for (const [kind, profile, quiet, cap] of classes) {
    const { quietThresholdMs, printTimeout, backstopMs } = bounds(kind, profile);
    assert.deepEqual([quietThresholdMs, printTimeout, backstopMs], [quiet * MIN, `${cap - 3}m`, (cap - 1) * MIN], kind);
  }
});

test('a shorter bound only ever shortens, and what derives from the time of a run follows it', () => {
  forAll(300, 31, (random) => {
    const value = Math.floor(random() * 4 * 3_600_000) - 1000;
    const base = bounds('task', 'task-write');
    const shorter = bounds('task', 'task-write', { shorter: { quietThresholdMs: value, 'startup.boundMs': value, classCapMs: value } });
    for (const [left, right] of [[shorter.quietThresholdMs, base.quietThresholdMs], [shorter.startup.boundMs, base.startup.boundMs], [shorter.backstopMs, base.backstopMs]]) assert.ok(left > 0 && left <= right, `${left} <= ${right}`);
  });
  assert.equal(bounds('task', 'task-read-only', { shorter: { classCapMs: 270_000 } }).printTimeout, '90s');
  const { startup, census } = bounds('task', 'task-read-only', { shorter: { 'startup.boundMs': 1200, 'census.otherMs': 0 } });
  assert.deepEqual([startup.boundMs, startup.helperGraceMs, census.commandWorkMs, census.otherMs], [1200, 5000, 2000, 15_000]);
  assert.equal(bounds('task', 'task-read-only', { platform: 'win32' }).census.commandWorkMs, 10_000, 'a list of programs takes longer there');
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
  roots: { records: true, folder: true },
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

test('liveness: startup, backstop, result wait, roots and cancel start their own stops', () => {
  assert.deepEqual(pick(livenessVerdict(running({ userInputAtMs: null, lastEventAtMs: 100 }), limits.startup.boundMs)), ['startup', 'startup_bound']);
  assert.deepEqual(pick(livenessVerdict(running({ userInputAtMs: null, signInPrompt: true }), 10)), ['startup', 'sign_in_prompt']);
  assert.deepEqual(pick(livenessVerdict(running({ openSteps: [readStep] }), limits.backstopMs)), ['timeout', 'backstop']);
  assert.deepEqual(pick(livenessVerdict(running({ resultAtMs: 3000, lastEventAtMs: 3000 }), 3000 + limits.resultToExitMs)), ['result_wait', 'result_wait']);
  assert.deepEqual(pick(livenessVerdict(running({ roots: { records: false, folder: true } }), 3000)), ['root_vanished', 'root']);
  assert.deepEqual(pick(livenessVerdict(running({ roots: { records: true, folder: false } }), 3000)), ['workspace_removed', 'workspace']);
  assert.deepEqual(pick(livenessVerdict(running({ cancelRequested: true }), 3000)), ['cancel', 'cancel']);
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
  const partsOf = (steps) => steps.map(({ target, signal, graceMs }) => [target, signal, graceMs]);
  const posix = stopPlan('darwin', limits);
  assert.deepEqual(partsOf(posix.steps), [['group', 'SIGINT', 10_000], ['group', 'SIGTERM', 5000], ['group', 'SIGKILL', 0]]);
  assert.deepEqual(partsOf(posix.startupSteps), [['leader', 'SIGINT', 5000], ['group', 'SIGINT', 5000], ['group', 'SIGKILL', 0]]);
  const windows = stopPlan('win32', limits);
  assert.deepEqual([partsOf(windows.steps), partsOf(windows.startupSteps)], [[['tree', null, 0]], [['tree', null, 0]]]);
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
  const run = (firstToolStepAtMs, openSteps = []) => ({ agy, firstToolStepAtMs, openSteps });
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

test('two reads name the same process only when pid, start time and command agree', () => {
  assert.ok(sameIdentity(id(1, 'a', 'b'), id(1, 'a', 'b')));
  assert.ok(!sameIdentity(id(1, 'a', 'b'), id(1, 'a', 'c')));
  assert.ok(!sameIdentity(null, id(1)));
});
