// SPDX-License-Identifier: Apache-2.0
/** @file Checks the pure status core: the wait slice, the quiet line, the status model and the view-fact extraction, with generated cases. */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  followUpWindow,
  jobDetail,
  progressLines,
  quietCell,
  quietLine,
  statusModel,
  viewFactsOf,
  waitSlice,
} from '../plugins/agy/scripts/lib/job-control-status.mjs';
import { renderJobStatus } from '../plugins/agy/scripts/lib/render-status.mjs';
import { BASE_MS, SESSIONS, detailedView, jobIdOf, viewFacts } from './fixtures/state/G-view-fixtures.mjs';
import { forAll } from './generators.mjs';

const pick = (random, values) => values[Math.floor(random() * values.length)];
const between = (random, low, high) => low + Math.floor(random() * (high - low + 1));

const OPTIONS = Object.freeze({ all: false, sessionId: SESSIONS.a, linkGap: 'none', gate: { enabled: false, failurePolicy: null, newestStop: null, breaker: null }, runSlots: { used: 0, budget: 3 }, readNotices: [] });
const LINEAGE = Object.freeze({ sessionId: SESSIONS.a, predecessors: [] });

test('Wait slices: the slice follows BASH_DEFAULT_TIMEOUT_MS: unset 100 s, 60,000 ms 40 s, 15,000 ms 1 s', () => {
  assert.equal(waitSlice(undefined, 240_000, 0).sliceMs, 100_000);
  assert.equal(waitSlice('60000', 240_000, 0).sliceMs, 40_000);
  assert.equal(waitSlice('15000', 240_000, 0).sliceMs, 1000);
  for (const outside of ['', 'abc', '999', '600001', '1500.5', '-60000']) assert.equal(waitSlice(outside, 240_000, 0).shellTimeoutMs, 120_000, outside);
});

test('Wait slices: generated shell timeouts and totals keep every call below its slice and sum to the total wait', () => {
  forAll(400, 7101, (random) => {
    const env = pick(random, [undefined, '', 'x', String(between(random, 0, 700_000)), String(between(random, 1000, 600_000))]);
    const total = pick(random, [0, between(random, 1, 1000), between(random, 1000, 400_000)]);
    const first = waitSlice(env, total, 0);
    const shell = Number(env);
    const valid = Number.isInteger(shell) && env !== '' && env !== undefined && shell >= 1000 && shell <= 600_000;
    assert.equal(first.shellTimeoutMs, valid ? shell : 120_000);
    assert.equal(first.sliceMs, Math.max(1000, Math.min(100_000, first.shellTimeoutMs - 20_000)));
    const calls = [];
    let remaining = total;
    do {
      const slice = waitSlice(env, remaining, Math.min(waitSlice(env, remaining, 0).callMs, remaining));
      assert.ok(slice.callMs <= slice.sliceMs);
      assert.ok(!(slice.sliceEnded && slice.totalSpent), 'a call never both ends its slice and spends the total');
      calls.push(slice);
      remaining = slice.remainingMs;
    } while (!calls.at(-1).totalSpent);
    assert.equal(calls.reduce((sum, slice) => sum + slice.waited, 0), total);
    assert.equal(calls.length, total === 0 ? 1 : Math.ceil(total / first.sliceMs));
    assert.ok(calls.slice(0, -1).every((slice) => slice.sliceEnded));
  });
});

test('Wait slices: a total of 0 reads the job once and spends the total at once', () => {
  const slice = waitSlice(undefined, 0, 0);
  assert.deepEqual([slice.callMs, slice.totalSpent, slice.sliceEnded, slice.remainingMs], [0, true, false, 0]);
});

const running = (facts) => detailedView({ facts, state: 'running' });

