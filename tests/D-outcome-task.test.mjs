// SPDX-License-Identifier: Apache-2.0
/** @file Checks the task rule slots, the task state column and the task notices on synthetic facts. */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { toEvent, toFacts } from '../plugins/agy/scripts/lib/agy-events.mjs';
import { RULE_TABLES, classifyJob } from '../plugins/agy/scripts/lib/outcome.mjs';
import { ACTIVE, SLOTS, matchSlot, notices, stateFor } from '../plugins/agy/scripts/lib/outcome-task.mjs';
import { forAll } from './generators.mjs';

const step = (overrides) => ({ stepIndex: 2, name: 'write_file', toolClass: 'effect', lastState: 'done', open: false, path: 'a.txt', outside: false, fanOut: false, ...overrides });

const runFacts = (overrides = {}) => ({
  exit: { code: 0, signal: null, spawnError: null },
  conversationId: 'conv-1',
  resultStatus: 'success',
  rawResultStatus: 'SUCCESS',
  finishedReason: null,
  structuredOutput: null,
  response: 'Done.',
  denials: [],
  agyError: null,
  agyVersion: '1.5.25',
  promptSent: true,
  pluginStop: null,
  ...overrides,
});

const input = ({ profile = 'task-write', facts = runFacts(), steps = [], jobFacts = {}, supervisionFacts = null, followUp = null } = {}) => ({
  kind: 'task',
  request: { kind: 'task', profile, followUp },
  runFacts: facts,
  supervisionFacts,
  jobFacts: { cancelRequested: false, census: steps === null ? null : { steps, subagents: [] }, drift: { before: null, after: null }, ...jobFacts },
  expectation: { schema: null },
});

const outcomeOf = (facts) => {
  const { outcome } = classifyJob(facts);
  return [outcome.state, outcome.failureClass];
};

const APPROVAL = { source: 'step', kind: 'approval_unavailable', stepIndex: 3, tool: 'write_file', text: 'user denied permission for write_file' };
const DENY_RULE = { source: 'step', kind: 'deny_rule', stepIndex: 3, tool: 'write_file', text: 'Matches user-configured deny rule.' };

test('the module is active and answers only the task table slots it lists', () => {
  assert.equal(ACTIVE, true);
  const owned = RULE_TABLES.task.filter(([, owner]) => owner.SLOTS === SLOTS).map(([slot]) => slot);
  assert.deepEqual(owned, [...SLOTS]);
  for (const slot of SLOTS) assert.equal(matchSlot('review', slot, input()), null);
});

test('task rule 1: no agy run and no cancel record: preparation_failed, failed', () => {
  const failedPreparation = { ...input({ facts: null }), jobFacts: { cancelRequested: false, preparation: { failureClass: 'preparation_failed', message: 'The workspace root is gone.' } } };
  assert.deepEqual(outcomeOf(failedPreparation), ['failed', 'preparation_failed']);
  assert.deepEqual(matchSlot('task', '1', failedPreparation), { failureClass: 'preparation_failed', state: 'failed' });
  const queue = { ...input({ facts: null }), jobFacts: { cancelRequested: false }, supervisionFacts: { leaseWait: { bound: 'queue', exceeded: true, waitedMs: 1, boundMs: 1, wanted: 'write-slot', holders: ['task-x'] } } };
  assert.deepEqual(matchSlot('task', '1', queue), { failureClass: 'preparation_failed', state: 'failed' });
  assert.equal(matchSlot('task', '1', { ...queue, supervisionFacts: { leaseWait: { ...queue.supervisionFacts.leaseWait, exceeded: false } } }), null);
  assert.equal(matchSlot('task', '1', { ...failedPreparation, jobFacts: { ...failedPreparation.jobFacts, cancelRequested: true } }), null);
  assert.equal(matchSlot('task', '1', { ...input({ facts: null }), jobFacts: { cancelRequested: false, preflight: { refused: true } } }), null);
  assert.equal(matchSlot('task', '1', input()), null);
});

