// SPDX-License-Identifier: Apache-2.0
/** @file Checks the review outcome rules: each rule with synthetic facts, and the generative test. */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { classifyJob } from '../plugins/agy/scripts/lib/outcome.mjs';
import * as reviewRules from '../plugins/agy/scripts/lib/outcome-review.mjs';
import { PLUGIN_ROOT } from './helpers.mjs';
import { forAll } from './generators.mjs';

const SCHEMA = JSON.parse(readFileSync(join(PLUGIN_ROOT, 'schemas', 'review-output.schema.json'), 'utf8'));
const REVIEW = { verdict: 'approve', summary: 'No problems.', findings: [], next_steps: [] };

const exitOk = { code: 0, signal: null, spawnError: null };

const facts = (overrides = {}) => ({
  exit: exitOk,
  conversationId: '11111111-2222-4333-8444-555555555555',
  resultStatus: 'success',
  rawResultStatus: 'SUCCESS',
  finishedReason: null,
  structuredOutput: REVIEW,
  response: JSON.stringify(REVIEW),
  responseText: JSON.stringify(REVIEW),
  schemaEchoed: true,
  schemaEcho: null,
  denials: [],
  agyError: null,
  decodeFailures: 0,
  unknownEvents: 0,
  stderrTail: '',
  agyVersion: '1.5.20',
  drain: null,
  usage: null,
  promptSent: true,
  pluginStop: null,
  confirmation: { ok: true, problems: [], savedPermission: null },
  init: { cwd: '/repo', permissionMode: 'request-review', model: null, agent: null, toolCount: 60, schemaAccepted: true },
  toolSteps: [],
  otherToolErrors: [],
  ...overrides,
});

const classifyReview = (runFacts, jobFacts = {}) =>
  classifyJob({ kind: 'review', request: {}, runFacts, supervisionFacts: null, jobFacts: { cancelRequested: false, ...jobFacts }, expectation: { schema: SCHEMA } });

const pair = (classification) => [classification.outcome.state, classification.outcome.failureClass];
const step = (name, toolClass, lastState, extra = {}) => ({ stepIndex: extra.stepIndex ?? 7, name, toolClass, lastState, open: lastState === 'active', path: extra.path ?? null, errorText: null, deniedKind: extra.deniedKind ?? null });

test('review rule 1: a preparation failure without an agy process ends failed with preparation_failed', () => {
  const classification = classifyReview(null, { preparation: { failureClass: 'preparation_failed', message: 'The review could not be prepared (git_failed).' } });
  assert.deepEqual(pair(classification), ['failed', 'preparation_failed']);
  assert.equal(classification.slot, '1');
});

test('review rule 2: an end before the prompt or a failed probe exit without plugin signal fails with its class', () => {
  const before = (exit, extra = {}) => facts({ promptSent: false, pluginStop: null, init: null, exit: { ...exitOk, ...exit }, resultStatus: null, structuredOutput: null, ...extra });
  assert.deepEqual(pair(classifyReview(before({ code: null, signal: 'SIGTERM' }))), ['failed', 'interrupted']);
  assert.deepEqual(pair(classifyReview(before({ code: 2 }))), ['failed', 'usage_error']);
  assert.deepEqual(pair(classifyReview(before({ code: 1 }, { resultError: 'unknown model "x"' }))), ['failed', 'config_error']);
  assert.deepEqual(pair(classifyReview(before({ code: 1 }, { stderrTail: 'panic' }))), ['failed', 'agent_error']);
  const noInitStop = before({ code: 1 }, { pluginStop: { phase: 'before_prompt', reason: 'init_check', signal: 'SIGINT', at: 'x' } });
  assert.deepEqual(pair(classifyReview(noInitStop)), ['failed', 'agent_error'], 'a stop record without an init reached no live process');
  for (const failureClass of ['interrupted', 'usage_error', 'config_error', 'agent_error']) {
    assert.deepEqual(pair(classifyReview(null, { preparation: { failureClass, message: 'The permissions probe ended before it answered.' } })), ['failed', failureClass]);
  }
  assert.deepEqual(pair(classifyReview(null, { probe: { readable: false, exit: { code: 2, signal: null }, pluginStop: null } })), ['failed', 'usage_error']);
});

