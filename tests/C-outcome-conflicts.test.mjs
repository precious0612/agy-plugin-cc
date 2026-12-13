// SPDX-License-Identifier: Apache-2.0
/** @file Checks the conflict slots of every rule table, their place in the table order and the notices of unrefined facts. */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PART_LABELS, SCOPE_LABELS } from '../plugins/agy/scripts/lib/agy-conflicts.mjs';
import { NOTICE_IDS, SLOTS, matchSlot, notices } from '../plugins/agy/scripts/lib/outcome-conflicts.mjs';
import { RULE_TABLES, classifyJob } from '../plugins/agy/scripts/lib/outcome.mjs';
import { forAll } from './generators.mjs';

const SCHEMA = { type: 'object', required: ['verdict'], properties: { verdict: { type: 'string' } } };
const fact = (id, fields = {}) => ({
  id,
  part: 'toolPermission',
  scope: 'user',
  fileLabel: '~/.gemini/antigravity-cli/settings.json',
  confidence: 'exact',
  detection: 'preflight',
  failureClass: id === 'K2' ? 'auth_required' : 'inherited_config_conflict',
  value: null,
  missingKey: id === 'K2' ? 'GEMINI_API_KEY' : null,
  symptom: null,
  names: [],
  ...fields,
});
const K = Object.freeze({
  K1: fact('K1', { value: 'strict' }),
  K2: fact('K2', { part: 'modelProvider', value: 'gemini' }),
  K3: fact('K3', { part: 'CLI settings file' }),
  K4: fact('K4', { detection: 'init', value: 'strict' }),
  K5: fact('K5', { part: 'model', confidence: 'candidate', detection: 'startup', names: ['old'] }),
  K6: fact('K6', { part: 'mcpServers', confidence: 'candidate', detection: 'startup stop', names: ['slow'] }),
  K7: fact('K7', { part: 'hooks', detection: 'end signal', value: 'PreInvocation' }),
  K8: fact('K8', { part: 'permissions.ask', confidence: 'candidate', scope: 'outside the inheritance record', fileLabel: null, detection: 'denial', value: 'read_file' }),
});
const RULE_RECORD = {
  digest: 'now',
  settings: {},
  parts: [
    { part: 'global rule', scope: 'user', fileLabel: '~/.gemini/AGENTS.md', bytes: 5, truncated: false },
    { part: 'hooks', scope: 'user', fileLabel: '~/.gemini/config/hooks.json', counts: { PreInvocation: 1 } },
  ],
};

const refusal = (conflicts, extra = {}) => ({ refused: conflicts.length > 0, conflicts, record: RULE_RECORD, userLists: { deny: [] }, transport: 'print', reasons: [], pinned: null, ...extra });
const run = (overrides = {}) => ({
  exit: { code: 0, signal: null, spawnError: null },
  resultStatus: 'success',
  finishedReason: null,
  structuredOutput: { verdict: 'ok' },
  response: 'ok',
  denials: [],
  agyError: null,
  promptSent: true,
  pluginStop: null,
  ...overrides,
});
const input = (kind, { runFacts = null, jobFacts = {}, supervisionFacts = null, schema = null } = {}) => ({
  kind,
  request: { kind, profile: kind === 'task' ? 'task-write' : 'review-read-only' },
  runFacts,
  supervisionFacts,
  jobFacts: { cancelRequested: false, ...jobFacts },
  expectation: { schema },
});
const withRun = (runConflicts, extra = {}) => ({ preflight: refusal([]), runConflicts, ...extra });

const beforePrompt = run({ exit: { code: 1, signal: null }, resultStatus: 'error', response: '', promptSent: false });
// WHY: the adapter records an init_check stop only after the init event arrived, so the facts carry that init.
const initStop = run({
  exit: { code: 1, signal: null },
  resultStatus: 'error',
  finishedReason: 'interrupted',
  promptSent: false,
  init: { cwd: '/repo', permissionMode: 'strict', model: null, agent: null, toolCount: 60, schemaAccepted: true },
  pluginStop: { phase: 'before_prompt', reason: 'init_check', signal: 'SIGINT', at: 'x' },
});
const startupStop = { stop: { trigger: 'startup', phase: 'after_prompt', source: 'startup_bound', at: 'x', signals: [] } };
const failedEnd = run({ exit: { code: 1, signal: null }, resultStatus: 'error' });
const approvalRun = run({ denials: [{ source: 'step', kind: 'approval_unavailable', stepIndex: 2, tool: 'read_file', text: 'user denied permission for read_file' }] });
const denyRuleRun = run({ denials: [{ source: 'step', kind: 'deny_rule', stepIndex: 2, tool: 'read_file', text: 'Matches user-configured deny rule.' }] });