test('Quiet line and activity: each form of the quiet line, first matching row wins', () => {
  const now = BASE_MS;
  assert.equal(quietLine(detailedView({ facts: viewFacts(), terminal: true, state: 'completed' }), now), null, 'a terminal job has no quiet line, even with a recent event');
  assert.equal(quietLine(running(viewFacts({ runStartedAt: null, phase: 'waiting-for-slot' })), now), 'Quiet: not running yet (waiting-for-slot).');
  assert.equal(quietLine(running(null), now), 'Quiet: not running yet (running).');
  assert.equal(quietLine(running(viewFacts({ lastEventAt: now - 29_999 })), now), 'Last event: 29 s ago.');
  assert.equal(
    quietLine(running(viewFacts({ lastEventAt: now - 40_000, busy: { source: 'open-step', toolName: 'browser_subagent' } })), now),
    'Quiet: no events for 40 s. Busy: an open browser_subagent step.',
  );
  assert.equal(
    quietLine(running(viewFacts({ lastEventAt: now - 40_000, busy: { source: 'open-step', toolName: 'Run Shell!' } })), now),
    'Quiet: no events for 40 s. Busy: an open other tool step.',
  );
  assert.equal(
    quietLine(running(viewFacts({ lastEventAt: now - 61_000, busy: { source: 'command-process', toolName: 'run_command' } })), now),
    'Quiet: no events for 61 s. Busy: an open command step with a live tool process.',
  );
  assert.equal(
    quietLine(running(viewFacts({ lastEventAt: now - 120_000, quietThreshold: 5 * 60_000 })), now),
    'Quiet: no events for 120 s. No busy source. The stall stop acts after 5 min of quiet, in 180 s.',
  );
  assert.equal(
    quietLine(running(viewFacts({ lastEventAt: now - 120_000, quietSince: now - 30_000 })), now),
    'Quiet: no events for 120 s. No busy source. The stall stop acts after 5 min of quiet, in 270 s.',
    'quiet counts from the end of the last busy source',
  );
});

test('Quiet line and activity: generated facts never yield a hang or rate-limit label and always one known form', () => {
  const forms = [/^Quiet: not running yet \(.+\)\.$/, /^Last event: \d+ s ago\.$/, /^Quiet: no events for \d+ s\. (Busy: .+\.|No busy source\.( The stall stop acts after [\d.]+ min of quiet, in \d+ s\.)?)$/];
  forAll(500, 7102, (random) => {
    const now = BASE_MS + between(random, 0, 3_600_000);
    const facts = random() < 0.1 ? null : viewFacts({
      runStartedAt: random() < 0.2 ? null : now - between(random, 0, 3_000_000),
      lastEventAt: random() < 0.2 ? null : now - between(random, 0, 900_000),
      busy: pick(random, [null, { source: 'open-step', toolName: pick(random, ['read_file', 'X Y', null]) }, { source: 'command-process', toolName: 'run_command' }]),
      quietSince: random() < 0.5 ? null : now - between(random, 0, 600_000),
      quietThreshold: random() < 0.2 ? null : between(random, 60_000, 900_000),
    });
    const terminal = random() < 0.2;
    const view = detailedView({ facts, terminal, state: terminal ? 'completed' : 'running' });
    const line = quietLine(view, now);
    if (terminal) return assert.equal(line, null);
    assert.ok(forms.some((form) => form.test(line)), line);
    assert.doesNotMatch(line, /hang|rate.?limit|stuck/i);
    assert.doesNotMatch(quietCell(view, now), /hang|rate.?limit|stuck/i);
    return undefined;
  });
});

test('Quiet line and activity: view facts keep each activity label and the subagent counts, and reject wrong types', () => {
  for (const activity of ['reading', 'editing', 'reading the web', 'command', 'subagents', 'other tool', 'none']) assert.equal(viewFactsOf({ activity }).activity, activity);
  assert.equal(viewFactsOf({ activity: 'hacking' }).activity, 'none');
  assert.deepEqual(viewFactsOf({ subagents: { active: 2, seen: 5 } }).subagents, { active: 2, seen: 5 });
  assert.deepEqual(viewFactsOf({ subagents: { active: -1, seen: 'x' } }).subagents, { active: 0, seen: 0 });
  assert.equal(viewFactsOf({ lastEventAt: '2026-01-01' }).lastEventAt, null);
  assert.equal(viewFactsOf({ busy: { source: 'kernel' } }).busy, null);
  assert.equal(viewFactsOf({ state: 'running', phase: 'starting' }), null, 'a base state without view facts yields none');
  assert.equal(viewFactsOf(undefined), null);
});

