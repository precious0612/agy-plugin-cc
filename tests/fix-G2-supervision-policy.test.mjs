// SPDX-License-Identifier: Apache-2.0
/** @file Checks the pure supervision policy against the supervision review findings: the recorded stop sequence, identity verdicts, reused process groups, the tool origin, host suspensions and clock steps. */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { awakeTime, bounds, identityVerdict, ledgerAdditions, livenessVerdict, stopPlan } from '../plugins/agy/scripts/lib/supervision.mjs';
import { forAll } from './generators.mjs';

const MIN = 60_000;
const limits = bounds('review', 'review-read-only');
const TICK = limits.cancelWatchMs;
const id = (pid, startedAt = `t${pid}`, command = 'node') => ({ pid, startedAt, command });

test('L3-process-supervision#2: a reaper stops a recorded run only with the methods that print mode offers on the platform', () => {
  const windows = stopPlan({ protocolCancel: false }, 'win32', limits).recordedSteps;
  assert.deepEqual(
    windows.map((step) => [step.method, step.target, step.graceMs]),
    [['kill', 'tree', limits.census.survivorRecheckMs]],
    'Windows offers the tree kill only, so the sequence never ends at a method that sends nothing',
  );
  for (const platform of ['darwin', 'linux']) {
    const posix = stopPlan({ protocolCancel: true }, platform, limits).recordedSteps;
    assert.deepEqual(
      posix.map((step) => [step.method, step.target, step.signal, step.graceMs]),
      [
        ['interrupt', 'group', 'SIGINT', limits.interruptGraceMs],
        ['terminate', 'group', 'SIGTERM', limits.terminateGraceMs],
        ['kill', 'group', 'SIGKILL', limits.census.survivorRecheckMs],
      ],
      `${platform}: a gone worker leaves no protocol session, so the recorded sequence starts at the interrupt`,
    );
  }
});

test('L3-process-supervision#6: a failed identity read gives an unknown verdict, never a gone process', () => {
  const recorded = id(10);
  assert.equal(identityVerdict({ status: 'unreadable', reason: 'EAGAIN' }, recorded), 'unknown');
  assert.equal(identityVerdict({ status: 'gone' }, recorded), 'gone');
  assert.equal(identityVerdict({ status: 'live', identity: { ...recorded, pgid: 10 } }, recorded), 'same');
  assert.equal(identityVerdict({ status: 'live', identity: id(10, 'a later start') }, recorded), 'gone', 'a reused pid names another process');
});

const FIRST_SEEN = '2026-12-09T10:00:00.000Z';
const FIRST_SEEN_MS = Date.parse(FIRST_SEEN);
const AGY = id(1000, 'agy start', 'agy');
const SH = id(5000, 'sh start', 'sh');
const recorded = (identity, parentPid, pgid, origin) => ({ identity, parentPid, pgid, origin, firstSeenAt: FIRST_SEEN, openStep: null });
const censusOf = (entries) => ({ platform: 'darwin', source: 'ps', takenAtMs: FIRST_SEEN_MS + 60 * MIN, entries, error: null });
const live = (identity, parentPid, pgid, startedAtMs) => ({ identity, parentPid, pgid, startedAtMs, startPrecisionMs: 1000 });
const LEDGER = [recorded(AGY, 1, 1000, 'agy'), recorded(SH, 1000, 5000, 'tool')];
const COMMAND = { index: 2, toolName: 'run_command', commandTool: true, openedAtMs: FIRST_SEEN_MS - 500 };
const RUN = { agy: AGY, firstToolStepAtMs: FIRST_SEEN_MS - 1000, openSteps: [COMMAND], at: '2026-12-09T11:00:00.000Z' };
const AGY_LIVE = live(AGY, 1, 1000, FIRST_SEEN_MS - 5000);
const additionsOf = (entries) => ledgerAdditions(LEDGER, censusOf([AGY_LIVE, ...entries]), RUN).map((entry) => [entry.identity.pid, entry.origin]);

