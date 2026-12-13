// SPDX-License-Identifier: Apache-2.0
/** @file Checks the pure job views, the selection by lineage and reference, the cancel target and the follow-up lineages. */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  LAUNCH_BOUND_MS,
  TERMINAL_STATES,
  cancelTarget,
  checkReference,
  followUpLineages,
  isoToMs,
  jobView,
  reapDecision,
  selectJobs,
} from '../plugins/agy/scripts/lib/job-control.mjs';
import { newJobId } from '../plugins/agy/scripts/lib/state.mjs';
import { forAll } from './generators.mjs';
import { uuidOf } from './fixtures/state/A-hook-inputs.mjs';

const T0 = 1_796_800_000_000;
const SESSION_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const SESSION_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const SESSION_C = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

const iso = (ms) => new Date(ms).toISOString();

const filesOf = ({ id, kind = 'review', sessionId = SESSION_A, createdMs = T0, state, reap, result, cancel, reapDrain, reapAttempts = [], unreadable = [], followUp, ticket = null }) => ({
  id,
  request: { schemaVersion: 1, jobId: id, kind, sessionId, createdAt: iso(createdMs), ...(followUp ? { followUp } : {}) },
  state,
  launch: undefined,
  result,
  reap,
  cancel,
  drain: undefined,
  reapDrain,
  reapAttempts,
  heartbeatMs: null,
  createdMs,
  unreadable,
  ticket,
});

const job = (fields) => {
  const createdMs = fields.createdMs ?? T0;
  const id = fields.id ?? newJobId(fields.kind === 'gate' ? 'gate' : fields.kind === 'task' ? 'task' : 'review', createdMs);
  return jobView(filesOf({ ...fields, id, createdMs }), { nowMs: createdMs + 1000, workerAlive: null, workerIdentity: 'unchecked', liveEntry: false, conversationLease: fields.lease ?? 'none' });
};

const finished = (fields) => job({ ...fields, state: { state: 'completed', phase: 'done', conversationId: fields.conversationId ?? null }, result: { outcome: { state: 'completed' } } });

const running = (fields) => job({ ...fields, state: { state: 'running', phase: 'agent', conversationId: fields.conversationId ?? null } });

const lineageOf = (sessionId, predecessors = []) => ({ sessionId, predecessors });

test('Terminal evidence: a terminal state.json comes first, then reap.json, then result.json; reap.json beside result.json wins', () => {
  forAll(300, 801, (random) => {
    const present = { state: random() < 0.5, reap: random() < 0.5, result: random() < 0.5 };
    const finalState = random() < 0.5 ? 'completed' : 'running';
    const view = job({
      state: present.state ? { state: finalState, phase: 'x', failureClass: finalState === 'completed' ? null : undefined } : undefined,
      reap: present.reap ? { state: 'failed', failureClass: 'worker_lost' } : undefined,
      result: present.result ? { outcome: { state: 'degraded', failureClass: null } } : undefined,
    });
    if (present.state && finalState === 'completed') assert.deepEqual([view.state, view.source], ['completed', 'state']);
    else if (present.reap) assert.deepEqual([view.state, view.source, view.failureClass], ['failed', 'reap', 'worker_lost']);
    else if (present.result) assert.deepEqual([view.state, view.source], ['degraded', 'result']);
    else assert.equal(view.terminal, false);
    assert.equal(view.terminal, (present.state && finalState === 'completed') || present.reap || present.result);
    // WHY: a running state without a worker pid waits for the worker record, so only a job that never ran gets launch_failed.
    const waits = view.terminal || view.recordedState === 'running';
    assert.equal(reapDecision(view, { workerAlive: false, cancelRequested: false, ageMs: 10 * LAUNCH_BOUND_MS }) === null, waits);
  });
});

test('Terminal evidence: a job with result.json never gets a reap decision, whatever the worker facts', () => {
  forAll(200, 802, (random) => {
    const view = job({
      state: { state: 'running', phase: 'agent', worker: { pid: 4242 } },
      result: { outcome: { state: 'completed' } },
      cancel: random() < 0.5 ? { requestedAt: iso(T0) } : undefined,
    });
    assert.equal(view.terminal, true);
    assert.equal(reapDecision(view, { workerAlive: random() < 0.5, cancelRequested: random() < 0.5, ageMs: Math.floor(random() * 1e7) }), null);
  });
});

