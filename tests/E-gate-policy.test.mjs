// SPDX-License-Identifier: Apache-2.0
/** @file Checks the pure gate policy: the guard steps, the outcome map, the failure policy, the breaker, the loop guards and the output shape. */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { acceptedVersions } from '../plugins/agy/scripts/lib/disclosure.mjs';
import {
  BLOCK_BUDGET,
  BREAKER_BASE_MS,
  BREAKER_MAX_MS,
  decide,
  emptyState,
  failureGroup,
  ground,
  guard,
  inputTimeoutDecision,
  internalErrorDecision,
  isoToMs,
  msToIso,
  renderOutput,
} from '../plugins/agy/scripts/lib/gate-policy.mjs';
import { forAll, randomString } from './generators.mjs';

const ENABLED_AT = '2026-12-01T00:00:00.000Z';
const NOW = Date.parse('2026-12-10T10:00:00.000Z');
const NONCE = 'f00dfeedcafe0001';
const GATE_VERSIONS = acceptedVersions('gate');

const gateWith = (disclosureVersion, enabledAt = ENABLED_AT) => ({
  status: 'valid', config: { schemaVersion: 1, enabledAt, disclosureVersion },
});

const windowOf = (paths, hash = 'hash-1') => ({
  baseCommit: 'b'.repeat(40),
  head: 'c'.repeat(40),
  paths: paths.map((path) => ({ path, status: 'M', digest: `digest-${path}`, flag: null })),
  jobPaths: [],
  note: 'mark',
  hash,
});

const stateWith = (fields) => ({ ...emptyState(ENABLED_AT), ...fields });

const passing = (overrides = {}) => ({
  stopHookActive: false,
  lease: 'taken',
  gate: gateWith(GATE_VERSIONS[0]),
  sessionState: null,
  nowMs: NOW,
  activeJobIds: [],
  suspension: null,
  acceptedDisclosureVersions: GATE_VERSIONS,
  grants: [],
  window: { ok: true, window: windowOf(['src/a.js', 'src/b.js']), problem: null },
  failurePolicy: 'block',
  configInvalid: false,
  launchVerdict: { ok: true, placement: { kind: 'hook' } },
  nonce: NONCE,
  ...overrides,
});

const run = (fields = {}) => ({ jobId: 'gate-job-1', outcome: { state: 'completed', failureClass: null, schemaErrors: [] }, deadline: false, verdict: null, startupBoundMissed: false, durationMs: 41_400, ...fields });

const failedRun = (failureClass, extra = {}) => run({ outcome: { state: 'failed', failureClass, schemaErrors: [], ...extra } });

const verdictRun = (decision, paths = [], reason = 'The loop omits the last item.') => run({ verdict: { decision, reason, paths } });

const decided = (facts) => {
  const answer = guard(facts);
  assert.ok('decided' in answer, `expected a decision, got pending step ${answer.pendingStep}`);
  return answer.decided;
};

test('gate guard step 1: stop_hook_active true allows without output; the mark stays', () => {
  const decision = decided({ stopHookActive: true });
  assert.equal(decision.decision, 'allow');
  assert.equal(decision.source, 'step-1');
  assert.equal(decision.mark, 'stays');
  assert.equal(decision.nextState, null);
  assert.equal(renderOutput(decision), '');
  assert.deepEqual(guard({ stopHookActive: false }), { pendingStep: 2 });
});

test('gate guard steps ask for their facts in order and pass to the run at step 13', () => {
  const full = passing();
  const order = [
    ['lease', 2],
    ['gate', 3],
    ['suspension', 4],
    ['acceptedDisclosureVersions', 5],
    ['grants', 7],
    ['window', 8],
    ['launchVerdict', 12],
  ];
  for (const [index, [field, step]] of order.entries()) {
    const partial = Object.fromEntries(Object.entries(full).filter(([key]) => !order.slice(index).some(([missing]) => missing === key)));
    assert.deepEqual(guard(partial), { pendingStep: step }, field);
  }
  assert.deepEqual(guard(full), { pendingStep: 13 });
});

test('gate guard step 2: a gate lease of another live process allows with a notice', () => {
  const decision = decided({ stopHookActive: false, lease: 'held' });
  assert.equal(decision.decision, 'allow');
  assert.equal(decision.source, 'step-2');
  assert.match(decision.systemMessage, /^agy review gate: a review of this session runs in another process\.$/);
  assert.equal(decision.nextState, null);
});

