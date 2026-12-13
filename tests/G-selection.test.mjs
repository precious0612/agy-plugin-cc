// SPDX-License-Identifier: Apache-2.0
/** @file Checks the cancel selection, the prefixes, the cancelled view, the ticket race and the result additions of every job kind with the providers of the integrated build. */

import assert from 'node:assert/strict';
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { CANCEL_PROVIDERS, run as cancelRun } from '../plugins/agy/scripts/lib/handlers/cancel.mjs';
import { launch } from '../plugins/agy/scripts/lib/launch.mjs';
import { renderResult } from '../plugins/agy/scripts/lib/render-result.mjs';
import { OVERLAY_NOTICE } from '../plugins/agy/scripts/lib/render-status.mjs';
import { RESCUE_NOTICE } from '../plugins/agy/scripts/lib/render-task.mjs';
import { createLink } from '../plugins/agy/scripts/lib/state-sessions.mjs';
import { consumeTicket, createTicket, readTicket } from '../plugins/agy/scripts/lib/state-tickets.mjs';
import { BASE_MS, CONVERSATION, SESSIONS, captureRun, detailedView, jobIdOf, makeViewRoot, readJsonIf, resultRecord, runView, writeJob } from './fixtures/state/G-view-fixtures.mjs';
import { COMPANION } from './runtime-fixture.mjs';

const CLEAR_MS = BASE_MS;

// WHY: a running fixture job names the test process as its worker, so no acknowledgment comes; the recorder keeps the reaper from starting on a fixture root.
const providers = () => {
  const calls = { reaper: [] };
  return {
    calls,
    providers: {
      ...CANCEL_PROVIDERS,
      startReaper: (root, key, id) => calls.reaper.push(id) && { started: true, requested: false },
      ackWaitMs: 200,
    },
  };
};

const cancel = (root, session, args, used) => captureRun(() => cancelRun({ 'state-root': root.stateRoot, session, args }, {}, used), root.repo);

const linkClear = (root) =>
  createLink(root.stateRoot, {
    schemaVersion: 1,
    sessionId: SESSIONS.b,
    predecessorId: SESSIONS.a,
    clearedAtMs: CLEAR_MS,
    lineage: [{ sessionId: SESSIONS.a, boundMs: CLEAR_MS }],
    hostPid: process.pid,
    endHalfAtMs: CLEAR_MS,
    startHalfAtMs: CLEAR_MS + 10,
    completedBy: 'SessionStart',
  });

const active = (root, kind, ms, random, sessionId) => {
  const id = jobIdOf(kind, ms, random);
  return { id, dir: writeJob(root, { id, kind, sessionId, createdMs: ms, state: { state: 'running', phase: 'running' } }) };
};

const ticketOf = (root, ms, random) => ({
  schemaVersion: 1,
  jobId: jobIdOf('task', ms, random),
  sessionId: SESSIONS.a,
  workspaceKey: root.workspace.key,
  mintedAt: new Date(ms).toISOString(),
  expiresAt: new Date(Date.now() + 600_000).toISOString(),
  request: {
    schemaVersion: 1,
    kind: 'task',
    sessionId: SESSIONS.a,
    workspaceKey: root.workspace.key,
    workspaceRoot: root.workspace.root,
    cwd: root.workspace.root,
    profile: 'task-write',
    write: true,
    taskText: 'fix it',
    rawArguments: 'fix it',
    flags: {},
    model: null,
    effort: null,
    resume: null,
    wait: false,
    followUp: null,
    createdAt: new Date(ms).toISOString(),
  },
  followUp: null,
});

test('Lineage clear time (cancel part): cancel without an id in the successor reaches only the pre-clear job of the predecessor', async (t) => {
  const root = makeViewRoot(t);
  assert.ok(linkClear(root));
  const before = active(root, 'task', CLEAR_MS - 5000, 'pre001', SESSIONS.a);
  const after = active(root, 'task', CLEAR_MS + 5000, 'post01', SESSIONS.a);
  const { providers: used } = providers();
  const output = await cancel(root, SESSIONS.b, '', used);
  assert.equal(output.code, 0, output.stderr);
  assert.match(output.stdout, new RegExp(`^Cancel requested for ${before.id} \\(rescue\\)\\.`, 'm'));
  assert.ok(existsSync(join(before.dir, 'cancel.json')));
  assert.equal(existsSync(join(after.dir, 'cancel.json')), false, 'a job of the predecessor from after the clear stays out');
  const own = await cancel(root, SESSIONS.a, '', used);
  assert.equal(own.code, 1, 'the predecessor itself sees two active jobs');
  assert.match(own.stderr, /^usage_error: 2 jobs are active: /m);
});