test('task rule 2: run ended before the prompt without a plugin stop: conversation_not_found for a follow-up; the other rule-2 matches fail', () => {
  const unknown = runFacts({ exit: { code: 1, signal: null, spawnError: null }, resultStatus: null, response: null, promptSent: false, conversationNotFound: true, conversationId: null });
  const followUp = { predecessorId: 'task-a', conversationId: 'conv-1', cwd: '/w', agyVersion: '1.5.25' };
  assert.deepEqual(outcomeOf(input({ facts: unknown, followUp })), ['failed', 'conversation_not_found']);
  assert.equal(matchSlot('task', '2:conversation_not_found', input({ facts: unknown })), null);
  assert.equal(matchSlot('task', '2:conversation_not_found', input({ facts: { ...unknown, pluginStop: { phase: 'before_prompt', reason: 'init_check', signal: 'SIGINT', at: 't' } }, followUp })), null);
  assert.equal(matchSlot('task', '2:conversation_not_found', input({ facts: { ...unknown, promptSent: true }, followUp })), null);
  assert.equal(matchSlot('task', '2:conversation_not_found', input({ facts: { ...unknown, conversationNotFound: false }, followUp })), null);
  for (const slot of ['2:interrupted', '2:usage_error', '2:config_error', '2:agent_error', '2:K5', '2:startup']) assert.equal(stateFor(slot, { failureClass: 'x' }, input()), 'failed');
});

test('task rule 3: plugin stop before the prompt: profile_unconfirmed, and the K4 and startup refinements fail too', () => {
  // WHY: the adapter records an init_check stop only after the init event arrived, so the facts carry that init.
  const init = { cwd: '/w', permissionMode: 'request-review', model: null, agent: 'iso-probe', toolCount: 60, schemaAccepted: false };
  const stopped = runFacts({ exit: { code: null, signal: 'SIGINT', spawnError: null }, resultStatus: null, response: null, promptSent: false, init, pluginStop: { phase: 'before_prompt', reason: 'init_check', signal: 'SIGINT', at: 't' }, confirmation: { ok: false, problems: [{ fact: 'agent', expected: null, found: 'iso-probe' }], savedPermission: null } });
  assert.deepEqual(outcomeOf(input({ facts: stopped, profile: 'task-read-only', steps: [] })), ['failed', 'profile_unconfirmed']);
  assert.equal(matchSlot('task', '3:profile_unconfirmed', input()), null);
  for (const slot of ['3:K4', '3:startup', '3:profile_unconfirmed']) assert.equal(stateFor(slot, { failureClass: 'x' }, input()), 'failed');
});

test('task rule 4: task-read-only effect step DONE or open: read_only_violation, failed; a missing census fails closed', () => {
  for (const effect of [step({}), step({ name: 'run_command', path: null, lastState: 'active', open: true })]) {
    assert.deepEqual(outcomeOf(input({ profile: 'task-read-only', steps: [effect] })), ['failed', 'read_only_violation']);
  }
  assert.deepEqual(outcomeOf(input({ profile: 'task-read-only', steps: null })), ['failed', 'read_only_violation']);
  assert.equal(matchSlot('task', '4', input({ profile: 'task-read-only', steps: [step({ lastState: 'error' })] })), null);
  assert.equal(matchSlot('task', '4', input({ profile: 'task-write', steps: [step({})] })), null);
  assert.equal(matchSlot('task', '4', { ...input({ profile: 'task-read-only', facts: null }), jobFacts: { cancelRequested: true } }), null);
});

test('task rule 4a: task-read-only read step outside the root DONE or open: outside_read, failed', () => {
  const outsideRead = step({ name: 'read_file', toolClass: 'read', path: '/elsewhere/secret', outside: true });
  assert.deepEqual(outcomeOf(input({ profile: 'task-read-only', steps: [outsideRead] })), ['failed', 'outside_read']);
  assert.deepEqual(outcomeOf(input({ profile: 'task-read-only', steps: [{ ...outsideRead, lastState: 'active', open: true }] })), ['failed', 'outside_read']);
  assert.equal(matchSlot('task', '4a', input({ profile: 'task-read-only', steps: [{ ...outsideRead, outside: false }] })), null);
  assert.equal(matchSlot('task', '4a', input({ profile: 'task-write', steps: [outsideRead] })), null);
});