test('gate guard step 3: an invalid gate.json allows with a notice once per session', () => {
  const first = decided(passing({ gate: { status: 'invalid', config: null } }));
  assert.equal(first.source, 'step-3');
  assert.match(first.systemMessage, /gate file of this workspace is invalid\. Run \/agy:setup --enable-review-gate\./);
  assert.deepEqual(first.nextState.noticesShown, ['gate_invalid']);
  assert.equal(first.mark, 'stays');
  const second = decided(passing({ gate: { status: 'invalid', config: null }, sessionState: first.nextState }));
  assert.equal(second.systemMessage, null);
  assert.equal(second.nextState, null);
});

test('gate guard step 4: a suspension of the current enable time allows; notice once per session', () => {
  const suspension = { schemaVersion: 1, enabledAt: ENABLED_AT, jobId: 'gate-x', failureClass: 'read_only_violation', at: ENABLED_AT };
  const first = decided(passing({ suspension }));
  assert.equal(first.source, 'step-4');
  assert.match(first.systemMessage, /suspended in this workspace after job gate-x ended with read_only_violation\. Run \/agy:setup --enable-review-gate/);
  assert.equal(decided(passing({ suspension, sessionState: first.nextState })).systemMessage, null);
});

test('gate guard step 5: another gate disclosure version allows; notice once per session', () => {
  const gate = gateWith('unsupported');
  const first = decided(passing({ gate }));
  assert.equal(first.source, 'step-5');
  assert.match(first.systemMessage, /gate disclosure changed in this plugin version/);
  assert.deepEqual(first.nextState.noticesShown, ['disclosure_changed']);
  assert.equal(decided(passing({ gate, sessionState: first.nextState })).systemMessage, null);
});

test('IT6 Consent version: a changed gate disclosure allows without a run, one notice per session, until a re-enable', () => {
  const first = decided(passing({ gate: gateWith('unsupported') }));
  const reenabled = passing({ sessionState: first.nextState, gate: gateWith('unsupported', '2026-12-09T00:00:00.000Z') });
  assert.match(decided(reenabled).systemMessage, /gate disclosure changed/);
  assert.deepEqual(guard(passing({ sessionState: first.nextState, gate: gateWith(GATE_VERSIONS[0], '2026-12-09T00:00:00.000Z') })), { pendingStep: 13 });
});

test('gate guard step 5 accepts both consent versions and rejects a partial match', () => {
  for (const stored of GATE_VERSIONS) {
    assert.deepEqual(guard(passing({ gate: gateWith(stored) })), { pendingStep: 13 });
    const partial = decided(passing({ gate: gateWith(stored.slice(0, -1)) }));
    assert.equal(partial.source, 'step-5');
    assert.deepEqual(partial.nextState.noticesShown, ['disclosure_changed']);
  }
});

test('gate guard step 5 accepts a stored version exactly when the accepted list contains it', () => {
  forAll(400, 1505, (random) => {
    const stored = randomString(random, '0123456789abcdefghijklmnopqrstuvwxyz ABCDEF_-.é🧪', 64);
    const answer = guard(passing({ gate: gateWith(stored) }));
    const accepted = GATE_VERSIONS.includes(stored);
    assert.equal(answer.pendingStep === 13, accepted, JSON.stringify(stored));
    if (!accepted) assert.deepEqual(answer.decided.nextState.noticesShown, ['disclosure_changed']);
  });
});

test('gate guard step 6: an open breaker allows with the retry time and starts no process', () => {
  const breaker = { state: 'open', openedAt: msToIso(NOW - 60_000), cooldownMs: BREAKER_BASE_MS, failureClass: 'network_error' };
  const decision = decided({ ...passing({ sessionState: stateWith({ breaker }) }), grants: undefined, window: undefined, launchVerdict: undefined });
  assert.equal(decision.source, 'step-6');
  assert.match(decision.systemMessage, /agy was unavailable \(network_error\)\. The gate tries again after 2026-12-10 10:04 UTC\./);
  assert.equal(decision.nextState, null);
  assert.equal(decision.mark, 'stays');
});

test('gate guard step 7: an R21 covering grant stands the gate down; the notice names the source', () => {
  const first = decided(passing({ grants: [{ source: 'allowWrite', file: 'user', folder: '/data' }] }));
  assert.equal(first.source, 'step-7');
  assert.match(first.systemMessage, /off while an allowWrite entry \(user settings\) allows writes to the data folder\./);
  assert.deepEqual(first.nextState.noticesShown, ['covering_grant']);
});

test('gate guard step 8: a failed window or one beyond 30 s allows with a notice; the mark stays', () => {
  for (const problem of ['bound', 'git_failed']) {
    const decision = decided(passing({ window: { ok: false, window: null, problem } }));
    assert.equal(decision.source, 'step-8');
    assert.equal(decision.mark, 'stays');
    assert.match(decision.systemMessage, /^agy review gate: not reviewed \(window\)\. .*These edits stay in the next gate window\.$/);
  }
});