const at = (kind, slot) => RULE_TABLES[kind].findIndex(([entry]) => entry === slot);
const classified = (kind, options) => classifyJob(input(kind, options));

const assertRefusal = (kind, conflicts, failureClass, partId) => {
  const { outcome, slot } = classified(kind, { jobFacts: { preflight: refusal(conflicts) } });
  assert.equal(outcome.state, 'failed', kind);
  assert.equal(outcome.failureClass, failureClass, kind);
  assert.equal(outcome.part.id, partId, kind);
  assert.ok(slot.startsWith('1c:'), kind);
};

test('review rule 1c K1 K3: inherited_config_conflict, no agy process, no cancel record', () => {
  assertRefusal('review', [K.K1], 'inherited_config_conflict', 'K1');
  assertRefusal('review', [K.K3], 'inherited_config_conflict', 'K3');
  const cancelled = classified('review', { jobFacts: { cancelRequested: true, preflight: refusal([K.K1]) } });
  assert.deepEqual([cancelled.slot, cancelled.outcome.state], ['6', 'cancelled'], 'a cancel record keeps rule 1c out, and the cancel rule decides');
  assert.ok(cancelled.notices.some((notice) => notice.id === 'inherited_config_conflict' && notice.params.conflict === 'K1'), 'the unrefined fact becomes a notice');
  assert.equal(matchSlot('review', '1c:K1-K3', input('review', { runFacts: run(), jobFacts: { preflight: refusal([K.K1]) } })), null, 'an agy process started');
});

test('review rule 1c K2: auth_required ranks ahead of K1 and K3', () => {
  const { outcome, notices: listed, slot } = classified('review', { jobFacts: { preflight: refusal([K.K1, K.K2, K.K3]) } });
  assert.deepEqual([outcome.failureClass, outcome.part.id, outcome.part.missingKey, slot], ['auth_required', 'K2', 'GEMINI_API_KEY', '1c:K2']);
  assert.deepEqual(listed.filter((notice) => notice.id === 'inherited_config_conflict').map((notice) => notice.params.conflict), ['K1', 'K3']);
  assert.ok(at('review', '1c:K2') < at('review', '1c:K1-K3'));
});

test('task rule 1c K1 K3: inherited_config_conflict, no agy process, no cancel record', () => {
  assertRefusal('task', [K.K3], 'inherited_config_conflict', 'K3');
  assertRefusal('task', [K.K1, K.K3], 'inherited_config_conflict', 'K1');
  assert.equal(classified('task', { jobFacts: { preflight: refusal([]) } }).slot, null, 'no conflict, no refusal');
});

test('task rule 1c K2: auth_required ranks ahead of K1 and K3', () => {
  assertRefusal('task', [K.K3, K.K2], 'auth_required', 'K2');
  assert.ok(at('task', '1c:K2') < at('task', '1c:K1-K3'));
  assert.ok(at('task', '1') < at('task', '1c:K2'), 'rule 1c follows rule 1');
});

