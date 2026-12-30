// SPDX-License-Identifier: Apache-2.0
/** @file Checks the worker supervision loop against the fake agy: stalls, busy evidence, caps, vanished roots, startup stops, containment, lease waits and view facts. */

import assert from 'node:assert/strict';
import { closeSync, fstatSync, openSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { identity } from '../plugins/agy/scripts/lib/process.mjs';
import { takeLease } from '../plugins/agy/scripts/lib/state-leases.mjs';
import { openRoot } from '../plugins/agy/scripts/lib/state.mjs';
import { POSIX, bRuntime, callsOf, launchReview, ledgerOf, namesIn, settleLeaks, terminalResult } from './B-hermetic.test.mjs';
import { alive, readJson, waitFor } from './runtime-fixture.mjs';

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
});

const drainOf = (dir) => readJson(join(dir, 'drain.json'));
const signalNames = (signals) => signals.map((signal) => signal.signal);

test('E25: a review quiet past the threshold, no open step and no tool process, ends stalled', { skip: !POSIX }, async (t) => {
  const runtime = bRuntime(t, { fixture: '1.5.25/B-e25-quiet', shorter: { ...FAST, quietThresholdMs: 1500 } });
  const { dir } = launchReview(runtime);
  const result = await terminalResult(dir);
  assert.equal(result.slot, '7:supervision');
  assert.equal(result.outcome.failureClass, 'stalled');
  assert.deepEqual([result.supervision.stop.trigger, result.supervision.stop.source, result.supervision.stop.phase], ['stalled', 'quiet', 'after_prompt']);
  assert.equal(result.supervision.stop.signals[0].signal, 'SIGINT');
  assert.equal(result.facts.conversationId, '00000000-0000-4000-8000-000000000001');
  assert.deepEqual(drainOf(dir).survivors, []);
  assert.deepEqual(await settleLeaks(runtime), []);
});

test('E26: an open unknown-tool step that ignores the print timeout meets the backstop: timeout', { skip: !POSIX }, async (t) => {
  const runtime = bRuntime(t, { fixture: '1.5.25/B-e26-unknown-open', shorter: { ...FAST, quietThresholdMs: 1000, backstopMs: 2500, classCapMs: 15_000 } });
  const { dir } = launchReview(runtime);
  const result = await terminalResult(dir);
  assert.equal(result.slot, '7:supervision');
  assert.equal(result.outcome.failureClass, 'timeout');
  assert.equal(result.supervision.stop.source, 'backstop');
  assert.deepEqual(signalNames(result.supervision.stop.signals), ['SIGINT', 'SIGTERM', 'SIGKILL']);
  assert.equal(result.facts.exit.signal, 'SIGKILL');
  const spawned = Date.parse(result.supervision.deadlines.spawnedAt);
  assert.ok(Date.parse(result.completedAt) - spawned < 15_000, 'the job ends before the class cap');
  assert.ok(callsOf(runtime).filter((call) => call.kind === 'signal').every((call) => call.ignored), 'the fake ignored SIGINT and SIGTERM');
  assert.deepEqual(drainOf(dir).survivors, []);
  assert.deepEqual(await settleLeaks(runtime), []);
});

test('IT3 check Silent tool call: an open command step with a live tool process outlasts the quiet threshold with 0 signals', { skip: !POSIX }, async (t) => {
  const runtime = bRuntime(t, { fixture: '1.5.25/B-silent-tool', shorter: { ...FAST, quietThresholdMs: 1200 } });
  const { dir } = launchReview(runtime);
  const result = await terminalResult(dir);
  // WHY: a read-only review that reaches a command step fails by the read-only rule; the supervision facts still show no stop.
  assert.deepEqual([result.outcome.state, result.outcome.failureClass], ['failed', 'read_only_violation']);
  assert.equal(result.supervision.stop, null);
  assert.deepEqual(drainOf(dir).signals, []);
  const tool = ledgerOf(dir).find((entry) => entry.origin === 'tool');
  assert.ok(tool, 'the census recorded the tool process');
  assert.deepEqual(tool.openStep, { index: 2, toolName: 'run_command' });
  assert.deepEqual(await settleLeaks(runtime), []);
});