test('gate guard step 9: an empty window allows without output; the mark moves', () => {
  const decision = decided(passing({ window: { ok: true, window: windowOf([]), problem: null } }));
  assert.equal(decision.source, 'step-9');
  assert.equal(decision.mark, 'moves');
  assert.equal(renderOutput(decision), '');
});

test('gate guard step 10: the hash of a verdict block since the last ALLOW defers; the mark moves', () => {
  const state = stateWith({ blockCount: 1, blockHashes: [{ hash: 'hash-1', source: 'verdict' }] });
  const decision = decided(passing({ sessionState: state }));
  assert.equal(decision.source, 'deferral');
  assert.equal(decision.mark, 'moves');
  assert.match(decision.systemMessage, /the gate already reported these edits\./);
  assert.equal(decision.nextState, null);
});

test('gate guard step 11: the hash of a policy block since the last ALLOW allows; the mark stays', () => {
  const state = stateWith({ blockCount: 1, blockHashes: [{ hash: 'hash-1', source: 'policy' }] });
  const decision = decided(passing({ sessionState: state }));
  assert.equal(decision.source, 'step-11');
  assert.equal(decision.mark, 'stays');
  assert.match(decision.systemMessage, /these edits wait for the next review\./);
});

test('gate guard step 12: a refused launch gate allows with not ready; root_denied prints sandbox_retry', () => {
  const missing = decided(passing({ launchVerdict: { ok: false, error: { type: 'capability_missing', reason: 'agy_not_found' }, placement: null } }));
  assert.equal(missing.source, 'not_ready');
  assert.match(missing.systemMessage, /agy is not ready \(agy_not_found\)\. Run \/agy:setup\./);
  const root = decided(passing({ launchVerdict: { ok: false, error: { type: 'sandbox_retry' }, placement: { kind: 'root_denied' } } }));
  assert.match(root.systemMessage, /sandbox_retry \(root_denied\)\. Possible causes: .*folder permissions\./);
  const bind = decided(passing({ launchVerdict: { ok: false, error: { type: 'sandbox_retry' }, placement: { kind: 'bind_denied' } } }));
  assert.match(bind.systemMessage, /sandbox_retry \(bind_denied\)\. Possible causes: .*or another sandbox\./);
  assert.equal(root.mark, 'stays');
});

test('gate outcome ALLOW: count 0, hashes and findings cleared, breaker closed, the mark moves', () => {
  const state = stateWith({ blockCount: 2, blockHashes: [{ hash: 'old', source: 'verdict' }], findings: ['old finding'], breaker: { state: 'open', openedAt: msToIso(NOW - 3_600_000), cooldownMs: BREAKER_BASE_MS, failureClass: 'timeout' } });
  const decision = decide(passing({ sessionState: state }), verdictRun('ALLOW'));
  assert.equal(decision.decision, 'allow');
  assert.equal(decision.source, 'verdict');
  assert.equal(decision.mark, 'moves');
  assert.equal(decision.nextState.blockCount, 0);
  assert.deepEqual(decision.nextState.blockHashes, []);
  assert.deepEqual(decision.nextState.findings, []);
  assert.equal(decision.nextState.breaker.state, 'closed');
  assert.match(decision.systemMessage, /^agy review gate: ALLOW for 2 changed paths after 41 s\.$/);
});

test('gate outcome grounded BLOCK below the budget: block, count + 1, hash joins with source verdict', () => {
  const decision = decide(passing(), verdictRun('BLOCK', ['src/a.js', 'docs/other.md']));
  assert.equal(decision.decision, 'block');
  assert.deepEqual(decision.groundedPaths, ['src/a.js']);
  assert.equal(decision.mark, 'stays');
  assert.equal(decision.nextState.blockCount, 1);
  assert.deepEqual(decision.nextState.blockHashes, [{ hash: 'hash-1', source: 'verdict' }]);
  assert.deepEqual(decision.nextState.findings, ['The loop omits the last item.']);
  const lines = decision.reason.split('\n');
  assert.equal(lines[0], 'agy stop-time review found issues that still need fixes before ending the session.');
  assert.equal(lines[2], `BEGIN AGY OUTPUT ${NONCE}`);
  assert.equal(lines[4], 'Paths: src/a.js');
  assert.equal(lines[5], `END AGY OUTPUT ${NONCE}`);
  assert.match(decision.systemMessage, /^agy review gate: BLOCK after 41 s, job gate-job-1\. Claude continues with the reason\.$/);
});