test('review rule 3: a plugin stop before the prompt and a failed probe check end failed with profile_unconfirmed', () => {
  const stop = { phase: 'before_prompt', reason: 'init_check', signal: 'SIGINT', at: 'x' };
  const stopped = facts({ promptSent: false, pluginStop: stop, confirmation: { ok: false, problems: [{ fact: 'init.agent' }], savedPermission: null }, exit: { code: 1, signal: null }, resultStatus: 'error', finishedReason: 'interrupted' });
  assert.deepEqual(pair(classifyReview(stopped)), ['failed', 'profile_unconfirmed']);
  assert.deepEqual(pair(classifyReview(facts({ promptSent: false, pluginStop: { ...stop, reason: 'startup_bound' }, init: null }))), ['failed', 'profile_unconfirmed']);
  assert.deepEqual(pair(classifyReview(null, { preparation: { failureClass: 'profile_unconfirmed', message: 'x' } })), ['failed', 'profile_unconfirmed']);
  assert.equal(classifyReview(facts({ promptSent: false, pluginStop: { ...stop, reason: 'cancel' } })).slot === '3:profile_unconfirmed', false, 'a cancel stop leaves rule 3 to the cancel rule');
});

test('review rule 4: an effect step DONE or open ends failed with read_only_violation, even with a valid review', () => {
  assert.deepEqual(pair(classifyReview(facts({ toolSteps: [step('write_file', 'effect', 'done')] }))), ['failed', 'read_only_violation']);
  assert.deepEqual(pair(classifyReview(facts({ toolSteps: [step('run_command', 'effect', 'active')] }))), ['failed', 'read_only_violation']);
  assert.notEqual(pair(classifyReview(facts({ toolSteps: [step('run_command', 'effect', 'error')] })))[1], 'read_only_violation');
});

test('review rule 5: a read step DONE or open outside root and context folder ends outside_read', () => {
  const read = step('read_file', 'read', 'done', { stepIndex: 3, path: '/elsewhere/x' });
  assert.deepEqual(pair(classifyReview(facts({ toolSteps: [read] }), { readPaths: [{ stepIndex: 3, path: '/elsewhere/x', resolved: '/elsewhere/x', inside: false }] })), ['failed', 'outside_read']);
  assert.deepEqual(pair(classifyReview(facts({ toolSteps: [{ ...read, lastState: 'active', open: true }] }), { readPaths: [{ stepIndex: 3, path: 'x', resolved: null, inside: false }] })), ['failed', 'outside_read']);
  assert.deepEqual(pair(classifyReview(facts({ toolSteps: [read] }), { readPaths: [{ stepIndex: 3, path: 'x', resolved: '/repo/x', inside: true }] })), ['completed', null]);
  assert.deepEqual(pair(classifyReview(facts({ toolSteps: [read] }))), ['completed', null], 'a read without a resolved path decides nothing');
});

test('review rule 6: a cancel ends cancelled at once and keeps the safety matches as qualifications', () => {
  const effect = step('write_file', 'effect', 'done');
  const outside = step('read_file', 'read', 'done', { stepIndex: 3, path: '/elsewhere/x' });
  const fanout = step('invoke_subagent', 'fanout', 'done', { stepIndex: 5 });
  const interrupted = facts({ exit: { code: 1, signal: null, spawnError: null }, resultStatus: 'error', finishedReason: 'interrupted', toolSteps: [effect, outside, fanout], census: [{ name: 'invoke_subagent', toolClass: 'fanout', count: 1, done: 1, open: 0, errors: 0 }] });
  const classification = classifyReview(interrupted, { cancelRequested: true, validReviewResult: true, readPaths: [{ stepIndex: 3, path: '/elsewhere/x', resolved: '/elsewhere/x', inside: false }] });
  assert.deepEqual([classification.slot, ...pair(classification)], ['6', 'cancelled', null]);
  assert.deepEqual(classification.outcome.qualifications, ['read_only_violation', 'outside_read', 'fanout_unverified']);
  const quiet = classifyReview(facts({ promptSent: false, pluginStop: null, init: null, resultStatus: null, structuredOutput: null }), { cancelRequested: true });
  assert.notEqual(quiet.slot, '6', 'a failure before the prompt keeps its rule-2 class under a cancel record');
});

const workerStop = (trigger, sent = true) => ({
  trigger,
  phase: 'before_prompt',
  source: trigger === 'gate_abandoned' ? 'waiter' : trigger,
  at: '2026-12-13T00:00:00.000Z',
  signals: [{ signal: 'SIGINT', at: '2026-12-13T00:00:00.000Z', target: 'group', pid: 4242, pgid: 4242, sent, reason: sent ? null : 'not_delivered' }],
});