/**
 * Reads the start of the quiet period that ended in the stop of a run: the last agy event before the stop, or the spawn when none came.
 *
 * A stall delay counts from there and not from the startup of the companion or the worker, which a
 * loaded machine slows. Notices come from stderr and start no quiet period.
 *
 * @param {string} dir - The job folder.
 * @param {object} result - The result record of the run, with its supervision facts.
 * @returns {number} The start of the quiet period in epoch milliseconds.
 */
const quietStartOf = (dir, result) => {
  const stopMs = Date.parse(result.supervision.stop.at);
  const eventTimes = readFileSync(join(dir, 'events.ndjson'), 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line))
    .filter((entry) => entry.event && entry.event.kind !== 'notice')
    .map((entry) => Date.parse(entry.at))
    .filter((atMs) => atMs <= stopMs);
  return Math.max(Date.parse(result.supervision.deadlines.spawnedAt), ...eventTimes);
};

// WHY: the read-only rule precedes the supervision rule, so a review whose command step ran fails with read_only_violation after the stall stop.
const stalls = [
  ['an open run_command step whose process ended', '1.5.25/B-dead-command', 'read_only_violation'],
  ['a daemon whose command step reached DONE', '1.5.25/B-daemon', 'read_only_violation'],
  ['a quiet run beside an MCP server and its child that started before the first step', '1.5.25/B-mcp-early', 'stalled'],
];

for (const [label, fixture, failureClass] of stalls) {
  test(`IT3 check Stall: ${label} ends stalled and containment leaves 0 survivors`, { skip: !POSIX }, async (t) => {
    const runtime = bRuntime(t, { fixture, shorter: { ...FAST, quietThresholdMs: 1500 } });
    const { dir } = launchReview(runtime);
    const result = await terminalResult(dir);
    assert.equal(result.outcome.failureClass, failureClass);
    assert.deepEqual([result.supervision.stop.trigger, result.supervision.stop.source], ['stalled', 'quiet']);
    const delayMs = Date.parse(result.supervision.stop.at) - quietStartOf(dir, result);
    assert.ok(delayMs < 1500 + 4000, `no early or tool process delayed the stall stop: ${delayMs} ms after the quiet period began`);
    assert.deepEqual(drainOf(dir).survivors, []);
    assert.deepEqual(await settleLeaks(runtime), []);
  });
}

test('IT3 check Stall: MCP servers that start before the first step join the ledger as early', { skip: !POSIX }, async (t) => {
  const runtime = bRuntime(t, { fixture: '1.5.25/B-mcp-early', shorter: { ...FAST, quietThresholdMs: 1500 } });
  const { dir } = launchReview(runtime);
  await terminalResult(dir);
  const children = callsOf(runtime).filter((call) => call.kind === 'child').map((call) => call.pid);
  const ledger = ledgerOf(dir);
  assert.ok(children.length > 0);
  for (const pid of children) assert.equal(ledger.find((entry) => entry.identity.pid === pid)?.origin, 'early', `pid ${pid}`);
  assert.ok(ledger.filter((entry) => entry.origin === 'early').length >= 2, 'the MCP child joined too');
  assert.ok(await waitFor(() => ledger.filter((entry) => entry.origin === 'early').every((entry) => !alive(entry.identity.pid)), 5000), 'the group stop and containment ended the MCP processes');
  assert.deepEqual(drainOf(dir).survivors, []);
  assert.deepEqual(await settleLeaks(runtime), []);
});

test('IT3 check Caps: a backstop end and a startup stop each reach the terminal state with 0 survivors', { skip: !POSIX }, async (t) => {
  const runtime = bRuntime(t, { fixture: '1.5.25/B-e26-unknown-open', shorter: { ...FAST, backstopMs: 1500, classCapMs: 12_000 } });
  const { dir } = launchReview(runtime);
  const result = await terminalResult(dir);
  assert.equal(result.outcome.failureClass, 'timeout');
  assert.ok(Date.parse(result.completedAt) < Date.parse(result.supervision.deadlines.classCapAt), 'the job ends before the class cap');
  assert.deepEqual(drainOf(dir).survivors, []);
  assert.deepEqual(await settleLeaks(runtime), []);
});