test('Default choices (cancel part): the only active job or pending ticket of the lineage; several end with usage_error; gate jobs stay out', async (t) => {
  const root = makeViewRoot(t);
  const { providers: used } = providers();
  const none = await cancel(root, SESSIONS.a, '', used);
  assert.deepEqual([none.code, none.stderr.trim()], [1, 'usage_error: No active job of this session to cancel.']);
  active(root, 'gate', BASE_MS - 2000, 'gate01', SESSIONS.a);
  const task = active(root, 'task', BASE_MS - 1000, 'task01', SESSIONS.a);
  const only = await cancel(root, SESSIONS.a, '', used);
  assert.equal(only.code, 0, only.stderr);
  assert.match(only.stdout, new RegExp(`^Cancel requested for ${task.id} \\(rescue\\)\\.`, 'm'), 'the gate job is no default choice');
  const ticket = ticketOf(root, BASE_MS, 'tick01');
  assert.ok(createTicket(root.stateRoot, ticket).ok);
  const review = active(root, 'review', BASE_MS + 1000, 'rev001', SESSIONS.a);
  const several = await cancel(root, SESSIONS.a, '', used);
  assert.equal(several.code, 1);
  assert.match(several.stderr, new RegExp(`^usage_error: 3 jobs are active: .*${review.id}.*${ticket.jobId}.*\\. Pass the job id to cancel\\.$`, 'm'));
  const revoked = await cancel(root, SESSIONS.a, ticket.jobId, used);
  assert.equal(revoked.code, 0, revoked.stderr);
  assert.equal(readTicket(root.stateRoot, root.workspace.key, ticket.jobId).state, 'revoked');
});

test('Explicit ids (prefix part): a unique prefix resolves for status, result and cancel; an ambiguous one ends with usage_error; a prefix stays in the lineage', async (t) => {
  const root = makeViewRoot(t);
  const done = jobIdOf('review', BASE_MS, 'unique');
  writeJob(root, { id: done, kind: 'review', sessionId: SESSIONS.a, createdMs: BASE_MS, state: { state: 'completed', phase: 'done' }, result: resultRecord(done, 'review') });
  const twinA = active(root, 'task', BASE_MS + 1000, 'twin01', SESSIONS.a);
  active(root, 'task', BASE_MS + 1000, 'twin02', SESSIONS.a);
  const single = active(root, 'task', BASE_MS + 1500, 'solo01', SESSIONS.a);
  const foreign = active(root, 'task', BASE_MS + 2000, 'other1', SESSIONS.c);
  const prefix = done.slice(0, -3);
  for (const subcommand of ['status', 'result']) {
    const shown = runView(root, [subcommand, '--state-root', root.stateRoot, '--session', SESSIONS.a, '--args', prefix, '--json']);
    assert.equal(shown.status, 0, `${subcommand}: ${shown.stderr}`);
    assert.equal(JSON.parse(shown.stdout).job.id, done, subcommand);
  }
  const ambiguous = runView(root, ['status', '--state-root', root.stateRoot, '--session', SESSIONS.a, '--args', twinA.id.slice(0, -2)]);
  assert.equal(ambiguous.status, 1);
  assert.match(ambiguous.stderr, /^usage_error: The prefix .* matches 2 jobs; type a longer job id\.$/m);
  const { providers: used } = providers();
  const outside = await cancel(root, SESSIONS.a, foreign.id.slice(0, -1), used);
  assert.equal(outside.code, 1, 'a prefix never reaches another session');
  assert.match(outside.stderr, /^usage_error: No job matches /m);
  assert.equal(existsSync(join(foreign.dir, 'cancel.json')), false);
  const twins = await cancel(root, SESSIONS.a, twinA.id.slice(0, -1), used);
  assert.equal(twins.code, 1, 'an ambiguous cancel prefix writes no cancel record');
  assert.equal(existsSync(join(twinA.dir, 'cancel.json')), false);
  const unique = await cancel(root, SESSIONS.a, single.id.slice(0, -2), used);
  assert.equal(unique.code, 0, unique.stderr);
  assert.ok(existsSync(join(single.dir, 'cancel.json')));
});

