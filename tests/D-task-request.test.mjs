// SPDX-License-Identifier: Apache-2.0
/** @file Checks the rescue request rules: argument parsing, request validation, the resume candidate and the ticket check. */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EFFORT_LEVELS, checkTicket, lateFlag, parseTaskArgs, resumeCandidate, validateTaskRequest } from '../plugins/agy/scripts/lib/task-request.mjs';
import { forAll, randomString } from './generators.mjs';

const SESSION = '11111111-1111-4111-8111-111111111111';
const EARLIER = '22222222-2222-4222-8222-222222222222';
const OTHER = '33333333-3333-4333-8333-333333333333';
const WORKSPACE = { root: '/work/repo', key: 'repo-0123456789abcdef' };
const MINTED = '2026-12-09T10:00:00.000Z';

// WHY: the tests pass the membership rule itself, so each case states its lineage without link records.
const member = (jobId, ownerId, lineage) => {
  if (ownerId !== null && ownerId === lineage.sessionId) return true;
  const time = Number.parseInt(jobId.split('-')[1], 36);
  return lineage.predecessors.some((pair) => pair.sessionId === ownerId && time < pair.boundMs);
};
const lineageOf = (sessionId, predecessors = []) => ({ sessionId, predecessors });
const idAt = (kind, ms, random = 'abc123') => `${kind}-${ms.toString(36)}-${random}`;

const flags = (overrides = {}) => ({
  wait: false,
  background: false,
  resume: false,
  fresh: false,
  write: false,
  readOnly: false,
  model: null,
  effort: null,
  taskText: 'fix the failing test',
  ...overrides,
});

const facts = (overrides = {}) => ({
  schemaVersion: 1,
  sessionId: SESSION,
  delegated: false,
  workspace: WORKSPACE,
  stateRootInside: false,
  candidate: null,
  ticketId: idAt('task', Date.parse(MINTED)),
  mintedAt: MINTED,
  rawArguments: 'fix the failing test',
  writeOnlyInFile: false,
  ...overrides,
});

const candidate = (overrides = {}) => ({
  jobId: 'task-a-1',
  conversationId: 'conv-1',
  predecessorId: 'task-b-2',
  cwd: '/work/repo',
  agyVersion: '1.5.25',
  write: true,
  driver: 'idle',
  ...overrides,
});

test('parseTaskArgs keeps the task text after the leading flags verbatim', () => {
  const parsed = parseTaskArgs("--model gemini-3-pro --effort high --resume fix the 'quoted' $(touch x) `y` bug --terminal-sandbox --background  ");
  assert.equal(parsed.ok, true);
  assert.deepEqual(parsed.value, {
    wait: false,
    background: false,
    resume: true,
    fresh: false,
    write: false,
    readOnly: false,
    model: 'gemini-3-pro',
    effort: 'high',
    taskText: "fix the 'quoted' $(touch x) `y` bug --terminal-sandbox --background",
  });
  assert.equal(parseTaskArgs('').value.taskText, '');
  assert.equal(parseTaskArgs('--wait').value.wait, true);
});

test('Rescue arguments: --write and --read-only count only among the leading flags; a trailing flag stays text and gets named', () => {
  const pair = (text) => { const { write, readOnly, taskText } = parseTaskArgs(text).value; return [write, readOnly, taskText]; };
  assert.deepEqual(pair('--write fix it'), [true, false, 'fix it']);
  assert.deepEqual(pair('--read-only explain the code'), [false, true, 'explain the code']);
  assert.deepEqual(pair('fix it --write'), [false, false, 'fix it --write'], 'a flag inside the request authorizes nothing');
  for (const [text, flag] of [['fix it --write', '--write'], ['fix it --background  ', '--background'], ['fix it --model gemini-3-pro', '--model'], ['look\n--read-only', '--read-only']]) {
    assert.equal(lateFlag(text), flag, text);
  }
  for (const text of ['fix it', 'explain the --write flag of the tool', 'fix --writer', '--write', 'use --unknown']) assert.equal(lateFlag(text), null, text);
});

test('Rescue arguments: malformed flags end with usage_error', () => {
  for (const text of ['--write --write fix it', '--wait --wait fix it', '--model /etc/passwd fix it', '--effort', '--unknown fix it', '--terminal-sandbox --wait fix it', '--wait --terminal-sandbox fix it', '--resume --terminal-sandbox']) {
    const parsed = parseTaskArgs(text);
    assert.equal(parsed.ok, false, text);
    assert.equal(parsed.error.type, 'usage_error', text);
  }
});