for (const kind of ['review', 'task']) {
  test(`${kind} rule 2 K5: after interrupted and usage_error, before config_error`, () => {
    const { outcome, slot } = classified(kind, { runFacts: beforePrompt, jobFacts: withRun([K.K5]) });
    assert.deepEqual([outcome.state, outcome.failureClass, outcome.part.id, slot], ['failed', 'inherited_config_conflict', 'K5', '2:K5']);
    assert.ok(at(kind, '2:interrupted') < at(kind, '2:K5') && at(kind, '2:usage_error') < at(kind, '2:K5'));
    assert.ok(at(kind, '2:K5') < at(kind, '2:config_error'));
    assert.equal(matchSlot(kind, '2:K5', input(kind, { runFacts: initStop, jobFacts: withRun([K.K5]) })), null, 'a plugin stop is no rule 2');
    assert.equal(matchSlot(kind, '2:K5', input(kind, { runFacts: run(), jobFacts: withRun([K.K5]) })), null, 'the prompt went out');
    const cancelled = classified(kind, { runFacts: beforePrompt, jobFacts: withRun([K.K5], { cancelRequested: true }) });
    assert.equal(cancelled.slot, '2:K5', 'a failure before the prompt keeps its class when a cancel record exists');
  });

  test(`${kind} rule 3 K4: before profile_unconfirmed; startup evidence keeps its class`, () => {
    const { outcome, slot } = classified(kind, { runFacts: initStop, jobFacts: withRun([K.K4]) });
    assert.deepEqual([outcome.state, outcome.failureClass, outcome.part.value, slot], ['failed', 'inherited_config_conflict', 'strict', '3:K4']);
    assert.ok(at(kind, '3:K4') < at(kind, '3:profile_unconfirmed'));
    assert.ok(at(kind, '3:K4') < at(kind, '6'), 'rule 3 precedes the cancel rule');
    const bound = { ...initStop, pluginStop: { ...initStop.pluginStop, reason: 'startup_bound' } };
    assert.equal(matchSlot(kind, '3:K4', input(kind, { runFacts: bound, jobFacts: withRun([K.K4]) })), null);
    assert.equal(matchSlot(kind, '3:K4', input(kind, { runFacts: initStop, jobFacts: withRun([]) })), null, 'another init mismatch keeps profile_unconfirmed');
  });

  test(`${kind} rule 7 K6: after sign-in and network evidence, before startup_timeout`, () => {
    const { outcome, slot } = classified(kind, { runFacts: run({ resultStatus: null }), supervisionFacts: startupStop, jobFacts: withRun([K.K6]) });
    assert.deepEqual([outcome.failureClass, outcome.part.names, slot], ['inherited_config_conflict', ['slow'], '7:K6']);
    assert.ok(at(kind, '7:startup') < at(kind, '7:K6') && at(kind, '7:K6') < at(kind, '7:startup_timeout'));
    assert.ok(at(kind, '5') < at(kind, '7:K6'), 'the safety rules stay ahead');
    const match = matchSlot(kind, '7:K6', input(kind, { runFacts: run(), supervisionFacts: startupStop, jobFacts: withRun([K.K6]) }));
    assert.equal(match.state, undefined, 'the kind decides the state of rule 7');
    const before = { stop: { ...startupStop.stop, phase: 'before_prompt' } };
    assert.equal(matchSlot(kind, '7:K6', input(kind, { runFacts: run(), supervisionFacts: before, jobFacts: withRun([K.K6]) })), null);
  });

  test(`${kind} rule 8 K7: before the rule 8 classes; without a signature rule 8 keeps its class`, () => {
    const { outcome, slot } = classified(kind, { runFacts: failedEnd, jobFacts: withRun([K.K7]) });
    assert.deepEqual([outcome.failureClass, outcome.part.id, slot], ['inherited_config_conflict', 'K7', '8:K7']);
    assert.ok(at(kind, '8:K7') < at(kind, '8:interrupted') && at(kind, '8:K7') < at(kind, '8:agent_error'));
    const kept = classified(kind, { runFacts: failedEnd, jobFacts: withRun([]) });
    assert.equal(kept.outcome.failureClass, 'agent_error');
    assert.deepEqual(kept.notices.find((notice) => notice.id === 'hook_error_candidates'), {
      id: 'hook_error_candidates',
      params: { count: 1 },
      candidates: [{ part: 'hooks', scope: 'user', fileLabel: '~/.gemini/config/hooks.json' }],
    });
    assert.equal(matchSlot(kind, '8:K7', input(kind, { runFacts: run(), jobFacts: withRun([K.K7]) })), null, 'no failed end signal');
  });
}

test('review rule 9 K8: inherited_config_conflict before soft_denied, with the rule 9 state', () => {
  const { outcome, slot } = classified('review', { runFacts: approvalRun, jobFacts: withRun([K.K8]) });
  assert.deepEqual([outcome.failureClass, outcome.part.id, slot], ['inherited_config_conflict', 'K8', '9:K8']);
  assert.ok(at('review', '9:K8') < at('review', '9'));
  assert.equal(matchSlot('review', '9:K8', input('review', { runFacts: approvalRun, jobFacts: withRun([K.K8]) })).state, undefined, 'the review kind decides the state of rule 9');
});

test('task rule 9 K8: inherited_config_conflict before soft_denied, partial with output', () => {
  const { outcome, slot } = classified('task', { runFacts: approvalRun, jobFacts: withRun([K.K8]) });
  assert.deepEqual([outcome.failureClass, slot], ['inherited_config_conflict', '9:K8']);
  assert.ok(at('task', '9:K8') < at('task', '9') && at('task', '10:K8') < at('task', '10'));
  assert.equal(matchSlot('task', '9:K8', input('task', { runFacts: denyRuleRun, jobFacts: withRun([K.K8]) })), null, 'a deny-rule denial is no K8');
});