test('gate outcome grounded BLOCK with the budget spent: allow with a notice naming the job', () => {
  const state = stateWith({ blockCount: BLOCK_BUDGET, blockHashes: [{ hash: 'x', source: 'verdict' }, { hash: 'y', source: 'policy' }, { hash: 'z', source: 'verdict' }] });
  const decision = decide(passing({ sessionState: state }), verdictRun('BLOCK', ['src/b.js']));
  assert.equal(decision.decision, 'allow');
  assert.equal(decision.mark, 'moves');
  assert.equal(decision.nextState.blockCount, BLOCK_BUDGET);
  assert.deepEqual(decision.nextState.findings, ['The loop omits the last item.']);
  assert.match(decision.systemMessage, /3 blocks in a row in this session\. .*Job gate-job-1 found an issue: \/agy:result gate-job-1\./);
});

test('gate outcome BLOCK without a window path: allow with a notice naming the job; the mark moves', () => {
  const decision = decide(passing(), verdictRun('BLOCK', ['README.md']));
  assert.equal(decision.decision, 'allow');
  assert.equal(decision.mark, 'moves');
  assert.deepEqual(decision.groundedPaths, []);
  assert.equal(decision.nextState.blockCount, 0);
  assert.match(decision.systemMessage, /the review blocked without naming a changed path\. Job gate-job-1: \/agy:result gate-job-1\./);
});

test('gate outcome unavailable or slow reviewer: the failure policy, the breaker opens, mark stays', () => {
  const unavailable = [
    failedRun('network_error'),
    failedRun('auth_required'),
    failedRun('startup_timeout'),
    failedRun('quota_exhausted'),
    failedRun('credit_exhausted'),
    failedRun('rate_limited'),
    failedRun('timeout'),
    failedRun('stalled'),
    failedRun('inherited_config_conflict', { part: { id: 'K6' } }),
    { ...failedRun('profile_unconfirmed'), startupBoundMissed: true },
    run({ outcome: null, deadline: true }),
  ];
  for (const end of unavailable) {
    const label = end.outcome?.failureClass ?? 'deadline';
    const blocked = decide(passing(), end);
    assert.equal(failureGroup(end).group, 'unavailable', label);
    assert.equal(blocked.decision, 'block', label);
    assert.equal(blocked.mark, 'stays', label);
    assert.match(blocked.reason, /^agy stop-time review did not finish: [a-z_]+\. .*Run \/agy:review --wait for a full review, or \/agy:setup --disable-review-gate to turn the gate off\.$/, label);
    assert.equal(blocked.nextState.breaker.state, 'open', label);
    assert.equal(blocked.nextState.breaker.cooldownMs, BREAKER_BASE_MS, label);
    assert.deepEqual(blocked.nextState.blockHashes, [{ hash: 'hash-1', source: 'policy' }], label);
    const allowed = decide(passing({ failurePolicy: 'allow' }), end);
    assert.equal(allowed.decision, 'allow', label);
    assert.equal(allowed.nextState.blockCount, 0, label);
    assert.equal(allowed.nextState.breaker.state, 'open', label);
    assert.match(allowed.systemMessage, /agy was unavailable \([a-z_]+\)\. The gate tries again after 2026-12-10 10:05 UTC\./, label);
  }
});

test('gate outcome other infrastructure failure: the failure policy, the breaker unchanged', () => {
  const others = ['parallel_cap', 'agent_error', 'incomplete_run', 'interrupted', 'usage_error', 'config_error', 'sandbox_blocked', 'worker_lost', 'launch_failed'];
  for (const failureClass of others) {
    const blocked = decide(passing(), failedRun(failureClass));
    assert.equal(blocked.group, 'infrastructure', failureClass);
    assert.equal(blocked.decision, 'block', failureClass);
    assert.equal(blocked.nextState.breaker.state, 'closed', failureClass);
    assert.match(blocked.systemMessage, new RegExp(`^agy review gate: not reviewed \\(${failureClass}\\), job gate-job-1\\.`));
    const allowed = decide(passing({ failurePolicy: 'allow' }), failedRun(failureClass));
    assert.equal(allowed.decision, 'allow', failureClass);
    assert.equal(allowed.nextState, null, failureClass);
  }
  const cancelled = decide(passing(), run({ outcome: { state: 'cancelled', failureClass: null, schemaErrors: [] } }));
  assert.equal(cancelled.decision, 'block');
  assert.equal(cancelled.failureClass, 'cancelled');
});

test('gate outcome integrity failure: allow with the class and the job id under both policies', () => {
  const integrity = [failedRun('profile_unconfirmed'), failedRun('inherited_config_conflict', { part: { id: 'K1' } }), failedRun('schema_invalid'), failedRun('soft_denied')];
  for (const policy of ['block', 'allow']) {
    for (const end of integrity) {
      const decision = decide(passing({ failurePolicy: policy }), end);
      assert.equal(decision.decision, 'allow');
      assert.equal(decision.group, 'integrity');
      assert.equal(decision.nextState, null);
      assert.match(decision.systemMessage, new RegExp(`not reviewed \\(${end.outcome.failureClass}\\), job gate-job-1\\.`));
    }
  }
});