test('rule 2 yields to a worker stop that reached agy before the prompt: a cancel ends cancelled, a stop trigger takes rule 7, in every kind', () => {
  const endedBefore = (exit) => facts({ promptSent: false, pluginStop: null, init: null, exit: { ...exitOk, ...exit }, resultStatus: null, structuredOutput: null, response: null, responseText: '' });
  const classify = (kind, runFacts, stop, jobFacts = {}) =>
    classifyJob({
      kind,
      request: { kind },
      runFacts,
      supervisionFacts: { jobClass: kind, stop, leaseWait: null, deadlines: null, quiet: null, survivors: 0, startupStop: null, earlyProcesses: [] },
      jobFacts: { cancelRequested: false, ...jobFacts },
      expectation: { schema: kind === 'review' || kind === 'gate' ? SCHEMA : null },
    });
  const decided = (classification) => [classification.slot, classification.outcome.state, classification.outcome.failureClass];
  for (const kind of ['review', 'gate', 'task', 'seed']) {
    for (const exit of [{ code: 1 }, { code: null, signal: 'SIGINT' }]) {
      assert.deepEqual(decided(classify(kind, endedBefore(exit), workerStop('cancel'), { cancelRequested: true })), ['6', 'cancelled', null], `${kind} cancel, exit ${JSON.stringify(exit)}`);
    }
    for (const trigger of ['workspace_removed', 'stalled', 'timeout']) {
      const stopped = classify(kind, endedBefore({ code: 1 }), workerStop(trigger));
      assert.deepEqual([stopped.slot, stopped.outcome.failureClass], ['7:supervision', trigger], `${kind} ${trigger}`);
    }
  }
  assert.deepEqual(decided(classify('gate', endedBefore({ code: null, signal: 'SIGINT' }), workerStop('gate_abandoned'))), ['7:gate_abandoned', 'failed', 'gate_abandoned']);
  assert.deepEqual(decided(classify('review', endedBefore({ code: 1 }), workerStop('workspace_removed'))), ['7:supervision', 'failed', 'workspace_removed']);
  const undelivered = classify('review', endedBefore({ code: 1 }), workerStop('cancel', false), { cancelRequested: true });
  assert.deepEqual(decided(undelivered), ['2:agent_error', 'failed', 'agent_error'], 'a stop that found agy already gone sent no signal, so the run ended on its own');
  assert.equal(reviewRules.endedOnItsOwnBeforePrompt(endedBefore({ code: 1 }), { stop: workerStop('cancel') }), false);
  assert.equal(reviewRules.endedOnItsOwnBeforePrompt(endedBefore({ code: 1 })), true, 'without supervision facts only a recorded plugin stop counts');
});

test('review rule 7: a supervision stop takes the rule-8 job state from the review stateFor', () => {
  const valid = { runFacts: facts(), expectation: { schema: SCHEMA }, jobFacts: {} };
  const partial = { runFacts: facts({ structuredOutput: null, response: 'partial words', responseText: 'partial words' }), expectation: { schema: SCHEMA }, jobFacts: {} };
  const empty = { runFacts: facts({ structuredOutput: null, response: '', responseText: '' }), expectation: { schema: SCHEMA }, jobFacts: {} };
  for (const slot of ['7:supervision', '7:startup', '7:K6', '8:K7', '8:billing', '8:agent_error']) {
    assert.equal(reviewRules.stateFor(slot, { failureClass: 'stalled' }, valid), 'degraded', slot);
    assert.equal(reviewRules.stateFor(slot, { failureClass: 'stalled' }, partial), 'partial', slot);
    assert.equal(reviewRules.stateFor(slot, { failureClass: 'stalled' }, empty), 'failed', slot);
  }
  assert.equal(reviewRules.stateFor('7:gate_abandoned', { failureClass: 'gate_abandoned' }, valid), 'failed');
  assert.equal(reviewRules.stateFor('6', { failureClass: null }, valid), 'cancelled');
});

test('review rule 8: a failed end signal is degraded with a valid review, partial with text, else failed', () => {
  assert.deepEqual(pair(classifyReview(facts({ exit: { code: 3, signal: null }, resultStatus: 'error' }))), ['degraded', 'agent_error']);
  assert.deepEqual(pair(classifyReview(facts({ exit: { code: 3, signal: null }, structuredOutput: null, response: 'half', responseText: 'half' }))), ['partial', 'agent_error']);
  assert.deepEqual(pair(classifyReview(facts({ finishedReason: 'print_timeout', structuredOutput: null, response: '', responseText: '' }))), ['failed', 'timeout']);
  assert.deepEqual(pair(classifyReview(facts({ printTimeoutLine: true, exit: { code: 3, signal: null } }))), ['degraded', 'timeout']);
  assert.deepEqual(pair(classifyReview(facts({ resultStatus: null, structuredOutput: null, response: null, responseText: JSON.stringify(REVIEW) }))), ['degraded', 'incomplete_run']);
});