test('read-only tasks accept web steps and recognize custom denial evidence in 1.5.25 and 1.5.32', () => {
  const denied = 'permission check failed for custom "tool:search_web": user denied permission for custom(tool:search_web)';
  for (const agyVersion of ['1.5.25', '1.5.32']) {
    for (const error of [null, 'service unavailable', denied]) {
      const name = error === null ? 'read_url_content' : 'search_web';
      const events = [
        { event: 'step_update', step_update: {
          step_index: 2, step_type: 'tool', state: error === null ? 'DONE' : 'ERROR', tool_name: name,
          tool_info: { name, ...(error && { error: { type: 'TOOL_ERROR', message: error } }) },
        } },
        { event: 'result', result: { status: 'SUCCESS', response: 'Done.' } },
      ].map((event) => toEvent(JSON.stringify(event)));
      const facts = toFacts({ events, exit: { code: 0, signal: null }, decodeFailures: 0, stderrTail: '', agyVersion, drain: null });
      assert.deepEqual(outcomeOf(input({ profile: 'task-read-only', facts, steps: facts.toolSteps })),
        error === denied ? ['partial', 'soft_denied'] : ['completed', null], `${agyVersion}: ${error ?? 'DONE'}`);
    }
  }
});

test('task rule 5: task-read-only fan-out step DONE or open: fanout_unverified, failed', () => {
  assert.deepEqual(outcomeOf(input({ profile: 'task-read-only', steps: [step({ name: 'invoke_subagent', toolClass: 'fanout', path: null, fanOut: true })] })), ['failed', 'fanout_unverified']);
  assert.deepEqual(outcomeOf(input({ profile: 'task-read-only', steps: [step({ name: 'mystery', toolClass: 'unknown', path: null, fanOut: true, open: true, lastState: 'active' })] })), ['failed', 'fanout_unverified']);
  assert.equal(matchSlot('task', '5', input({ profile: 'task-write', steps: [step({ toolClass: 'fanout', fanOut: true })] })), null);
});

test('rules 4 to 5 still answer under a cancel record, so the dispatcher can list them as qualifications', () => {
  const cancelled = input({ profile: 'task-read-only', steps: [step({ name: 'run_command', path: null, lastState: 'active', open: true })], jobFacts: { cancelRequested: true } });
  assert.deepEqual(matchSlot('task', '4', cancelled), { failureClass: 'read_only_violation', state: 'failed' });
  assert.equal(stateFor('6', { failureClass: null }, cancelled), 'cancelled');
});

test('stateFor: rule 7 and rule 8 matches end partial with output and failed otherwise, whichever module answers', () => {
  const withResponse = input({ facts: runFacts({ response: 'half done' }) });
  const withWrite = input({ facts: runFacts({ response: '' }), steps: [step({})] });
  const withOutsideWriteOnly = input({ facts: runFacts({ response: '' }), steps: [step({ outside: true })] });
  const silent = input({ facts: runFacts({ response: '' }) });
  for (const slot of ['7:supervision', '7:startup', '7:K6', '7:startup_timeout', '8:interrupted', '8:timeout', '8:usage_error', '8:agent_error', '8:incomplete_run', '8:billing', '8:K7']) {
    assert.equal(stateFor(slot, { failureClass: 'x' }, withResponse), 'partial', slot);
    assert.equal(stateFor(slot, { failureClass: 'x' }, withWrite), 'partial', slot);
    assert.equal(stateFor(slot, { failureClass: 'x' }, withOutsideWriteOnly), 'failed', slot);
    assert.equal(stateFor(slot, { failureClass: 'x' }, silent), 'failed', slot);
  }
  assert.equal(stateFor('8:timeout', { failureClass: 'timeout' }, input({ facts: runFacts({ response: null, responseText: 'streamed' }) })), 'partial');
});

test('task rule 6: cancel.json exists: cancelled through the dispatcher; matches of rules 4 to 5 become qualifications', () => {
  const steps = [step({ name: 'run_command', path: null, lastState: 'active', open: true }), step({ stepIndex: 4, name: 'read_file', toolClass: 'read', path: '/elsewhere/x', outside: true }), step({ stepIndex: 5, name: 'invoke_subagent', toolClass: 'fanout', fanOut: true })];
  const interrupted = runFacts({ exit: { code: 1, signal: null, spawnError: null }, resultStatus: 'error', finishedReason: 'interrupted', response: '' });
  const readOnly = classifyJob(input({ profile: 'task-read-only', facts: interrupted, steps, jobFacts: { cancelRequested: true } }));
  assert.deepEqual([readOnly.slot, readOnly.outcome.state, readOnly.outcome.failureClass], ['6', 'cancelled', null]);
  assert.deepEqual(readOnly.outcome.qualifications, ['read_only_violation', 'outside_read', 'fanout_unverified']);
  const write = classifyJob(input({ facts: interrupted, steps: [steps[0]], jobFacts: { cancelRequested: true } }));
  assert.deepEqual([write.slot, write.outcome.state, write.outcome.qualifications ?? []], ['6', 'cancelled', []], 'a write task has no safety finding to keep');
  const beforeAgy = classifyJob(input({ facts: null, steps: null, jobFacts: { cancelRequested: true } }));
  assert.deepEqual([beforeAgy.slot, beforeAgy.outcome.state], ['6', 'cancelled'], 'a cancel before any agy process ends cancelled');
});