test('IT3-O23 (b): cancel.json shows cancelled at once in phase stopping; a safety match stays a qualification', () => {
  const view = job({ state: { state: 'running', phase: 'agent', worker: { pid: 4242 } }, cancel: { requestedAt: iso(T0), requestedBy: SESSION_A } });
  assert.deepEqual([view.state, view.phase, view.terminal, view.cancelRequested, view.recordedState], ['cancelled', 'stopping', false, true, 'running']);
  const decided = job({
    state: { state: 'cancelled', phase: 'done' },
    cancel: { requestedAt: iso(T0) },
    result: { outcome: { state: 'cancelled', qualifications: ['read_only_violation'] } },
  });
  assert.deepEqual([decided.state, decided.terminal, decided.qualifications], ['cancelled', true, ['read_only_violation']]);
  const before = job({ state: { state: 'completed', phase: 'done' }, cancel: { requestedAt: iso(T0) }, result: { outcome: { state: 'completed' } } });
  assert.deepEqual([before.state, before.terminal], ['completed', true]);
  const failedFirst = job({ state: { state: 'failed', failureClass: 'auth_required' }, cancel: { requestedAt: iso(T0) }, result: { outcome: { state: 'failed' } } });
  assert.equal(failedFirst.state, 'failed');
});

test('IT3-O23 (b): the reap decision reads the recorded state, so a cancelled display never becomes launch_failed', () => {
  forAll(300, 803, (random) => {
    const recorded = random() < 0.5 ? 'queued' : 'running';
    const withPid = random() < 0.5;
    const view = job({ state: { state: recorded, phase: 'x', ...(withPid ? { worker: { pid: 77 } } : {}) }, cancel: { requestedAt: iso(T0) } });
    const ageMs = Math.floor(random() * 4 * LAUNCH_BOUND_MS);
    const decision = reapDecision(view, { workerAlive: false, cancelRequested: true, ageMs });
    if (decision) assert.deepEqual(decision, { state: 'cancelled', failureClass: null });
    const expectsDecision = withPid || (recorded === 'queued' && ageMs > LAUNCH_BOUND_MS);
    assert.equal(Boolean(decision), expectsDecision);
  });
});

test('the reap decision follows the worker facts: a gone or replaced worker is lost, a fresh launch waits', () => {
  const withWorker = job({ state: { state: 'running', phase: 'agent', worker: { pid: 9 } } });
  assert.equal(reapDecision(withWorker, { workerAlive: true, cancelRequested: false, ageMs: 1 }), null);
  assert.deepEqual(reapDecision(withWorker, { workerAlive: false, cancelRequested: false, ageMs: 1 }), { state: 'failed', failureClass: 'worker_lost' });
  assert.deepEqual(reapDecision(withWorker, { workerAlive: true, workerIdentity: 'other', cancelRequested: false, ageMs: 1 }), { state: 'failed', failureClass: 'worker_lost' });
  const queued = job({ state: { state: 'queued', phase: 'queued' } });
  assert.equal(reapDecision(queued, { workerAlive: null, cancelRequested: false, ageMs: LAUNCH_BOUND_MS }), null);
  assert.deepEqual(reapDecision(queued, { workerAlive: null, cancelRequested: false, ageMs: LAUNCH_BOUND_MS + 1 }), { state: 'failed', failureClass: 'launch_failed' });
  const bare = jobView({ id: 'review-x-1', createdMs: T0, unreadable: [] });
  assert.equal(reapDecision(bare, { workerAlive: null, cancelRequested: false, ageMs: 5 }), null);
});

test('IT3-O21 (a): the job view lists the survivors and the unverified entries of reap-drain.json', () => {
  const survivor = { identity: { pid: 11 }, origin: 'agy' };
  const unverified = { identity: { pid: 12 }, origin: 'tool' };
  const view = job({ reap: { state: 'failed', failureClass: 'worker_lost' }, reapDrain: { survivors: [survivor], unverified: [unverified] } });
  assert.deepEqual(view.survivors, [survivor, unverified]);
  assert.deepEqual(job({ reap: { state: 'failed', failureClass: 'worker_lost' } }).survivors, []);
});