test('gate outcome preparation_failed: allow with not reviewed under both policies', () => {
  for (const policy of ['block', 'allow']) {
    const decision = decide(passing({ failurePolicy: policy }), { ...failedRun('preparation_failed'), fix: 'The git calls of the preparation failed' });
    assert.equal(decision.decision, 'allow');
    assert.equal(decision.group, 'local');
    assert.match(decision.systemMessage, /^agy review gate: not reviewed \(preparation_failed\), job gate-job-1\. The git calls of the preparation failed\. These edits stay in the next gate window\.$/);
  }
});

test('gate outcome profile breach: allow and create the suspension of the current enable time', () => {
  for (const failureClass of ['read_only_violation', 'outside_read']) {
    const decision = decide(passing(), { ...failedRun(failureClass), verdict: { decision: 'BLOCK', reason: 'x', paths: ['src/a.js'] } });
    assert.equal(decision.decision, 'allow');
    assert.equal(decision.suspend, true);
    assert.equal(decision.mark, 'stays');
    assert.match(decision.systemMessage, new RegExp(`suspended in this workspace after job gate-job-1 ended with ${failureClass}\\.`));
  }
  const cancelled = run({ outcome: { state: 'cancelled', failureClass: null, schemaErrors: [], qualifications: ['outside_read'] } });
  assert.equal(failureGroup(cancelled).suspendClass, 'outside_read');
  assert.equal(decide(passing(), cancelled).suspend, true);
});

test('gate outcome fan-out: a degraded run that started an agy subagent takes the failure policy, not its verdict', () => {
  const end = run({ outcome: { state: 'degraded', failureClass: 'fanout_unverified', schemaErrors: [] }, verdict: { decision: 'ALLOW', reason: 'ok', paths: [] } });
  const blocked = decide(passing(), end);
  assert.equal(blocked.decision, 'block');
  assert.equal(blocked.suspend, false);
  assert.equal(blocked.group, 'infrastructure');
  assert.equal(decide(passing({ failurePolicy: 'allow' }), end).decision, 'allow');
});

test('gate outcome gate_abandoned: no decision, the state unchanged', () => {
  const decision = decide(passing(), failedRun('gate_abandoned'));
  assert.equal(decision.decision, 'none');
  assert.equal(decision.nextState, null);
  assert.equal(renderOutput(decision), '');
});

test('failure policy block: one object with decision block, the policy text and a systemMessage', () => {
  const output = renderOutput(decide(passing(), { ...failedRun('agent_error'), fix: 'agy ended with an error' }));
  const json = JSON.parse(output);
  assert.deepEqual(Object.keys(json).sort(), ['decision', 'reason', 'systemMessage']);
  assert.equal(json.decision, 'block');
  assert.equal(json.reason, 'agy stop-time review did not finish: agent_error. agy ended with an error. Run /agy:review --wait for a full review, or /agy:setup --disable-review-gate to turn the gate off.');
  assert.equal(output.split('\n').length, 2);
});

test('failure policy allow: one object with the systemMessage only; the edits stay in the window', () => {
  const decision = decide(passing({ failurePolicy: 'allow' }), failedRun('agent_error'));
  assert.deepEqual(Object.keys(JSON.parse(renderOutput(decision))), ['systemMessage']);
  assert.equal(decision.mark, 'stays');
});

test('failure policy: an absent or invalid config.json takes block, an invalid one with a notice', () => {
  assert.equal(decide(passing({ failurePolicy: undefined }), failedRun('agent_error')).decision, 'block');
  const invalid = decide(passing({ configInvalid: true }), failedRun('agent_error'));
  assert.equal(invalid.decision, 'block');
  assert.match(invalid.systemMessage, /failure policy file of this workspace is invalid, so the policy block applies/);
  assert.ok(invalid.nextState.noticesShown.includes('config_invalid'));
  const again = decide(passing({ configInvalid: true, sessionState: invalid.nextState }), failedRun('agent_error'));
  assert.doesNotMatch(again.systemMessage, /failure policy file/);
});

test('failure policy: an internal error of the Stop entry allows with a notice under both policies', () => {
  const decision = internalErrorDecision('TypeError');
  assert.equal(decision.decision, 'allow');
  assert.deepEqual(JSON.parse(renderOutput(decision)), { systemMessage: 'agy review gate: internal error (TypeError). Claude stops without a review.' });
  assert.deepEqual(JSON.parse(renderOutput(inputTimeoutDecision(true))), { systemMessage: 'agy review gate: the hook input did not end within 2 s. Claude stops without a review.' });
  assert.equal(renderOutput(inputTimeoutDecision(false)), '');
});