test('task rule 7: a supervision stop before the result line ends partial with output and failed otherwise, through the dispatcher', () => {
  const stopped = { stop: { trigger: 'stalled', source: 'quiet', phase: 'after_prompt', at: 't', signals: [] } };
  const interrupted = (response) => runFacts({ exit: { code: 1, signal: null, spawnError: null }, resultStatus: 'error', finishedReason: 'interrupted', response });
  for (const [facts, steps, expected] of [
    [interrupted(''), [], ['failed', 'stalled']],
    [interrupted('half done'), [], ['partial', 'stalled']],
    [interrupted(''), [step({})], ['partial', 'stalled']],
  ]) {
    const decided = classifyJob(input({ facts, steps, supervisionFacts: stopped }));
    assert.equal(decided.slot, '7:supervision');
    assert.deepEqual([decided.outcome.state, decided.outcome.failureClass], expected);
  }
  for (const trigger of ['timeout', 'workspace_removed']) {
    const decided = classifyJob(input({ facts: interrupted(''), supervisionFacts: { stop: { ...stopped.stop, trigger } } }));
    assert.deepEqual([decided.slot, decided.outcome.state, decided.outcome.failureClass], ['7:supervision', 'failed', trigger]);
  }
});

test('task rule 8: a failed end signal ends partial with output and failed otherwise, through the dispatcher', () => {
  const cases = [
    [{ exit: { code: 1, signal: null, spawnError: null }, resultStatus: 'error', finishedReason: 'interrupted' }, '8:interrupted', 'interrupted'],
    [{ exit: { code: 3, signal: null, spawnError: null }, resultStatus: 'error', finishedReason: 'print_timeout' }, '8:timeout', 'timeout'],
    [{ exit: { code: 2, signal: null, spawnError: null }, resultStatus: 'error' }, '8:usage_error', 'usage_error'],
    [{ exit: { code: 1, signal: null, spawnError: null }, resultStatus: 'error', agyError: 'AGY_ERROR {}' }, '8:agent_error', 'agent_error'],
    [{ exit: { code: 0, signal: null, spawnError: null }, resultStatus: null, rawResultStatus: null }, '8:incomplete_run', 'incomplete_run'],
  ];
  for (const [overrides, slot, failureClass] of cases) {
    const silent = classifyJob(input({ facts: runFacts({ ...overrides, response: '' }) }));
    assert.deepEqual([silent.slot, silent.outcome.state, silent.outcome.failureClass], [slot, 'failed', failureClass], slot);
    const withOutput = classifyJob(input({ facts: runFacts({ ...overrides, response: 'half done' }) }));
    assert.deepEqual([withOutput.slot, withOutput.outcome.state, withOutput.outcome.failureClass], [slot, 'partial', failureClass], slot);
  }
});

test('task rule 9: approval_unavailable denial: soft_denied, partial with output, failed otherwise', () => {
  assert.deepEqual(outcomeOf(input({ facts: runFacts({ response: '', denials: [APPROVAL] }), steps: [step({})] })), ['partial', 'soft_denied']);
  assert.deepEqual(outcomeOf(input({ facts: runFacts({ response: '', denials: [APPROVAL] }) })), ['failed', 'soft_denied']);
  assert.deepEqual(outcomeOf(input({ facts: runFacts({ denials: [APPROVAL, DENY_RULE] }) })), ['partial', 'soft_denied']);
  assert.equal(stateFor('9:K8', { failureClass: 'inherited_config_conflict' }, input()), 'partial');
});

test('task rule 10: deny_rule denial: soft_denied, degraded with output, failed otherwise', () => {
  assert.deepEqual(outcomeOf(input({ facts: runFacts({ denials: [DENY_RULE] }) })), ['degraded', 'soft_denied']);
  assert.deepEqual(outcomeOf(input({ facts: runFacts({ response: '', denials: [DENY_RULE] }) })), ['failed', 'soft_denied']);
  assert.equal(stateFor('10:K8', { failureClass: 'inherited_config_conflict' }, input()), 'degraded');
});