test('the view names an unreadable record and a reaper kill after result.json as notices', () => {
  const view = job({ unreadable: ['state.json'], result: { outcome: { state: 'completed' } }, reapAttempts: [{ attempt: 1, failureClass: 'worker_unresponsive' }] });
  assert.deepEqual(view.notices, ['record unreadable: state.json', 'worker_unresponsive: the reaper ended a wedged worker after its result was written.']);
  assert.deepEqual(job({ reapAttempts: [{ attempt: 1, failureClass: 'worker_unresponsive' }] }).notices, []);
});

test('a ticket without a folder shows as awaiting-launch, expired, launching or cancelled with its expiry', () => {
  const ticket = (status, expiresMs) => ({
    record: { jobId: 'task-abc-def123', sessionId: SESSION_A, workspaceKey: 'w', mintedAt: iso(T0), expiresAt: iso(expiresMs), request: { kind: 'task' }, followUp: null },
    status,
  });
  const at = (status, expiresMs) => jobView({ id: 'task-abc-def123', createdMs: T0, unreadable: [], ticket: ticket(status, expiresMs) }, { nowMs: T0 + 60_000 });
  assert.deepEqual([at('pending', T0 + 600_000).state, at('pending', T0 + 600_000).terminal], ['awaiting-launch', false]);
  assert.deepEqual([at('pending', T0 + 1000).state, at('pending', T0 + 1000).terminal], ['expired', true]);
  assert.deepEqual([at('consumed', T0 + 1000).state, at('consumed', T0 + 1000).source], ['launching', 'ticket']);
  assert.equal(at('revoked', T0 + 600_000).state, 'cancelled');
  assert.equal(at('pending', T0 + 600_000).expiresAt, iso(T0 + 600_000));
});

test('isoToMs reads the timestamps that the plugin writes exactly as the date parser does', () => {
  forAll(500, 804, (random) => {
    const ms = Math.floor((random() - 0.3) * 4e12);
    assert.equal(isoToMs(iso(ms)), ms);
  });
  assert.equal(isoToMs('2026-12-09T10:00:00+08:00'), null);
  assert.equal(isoToMs(42), null);
});

const scene = () => {
  const clearAB = T0 + 100_000;
  const views = [
    finished({ sessionId: SESSION_A, createdMs: T0 + 10_000 }),
    running({ sessionId: SESSION_A, createdMs: T0 + 20_000 }),
    finished({ sessionId: SESSION_A, createdMs: T0 + 150_000 }),
    finished({ sessionId: SESSION_B, createdMs: T0 + 120_000 }),
    finished({ sessionId: SESSION_B, createdMs: T0 + 130_000, kind: 'gate' }),
    running({ sessionId: SESSION_C, createdMs: T0 + 140_000 }),
    finished({ sessionId: SESSION_C, createdMs: T0 + 145_000 }),
  ];
  return { views, clearAB, lineages: { A: lineageOf(SESSION_A), B: lineageOf(SESSION_B, [{ sessionId: SESSION_A, boundMs: clearAB }]), C: lineageOf(SESSION_C) } };
};

test('Lineage filter: sessions A, B and C see their lineage, and other sessions show only in others', () => {
  const { views, lineages } = scene();
  const ids = (list) => list.map((view) => view.id);
  const statusOf = (lineage) => selectJobs(views, lineage, null, 'status');
  assert.deepEqual(ids(statusOf(lineages.A).jobs), ids([views[2], views[1], views[0]]));
  assert.deepEqual(ids(statusOf(lineages.B).jobs), ids([views[4], views[3], views[1], views[0]]));
  assert.deepEqual(ids(statusOf(lineages.C).jobs), ids([views[6], views[5]]));
  assert.deepEqual(ids(statusOf(lineages.C).others), ids([views[2], views[4], views[3], views[1], views[0]]));
  assert.deepEqual(ids(statusOf(lineages.B).others), ids([views[2], views[6], views[5]]));
  assert.deepEqual(selectJobs(views, lineageOf(null), null, 'status').jobs, []);
});