test('IT3-O23 (view part): a cancel record shows the job cancelled in the phase stopping before any terminal evidence', (t) => {
  const root = makeViewRoot(t);
  const { id } = active(root, 'task', BASE_MS, 'stop01', SESSIONS.a);
  writeJob(root, { id: `${id}x`, kind: 'task', sessionId: SESSIONS.a, createdMs: BASE_MS, state: { state: 'running', phase: 'running' }, cancel: { schemaVersion: 1, requestedAt: new Date().toISOString(), requestedBy: SESSIONS.a } });
  const shown = runView(root, ['status', '--state-root', root.stateRoot, '--session', SESSIONS.a, '--args', `${id}x`, '--json']);
  assert.equal(shown.status, 0, shown.stderr);
  const { job } = JSON.parse(shown.stdout);
  assert.deepEqual([job.state, job.phase, job.terminal], ['cancelled', 'stopping', false]);
  assert.equal(readJsonIf(join(root.jobsDir, `${id}x`, 'reap.json')), undefined, 'the view writes no terminal record for a live worker');
  const other = JSON.parse(runView(root, ['status', '--state-root', root.stateRoot, '--session', SESSIONS.a, '--args', id, '--json']).stdout).job;
  assert.equal(other.state, 'running', 'a job without a cancel record keeps its state');
});

const launchRequestOf = (root, ticket) => ({
  stateRoot: root.stateRoot,
  workspace: { root: root.workspace.root, key: root.workspace.key },
  request: ticket.request,
  assets: [],
  companionPath: COMPANION,
});

test('Ticket race: a cancel before the consumption revokes the ticket and the launch is refused; one after it leaves one cancelled folder that the launcher finds', async (t) => {
  const root = makeViewRoot(t);
  const { providers: used } = providers();
  const first = ticketOf(root, BASE_MS, 'race01');
  assert.ok(createTicket(root.stateRoot, first).ok);
  const revoked = await cancel(root, SESSIONS.a, first.jobId, used);
  assert.equal(revoked.code, 0, revoked.stderr);
  assert.deepEqual(consumeTicket(root.stateRoot, root.workspace.key, first.jobId), { ok: false, reason: 'revoked' });
  assert.equal(existsSync(join(root.jobsDir, first.jobId)), false, 'the revoked ticket leaves no job folder');

  const second = ticketOf(root, BASE_MS + 1000, 'race02');
  assert.ok(createTicket(root.stateRoot, second).ok);
  const consumed = consumeTicket(root.stateRoot, root.workspace.key, second.jobId);
  assert.equal(consumed.ok, true);
  const late = await cancel(root, SESSIONS.a, second.jobId, used);
  assert.equal(late.code, 0, late.stderr);
  const dir = join(root.jobsDir, second.jobId);
  assert.deepEqual([readJsonIf(join(dir, 'reap.json')).state, readJsonIf(join(dir, 'reap.json')).failureClass], ['cancelled', null], 'Failed launch (cancel part): the folder of the consumed ticket holds the cancelled record');
  assert.equal(readJsonIf(join(dir, 'request.json')).taskText, 'fix it');
  mkdirSync(join(root.stateRoot, 'live'), { recursive: true });
  const launched = launch(launchRequestOf(root, consumed.ticket), consumed.ticket);
  assert.deepEqual(launched, { jobId: second.jobId, jobDir: dir, workerPid: null, recorded: { state: 'cancelled', failureClass: null } }, 'one recorded outcome: the launcher spawns no worker');
});

const viewOf = (kind, record, fields = {}) =>
  detailedView({
    kind,
    state: record.outcome.state,
    failureClass: record.outcome.failureClass,
    terminal: true,
    source: 'result',
    conversationId: CONVERSATION,
    records: { result: record, request: {} },
    ...fields,
  });

const blocks = (text) => [...text.matchAll(/^BEGIN AGY OUTPUT (\w+)$/gm)].map((match) => match[1]);
const count = (text, needle) => text.split(needle).length - 1;