test('Rescue arguments: none and minimal end with usage_error that lists the five levels; no effort stays null', () => {
  for (const effort of ['none', 'minimal', 'extreme']) {
    const verdict = validateTaskRequest(flags({ effort }), facts());
    assert.equal(verdict.ok, false);
    assert.equal(verdict.error.type, 'usage_error');
    for (const level of EFFORT_LEVELS) assert.match(verdict.error.message, new RegExp(`\\b${level}\\b`));
  }
  assert.equal(validateTaskRequest(flags(), facts()).value.effort, null);
  for (const effort of EFFORT_LEVELS) assert.equal(validateTaskRequest(flags({ effort }), facts()).value.effort, effort);
});

test('validateTaskRequest refuses the call contexts and the contradicting choices of the design', () => {
  const cases = [
    [flags(), facts({ delegated: true }), 'delegated_run'],
    [flags(), facts({ sessionId: null }), 'usage_error'],
    [flags(), facts({ stateRootInside: true }), 'invalid_state_root'],
    [flags({ wait: true, background: true }), facts(), 'usage_error'],
    [flags({ resume: true, fresh: true }), facts({ candidate: candidate() }), 'usage_error'],
    [flags({ write: true, readOnly: true }), facts(), 'usage_error'],
    [flags({ taskText: '   ' }), facts(), 'usage_error'],
    [flags({ resume: true }), facts(), 'usage_error'],
  ];
  for (const [requestFlags, callFacts, type] of cases) {
    const verdict = validateTaskRequest(requestFlags, callFacts);
    assert.equal(verdict.ok, false);
    assert.equal(verdict.error.type, type);
    assert.equal(verdict.startReaper, false);
  }
});

test('One driver per conversation: a follow-up of a driven or ticketed conversation is refused; a held lease starts the reaper', () => {
  for (const driver of ['driven', 'ticketed', 'held']) {
    const verdict = validateTaskRequest(flags({ resume: true }), facts({ candidate: candidate({ driver }) }));
    assert.equal(verdict.ok, false);
    assert.equal(verdict.error.type, 'usage_error');
    assert.equal(verdict.startReaper, driver === 'held');
  }
});

test('a fresh request with --write freezes the write profile, the wait default and the workspace root as cwd', () => {
  const verdict = validateTaskRequest(flags({ write: true, model: 'gemini-3-pro' }), facts());
  assert.equal(verdict.ok, true);
  assert.deepEqual(
    { ...verdict.value, flags: undefined },
    {
      schemaVersion: 1,
      kind: 'task',
      sessionId: SESSION,
      workspaceKey: WORKSPACE.key,
      workspaceRoot: WORKSPACE.root,
      flags: undefined,
      rawArguments: 'fix the failing test',
      model: 'gemini-3-pro',
      effort: null,
      write: true,
      resume: null,
      wait: true,
      profile: 'task-write',
      createdAt: MINTED,
      ticketId: facts().ticketId,
      mintedAt: MINTED,
      followUp: null,
      taskText: 'fix the failing test',
      cwd: WORKSPACE.root,
    },
  );
  assert.equal(validateTaskRequest(flags({ background: true }), facts()).value.wait, false);
  for (const readOnly of [true, false]) {
    const { profile, write } = validateTaskRequest(flags({ readOnly }), facts()).value;
    assert.deepEqual([profile, write], ['task-read-only', false], 'without --write a rescue only reads');
  }
});

test('a follow-up never inherits the access of the earlier run', () => {
  for (const earlier of [true, false, null]) {
    const callFacts = facts({ candidate: candidate({ write: earlier }) });
    const plain = validateTaskRequest(flags({ resume: true, taskText: 'apply the top fix' }), callFacts).value;
    assert.deepEqual([plain.profile, plain.write, plain.followUp.write], ['task-read-only', false, earlier]);
    const asked = validateTaskRequest(flags({ resume: true, write: true, taskText: 'apply the top fix' }), callFacts).value;
    assert.deepEqual([asked.profile, asked.write, asked.followUp.write], ['task-write', true, earlier]);
  }
});

test('a follow-up names the newest job of the conversation, keeps its cwd and accepts an empty task text', () => {
  const verdict = validateTaskRequest(flags({ resume: true, taskText: '' }), facts({ candidate: candidate({ cwd: '/work/repo' }) }));
  assert.equal(verdict.ok, true);
  assert.deepEqual(verdict.value.followUp, { predecessorId: 'task-b-2', conversationId: 'conv-1', cwd: '/work/repo', agyVersion: '1.5.25', write: true });
  assert.equal(verdict.value.resume, 'conv-1');
  assert.equal(verdict.value.taskText, '');
});