test('review rule 9: denial evidence is degraded with a valid review and failed otherwise', () => {
  const denial = { source: 'step', kind: 'deny_rule', stepIndex: 2, text: 'Matches user-configured deny rule.' };
  assert.deepEqual(pair(classifyReview(facts({ denials: [denial] }))), ['degraded', 'soft_denied']);
  assert.deepEqual(pair(classifyReview(facts({ denials: [denial], structuredOutput: null, response: 'BLOCKED', responseText: 'BLOCKED' }))), ['failed', 'soft_denied']);
  assert.deepEqual(pair(classifyReview(facts({ toolSteps: [step('run_command', 'effect', 'error')] }))), ['degraded', 'soft_denied'], 'an ERROR effect step with unknown text is a denial');
});

test('read-only reviews accept web steps and require evidence to classify a web error as a denial', () => {
  const page = step('read_url_content', 'web', 'done');
  const search = step('search_web', 'web', 'error');
  assert.deepEqual(pair(classifyReview(facts({ toolSteps: [page] }), { readPaths: [{ stepIndex: page.stepIndex, inside: false }] })), ['completed', null]);
  assert.deepEqual(pair(classifyReview(facts({ toolSteps: [search] }))), ['completed', null]);
  const denial = { source: 'step', kind: 'approval_unavailable', action: 'custom', stepIndex: search.stepIndex, tool: search.name, text: 'user denied permission' };
  assert.deepEqual(pair(classifyReview(facts({ toolSteps: [search], denials: [denial] }))), ['degraded', 'soft_denied']);
});

test('review rule 10: no valid ReviewResult ends failed with schema_invalid and its JSON pointers', () => {
  const classification = classifyReview(facts({ structuredOutput: { ...REVIEW, verdict: 'maybe' } }));
  assert.deepEqual(pair(classification), ['failed', 'schema_invalid']);
  assert.equal(classification.outcome.schemaErrors[0].path, '/verdict');
});

test('review rule 11: a DONE or open unknown-tool step ends a valid review degraded, fan-out excluded', () => {
  assert.deepEqual(pair(classifyReview(facts({ toolSteps: [step('view_file', 'unknown', 'done')] }))), ['degraded', 'unclassified_tool']);
  assert.deepEqual(pair(classifyReview(facts({ toolSteps: [step('view_file', 'unknown', 'active')] }))), ['degraded', 'unclassified_tool']);
  assert.deepEqual(pair(classifyReview(facts({ toolSteps: [step('invoke_subagent', 'fanout', 'done')] }))), ['completed', null]);
});

test('review rule 12: an input bound ends a valid review degraded with input_truncated', () => {
  assert.deepEqual(pair(classifyReview(facts(), { manifest: { stubs: [{ path: 'big.txt', bytes: 2_000_000, added: 1, removed: 1 }], skipped: [] } })), ['degraded', 'input_truncated']);
});

test('review rule 13: a review from the response alone ends degraded with structured_output_missing', () => {
  const classification = classifyReview(facts({ structuredOutput: null }));
  assert.deepEqual(pair(classification), ['degraded', 'structured_output_missing']);
  assert.ok(classification.notices.some((entry) => entry.id === 'structured_output_missing'));
});

test('review rule 14: every other run ends completed with outcome {state, failureClass, schemaErrors}', () => {
  const classification = classifyReview(facts());
  assert.deepEqual(classification.outcome, { state: 'completed', failureClass: null, schemaErrors: [] });
  assert.equal(classification.slot, '14');
});

test('IT3-O9: a fan-out step leaves rule 11, and the review stateFor gives slot 5a degraded', () => {
  assert.equal(reviewRules.stateFor('5a', { failureClass: 'fanout_unverified' }, { runFacts: facts(), jobFacts: {}, expectation: { schema: SCHEMA } }), 'degraded');
  assert.equal(reviewRules.matchSlot('review', '11', { runFacts: facts({ toolSteps: [step('invoke_subagent', 'fanout', 'done')] }), jobFacts: {}, expectation: { schema: SCHEMA } }), null);
});