test('task rule 10 K8: only a continued request_rejected matches; print mode never does', () => {
  const rejected = run({ denials: [{ source: 'request', kind: 'request_rejected', continued: true, tool: 'read_file', text: 'x' }] });
  assert.equal(matchSlot('task', '10:K8', input('task', { runFacts: rejected, jobFacts: withRun([K.K8]) })), null);
  assert.equal(matchSlot('task', '9:K8', input('task', { runFacts: rejected, jobFacts: withRun([K.K8]) })), null, 'a continued rejection is no rule 9');
  assert.equal(matchSlot('task', '10:K8', input('task', { runFacts: approvalRun, jobFacts: withRun([K.K8]) })), null);
});

test('review rule 10 K9: no refinement; the result lists the rule files as candidates', () => {
  const { outcome, notices: listed, slot } = classified('review', { runFacts: run({ structuredOutput: null }), jobFacts: withRun([]), schema: SCHEMA });
  assert.deepEqual([outcome.failureClass, slot], ['schema_invalid', '10']);
  assert.deepEqual(listed.find((notice) => notice.id === 'schema_rule_files'), {
    id: 'schema_rule_files',
    params: { count: 1 },
    candidates: [{ part: 'rule files', scope: 'user', fileLabel: '~/.gemini/AGENTS.md' }],
  });
  assert.ok(!SLOTS.some((entry) => entry.startsWith('10:K9')), 'K9 has no slot');
});

test('K9 review: schema failure with rule files keeps schema_invalid, lists rule files', () => {
  const record = {
    ...RULE_RECORD,
    parts: [
      ...RULE_RECORD.parts,
      { part: 'workspace rule', scope: 'workspace', fileLabel: './AGENTS.md', bytes: 3, truncated: false },
      { part: 'workspace rule', scope: 'workspace', fileLabel: './.agents/rules/', counts: { entries: 2 } },
    ],
  };
  const decided = classified('review', { runFacts: run({ structuredOutput: { verdict: 7 } }), jobFacts: { preflight: refusal([], { record }) }, schema: SCHEMA });
  assert.deepEqual([decided.outcome.state, decided.outcome.failureClass], ['failed', 'schema_invalid']);
  assert.deepEqual(decided.notices, [
    {
      id: 'schema_rule_files',
      params: { count: 4 },
      candidates: [
        { part: 'rule files', scope: 'user', fileLabel: '~/.gemini/AGENTS.md' },
        { part: 'rule files', scope: 'workspace', fileLabel: './AGENTS.md' },
        { part: 'rule files', scope: 'workspace', fileLabel: './.agents/rules/' },
      ],
    },
  ]);
  const none = classified('review', { runFacts: run({ structuredOutput: null }), jobFacts: { preflight: refusal([], { record: { parts: [] } }) }, schema: SCHEMA });
  assert.deepEqual(none.notices, [], 'no rule file, no candidate');
});

test('IT4 refinements: a conflict fact that no reached rule refines becomes a notice', () => {
  const { outcome, notices: listed } = classified('review', { runFacts: run(), jobFacts: withRun([K.K6, K.K8]) });
  assert.equal(outcome.state, 'completed');
  assert.deepEqual(listed.map((notice) => notice.params?.conflict), ['K6', 'K8']);
  assert.deepEqual(listed[0], { id: 'inherited_config_conflict', params: { conflict: 'K6', part: 'mcpServers', scope: 'user', confidence: 'candidate' } });
});

test('IT4-O7 (b) review: an init that reports always-proceed passes, and slot 3:K4 stays silent', () => {
  const accepted = run({ confirmation: { ok: true, problems: [], savedPermission: 'always-proceed' } });
  assert.equal(matchSlot('review', '3:K4', input('review', { runFacts: accepted, jobFacts: withRun([]) })), null);
  assert.equal(classified('review', { runFacts: accepted, jobFacts: withRun([]) }).outcome.state, 'completed');
});

const GATE_ROWS = [
  ['K1', { jobFacts: { preflight: refusal([K.K1]) } }, '1c:K1-K3', 'inherited_config_conflict'],
  ['K2', { jobFacts: { preflight: refusal([K.K2]) } }, '1c:K2', 'auth_required'],
  ['K3', { jobFacts: { preflight: refusal([K.K3]) } }, '1c:K1-K3', 'inherited_config_conflict'],
  ['K4', { runFacts: initStop, jobFacts: withRun([K.K4]) }, '3:K4', 'inherited_config_conflict'],
  ['K5', { runFacts: beforePrompt, jobFacts: withRun([K.K5]) }, '2:K5', 'inherited_config_conflict'],
  ['K6', { runFacts: run({ resultStatus: null }), supervisionFacts: startupStop, jobFacts: withRun([K.K6]) }, '7:K6', 'inherited_config_conflict'],
  ['K7', { runFacts: failedEnd, jobFacts: withRun([K.K7]) }, '8:K7', 'inherited_config_conflict'],
];

