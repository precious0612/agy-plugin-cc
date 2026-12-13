// SPDX-License-Identifier: Apache-2.0
/** @file Checks that an agy subagent stays visible as a qualification whatever rule decides a review or gate run, so the gate failure policy decides such a Stop. */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { toEvent, toFacts } from '../plugins/agy/scripts/lib/agy-events.mjs';
import { readSchema } from '../plugins/agy/scripts/lib/assets.mjs';
import { failureGroup } from '../plugins/agy/scripts/lib/gate-policy.mjs';
import { classifyJob } from '../plugins/agy/scripts/lib/outcome.mjs';

const SCHEMA = readSchema('stop-gate-output');
const VERDICT = Object.freeze({ decision: 'ALLOW', reason: 'looks fine', paths: [] });
const INIT = { event: 'init', conversation_id: 'c-1', init: { cwd: '/repo', permission_mode: 'request-review', tools: [], json_schema: SCHEMA } };
const FANOUT = { event: 'step_update', step_update: { step_index: 1, step_type: 'tool', state: 'DONE', tool_name: 'invoke_subagent', subagent_info: [{ type: 'worker', role: 'helper', workspaces: [] }] } };
const DENIED = { event: 'step_update', step_update: { step_index: 2, step_type: 'tool', state: 'ERROR', tool_name: 'write_file', tool_info: { error: { type: 'TOOL_ERROR', message: 'Matches user-configured deny rule' } } } };
const RESULT = { event: 'result', result: { status: 'SUCCESS', response: JSON.stringify(VERDICT), structured_output: VERDICT, conversation_id: 'c-1' } };

const classified = (kind, lines, exit = { code: 0, signal: null }) => {
  const events = lines.map((line) => toEvent(JSON.stringify(line)));
  const runFacts = { ...toFacts({ events, exit, decodeFailures: 0, stderrTail: '', agyVersion: '1.5.25', drain: null }), promptSent: true, pluginStop: null };
  return classifyJob({
    kind,
    request: { kind, profile: 'review-read-only' },
    runFacts,
    supervisionFacts: null,
    jobFacts: { cancelRequested: false, validReviewResult: true, readPaths: [] },
    expectation: { schema: SCHEMA },
  });
};

const gateGroup = (outcome) => failureGroup({ deadline: false, outcome, verdict: VERDICT, jobId: 'gate-x', startupBoundMissed: false });

test('a gate run with a subagent and a deny-rule denial keeps fanout_unverified, so the failure policy decides the Stop', () => {
  const { outcome, slot } = classified('gate', [INIT, FANOUT, DENIED, RESULT]);
  assert.equal(slot, '9');
  assert.deepEqual([outcome.state, outcome.failureClass], ['degraded', 'soft_denied']);
  assert.deepEqual(outcome.qualifications, ['fanout_unverified']);
  assert.equal(gateGroup(outcome).group, 'infrastructure');
});

test('a gate run with a subagent and a failed exit keeps fanout_unverified under the end-signal rule', () => {
  const { outcome, slot } = classified('gate', [INIT, FANOUT, RESULT], { code: 1, signal: null });
  assert.notEqual(slot, '5a');
  assert.deepEqual(outcome.qualifications, ['fanout_unverified']);
  assert.equal(gateGroup(outcome).group, 'infrastructure');
});

test('a review with a subagent and a deny-rule denial shows fanout_unverified as a qualification', () => {
  const { outcome } = classified('review', [INIT, FANOUT, DENIED, RESULT]);
  assert.deepEqual([outcome.state, outcome.failureClass, outcome.qualifications], ['degraded', 'soft_denied', ['fanout_unverified']]);
});

test('a run decided by rule 5a itself, or without a subagent, carries no fan-out qualification', () => {
  const fanoutOnly = classified('gate', [INIT, FANOUT, RESULT]);
  assert.deepEqual([fanoutOnly.slot, fanoutOnly.outcome.failureClass, fanoutOnly.outcome.qualifications], ['5a', 'fanout_unverified', undefined]);
  const deniedOnly = classified('gate', [INIT, DENIED, RESULT]);
  assert.deepEqual([deniedOnly.slot, deniedOnly.outcome.qualifications], ['9', undefined]);
  assert.equal(gateGroup(deniedOnly.outcome).group, 'verdict');
});