test('M6-store-sessions-policy#4: a recorded group whose id now names a newer group adopts none of its processes', () => {
  const shell = live(id(5000, 'zsh start', 'zsh'), 1, 5000, FIRST_SEEN_MS + 30 * MIN);
  const editor = live(id(5001, 'vim start', 'vim'), 5000, 5000, FIRST_SEEN_MS + 31 * MIN);
  assert.deepEqual(additionsOf([shell, editor]), [], 'the user shell that leads the reused group id and its child stay out of the ledger');
});

test('M6-store-sessions-policy#4: a process of a recorded group still joins while that group can be the recorded one, with the origin other', () => {
  const orphan = (pid, startedAtMs) => live(id(pid, `orphan ${pid}`, 'sleep'), 1, 5000, startedAtMs);
  const leaderAlive = live(SH, 1000, 5000, FIRST_SEEN_MS - 100);
  assert.deepEqual(additionsOf([leaderAlive, orphan(5002, FIRST_SEEN_MS + 1000)]), [[5002, 'other']], 'the recorded leader lives, so its group is the recorded one');
  assert.deepEqual(additionsOf([orphan(5003, FIRST_SEEN_MS + 2000)]), [[5003, 'other']], 'a member that pid 1 adopted after its leader ended still joins (SP-09)');
  const elsewhere = live(id(5000, 'bash start', 'bash'), 1, 7000, FIRST_SEEN_MS + 30 * MIN);
  assert.deepEqual(additionsOf([elsewhere, orphan(5004, FIRST_SEEN_MS + 3000)]), [[5004, 'other']], 'a reused leader pid in another group creates no new group of that id');
});

test('M6-store-sessions-policy#4: across generated censuses, no process joins through a group id that a newer leader holds', () => {
  forAll(400, 77, (random) => {
    const leaderStart = FIRST_SEEN_MS + Math.floor(random() * 60 * MIN) + 2000;
    const members = Array.from({ length: 1 + Math.floor(random() * 4) }, (_, at) => live(id(6000 + at, `m${at}`, 'zsh'), random() < 0.5 ? 1 : 5000, 5000, leaderStart + at));
    const reusedLeader = live(id(5000, `new leader ${leaderStart}`, 'zsh'), 1, 5000, leaderStart);
    assert.deepEqual(additionsOf([reusedLeader, ...members]), []);
  });
});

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

/**
 * Lists the clock of each regular supervision tick from one time to another, both included.
 *
 * @param {number} from - The first tick.
 * @param {number} to - The last tick.
 * @returns {number[]} The tick times.
 */
const regular = (from, to) => Array.from({ length: Math.floor((to - from) / TICK) + 1 }, (_, at) => from + at * TICK);

/**
 * Runs the liveness rules at each tick, carrying the quiet time and the suspension record of each verdict into the next tick, as the worker does.
 *
 * @param {object} facts - The facts of the run, without the carried fields.
 * @param {number[]} ticks - The clock of each tick.
 * @returns {object[]} The verdict of each tick.
 */
const tickAll = (facts, ticks) =>
  ticks.reduce((verdicts, now) => {
    const previous = verdicts.at(-1);
    const carried = previous ? { quietSinceMs: previous.quietSinceMs, suspension: previous.suspension } : {};
    return [...verdicts, livenessVerdict({ ...facts, ...carried }, now)];
  }, []);

const pick = (verdict) => [verdict.stop, verdict.stopSource];
const SLEEP = 15 * MIN;

test('GAP3#1: the first tick after a host sleep counts the sleep as neither quiet time nor startup time nor result-wait time', () => {
  const wake = 2500 + SLEEP + TICK;
  const quiet = tickAll(running(), [...regular(TICK, 2500), wake]);
  assert.deepEqual(pick(quiet.at(-1)), [null, null], 'a run that waits on the model is not stalled at the wake');
  assert.equal(quiet.at(-1).suspension.suspendedMs, SLEEP, 'the verdict records the suspended time');
  const later = tickAll(running(), [...regular(TICK, 2500), ...regular(wake, 2000 + SLEEP + limits.quietThresholdMs)]);
  assert.deepEqual(pick(later.at(-1)), ['stalled', 'quiet'], 'the awake quiet time still reaches the threshold');
  assert.deepEqual(pick(later.at(-2)), [null, null], 'and not one tick earlier');
  const startup = tickAll(running({ userInputAtMs: null, lastEventAtMs: null }), [...regular(TICK, 10_000), 10_000 + SLEEP + TICK]);
  assert.deepEqual(pick(startup.at(-1)), [null, null], 'a sleep before the user_input step is no startup time');
  const result = tickAll(running({ resultAtMs: 3000, lastEventAtMs: 3000 }), [...regular(TICK, 3500), 3500 + SLEEP + TICK]);
  assert.deepEqual(pick(result.at(-1)), [null, null], 'a sleep after the result event is no result-wait time');
});