test('E30: a repository root that vanishes during a review ends it with workspace_removed', { skip: !POSIX }, async (t) => {
  const runtime = bRuntime(t, { fixture: '1.5.25/B-e25-quiet', shorter: FAST });
  const { dir } = launchReview(runtime);
  assert.ok(await waitFor(() => readJson(join(dir, 'state.json'))?.phase === 'review', 10_000), 'the review runs');
  rmSync(runtime.repo, { recursive: true, force: true });
  const result = await terminalResult(dir);
  assert.equal(result.slot, '7:supervision');
  assert.equal(result.outcome.failureClass, 'workspace_removed');
  assert.equal(result.supervision.stop.source, 'workspace');
  assert.deepEqual(await settleLeaks(runtime), []);
});

test('IT3 check Vanished roots: a removed data folder ends agy and its descendants and the worker exits without a write', { skip: !POSIX }, async (t) => {
  const runtime = bRuntime(t, { fixture: '1.5.25/B-tool-group', shorter: FAST });
  const { dir } = launchReview(runtime);
  assert.ok(await waitFor(() => ledgerOf(dir).some((entry) => entry.origin === 'tool'), 20_000), 'the tool process is in the ledger');
  const { workerPid } = readJson(join(dir, 'launch.json'));
  const agyPid = readJson(join(dir, 'state.json')).agy.pid;
  const toolPid = callsOf(runtime).find((call) => call.kind === 'child').pid;
  const removed = Date.now();
  rmSync(runtime.data, { recursive: true, force: true });
  assert.ok(await waitFor(() => !alive(agyPid) && !alive(toolPid), 10_000), 'agy and its tool process end within 10 s');
  assert.ok(await waitFor(() => !alive(workerPid), 10_000), 'the worker exits');
  assert.ok(Date.now() - removed < 12_000);
  assert.equal(readJson(join(dir, 'state.json')), undefined, 'the worker wrote nothing into the removed folder');
  assert.deepEqual(await settleLeaks(runtime), []);
});

const startupHangs = [
  ['before init', '1.5.25/B-startup-before-init', 'spawn'],
  ['after init', '1.5.25/B-startup-after-init', 'user_event'],
  ['after the user event', '1.5.25/B-startup-after-prompt', 'user_event'],
];

for (const [label, fixture, milestone] of startupHangs) {
  test(`IT5 check Startup bound: a hang ${label} meets the startup stop at the bound`, { skip: !POSIX }, async (t) => {
    const runtime = bRuntime(t, { fixture, shorter: { ...FAST, 'startup.boundMs': 1500, 'startup.helperGraceMs': 600, 'startup.startupGraceMs': 600, 'startup.pipeDrainMs': 500 } });
    const { dir } = launchReview(runtime);
    const result = await terminalResult(dir);
    const stop = result.supervision.stop;
    assert.deepEqual([stop.trigger, stop.source], ['startup', 'startup_bound']);
    assert.equal(result.supervision.startupStop.milestone, milestone);
    const spawned = Date.parse(result.supervision.deadlines.spawnedAt);
    const stoppedAfter = Date.parse(stop.at) - spawned;
    assert.ok(stoppedAfter >= 1500 && stoppedAfter < 1500 + 1500, `the stop starts at the bound, after ${stoppedAfter} ms`);
    assert.deepEqual([stop.signals[0].signal, stop.signals[0].target], ['SIGINT', 'leader']);
    assert.ok(Date.parse(result.completedAt) - spawned < 1500 + 3 * 600 + 4000, 'the job ends within the startup worst case');
    assert.deepEqual(await settleLeaks(runtime), []);
  });
}

test('IT5 check Startup stop: SIGINT to agy, then SIGINT to its group after the helper grace, then SIGKILL', { skip: !POSIX }, async (t) => {
  const runtime = bRuntime(t, { fixture: '1.5.25/B-startup-stubborn', shorter: { ...FAST, 'startup.boundMs': 1000, 'startup.helperGraceMs': 700, 'startup.startupGraceMs': 700, 'startup.pipeDrainMs': 500 } });
  const { dir } = launchReview(runtime);
  const result = await terminalResult(dir);
  const signals = result.supervision.stop.signals;
  assert.deepEqual(signals.map((signal) => [signal.signal, signal.target]), [['SIGINT', 'leader'], ['SIGINT', 'group'], ['SIGKILL', 'group']]);
  const gaps = signals.slice(1).map((signal, at) => Date.parse(signal.at) - Date.parse(signals[at].at));
  assert.ok(gaps.every((gap) => gap >= 600), `each step waits its grace: ${gaps}`);
  assert.equal(result.facts.exit.signal, 'SIGKILL');
  assert.equal(drainOf(dir).end, 'stop');
  assert.deepEqual(await settleLeaks(runtime), []);
});