test('generative: every accepted request has consistent choices and every refusal has a reason', () => {
  const words = ['fix it', '', '  ', 'continue', 'explain --terminal-sandbox --fresh'];
  forAll(400, 31, (random) => {
    const pick = (values) => values[Math.floor(random() * values.length)];
    const requestFlags = flags({
      wait: random() < 0.3,
      background: random() < 0.3,
      resume: random() < 0.4,
      fresh: random() < 0.3,
      write: random() < 0.4,
      readOnly: random() < 0.3,
      effort: pick([null, ...EFFORT_LEVELS, 'none', 'minimal']),
      model: pick([null, randomString(random, 'abc-123', 8) || null]),
      taskText: pick(words),
    });
    const { wait, background, resume, fresh, write, readOnly, model, effort, taskText } = requestFlags;
    const raw = [
      wait && '--wait', background && '--background', resume && '--resume', fresh && '--fresh', write && '--write', readOnly && '--read-only',
      model && `--model ${model}`, effort && `--effort ${effort}`, taskText,
    ].filter(Boolean).join(' ');
    const parsed = parseTaskArgs(raw);
    if (model?.startsWith('-')) {
      assert.deepEqual(parsed, { ok: false, error: { type: 'usage_error', message: '--model needs a value.' } });
    } else {
      assert.deepEqual(parsed, { ok: true, value: { ...requestFlags, taskText: taskText.trimEnd() } });
    }
    const callFacts = facts({
      delegated: random() < 0.1,
      sessionId: random() < 0.1 ? null : SESSION,
      stateRootInside: random() < 0.1,
      candidate: random() < 0.5 ? null : candidate({ driver: pick(['idle', 'driven', 'held', 'ticketed']) }),
    });
    const verdict = validateTaskRequest(requestFlags, callFacts);
    const acceptable =
      !callFacts.delegated &&
      callFacts.sessionId !== null &&
      !callFacts.stateRootInside &&
      !(requestFlags.wait && requestFlags.background) &&
      !(requestFlags.resume && requestFlags.fresh) &&
      !(write && readOnly) &&
      (requestFlags.effort === null || EFFORT_LEVELS.includes(requestFlags.effort)) &&
      (requestFlags.resume || requestFlags.taskText.trim() !== '') &&
      (!requestFlags.resume || callFacts.candidate?.driver === 'idle');
    assert.equal(verdict.ok, acceptable);
    if (verdict.ok) {
      assert.deepEqual([verdict.value.profile, verdict.value.write], [write ? 'task-write' : 'task-read-only', write]);
      assert.equal(verdict.value.wait, !requestFlags.background);
      assert.equal(verdict.value.resume !== null, requestFlags.resume);
    } else {
      assert.ok(verdict.error.message.length > 0);
    }
  });
});

const view = (overrides) => ({
  kind: 'task',
  sessionId: SESSION,
  state: 'completed',
  phase: 'done',
  terminal: true,
  failureClass: null,
  conversationId: null,
  workerPid: 1,
  source: 'state',
  followUp: null,
  conversationLease: 'none',
  agyVersion: '1.5.25',
  cwd: '/work/repo',
  ...overrides,
});

test('Rescue arguments: the candidate is the newest terminal rescue job of the lineage; review, gate and seed jobs never qualify', () => {
  const at = Date.parse(MINTED);
  const jobs = [
    view({ id: idAt('task', at - 3000), createdAt: '2026-12-09T09:59:57.000Z', conversationId: 'conv-old' }),
    view({ id: idAt('task', at - 2000), createdAt: '2026-12-09T09:59:58.000Z', conversationId: 'conv-new' }),
    view({ id: idAt('review', at - 1000), kind: 'review', createdAt: '2026-12-09T09:59:59.000Z', conversationId: 'conv-review' }),
    view({ id: idAt('gate', at - 900), kind: 'gate', createdAt: '2026-12-09T09:59:59.100Z', conversationId: 'conv-gate' }),
    view({ id: idAt('seed', at - 800), kind: 'seed', createdAt: '2026-12-09T09:59:59.200Z', conversationId: 'conv-seed' }),
    view({ id: idAt('task', at - 700), sessionId: OTHER, createdAt: '2026-12-09T09:59:59.300Z', conversationId: 'conv-other' }),
    view({ id: idAt('task', at - 600), createdAt: '2026-12-09T09:59:59.400Z', conversationId: null }),
  ];
  const found = resumeCandidate(jobs, lineageOf(SESSION), member);
  assert.equal(found.conversationId, 'conv-new');
  assert.equal(found.driver, 'idle');
  assert.equal(resumeCandidate(jobs.filter((job) => job.kind !== 'task'), lineageOf(SESSION), member), null);
  assert.equal(resumeCandidate(jobs, lineageOf(OTHER), member).conversationId, 'conv-other');
});