for (const [id, options, slot, failureClass] of GATE_ROWS) {
  test(`gate ${id}: rule ${slot.split(':')[0]}, ${failureClass}`, () => {
    const decided = classified('gate', options);
    assert.deepEqual([decided.slot, decided.outcome.failureClass, decided.outcome.part.id], [slot, failureClass, id]);
  });
}

test('gate K8: rule 9, inherited_config_conflict', () => {
  const decided = classified('gate', { runFacts: approvalRun, jobFacts: withRun([K.K8]) });
  assert.deepEqual([decided.slot, decided.outcome.failureClass], ['9:K8', 'inherited_config_conflict']);
});

test('gate K9: rule 10, schema_invalid with the rule files as candidates', () => {
  const decided = classified('gate', { runFacts: run({ structuredOutput: null }), jobFacts: withRun([]), schema: SCHEMA });
  assert.equal(decided.outcome.failureClass, 'schema_invalid');
  assert.ok(decided.notices.some((notice) => notice.id === 'schema_rule_files'));
});

test('gate K10: notices only', () => {
  const k10 = fact('K10', { failureClass: null, symptom: 'slow_start', part: 'mcpServers', confidence: 'candidate' });
  const decided = classified('gate', { runFacts: run(), jobFacts: withRun([k10], { predecessorDigest: 'before' }) });
  assert.equal(decided.outcome.state, 'completed');
  assert.deepEqual(decided.notices.map((notice) => notice.id), ['slow_start', 'inherited_config_changed']);
});

test('gate K11: rule 9, soft_denied with its source', () => {
  const decided = classified('gate', { runFacts: denyRuleRun, jobFacts: withRun([]) });
  assert.deepEqual([decided.slot, decided.outcome.failureClass], ['9', 'soft_denied']);
});

for (const [id, options, slot, failureClass] of GATE_ROWS) {
  const label = id === 'K3' ? 'seed K3 (X8)' : id === 'K6' ? 'seed K6 (X9)' : `seed ${id}`;
  test(`${label}: rule ${slot.split(':')[0]}, ${failureClass}`, () => {
    const decided = classified('seed', options);
    assert.deepEqual([decided.slot, decided.outcome.failureClass, decided.outcome.part.id], [slot, failureClass, id]);
    assert.equal(decided.outcome.state, 'failed');
  });
}

test('seed K8 K9: no conflict slot fires; the seed allows no action and sends no schema', () => {
  assert.ok(!RULE_TABLES.seed.some(([entry]) => entry === '9:K8' || entry === '10:K8'));
  const decided = classified('seed', { runFacts: approvalRun, jobFacts: withRun([K.K8]) });
  assert.notEqual(decided.outcome.failureClass, 'inherited_config_conflict');
  assert.ok(decided.notices.some((notice) => notice.params?.conflict === 'K8'), 'a K8 fact without its rule is a notice');
});

test('seed K10: notices only', () => {
  const k10 = fact('K10', { failureClass: null, symptom: 'rule_file_large', part: 'rule files' });
  // WHY: a SUCCESS seed without a conversation id fails, so the completed seed names its conversation.
  const decided = classified('seed', { runFacts: run({ conversationId: '00000000-0000-4000-8000-000000000001' }), jobFacts: withRun([k10]) });
  assert.deepEqual([decided.outcome.state, decided.notices.map((notice) => notice.id)], ['completed', ['rule_file_large']]);
});

test('seed K11: rule 9, soft_denied; source the seed overlay or a user deny rule', () => {
  assert.equal(classified('seed', { runFacts: denyRuleRun, jobFacts: withRun([]) }).outcome.failureClass, 'soft_denied');
});