test("IT3 check Helper in agy's group: a helper that exits within the containment wait gets no signal", { skip: !POSIX }, async (t) => {
  const runtime = bRuntime(t, { fixture: '1.5.25/B-helper-brief', shorter: { ...FAST, containmentWaitMs: 4000 } });
  const { dir } = launchReview(runtime);
  const result = await terminalResult(dir);
  assert.equal(result.outcome.state, 'completed');
  const drain = drainOf(dir);
  assert.deepEqual([drain.end, drain.signals, drain.survivors], ['natural', [], []]);
  assert.deepEqual(await settleLeaks(runtime), []);
});

test("IT3 check Helper in agy's group: a helper that stays is contained and drain.json lists the group signal", { skip: !POSIX }, async (t) => {
  const runtime = bRuntime(t, { fixture: '1.5.25/B-helper-stays', shorter: { ...FAST, containmentWaitMs: 1000 } });
  const { dir } = launchReview(runtime);
  const result = await terminalResult(dir);
  assert.equal(result.outcome.state, 'completed');
  const drain = drainOf(dir);
  const agyPid = readJson(join(dir, 'state.json')).agy.pid;
  assert.ok(drain.signals.some((signal) => signal.signal === 'SIGTERM' && signal.pgid === agyPid && signal.sent), 'containment signalled agy group');
  assert.deepEqual(drain.survivors, []);
  assert.deepEqual(await settleLeaks(runtime), []);
});

const holdRunSlots = async (runtime, count) => {
  openRoot(runtime.stateRoot, { create: true });
  const own = await identity(process.pid);
  const holder = { pid: own.pid, startedAt: own.startedAt, command: own.command };
  for (let key = 1; key <= count; key += 1) {
    const taken = takeLease(runtime.stateRoot, { kind: 'run-slot', workspaceKey: 'held-0000000000000000', key }, { jobId: `review-held-${key}`, reaperId: null, sessionId: null, workspaceKey: 'held-0000000000000000', holder });
    assert.ok(taken.taken);
  }
};

test('E29: a review that waits for a run slot past the queue bound fails with preparation_failed', { skip: !POSIX }, async (t) => {
  const runtime = bRuntime(t, { fixture: '1.5.25/B-e25-quiet', shorter: { ...FAST, queueBoundMs: 1500 } });
  await holdRunSlots(runtime, 3);
  const { dir } = launchReview(runtime);
  assert.ok(await waitFor(() => readJson(join(dir, 'state.json'))?.phase === 'waiting-for-slot', 5000), 'the job waits in waiting-for-slot');
  assert.deepEqual(readJson(join(dir, 'state.json')).waitingFor.holders.toSorted(), ['review-held-1', 'review-held-2', 'review-held-3']);
  const result = await terminalResult(dir);
  assert.equal(result.slot, '1b');
  assert.deepEqual([result.outcome.state, result.outcome.failureClass], ['failed', 'preparation_failed']);
  assert.deepEqual([result.supervision.leaseWait.bound, result.supervision.leaseWait.exceeded, result.supervision.leaseWait.wanted], ['queue', true, 'run-slot']);
  assert.equal(readJson(join(dir, 'state.json')).agy, undefined, 'no agy process started');
  assert.deepEqual(await settleLeaks(runtime), []);
});

// WHY: the view facts are rewritten at most once per second within one phase.
const VIEW_WRITE_GAP_MS = 1000;
// WHY: a write time is the mtime of the written file, which the file system stamps at its own granularity, a few ms after the worker reads its clock.
const WRITE_TIME_TOLERANCE_MS = 50;