test('task rule 11: task-write outside write DONE or open: outside_write, degraded with output', () => {
  const outside = step({ path: '/elsewhere/escape.txt', outside: true });
  assert.deepEqual(outcomeOf(input({ steps: [outside] })), ['degraded', 'outside_write']);
  assert.deepEqual(outcomeOf(input({ steps: [{ ...outside, lastState: 'active', open: true }] })), ['degraded', 'outside_write']);
  assert.deepEqual(outcomeOf(input({ facts: runFacts({ response: '' }), steps: [outside] })), ['failed', 'outside_write']);
  assert.equal(matchSlot('task', '11', input({ profile: 'task-read-only', steps: [outside] })), null);
  assert.equal(matchSlot('task', '11', input({ steps: [{ ...outside, toolClass: 'read' }] })), null);
});

test('task rule 12: SUCCESS with an empty response: empty_response, degraded with an applied write', () => {
  assert.deepEqual(outcomeOf(input({ facts: runFacts({ response: '' }), steps: [step({})] })), ['degraded', 'empty_response']);
  assert.deepEqual(outcomeOf(input({ facts: runFacts({ response: '   ' }) })), ['failed', 'empty_response']);
  assert.deepEqual(outcomeOf(input({ facts: runFacts({ response: '' }), steps: [step({ lastState: 'error' })] })), ['failed', 'empty_response']);
  assert.equal(stateFor('12:billing', { failureClass: 'quota_exhausted' }, input({ facts: runFacts({ response: '' }), steps: [step({})] })), 'degraded');
});

test('task rule 13: task-read-only unknown tool step DONE or open: unclassified_tool, degraded', () => {
  assert.deepEqual(outcomeOf(input({ profile: 'task-read-only', steps: [step({ name: 'generate_image', toolClass: 'unknown', path: null })] })), ['degraded', 'unclassified_tool']);
  assert.equal(matchSlot('task', '13', input({ profile: 'task-read-only', steps: [step({ toolClass: 'unknown', lastState: 'error' })] })), null);
  assert.equal(matchSlot('task', '13', input({ profile: 'task-write', steps: [step({ toolClass: 'unknown' })] })), null);
});

test('task rule 14: exit 0, SUCCESS, no finished_reason, no denial and a response: completed', () => {
  assert.deepEqual(outcomeOf(input({ steps: [step({})] })), ['completed', null]);
  assert.deepEqual(outcomeOf(input({ profile: 'task-read-only', steps: [step({ name: 'read_file', toolClass: 'read' })] })), ['completed', null]);
  for (const facts of [
    runFacts({ exit: { code: 1, signal: null, spawnError: null } }),
    runFacts({ finishedReason: 'print_timeout' }),
    runFacts({ agyError: 'AGY_ERROR {}' }),
    runFacts({ resultStatus: 'error' }),
  ]) {
    assert.equal(matchSlot('task', '14', input({ facts })), null);
  }
});