test('the older filter form keeps its session filter and its --all widening until the handlers pass a lineage', () => {
  const { views } = scene();
  assert.equal(selectJobs(views, { sessionId: SESSION_C, all: false }).length, 2);
  assert.equal(selectJobs(views, { sessionId: SESSION_C, all: true }).length, views.length);
});

test('Default choices: result takes the newest terminal job of the lineage, never a gate job; an active job alone fails with its id', () => {
  const { views, lineages } = scene();
  const result = selectJobs(views, lineages.B, null, 'result');
  assert.equal(result.ok, true);
  assert.equal(result.jobs[0].id, views[3].id);
  const lonely = running({ sessionId: SESSION_C, createdMs: T0 });
  const failed = selectJobs([lonely], lineages.C, null, 'result');
  assert.equal(failed.ok, false);
  assert.equal(failed.error.type, 'usage_error');
  assert.match(failed.error.message, new RegExp(`${lonely.id}.*/agy:status`));
  assert.equal(selectJobs([], lineages.C, null, 'result').ok, false);
});

test('Default choices: cancel takes the only active job of the lineage; several end with usage_error; gate jobs stay out', () => {
  const { views, lineages } = scene();
  const target = cancelTarget(views, lineages.B, null);
  assert.deepEqual([target.ok, target.view?.id], [true, views[1].id]);
  const gate = running({ sessionId: SESSION_B, createdMs: T0 + 160_000, kind: 'gate' });
  assert.equal(cancelTarget([...views, gate], lineages.B, null).view.id, views[1].id);
  const second = running({ sessionId: SESSION_B, createdMs: T0 + 170_000 });
  const several = cancelTarget([...views, second], lineages.B, null);
  assert.equal(several.ok, false);
  assert.equal(several.error.type, 'usage_error');
  assert.equal(cancelTarget(views, lineages.A, null).view.id, views[1].id);
  assert.equal(cancelTarget([views[0]], lineages.A, null).ok, false);
  assert.equal(selectJobs(views, lineages.B, null, 'cancel').jobs[0].id, views[1].id);
});

test('Explicit ids: an exact id or a unique prefix crosses sessions with a notice; a cancel prefix stays inside the lineage', () => {
  const { views, lineages } = scene();
  const foreign = views[5];
  const exact = selectJobs(views, lineages.A, foreign.id, 'status');
  assert.deepEqual([exact.ok, exact.jobs[0].id], [true, foreign.id]);
  assert.deepEqual(exact.notices, [`Job ${foreign.id} belongs to another session cccccccc`]);
  const prefix = foreign.id.slice(0, -2);
  assert.equal(selectJobs(views, lineages.A, prefix, 'status').jobs[0].id, foreign.id);
  assert.equal(selectJobs(views, lineages.C, prefix, 'status').notices.length, 0);
  assert.equal(cancelTarget(views, lineages.A, prefix).ok, false);
  const byExact = cancelTarget(views, lineages.A, foreign.id);
  assert.deepEqual([byExact.ok, byExact.view.id, byExact.notices.length], [true, foreign.id, 1]);
  assert.equal(cancelTarget(views, lineages.C, prefix).view.id, foreign.id);
  const ambiguous = selectJobs(views, lineages.A, 'review-', 'status');
  assert.deepEqual([ambiguous.ok, ambiguous.error.type], [false, 'usage_error']);
  assert.match(ambiguous.error.message, /longer job id/);
  const activeResult = selectJobs(views, lineages.A, views[1].id, 'result');
  assert.equal(activeResult.ok, false);
});

test('Explicit ids: a reference outside the pattern ends with usage_error before any file access', () => {
  for (const reference of ['', 'Review-1', '../x', 'a b', 'x'.repeat(65), 'job_1']) {
    assert.equal(checkReference(reference)?.type, 'usage_error', reference);
    assert.equal(selectJobs([], lineageOf(SESSION_A), reference, 'status').ok, false);
  }
  for (const reference of ['r', 'review-abc-1', 'x'.repeat(64)]) assert.equal(checkReference(reference), null);
});