test('breaker closed to open: the first unavailable or slow failure opens it for 5 min', () => {
  const decision = decide(passing(), failedRun('network_error'));
  assert.deepEqual(decision.nextState.breaker, { state: 'open', openedAt: msToIso(NOW), cooldownMs: BREAKER_BASE_MS, failureClass: 'network_error' });
  const within = passing({ sessionState: decision.nextState, nowMs: NOW + BREAKER_BASE_MS - 1 });
  assert.equal(decided(within).source, 'step-6');
  const changed = { ok: true, window: windowOf(['src/a.js', 'src/c.js'], 'hash-2'), problem: null };
  assert.deepEqual(guard(passing({ sessionState: decision.nextState, nowMs: NOW + BREAKER_BASE_MS, window: changed })), { pendingStep: 13 });
  assert.equal(decided(passing({ sessionState: decision.nextState, nowMs: NOW + BREAKER_BASE_MS })).source, 'step-11');
});

test('breaker half-open: after the cool-down the next Stop with a window runs; a verdict closes it', () => {
  const opened = { state: 'open', openedAt: msToIso(NOW - BREAKER_BASE_MS), cooldownMs: BREAKER_BASE_MS, failureClass: 'timeout' };
  const facts = passing({ sessionState: stateWith({ breaker: opened }) });
  assert.deepEqual(guard(facts), { pendingStep: 13 });
  assert.equal(decide(facts, verdictRun('BLOCK', ['src/a.js'])).nextState.breaker.state, 'closed');
  assert.equal(decide(facts, verdictRun('ALLOW')).nextState.breaker.state, 'closed');
});

test('breaker reopen: a same-group failure in half-open doubles the cool-down, at most 30 min', () => {
  const sequence = [BREAKER_BASE_MS * 2, BREAKER_BASE_MS * 4, BREAKER_MAX_MS, BREAKER_MAX_MS];
  sequence.reduce((cooldownMs, expected) => {
    const breaker = { state: 'open', openedAt: msToIso(NOW - cooldownMs), cooldownMs, failureClass: 'network_error' };
    const decision = decide(passing({ sessionState: stateWith({ breaker }) }), failedRun('timeout'));
    assert.equal(decision.nextState.breaker.cooldownMs, expected);
    assert.equal(decision.nextState.breaker.state, 'open');
    return expected;
  }, BREAKER_BASE_MS);
});

test('breaker other failures: they leave the breaker', () => {
  const breaker = { state: 'open', openedAt: msToIso(NOW - BREAKER_BASE_MS * 2), cooldownMs: BREAKER_BASE_MS, failureClass: 'network_error' };
  const facts = passing({ sessionState: stateWith({ breaker }) });
  for (const end of [failedRun('agent_error'), failedRun('schema_invalid'), failedRun('preparation_failed')]) {
    const decision = decide(facts, end);
    assert.deepEqual((decision.nextState ?? facts.sessionState).breaker, breaker, end.outcome.failureClass);
  }
});

const KCASES = [
  ['K1 (gate): rule 1c, inherited_config_conflict; integrity failure, allow with a notice', failedRun('inherited_config_conflict', { part: { id: 'K1' } }), 'integrity'],
  ['K2 (gate): rule 1c, auth_required; reviewer unavailable, the breaker opens', failedRun('auth_required', { part: { id: 'K2' } }), 'unavailable'],
  ['K3 (gate): rule 1c, inherited_config_conflict; integrity failure', failedRun('inherited_config_conflict', { part: { id: 'K3' } }), 'integrity'],
  ['K4 (gate): rule 3, inherited_config_conflict; integrity failure', failedRun('inherited_config_conflict', { part: { id: 'K4' } }), 'integrity'],
  ['K5 (gate): rule 2, inherited_config_conflict; integrity failure', failedRun('inherited_config_conflict', { part: { id: 'K5' } }), 'integrity'],
  ['K6 (gate): rule 7, inherited_config_conflict; reviewer slow, the breaker opens', failedRun('inherited_config_conflict', { part: { id: 'K6' } }), 'unavailable'],
  ['K9 (gate): rule 10, schema_invalid with the rule files as candidates; integrity failure', failedRun('schema_invalid'), 'integrity'],
];

for (const [title, end, group] of KCASES) {
  test(`${title} (gate column for the class)`, () => {
    const decision = decide(passing(), end);
    assert.equal(decision.group, group);
    assert.equal(decision.decision, group === 'unavailable' ? 'block' : 'allow');
    assert.equal(decision.nextState?.breaker.state ?? 'closed', group === 'unavailable' ? 'open' : 'closed');
  });
}