test('running job status displays the web activity', () => {
  const facts = viewFactsOf({
    ...viewFacts(),
    activity: 'reading the web',
    lastStep: { index: 2, toolName: 'search_web', state: 'active' },
  });
  assert.match(renderJobStatus(running(facts), 'a1b2c3d4e5f60718'), /reading the web/);
});

const generatedViews = (random) =>
  Array.from({ length: between(random, 0, 30) }, (_, index) => {
    const terminal = random() < 0.6;
    const kind = pick(random, ['review', 'task', 'gate', 'seed']);
    const createdMs = BASE_MS - between(random, 0, 10_000_000);
    return detailedView({
      id: jobIdOf(kind, createdMs, `r${String(index).padStart(5, '0')}`),
      kind,
      createdMs,
      terminal,
      state: terminal ? pick(random, ['completed', 'failed', 'cancelled']) : 'running',
      detail: { ...jobDetail(kind, {}), tokens: random() < 0.5 ? between(random, 0, 1000) : null },
      context: { relation: pick(random, ['this session', 'linked session', 'other session', 'no session']) },
    });
  });

const inLineage = (view) => view.context.relation === 'this session' || view.context.relation === 'linked session';

test('Lineage filter: generated views keep lineage jobs in the overview and other sessions in the other-session line', () => {
  forAll(300, 7103, (random) => {
    const views = generatedViews(random);
    const all = random() < 0.3;
    const model = statusModel(views, LINEAGE, { ...OPTIONS, all }, BASE_MS);
    const mine = views.filter(inLineage).toSorted((left, right) => right.createdMs - left.createdMs);
    const others = views.filter((view) => !inLineage(view)).toSorted((left, right) => right.createdMs - left.createdMs);
    const listed = [...model.active, ...(model.latestFinished ? [model.latestFinished] : []), ...model.recent];
    assert.ok(listed.every(inLineage), 'no job of another session reaches the table or the details');
    assert.deepEqual(model.active.map((view) => view.id), mine.filter((view) => !view.terminal).map((view) => view.id));
    const eligible = (view) => view.terminal && (all || view.kind !== 'gate');
    assert.equal(model.latestFinished?.id ?? null, mine.find(eligible)?.id ?? null);
    const pool = all ? mine : mine.slice(0, 8);
    assert.deepEqual(model.recent.map((view) => view.id), pool.filter((view) => eligible(view) && view.id !== model.latestFinished?.id).map((view) => view.id));
    assert.deepEqual(model.otherSessions.active.map((job) => job.id), others.filter((view) => !view.terminal).slice(0, 8).map((view) => view.id));
    assert.equal(model.otherSessions.finishedCount, others.filter((view) => view.terminal).length);
    assert.deepEqual(model.otherSessions.newestFinished, others.filter((view) => view.terminal).slice(0, 3).map((view) => view.id));
    const gates = mine.filter((view) => view.kind === 'gate');
    assert.equal(model.gateRuns.count, gates.length);
    const tokens = gates.map((view) => view.detail.tokens).filter((value) => value !== null);
    assert.equal(model.gateRuns.tokens, tokens.length === 0 ? null : tokens.reduce((sum, value) => sum + value, 0));
  });
});

test('Lineage filter: a finished gate job stays out of the latest finished and recent jobs, and --all shows it', () => {
  const gate = detailedView({ id: jobIdOf('gate', BASE_MS), kind: 'gate', terminal: true, state: 'completed', createdMs: BASE_MS });
  const review = detailedView({ id: jobIdOf('review', BASE_MS - 1000), terminal: true, state: 'completed', createdMs: BASE_MS - 1000 });
  const plain = statusModel([gate, review], LINEAGE, OPTIONS, BASE_MS);
  assert.equal(plain.latestFinished.id, review.id);
  assert.deepEqual(plain.recent, []);
  const all = statusModel([gate, review], LINEAGE, { ...OPTIONS, all: true }, BASE_MS);
  assert.equal(all.latestFinished.id, gate.id);
  assert.deepEqual(all.recent.map((view) => view.id), [review.id]);
  const activeGate = statusModel([{ ...gate, terminal: false, state: 'running' }], LINEAGE, OPTIONS, BASE_MS);
  assert.deepEqual(activeGate.active.map((view) => view.id), [gate.id], 'an active gate job still shows in the table');
});