test('Lineage clear time: without an id only predecessor jobs from before the clear reach status, result and cancel', () => {
  forAll(150, 805, (random) => {
    const [current, previous] = [uuidOf(random), uuidOf(random)];
    const boundMs = T0 + 500_000;
    const lineage = lineageOf(current, [{ sessionId: previous, boundMs }]);
    const offsets = Array.from({ length: 1 + Math.floor(random() * 6) }, () => Math.floor(random() * 400_000) - 200_000);
    const views = offsets.map((offset, at) =>
      (random() < 0.5 ? finished : running)({ sessionId: previous, createdMs: boundMs + offset + at }),
    );
    const members = selectJobs(views, lineage, null, 'status').jobs;
    members.forEach((view) => assert.ok(view.createdMs < boundMs));
    const result = selectJobs(views, lineage, null, 'result');
    if (result.ok) assert.ok(result.jobs[0].createdMs < boundMs);
    const target = cancelTarget(views, lineage, null);
    if (target.ok) assert.ok(target.view.createdMs < boundMs);
    assert.equal(members.length + selectJobs(views, lineage, null, 'status').others.length, views.length);
  });
});

const followUpChain = (random, length, conversationId) =>
  Array.from({ length }, (_, at) => at).reduce((chain, at) => {
    const createdMs = T0 + at * 10_000;
    const predecessor = chain.at(-1);
    const view = finished({
      kind: 'task',
      sessionId: random() < 0.5 ? SESSION_A : SESSION_B,
      createdMs,
      conversationId,
      followUp: predecessor ? { predecessorId: predecessor.id, conversationId, cwd: '/w' } : undefined,
    });
    return [...chain, view];
  }, []);

test('Follow-up lineage: lineages of 1 to 15 jobs keep one linear order; a pruned predecessor shows as pruned', () => {
  forAll(100, 806, (random) => {
    const length = 1 + Math.floor(random() * 15);
    const conversationId = `conv-${Math.floor(random() * 1e9)}`;
    const chain = followUpChain(random, length, conversationId);
    const [record] = followUpLineages(chain.toSorted(() => random() - 0.5));
    assert.equal(record.conversationId, conversationId);
    assert.deepEqual(
      record.jobs.map((entry) => entry.jobId),
      chain.map((view) => view.id),
    );
    assert.equal(record.creatingJobId, chain[0].id);
    assert.equal(record.driver, 'idle');
    const predecessors = chain.map((view) => view.followUp?.jobId).filter(Boolean);
    assert.equal(new Set(predecessors).size, predecessors.length, 'no job has two follow-ups');
    if (length > 1) {
      const pruned = followUpLineages(chain.slice(1));
      assert.deepEqual(pruned[0].jobs[0], { jobId: chain[0].id, pruned: true });
      assert.equal(pruned[0].agyVersions[0], null);
    }
  });
});

test('Follow-up lineage: the driver state reads active jobs, leases and tickets; newest conversation first', () => {
  const older = followUpChain(() => 0.1, 2, 'conv-old');
  const newer = followUpChain(() => 0.9, 1, 'conv-new').map((view) => ({ ...view, createdMs: T0 + 900_000 }));
  assert.deepEqual(
    followUpLineages([...older, ...newer]).map((record) => record.conversationId),
    ['conv-new', 'conv-old'],
  );
  const active = running({ kind: 'task', conversationId: 'conv-x' });
  assert.equal(followUpLineages([active])[0].driver, 'driven');
  const held = { ...finished({ kind: 'task', conversationId: 'conv-x' }), conversationLease: 'held' };
  assert.equal(followUpLineages([held])[0].driver, 'held');
  const ticket = jobView(
    {
      id: 'task-zz-aaaaaa',
      createdMs: T0,
      unreadable: [],
      ticket: { record: { jobId: 'task-zz-aaaaaa', sessionId: SESSION_A, mintedAt: iso(T0), expiresAt: iso(T0 + 600_000), followUp: { predecessorId: 'x', conversationId: 'conv-x' } }, status: 'pending' },
    },
    { nowMs: T0 + 1000 },
  );
  const idle = finished({ kind: 'task', conversationId: 'conv-x' });
  assert.equal(followUpLineages([idle, ticket])[0].driver, 'ticketed');
  assert.equal(followUpLineages([idle])[0].driver, 'idle');
  assert.ok(TERMINAL_STATES.has('cancelled'));
});