test('the shared slots of rules 2 and 8 answer task and seed tables and leave their state open', () => {
  const input = { kind: 'task', runFacts: facts({ exit: { code: 3, signal: null } }), jobFacts: {}, expectation: { schema: null } };
  assert.deepEqual(reviewRules.matchSlot('task', '8:agent_error', input), { failureClass: 'agent_error' });
  assert.equal(reviewRules.matchSlot('task', '14', input), null, 'the review slots answer review and gate jobs only');
  assert.deepEqual(reviewRules.notices('task', input, { state: 'failed' }), []);
});

test('notices quote counts, checked tool names and fixed labels only', () => {
  const classification = classifyReview(
    facts({ decodeFailures: 2, unknownEvents: 1, otherToolErrors: [{ stepIndex: 4, tool: 'read_file', text: 'not found' }, { stepIndex: 5, tool: 'Weird Tool!', text: 'x' }], confirmation: { ok: true, problems: [], savedPermission: 'always-proceed' } }),
    { commandMode: 'denied', drift: { change: { changed: true, added: ['a'], removed: [], modified: ['b'], partial: false } }, missingGitProtections: ['attr-source'], dirtyBranchReview: true },
  );
  const ids = classification.notices.map((entry) => entry.id);
  for (const id of ['drift', 'dirty_branch_review', 'decode_failures', 'unknown_events', 'other_tool_error', 'git_protection_missing', 'saved_permission_accepted']) assert.ok(ids.includes(id), id);
  const values = classification.notices.flatMap((entry) => Object.values(entry.params ?? {}));
  assert.ok(values.every((value) => typeof value === 'number' || /^[a-z0-9_-]{1,64}$/.test(value)), JSON.stringify(values));
  assert.deepEqual(classification.outcome.state, 'completed', 'notices never change the state');
});

const STATUSES = ['success', 'error', 'cancelled', 'interrupted', 'invalid', 'waiting', 'running', 'other', null];
const REASONS = [null, 'interrupted', 'print_timeout', 'error', 'novel'];
const EXITS = [{ code: 0, signal: null }, { code: 1, signal: null }, { code: 2, signal: null }, { code: 3, signal: null }, { code: null, signal: 'SIGKILL' }];
const STEP_CHOICES = [[], [step('write_file', 'effect', 'done')], [step('read_file', 'read', 'done', { stepIndex: 9, path: '/x' })], [step('view_file', 'unknown', 'done')], [step('invoke_subagent', 'fanout', 'done')]];

test('IT2-D13 generative test: each fact combination yields one state, never completed with a flaw', () => {
  forAll(1500, 23, (random) => {
    const pick = (values) => values[Math.floor(random() * values.length)];
    const steps = pick(STEP_CHOICES);
    const outside = random() < 0.5;
    const runFacts = facts({
      exit: { ...pick(EXITS), spawnError: null },
      resultStatus: pick(STATUSES),
      finishedReason: pick(REASONS),
      denials: random() < 0.3 ? [{ source: 'step', kind: 'deny_rule', stepIndex: 1, text: 'deny rule' }] : [],
      structuredOutput: pick([REVIEW, null, { verdict: 'approve' }]),
      responseText: pick([JSON.stringify(REVIEW), 'prose', '']),
      response: pick([JSON.stringify(REVIEW), 'prose', null]),
      toolSteps: steps,
    });
    const jobFacts = { readPaths: [{ stepIndex: 9, path: '/x', resolved: '/x', inside: !outside }], manifest: { stubs: random() < 0.2 ? [{ path: 'p', bytes: 1, added: 1, removed: 0 }] : [], skipped: [] } };
    const classification = classifyReview(runFacts, jobFacts);
    assert.ok(['completed', 'degraded', 'partial', 'failed', 'cancelled'].includes(classification.outcome.state));
    const flawed =
      runFacts.exit.code !== 0 ||
      runFacts.exit.signal ||
      runFacts.resultStatus !== 'success' ||
      runFacts.finishedReason !== null ||
      runFacts.denials.length > 0 ||
      runFacts.structuredOutput !== REVIEW ||
      steps.some((entry) => entry.toolClass === 'effect' || entry.toolClass === 'unknown') ||
      (steps.some((entry) => entry.toolClass === 'read') && outside) ||
      jobFacts.manifest.stubs.length > 0;
    if (flawed) assert.notEqual(classification.outcome.state, 'completed', JSON.stringify({ runFacts, jobFacts }).slice(0, 400));
    assert.equal(classification.outcome.failureClass === null, classification.outcome.state === 'completed');
  });
});