/**
 * Reads the write of the current state.json: its inode, its mtime and its phase, all from one open file.
 *
 * Each write replaces state.json by a rename, so a new inode and mtime mark a write, and the mtime
 * is the time of the write. The `updatedAt` stamp is the time of the last save instead, which a
 * throttled write carries up to one event later.
 *
 * @param {string} path - The path of state.json.
 * @returns {{key: string, writtenMs: number, phase: string} | null} The write, or null in the rename window.
 */
const stateWriteOf = (path) => {
  try {
    const fd = openSync(path, 'r');
    try {
      const { ino, mtimeMs } = fstatSync(fd);
      return { key: `${ino}:${mtimeMs}`, writtenMs: mtimeMs, phase: JSON.parse(readFileSync(fd, 'utf8')).phase };
    } finally {
      closeSync(fd);
    }
  } catch {
    // WHY: the sampler can meet the rename window of an atomic replace.
    return null;
  }
};

test('IT7-D8 worker view facts: state.json carries the view facts and rewrites them at most once per second within one phase', { skip: !POSIX }, async (t) => {
  const runtime = bRuntime(t, { fixture: '1.5.20/review-readonly-sp12', mode: null, shorter: FAST, extra: { FAKE_AGY_DELAY_MS: '120' } });
  const { dir } = launchReview(runtime);
  const writes = [];
  const sampler = setInterval(() => {
    const write = stateWriteOf(join(dir, 'state.json'));
    if (write && writes.at(-1)?.key !== write.key) writes.push(write);
  }, 10);
  t.after(() => clearInterval(sampler));
  await terminalResult(dir);
  clearInterval(sampler);
  const review = writes.filter((write) => write.phase === 'review');
  const gaps = review.slice(1).map((write, at) => Math.round(write.writtenMs - review[at].writtenMs));
  assert.ok(review.length >= 2, `the run wrote the review phase more than once: ${review.length}`);
  assert.ok(gaps.every((gap) => gap >= VIEW_WRITE_GAP_MS - WRITE_TIME_TOLERANCE_MS), `writes within one phase stay 1 s apart: ${gaps}`);
  const state = readJson(join(dir, 'state.json'));
  for (const field of ['phaseSince', 'lastEventAt', 'eventCount', 'lastStep', 'activity', 'subagents', 'runStartedAt', 'classCap', 'quietThreshold']) {
    assert.ok(field in state, field);
  }
  const events = readFileSync(join(dir, 'events.ndjson'), 'utf8').split('\n').filter((line) => line.trim()).map((line) => JSON.parse(line));
  assert.equal(state.eventCount, events.filter((entry) => entry.event?.kind !== 'notice').length);
  assert.deepEqual(await settleLeaks(runtime), []);
});

test('worker status records the web activity during an active search step', { skip: !POSIX }, async (t) => {
  const runtime = bRuntime(t, {
    fixture: '1.5.32/web-denials', mode: 'R-probe', shorter: FAST,
    extra: { FAKE_AGY_VERSION: '1.5.32', FAKE_AGY_DELAY_MS: '1800' },
  });
  const { dir } = launchReview(runtime);
  const state = await waitFor(() => {
    const view = readJson(join(dir, 'state.json'));
    return view?.state === 'running' && view.lastStep?.state === 'active' && view.lastStep.toolName === 'search_web' ? view : null;
  }, 12_000);
  assert.ok(state, 'the active web step reaches the status record');
  assert.equal(state.activity, 'reading the web');
  await terminalResult(dir);
});

test('a completed run releases its run slot and removes its live entry', { skip: !POSIX }, async (t) => {
  const runtime = bRuntime(t, { fixture: '1.5.20/review-schema-sp07', mode: null, shorter: FAST });
  const { dir } = launchReview(runtime);
  const result = await terminalResult(dir);
  assert.equal(result.outcome.state, 'completed');
  assert.ok(await waitFor(() => readJson(join(runtime.stateRoot, 'live', `${result.jobId}.json`)) === undefined, 5000), 'the worker removed its live entry');
  assert.deepEqual(namesIn(join(runtime.stateRoot, 'leases')), [], 'the worker released its run slot');
  assert.deepEqual(drainOf(dir).owner, 'worker');
  assert.deepEqual(await settleLeaks(runtime), []);
});