test('GAP3#1: a backward clock step neither hides a stall nor moves the quiet time, and a forward step counts like a sleep', () => {
  const back = 60 * MIN;
  const stepped = tickAll(running(), [...regular(TICK, 2500), 3000 - back, ...regular(3000 - back + TICK, 3000 - back + limits.quietThresholdMs - 1000)]);
  assert.deepEqual(pick(stepped.at(-1)), ['stalled', 'quiet'], 'the stall comes after the quiet threshold, not after the step plus the threshold');
  assert.deepEqual(pick(stepped.at(-2)), [null, null]);
  assert.equal(stepped.at(-1).suspension.suspendedMs, -back, 'a backward step counts as negative suspended time');
  const forward = tickAll(running(), [...regular(TICK, 2500), 2500 + 20 * MIN + TICK]);
  assert.deepEqual(pick(forward.at(-1)), [null, null]);
});

test('GAP3#1: a tick that comes late within the slack and the backstop keep their wall-clock meaning', () => {
  const late = tickAll(running(), [...regular(TICK, 2500), 5500, ...regular(6000, 2000 + limits.quietThresholdMs)]);
  assert.deepEqual(pick(late.at(-1)), ['stalled', 'quiet'], 'a slow event loop within the slack is no suspension');
  assert.equal(late.at(-1).suspension.suspendedMs, 0);
  const reading = { index: 3, toolName: 'read_file', commandTool: false, openedAtMs: 1500 };
  const capped = tickAll(running({ openSteps: [reading] }), [...regular(TICK, 10_000), 10_000 + limits.backstopMs]);
  assert.deepEqual(pick(capped.at(-1)), ['timeout', 'backstop'], 'the backstop counts from the spawn of agy in wall-clock time');
});

test('GAP3#1: across generated tick sequences with sleeps and late ticks, a stall comes exactly when the awake quiet time reaches the threshold', () => {
  const short = bounds('review', 'review-read-only', { shorter: { quietThresholdMs: 20_000 } });
  forAll(300, 91, (random) => {
    const ticks = [];
    let now = 2500;
    let awakeQuiet = 500;
    let suspended = 0;
    for (let at = 0; at < 40; at += 1) {
      const sleep = random() < 0.15 ? 10_000 + Math.floor(random() * 2 * MIN) : 0;
      const late = sleep > 0 ? 0 : Math.floor(random() * 4000);
      now += TICK + late + sleep;
      awakeQuiet += TICK + late;
      suspended += sleep;
      ticks.push({ now, awakeQuiet, suspended });
    }
    const verdicts = tickAll(running({ bounds: short }), [2500, ...ticks.map((one) => one.now)]).slice(1);
    verdicts.forEach((verdict, at) => {
      const expected = ticks[at].now >= short.backstopMs ? 'timeout' : ticks[at].awakeQuiet >= short.quietThresholdMs ? 'stalled' : null;
      assert.equal(verdict.stop, expected, `tick ${at}: awake quiet ${ticks[at].awakeQuiet} ms`);
      assert.equal(verdict.suspension.suspendedMs, ticks[at].suspended);
    });
  });
});

test('GAP3#1: the awake time of a bound skips a host sleep and a clock step between two ticks', () => {
  const ticks = [1000, 1500, 1500 + SLEEP + TICK, 1500 + SLEEP + 2 * TICK, 1500 + SLEEP + 2 * TICK - 30 * MIN];
  const states = ticks.reduce((done, now) => [...done, awakeTime(done.at(-1) ?? null, now, TICK)], []);
  assert.deepEqual(
    states.map((state) => state.elapsedMs),
    [0, TICK, 2 * TICK, 3 * TICK, 4 * TICK],
  );
});