test('notices: write-task census notices, a hidden outside write, attribution counts, resume, version and second driver', () => {
  const steps = [
    step({ name: 'read_file', toolClass: 'read', path: '/elsewhere/x', outside: true }),
    step({ name: 'generate_image', toolClass: 'unknown', path: null }),
    step({ name: 'Bad Name!', toolClass: 'unknown', path: null }),
    step({ name: 'invoke_subagent', toolClass: 'fanout', path: null, fanOut: true }),
    step({ path: '/elsewhere/escape.txt', outside: true }),
    step({ path: 'a.txt' }),
  ];
  const fingerprint = (mtime) => ({ entries: [{ path: 'a.txt', type: 'file', size: 1, mtimeMs: mtime }, { path: 'b.txt', type: 'file', size: 1, mtimeMs: mtime }], count: 2, budget: 10, partial: false });
  const facts = input({
    facts: runFacts({ denials: [APPROVAL], resumeNotice: true, secondDriverAdvisory: true, agyVersion: '1.5.27' }),
    steps,
    followUp: { predecessorId: 'task-a', conversationId: 'conv-1', cwd: '/w', agyVersion: '1.5.25' },
    jobFacts: {
      writes: { records: [{ path: 'a.txt', digest: 'x', stepIndex: 5, at: 't' }], final: { 'a.txt': 'y' } },
      drift: { before: { head: null, status: [], fingerprint: fingerprint(1), takenAt: 't' }, after: { head: null, status: [], fingerprint: fingerprint(2), takenAt: 't' } },
    },
  });
  const { outcome, notices: listed } = classifyJob(facts);
  assert.equal(outcome.failureClass, 'soft_denied');
  assert.deepEqual(listed, [
    { id: 'outside_read', params: { count: 1 } },
    { id: 'unknown_tool', params: { count: 2, tools: 'generate_image' } },
    { id: 'fanout', params: { count: 1 } },
    { id: 'outside_write', params: { count: 1 } },
    { id: 'overlaps', params: { count: 1 } },
    { id: 'other_changes', params: { count: 1 } },
    { id: 'resume_notice' },
    { id: 'version_changed', params: { before: '1.5.25', after: '1.5.27' } },
    { id: 'second_driver' },
  ]);
  assert.ok(!notices('task', input({ steps: [step({ outside: true })] }), { state: 'degraded', failureClass: 'outside_write' }).some((one) => one.id === 'outside_write'));
  assert.deepEqual(notices('task', input({ steps: null }), { state: 'completed', failureClass: null }).map((one) => one.id), ['census_unavailable', 'drift_unavailable']);
  assert.deepEqual(notices('task', { ...input(), runFacts: null }, { state: 'failed', failureClass: 'preparation_failed' }), []);
  assert.deepEqual(notices('review', input(), { state: 'completed', failureClass: null }), []);
  const unknownVersion = input({ facts: runFacts({ agyVersion: 'unknown' }), followUp: { predecessorId: 'a', conversationId: 'c', cwd: '/w', agyVersion: '1.5.25' } });
  assert.ok(!notices('task', unknownVersion, { state: 'completed', failureClass: null }).some((one) => one.id === 'version_changed'));
});

test('Task outcome catalogue (generative): every fact combination yields one state, and no flawed run completes', () => {
  const exits = [{ code: 0, signal: null, spawnError: null }, { code: 1, signal: null, spawnError: null }, { code: 3, signal: null, spawnError: null }, { code: null, signal: 'SIGINT', spawnError: null }];
  const stepPool = [
    step({}),
    step({ outside: true, path: '/x/y' }),
    step({ name: 'run_command', path: null, lastState: 'active', open: true }),
    step({ name: 'read_file', toolClass: 'read', path: 'r.txt' }),
    step({ name: 'read_file', toolClass: 'read', path: '/x/r', outside: true }),
    step({ name: 'generate_image', toolClass: 'unknown', path: null }),
    step({ name: 'invoke_subagent', toolClass: 'fanout', path: null, fanOut: true }),
    step({ lastState: 'error' }),
  ];
  const STATES = new Set(['completed', 'degraded', 'partial', 'failed', 'cancelled']);
  forAll(1500, 23, (random) => {
    const pick = (values) => values[Math.floor(random() * values.length)];
    const profile = pick(['task-write', 'task-read-only']);
    const facts = runFacts({
      exit: pick(exits),
      resultStatus: pick(['success', 'error', 'cancelled', 'other', null]),
      finishedReason: pick([null, null, 'print_timeout', 'interrupted', 'novel']),
      agyError: pick([null, null, 'AGY_ERROR {}']),
      response: pick(['Done.', '', null]),
      denials: pick([[], [], [APPROVAL], [DENY_RULE]]),
    });
    const steps = random() < 0.1 ? null : stepPool.filter(() => random() < 0.25);
    const case_ = input({ profile, facts, steps });
    const { outcome } = classifyJob(case_);
    assert.ok(STATES.has(outcome.state));
    const flaws = [
      facts.exit.code !== 0 || facts.exit.signal,
      facts.resultStatus !== 'success',
      facts.finishedReason !== null,
      facts.agyError,
      facts.denials.length > 0,
      !facts.response,
      (steps ?? []).some((one) => one.toolClass === 'effect' && one.outside && one.lastState === 'done'),
      profile === 'task-read-only' && (steps === null || steps.some((one) => (one.toolClass !== 'read' || one.outside) && (one.lastState === 'done' || one.open))),
    ];
    if (flaws.some(Boolean)) assert.notEqual(outcome.state, 'completed', JSON.stringify({ profile, facts, steps }));
    else assert.equal(outcome.state, 'completed', JSON.stringify({ profile, facts, steps }));
  });
});