test('Follow-up lineage: after /clear the candidate comes from the predecessor, and the follow-up names the newest job of any session', () => {
  const at = Date.parse(MINTED);
  const before = view({ id: idAt('task', at - 5000), sessionId: EARLIER, createdAt: '2026-12-09T09:59:55.000Z', conversationId: 'conv-1' });
  const otherSessionNewest = view({ id: idAt('task', at - 1000), sessionId: OTHER, createdAt: '2026-12-09T09:59:59.000Z', conversationId: 'conv-1', cwd: '/work/repo', agyVersion: '1.5.27' });
  const lineage = lineageOf(SESSION, [{ sessionId: EARLIER, boundMs: at - 4000 }]);
  const found = resumeCandidate([before, otherSessionNewest], lineage, member);
  assert.equal(found.jobId, before.id);
  assert.equal(found.predecessorId, otherSessionNewest.id);
  assert.equal(found.agyVersion, '1.5.27');
  const afterBound = view({ ...before, id: idAt('task', at - 3000), createdAt: '2026-12-09T09:59:57.000Z' });
  assert.equal(resumeCandidate([afterBound], lineage, member), null);
});

test('One driver per conversation: the driver state reads active jobs, queued follow-ups, leases and outstanding tickets', () => {
  const at = Date.parse(MINTED);
  const done = view({ id: idAt('task', at - 5000), createdAt: '2026-12-09T09:59:55.000Z', conversationId: 'conv-1' });
  const driverWith = (extra) => resumeCandidate([done, ...extra], lineageOf(SESSION), member).driver;
  assert.equal(driverWith([]), 'idle');
  assert.equal(driverWith([view({ id: idAt('task', at - 100), createdAt: '2026-12-09T09:59:59.900Z', terminal: false, state: 'running', conversationId: 'conv-1' })]), 'driven');
  assert.equal(
    driverWith([view({ id: idAt('task', at - 100), createdAt: '2026-12-09T09:59:59.900Z', terminal: false, state: 'queued', followUp: { jobId: done.id, conversationId: 'conv-1' } })]),
    'driven',
  );
  assert.equal(resumeCandidate([{ ...done, conversationLease: 'live' }], lineageOf(SESSION), member).driver, 'driven');
  assert.equal(resumeCandidate([{ ...done, conversationLease: 'held' }], lineageOf(SESSION), member).driver, 'held');
  const ticket = (state) => ({ id: idAt('task', at), kind: 'task', sessionId: SESSION, state, terminal: false, source: 'ticket', createdAt: MINTED, followUp: { jobId: done.id, conversationId: 'conv-1' } });
  assert.equal(driverWith([ticket('awaiting-launch')]), 'ticketed');
  assert.equal(driverWith([ticket('launching')]), 'ticketed');
  assert.equal(driverWith([ticket('expired')]), 'idle');
});

test('Launch ticket: checkTicket refuses another workspace, a session outside the lineage and an expired ticket', () => {
  const at = Date.parse(MINTED);
  const ticket = { jobId: idAt('task', at), sessionId: SESSION, workspaceKey: WORKSPACE.key, mintedAt: MINTED, expiresAt: '2026-12-09T10:10:00.000Z' };
  const now = '2026-12-09T10:05:00.000Z';
  assert.deepEqual(checkTicket(ticket, lineageOf(SESSION), WORKSPACE.key, now, member), { ok: true });
  const refusals = [
    [checkTicket(ticket, lineageOf(SESSION), 'other-key', now, member), 'workspace'],
    [checkTicket(ticket, lineageOf(OTHER), WORKSPACE.key, now, member), 'session'],
    [checkTicket(ticket, lineageOf(null), WORKSPACE.key, now, member), 'session'],
    [checkTicket(ticket, lineageOf(SESSION), WORKSPACE.key, ticket.expiresAt, member), 'expired'],
    [checkTicket(ticket, lineageOf(SESSION), WORKSPACE.key, '2026-12-09T11:00:00.000Z', member), 'expired'],
  ];
  for (const [verdict, reason] of refusals) {
    assert.equal(verdict.ok, false);
    assert.equal(verdict.reason, reason);
    assert.equal(verdict.error.type, 'launch_unauthorized');
    assert.equal(verdict.error.reason, reason);
    assert.match(verdict.error.message, /\/agy:rescue/);
  }
});

test('Follow-up lineage: a ticket minted before /clear launches from the new session of its lineage', () => {
  const at = Date.parse(MINTED);
  const ticket = { jobId: idAt('task', at), sessionId: EARLIER, workspaceKey: WORKSPACE.key, mintedAt: MINTED, expiresAt: '2026-12-09T10:10:00.000Z' };
  const lineage = lineageOf(SESSION, [{ sessionId: EARLIER, boundMs: at + 1000 }]);
  assert.deepEqual(checkTicket(ticket, lineage, WORKSPACE.key, '2026-12-09T10:01:00.000Z', member), { ok: true });
  const late = lineageOf(SESSION, [{ sessionId: EARLIER, boundMs: at - 1000 }]);
  assert.equal(checkTicket(ticket, late, WORKSPACE.key, '2026-12-09T10:01:00.000Z', member).reason, 'session');
});