for (const [id, rule, failureClass] of [
  ['K7', 'rule 8', 'inherited_config_conflict'],
  ['K8', 'rule 9', 'inherited_config_conflict'],
  ['K11', 'rule 9', 'soft_denied'],
]) {
  test(`${id} (gate): ${rule}, ${failureClass}; a verdict counts, else integrity failure (gate column for the class)`, () => {
    const withVerdict = run({ outcome: { state: 'degraded', failureClass, schemaErrors: [], part: { id } }, verdict: { decision: 'BLOCK', reason: 'r', paths: ['src/a.js'] } });
    assert.equal(decide(passing(), withVerdict).decision, 'block');
    assert.equal(decide(passing(), withVerdict).source, 'verdict');
    const without = failedRun(failureClass, { part: { id } });
    assert.equal(decide(passing(), without).group, 'integrity');
    assert.equal(decide(passing(), without).decision, 'allow');
  });
}

test('K10 (gate): notices only; the verdict of the completed run counts', () => {
  assert.equal(decide(passing(), verdictRun('ALLOW')).source, 'verdict');
});

test('IT6 Grounding: a BLOCK outside the window allows; only window paths ground a BLOCK', () => {
  forAll(300, 6101, (random) => {
    const pool = ['src/a.js', 'src/b.js', 'README.md', './src/a.js', 'lib/c.mjs', ''];
    const pick = () => pool[Math.floor(random() * pool.length)];
    const window = windowOf([pick(), pick()].filter(Boolean));
    const verdict = { decision: random() < 0.5 ? 'BLOCK' : 'ALLOW', reason: 'r', paths: [pick(), pick(), pick()] };
    const grounded = ground(verdict, window);
    const windowPaths = new Set(window.paths.map((entry) => entry.path));
    assert.ok(grounded.every((path) => windowPaths.has(path)));
    assert.equal(new Set(grounded).size, grounded.length);
    if (verdict.decision === 'ALLOW') assert.deepEqual(grounded, []);
    const expected = verdict.decision === 'BLOCK' && verdict.paths.some((path) => windowPaths.has(path.replace(/^\.\//, '')));
    assert.equal(grounded.length > 0, expected);
  });
});

const OUTCOMES = [
  () => verdictRun('ALLOW'),
  () => verdictRun('BLOCK', ['src/a.js']),
  () => verdictRun('BLOCK', ['elsewhere.md']),
  () => failedRun('network_error'),
  () => failedRun('agent_error'),
  () => failedRun('schema_invalid'),
];

test('IT6 Loop guards: generative; no run on stop_hook_active, one block per window, at most 3 in a row', () => {
  forAll(200, 6106, (random) => {
    const history = { state: null, nowMs: NOW, blockedSinceAllow: new Map(), consecutive: 0 };
    for (let stop = 0; stop < 30; stop += 1) {
      const stopHookActive = random() < 0.25;
      const hash = `w${Math.floor(random() * 4)}`;
      const policy = random() < 0.5 ? 'block' : 'allow';
      history.nowMs += Math.floor(random() * 10 * 60 * 1000);
      const facts = passing({ stopHookActive, sessionState: history.state, nowMs: history.nowMs, failurePolicy: policy, window: { ok: true, window: windowOf(['src/a.js'], hash), problem: null } });
      const answer = guard(facts);
      if (stopHookActive) assert.ok('decided' in answer, 'stop_hook_active reached the run');
      const end = 'decided' in answer ? null : OUTCOMES[Math.floor(random() * OUTCOMES.length)]();
      const decision = end ? decide(facts, end) : answer.decided;
      if (decision.decision === 'block') {
        const earlier = history.blockedSinceAllow.get(hash);
        assert.equal(earlier, undefined, `window ${hash} blocked twice since the last ALLOW`);
        history.blockedSinceAllow.set(hash, end.verdict ? 'verdict' : 'policy');
        history.consecutive += 1;
        assert.ok(history.consecutive <= BLOCK_BUDGET, 'a fourth consecutive block');
      }
      if (end?.verdict?.decision === 'ALLOW' && decision.source === 'verdict') {
        history.blockedSinceAllow.clear();
        history.consecutive = 0;
        assert.equal(decision.nextState.blockCount, 0);
      }
      if (decision.source === 'deferral') assert.equal(decision.mark, 'moves');
      if (decision.source === 'step-11') assert.equal(decision.mark, 'stays');
      if (decision.nextState) history.state = decision.nextState;
    }
  });
});

test('IT6 Repeated Stop events: stop_hook_active false after each block blocks at most 3 times', () => {
  const final = Array.from({ length: 8 }, (_, index) => index).reduce(
    (acc, index) => {
      const facts = passing({ sessionState: acc.state, window: { ok: true, window: windowOf(['src/a.js'], `fix-${index}`), problem: null } });
      const decision = decide(facts, verdictRun('BLOCK', ['src/a.js']));
      return { state: decision.nextState, blocks: acc.blocks + (decision.decision === 'block' ? 1 : 0), notices: [...acc.notices, decision.systemMessage] };
    },
    { state: null, blocks: 0, notices: [] },
  );
  assert.equal(final.blocks, BLOCK_BUDGET);
  assert.match(final.notices.at(-1), /3 blocks in a row in this session/);
});

test('IT6 Output shape: no text or one JSON object, never exit 2, reason <= 1,000 characters', () => {
  forAll(150, 6114, (random) => {
    const reason = 'x'.repeat(Math.floor(random() * 5000));
    const ends = [verdictRun('BLOCK', ['src/a.js'], reason || 'r'), failedRun('timeout'), verdictRun('ALLOW'), failedRun('gate_abandoned')];
    const facts = passing({ activeJobIds: random() < 0.5 ? ['task-1'] : [] });
    for (const end of ends) {
      const output = renderOutput(decide(facts, end));
      if (output === '') continue;
      assert.equal(output.endsWith('\n'), true);
      assert.equal(output.trimEnd().includes('\n'), false);
      const json = JSON.parse(output);
      assert.ok(Object.keys(json).every((key) => ['decision', 'reason', 'systemMessage'].includes(key)));
      if (json.decision) assert.equal(json.decision, 'block');
      if (json.reason && end.verdict) {
        const lines = json.reason.split('\n');
        const begin = lines.findIndex((line) => line.startsWith('BEGIN AGY OUTPUT '));
        assert.ok(lines[begin + 1].length <= 1000);
      }
    }
  });
});

test('the running-task note joins the systemMessage', () => {
  const decision = decide(passing({ activeJobIds: ['task-abc'] }), verdictRun('ALLOW'));
  const lines = decision.systemMessage.split('\n');
  assert.equal(lines[1], 'agy job task-abc is still running. Check /agy:status and use /agy:cancel task-abc to stop it.');
});

test('the time conversions of the policy agree with the platform clock', () => {
  forAll(500, 6199, (random) => {
    const ms = Math.floor(random() * 4_102_444_800_000);
    const iso = new Date(ms).toISOString();
    assert.equal(msToIso(ms), iso);
    assert.equal(isoToMs(iso), ms);
  });
  assert.equal(isoToMs('2026-12-10'), null);
  assert.equal(isoToMs(null), null);
});

test('a repeated gate decision still includes checked job notices', () => {
  const begin = passing({ configInvalid: true });
  const notices = [
    undefined, { id: 'toString' }, { id: 'commands_off_version', params: { version: '1.5.31' } },
    { id: 'commands_off_version', params: { version: '1.5.31' } }, { id: 'stopped_mode', params: 'bad shape' },
  ];
  const run = { jobId: 'gate-with-notices', outcome: { state: 'failed', failureClass: 'network_error' }, durationMs: 30, notices };
  const first = decide(begin, run);
  const repeated = decide({ ...begin, sessionState: first.nextState }, run);
  const sentence = 'Commands stay off in this read-only job, because agy 1.5.31 is older than 1.5.32.';
  assert.equal(first.systemMessage.split(sentence).length, 2);
  assert.equal(repeated.systemMessage.split('\n').at(-1), sentence);
  assert.match(first.systemMessage, /failure policy file of this workspace is invalid/);
  assert.doesNotMatch(repeated.systemMessage, /failure policy file of this workspace is invalid/);
  assert.equal(decide(passing(), { ...run, outcome: { state: 'failed', failureClass: 'gate_abandoned' } }).systemMessage, null);
});

for (const [group, end] of [
  ['verdict', verdictRun('ALLOW')],
  ['unavailable', failedRun('network_error')],
  ['infrastructure', failedRun('agent_error')],
  ['breach', failedRun('read_only_violation')],
  ['integrity', failedRun('soft_denied')],
  ['local', failedRun('preparation_failed')],
]) {
  test(`the ${group} gate decision appends permission notices to the Stop message`, () => {
    const facts = passing();
    assert.equal(failureGroup(end).group, group);
    const decisionMessage = decide(facts, end).systemMessage;
    const notices = [{ id: 'commands_off_version', params: { version: '1.5.25' } }];
    assert.equal(decide(facts, { ...end, notices }).systemMessage,
      `${decisionMessage}\nCommands stay off in this read-only job, because agy 1.5.25 is older than 1.5.32.`);
  });
}