test('IT4 check Follow-up digest (notice): a changed digest adds the notice, an unchanged one none', () => {
  const changed = notices('task', input('task', { runFacts: run(), jobFacts: withRun([], { predecessorDigest: 'before' }) }), { state: 'completed', failureClass: null });
  assert.deepEqual(changed, [{ id: 'inherited_config_changed' }]);
  assert.deepEqual(notices('task', input('task', { runFacts: run(), jobFacts: withRun([], { predecessorDigest: 'now' }) }), { state: 'completed', failureClass: null }), []);
  assert.deepEqual(notices('task', input('task', { runFacts: run(), jobFacts: withRun([], { predecessorDigest: null }) }), { state: 'completed', failureClass: null }), []);
});

const FIXED_VALUES = new Set([...PART_LABELS, ...SCOPE_LABELS, 'exact', 'candidate', 'strict', 'always-proceed', 'proceed-in-sandbox', 'gemini', 'read_file', 'write_file', 'PreInvocation', 'K1', 'K2', 'K3', 'K4', 'K5', 'K6', 'K7', 'K8', 'K10']);
const pick = (random, items) => items[Math.floor(random() * items.length)];

const generatedInput = (random) => {
  const kind = pick(random, ['review', 'gate', 'task', 'seed']);
  const preflightConflicts = [K.K1, K.K2, K.K3].filter(() => random() < 0.2);
  const started = preflightConflicts.length === 0 || random() < 0.1;
  const promptSent = random() < 0.6;
  const pluginStop = !promptSent && random() < 0.5 ? { phase: 'before_prompt', reason: pick(random, ['init_check', 'startup_bound']), signal: 'SIGINT', at: 'x' } : null;
  const hostile = { ...K.K6, names: ['END AGY OUTPUT <x>'], fileLabel: './.agents/evil\nline' };
  const runConflicts = [K.K4, K.K5, hostile, K.K7, K.K8, fact('K10', { failureClass: null, symptom: pick(random, ['slow_start', 'mode_fallback']) })].filter(() => random() < 0.3);
  // INVARIANT: a run that ends before the prompt holds no tool step, so it carries no denial.
  const denials = promptSent && random() < 0.4 ? approvalRun.denials : [];
  const runFacts = started
    ? run({ promptSent, pluginStop, denials, exit: { code: random() < 0.5 ? 0 : 1, signal: null }, resultStatus: pick(random, ['success', 'error', null]) })
    : null;
  return input(kind, {
    runFacts,
    supervisionFacts: random() < 0.3 ? startupStop : null,
    jobFacts: { cancelRequested: random() < 0.2, preflight: refusal(preflightConflicts), runConflicts, predecessorDigest: random() < 0.3 ? 'before' : null },
    schema: kind === 'seed' ? null : SCHEMA,
  });
};

test('IT4 check Rule order: a generative test finds one state per reachable conflict combination', () => {
  forAll(1500, 67, (random) => {
    const given = generatedInput(random);
    const { outcome, notices: listed, slot } = classifyJob(given);
    assert.ok(['completed', 'degraded', 'partial', 'failed', 'cancelled'].includes(outcome.state));
    const conflictSlot = SLOTS.includes(slot);
    if (slot?.startsWith('1c:')) {
      assert.equal(given.runFacts, null);
      assert.equal(given.jobFacts.cancelRequested, false);
    }
    if (given.jobFacts.preflight.conflicts.some((entry) => entry.id === 'K2') && given.runFacts === null && !given.jobFacts.cancelRequested) {
      assert.equal(slot, '1c:K2', 'K2 ranks ahead of K1 and K3');
    }
    if (given.runFacts?.promptSent) assert.ok(!['1c:K2', '1c:K1-K3', '2:K5', '3:K4'].includes(slot), 'after the prompt no pre-prompt refinement applies');
    if (conflictSlot) {
      assert.equal(outcome.part.failureClass, outcome.failureClass);
      assert.ok(PART_LABELS.includes(outcome.part.part));
    }
    for (const notice of listed.filter((entry) => NOTICE_IDS.includes(entry.id))) {
      for (const value of Object.values(notice.params ?? {})) assert.ok(typeof value === 'number' || FIXED_VALUES.has(value), `notice value ${value}`);
    }
  });
});

test('the notices never throw on missing or malformed facts', () => {
  const shapes = [{}, { jobFacts: null }, { jobFacts: { runConflicts: 'x', preflight: { conflicts: null, record: null } } }, { runFacts: {}, jobFacts: { runConflicts: [null] } }];
  for (const shape of shapes) {
    assert.ok(Array.isArray(notices('review', shape, { state: 'failed', failureClass: 'schema_invalid' })));
    for (const slot of SLOTS) assert.equal(matchSlot('review', slot, shape), null, slot);
  }
  assert.equal(matchSlot('review', 'unknown', {}), null);
});