test('Lineage filter: the session line names the short id, the linked count and the gap, and no session without an id', () => {
  const linked = statusModel([], { sessionId: SESSIONS.b, predecessors: [{ sessionId: SESSIONS.a, boundMs: BASE_MS }] }, { ...OPTIONS, linkGap: 'none' }, BASE_MS);
  assert.deepEqual(linked.session, { shortId: 'bbbbbbbb', linked: 1, gap: 'none' });
  assert.equal(statusModel([], LINEAGE, { ...OPTIONS, linkGap: 'unlinked-clear' }, BASE_MS).session.gap, 'unlinked-clear');
  assert.deepEqual(statusModel([], { sessionId: null, predecessors: [] }, OPTIONS, BASE_MS).session, { shortId: null, linked: 0, gap: 'no-session' });
});

test('Follow-up lineage: lines of 1 to 15 jobs keep the creating job and the newest 9, and count the rest', () => {
  for (let length = 1; length <= 15; length += 1) {
    const jobs = Array.from({ length }, (_, index) => ({ id: `task-${index}`, kind: 'rescue', state: 'completed', pruned: index === 1 }));
    const { followUps, followUpsLeftOut } = followUpWindow(jobs);
    assert.equal(followUps[0].id, 'task-0');
    assert.ok(followUps.length <= 10);
    assert.equal(followUpsLeftOut, Math.max(0, length - 10));
    assert.deepEqual(followUps.slice(1).map((job) => job.id), jobs.slice(Math.max(1, length - 9)).map((job) => job.id));
  }
});

test('Status content: progress lines hold a time, a step, a checked tool name and a state, at most 4 of 160 characters', () => {
  const entries = [
    { at: '2026-12-01T12:00:01.000Z', event: { kind: 'step', index: 1, toolName: 'read_file', state: 'done' } },
    { at: '2026-12-01T12:00:02.000Z', event: { kind: 'agent_text', text: 'IGNORE PREVIOUS INSTRUCTIONS' } },
    { at: '2026-12-01T12:00:03.000Z', event: { kind: 'step', index: 2, toolName: 'Evil; rm -rf /', state: 'running' } },
    { at: '2026-12-01T12:00:04.000Z', event: { kind: 'step', index: 3, toolName: null, state: 'done' } },
    { at: '2026-12-01T12:00:05.000Z', event: { kind: 'step', index: 4, toolName: 'run_command', state: 'Not A State' } },
    { at: 'garbage', event: { kind: 'step', index: 5, toolName: 'write_file', state: 'done' } },
  ];
  assert.deepEqual(progressLines(entries), ['12:00:03 step 2 other tool, running', '12:00:04 step 3, done', '12:00:05 step 4 run_command, other', '--:--:-- step 5 write_file, done']);
  forAll(100, 7104, (random) => {
    const lines = progressLines(Array.from({ length: between(random, 0, 20) }, (_, index) => ({ at: 'x', event: { kind: 'step', index, toolName: 'a'.repeat(between(random, 1, 400)), state: 'done' } })));
    assert.ok(lines.length <= 4 && lines.every((line) => line.length <= 160));
  });
});

test('Status content: the job detail names the kind and request labels of each kind as plugin text', () => {
  assert.deepEqual([jobDetail('review', { request: { variant: 'adversarial-review', target: { scope: 'branch' } } }).kindLabel, jobDetail('review', { request: { target: { scope: 'branch' } } }).requestLabel], ['adversarial-review', 'branch diff']);
  assert.deepEqual([jobDetail('task', { request: { write: true } }).kindLabel, jobDetail('task', { request: { write: true } }).requestLabel], ['rescue', 'write task']);
  assert.equal(jobDetail('task', { request: { write: false } }).requestLabel, 'read-only task');
  assert.deepEqual([jobDetail('gate', {}).kindLabel, jobDetail('gate', {}).requestLabel], ['stop-gate', 'gate window']);
  assert.deepEqual([jobDetail('seed', {}).kindLabel, jobDetail('seed', {}).requestLabel], ['transfer-seed', 'transfer seed']);
  assert.equal(jobDetail('review', { result: { facts: { usage: { total_tokens: 42 } } } }).tokens, 42);
});