test('Result content (seed and gate kinds): each kind renders once with the shared additions and one copy of its resume lines and notices', () => {
  const seed = resultRecord('seed-x', 'seed', {
    renderInput: {
      form: 'seed',
      jobId: 'seed-x',
      outcome: { state: 'completed', failureClass: null, schemaErrors: [] },
      conversationId: CONVERSATION,
      agyVersion: '1.5.25',
      response: 'I acknowledge the context handoff.',
      workspaceRoot: '/work/repo',
      handoff: { keptTurns: 2, bytes: 900, redactions: 0, gapSummary: 'none' },
      ledger: { number: 1, created: true },
      superseded: null,
    },
  });
  const seedText = renderResult(seed, viewOf('seed', seed), '3333333333333333', '4444444444444444');
  assert.deepEqual(blocks(seedText), ['3333333333333333', '4444444444444444']);
  assert.equal(count(seedText, 'Resume (POSIX): '), 1);
  assert.match(seedText, /^Owner: this session$/m);

  // WHY: the gate view takes its decision from the gateDecision field of the record, the content of gate-decision.json.
  const gate = {
    ...resultRecord('gate-x', 'gate', {
      renderInput: {
        jobId: 'gate-x',
        outcome: { state: 'completed', failureClass: null, schemaErrors: [] },
        decision: null,
        verdict: { decision: 'ALLOW', reason: 'Fine.', paths: [] },
        groundedPaths: [],
        window: { pathCount: 1, baseCommit: 'b'.repeat(40) },
        conversationId: CONVERSATION,
        workspaceRoot: '/work/repo',
        systemMessage: null,
      },
    }),
    gateDecision: { schemaVersion: 1, decision: 'allow', source: 'verdict', failureClass: null, systemMessage: null, windowHash: 'h', at: new Date(BASE_MS).toISOString() },
  };
  const gateText = renderResult(gate, viewOf('gate', gate), '5555555555555555', '6666666666666666');
  assert.deepEqual(blocks(gateText), ['5555555555555555'], 'the gate view places the additions in its one block');
  assert.equal(count(gateText, 'Resume (POSIX): '), 1);
  assert.equal(count(gateText, OVERLAY_NOTICE), 1);
  assert.match(gateText, /^Owner: this session$/m);
  assert.match(gateText, /Decision: allow/);
});

test('Result content (task kind): the rescue result renders once with the shared additions, one copy of its resume lines and one rescue notice', () => {
  const task = resultRecord('task-x', 'task', {
    renderInput: {
      jobId: 'task-x',
      profile: 'task-write',
      outcome: { state: 'completed', failureClass: null },
      result: {
        conversationId: CONVERSATION,
        agyVersion: '1.5.25',
        response: 'Fixed the off-by-one.',
        written: [{ path: 'src/calc.js', outside: false }],
        overlaps: [],
        otherChanges: [],
        denials: [],
        subagents: [],
        digests: [],
        drift: { before: null, after: null },
        ledger: [],
      },
      workspaceRoot: '/work/repo',
      notices: [],
    },
  });
  const text = renderResult(task, viewOf('task', task), '7777777777777777', '8888888888888888');
  assert.deepEqual(blocks(text), ['7777777777777777', '8888888888888888']);
  assert.equal(count(text, 'Resume (POSIX): '), 1);
  assert.equal(count(text, RESCUE_NOTICE), 1);
  assert.equal(count(text, OVERLAY_NOTICE), 0);
  assert.match(text, /^Owner: this session$/m);
});

test('Failed launch (reader part): a consumed ticket shows launching, and past its expiry and the launch bound a status read creates its folder with launch_failed', (t) => {
  const root = makeViewRoot(t);
  const fresh = ticketOf(root, BASE_MS, 'fresh1');
  assert.ok(createTicket(root.stateRoot, fresh).ok !== false);
  assert.ok(consumeTicket(root.stateRoot, root.workspace.key, fresh.jobId).ok);
  const launching = JSON.parse(runView(root, ['status', '--state-root', root.stateRoot, '--session', SESSIONS.a, '--args', fresh.jobId, '--json']).stdout);
  assert.equal(launching.job.state, 'launching');
  assert.equal(existsSync(join(root.jobsDir, fresh.jobId)), false, 'a consumed ticket within its bound gets no folder');
  // WHY: the expiry lies an hour back, beyond the ticket lifetime and the launch bound of a consumed ticket.
  const stale = { ...ticketOf(root, BASE_MS + 1, 'stale1'), expiresAt: new Date(Date.now() - 3_600_000).toISOString() };
  assert.ok(createTicket(root.stateRoot, stale).ok !== false);
  assert.ok(consumeTicket(root.stateRoot, root.workspace.key, stale.jobId).ok);
  const shown = runView(root, ['status', '--state-root', root.stateRoot, '--session', SESSIONS.a, '--args', stale.jobId, '--json']);
  assert.equal(shown.status, 0, shown.stderr);
  assert.deepEqual([JSON.parse(shown.stdout).job.state, JSON.parse(shown.stdout).job.failureClass], ['failed', 'launch_failed']);
  assert.equal(readJsonIf(join(root.jobsDir, stale.jobId, 'reap.json')).failureClass, 'launch_failed');
});
