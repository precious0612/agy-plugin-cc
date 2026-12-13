// SPDX-License-Identifier: Apache-2.0
/** @file Checks the seed rules that the seed table borrows from the review rules and the startup, supervision and billing refinements: rules 2, 3, 7, 8 and 10. */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { toEvent, toFacts } from '../plugins/agy/scripts/lib/agy-events.mjs';
import { billingFacts, startupFacts } from '../plugins/agy/scripts/lib/agy-signatures.mjs';
import { classifyJob } from '../plugins/agy/scripts/lib/outcome.mjs';
import { FIXTURES } from './helpers.mjs';

const CONVERSATION = '00000000-0000-4000-8000-0000000000aa';
const VERSION = '1.5.25';

// WHY: every case starts from the recorded SP-11S seed run, decoded by the plugin's own codec, and changes only the facts of its rule.
const recordedFacts = () => {
  const scenario = JSON.parse(readFileSync(join(FIXTURES, VERSION, 'seed-sp11s.json'), 'utf8'));
  const lines = scenario.stream.map((event) => JSON.stringify(event).replaceAll('${CONVERSATION_ID}', CONVERSATION).replaceAll('${CWD}', '/repo'));
  return toFacts({ events: lines.map(toEvent), exit: { code: scenario.exit, signal: null }, decodeFailures: 0, stderrTail: '', agyVersion: VERSION, drain: null });
};

const sourceLines = (stderr) =>
  stderr
    .split('\n')
    .filter(Boolean)
    .map((text) => ({ source: 'stderr', text }));

/**
 * Classifies one seed run as the worker does: with the startup and billing facts of its stderr text.
 *
 * @param {object | null} runFacts - The run facts.
 * @param {{stderr?: string, supervisionFacts?: object | null, jobFacts?: object}} [options] - The stderr text, the supervision facts and further job facts.
 * @returns {import('../plugins/agy/scripts/lib/outcome.mjs').Classification} The classification.
 */
const classifySeed = (runFacts, { stderr = '', supervisionFacts = null, jobFacts = {} } = {}) =>
  classifyJob({
    kind: 'seed',
    request: {},
    runFacts: runFacts && { ...runFacts, stderrTail: stderr },
    supervisionFacts,
    jobFacts: {
      cancelRequested: false,
      startup: startupFacts(VERSION, sourceLines(stderr)),
      billing: billingFacts(VERSION, sourceLines(stderr), runFacts?.agyError ?? null),
      ...jobFacts,
    },
    expectation: { schema: null },
  });

const decided = (classification) => [classification.outcome.state, classification.outcome.failureClass, classification.slot];

const beforePrompt = (exit, extra = {}) => ({
  ...recordedFacts(),
  exit: { code: null, signal: null, spawnError: null, ...exit },
  promptSent: false,
  pluginStop: null,
  init: null,
  conversationId: null,
  resultStatus: null,
  finishedReason: null,
  response: null,
  responseText: null,
  toolSteps: [],
  census: [],
  subagents: [],
  ...extra,
});

test('seed rule 2: an end before the prompt without a plugin stop fails with the rule-2 class, and startup evidence names its startup class', () => {
  assert.deepEqual(decided(classifySeed(beforePrompt({ signal: 'SIGTERM' }))), ['failed', 'interrupted', '2:interrupted']);
  assert.deepEqual(decided(classifySeed(beforePrompt({ code: 2 }))), ['failed', 'usage_error', '2:usage_error']);
  assert.deepEqual(decided(classifySeed(beforePrompt({ code: 1 }, { resultError: 'unknown model "x"' }))), ['failed', 'config_error', '2:config_error']);
  assert.deepEqual(decided(classifySeed(beforePrompt({ code: 1 }, { stderrTail: 'panic' }))), ['failed', 'agent_error', '2:agent_error']);
  const signedOut = classifySeed(beforePrompt({ code: 1 }), { stderr: 'Error: authentication required\n' });
  assert.deepEqual(decided(signedOut), ['failed', 'auth_required', '2:startup']);
  const offline = classifySeed(beforePrompt({ code: 1 }), { stderr: 'dial tcp: lookup example.invalid: no such host\n' });
  assert.deepEqual(decided(offline), ['failed', 'network_error', '2:startup']);
});

test('seed rule 3: a plugin stop before the prompt fails with profile_unconfirmed, and startup evidence of a startup stop names its startup class', () => {
  const init = { cwd: '/repo', permissionMode: 'request-review', model: null, agent: 'marker-agent', toolCount: 60, schemaAccepted: false };
  const initStop = beforePrompt(
    { code: 1 },
    { init, conversationId: CONVERSATION, pluginStop: { phase: 'before_prompt', reason: 'init_check', signal: 'SIGINT', at: 'x' }, confirmation: { ok: false, problems: [{ fact: 'init.agent' }], savedPermission: null } },
  );
  assert.deepEqual(decided(classifySeed(initStop)), ['failed', 'profile_unconfirmed', '3:profile_unconfirmed']);
  const boundStop = beforePrompt({ signal: 'SIGINT' }, { pluginStop: { phase: 'before_prompt', reason: 'startup_bound', signal: 'SIGINT', at: 'x' } });
  const startupStop = { startupStop: { promptSent: false, milestone: 'spawn' }, stop: { trigger: 'startup', phase: 'before_prompt', source: 'startup_bound', at: 'x', signals: [] } };
  assert.deepEqual(decided(classifySeed(boundStop, { supervisionFacts: startupStop })), ['failed', 'profile_unconfirmed', '3:profile_unconfirmed']);
  const sandboxed = classifySeed(boundStop, { supervisionFacts: startupStop, stderr: 'listen tcp 127.0.0.1:0: bind: operation not permitted\n' });
  assert.deepEqual(decided(sandboxed), ['failed', 'sandbox_blocked', '3:startup']);
  const signedOut = classifySeed(boundStop, { supervisionFacts: startupStop, stderr: 'please sign in to continue\n' });
  assert.deepEqual(decided(signedOut), ['failed', 'auth_required', '3:startup']);
});

test('seed rule 7: a startup stop after the prompt or a supervision limit fails with the first class in order', () => {
  const stopped = { ...recordedFacts(), exit: { code: null, signal: 'SIGINT', spawnError: null }, resultStatus: null, response: null, responseText: null, promptSent: true };
  const startupStop = { startupStop: { promptSent: true, milestone: 'user_event' }, stop: { trigger: 'startup', phase: 'after_prompt', source: 'startup_bound', at: 'x', signals: [] } };
  assert.deepEqual(decided(classifySeed(stopped, { supervisionFacts: startupStop, stderr: 'authentication expired\n' })), ['failed', 'auth_required', '7:startup']);
  assert.deepEqual(decided(classifySeed(stopped, { supervisionFacts: startupStop, stderr: 'read tcp: ECONNRESET\n' })), ['failed', 'network_error', '7:startup']);
  assert.deepEqual(decided(classifySeed(stopped, { supervisionFacts: startupStop })), ['failed', 'startup_timeout', '7:startup_timeout']);
  for (const trigger of ['stalled', 'timeout', 'workspace_removed']) {
    const supervisionFacts = { stop: { trigger, phase: 'after_prompt', source: 'quiet', at: 'x', signals: [] } };
    assert.deepEqual(decided(classifySeed(stopped, { supervisionFacts })), ['failed', trigger, '7:supervision'], trigger);
  }
});

test('seed rule 8: a failed end signal with a billing fact fails with the billing class; without one it keeps the class of the end signal', () => {
  const failedEnd = { ...recordedFacts(), exit: { code: 1, signal: null, spawnError: null }, resultStatus: 'error' };
  assert.deepEqual(decided(classifySeed(failedEnd, { stderr: 'Error: quota exceeded for this account\n' })), ['failed', 'quota_exhausted', '8:billing']);
  assert.deepEqual(decided(classifySeed(failedEnd, { stderr: 'Error: rate limit reached, too many requests\n' })), ['failed', 'rate_limited', '8:billing']);
  assert.deepEqual(decided(classifySeed(failedEnd, { stderr: 'AI credits balance is too low\n' })), ['failed', 'credit_exhausted', '8:billing']);
  assert.deepEqual(decided(classifySeed(failedEnd)), ['failed', 'agent_error', '8:agent_error']);
});

test('seed rule 10: SUCCESS with an empty response and a billing fact fails with quota_exhausted or credit_exhausted before empty_response', () => {
  const empty = { ...recordedFacts(), response: '', responseText: '' };
  assert.deepEqual(decided(classifySeed(empty, { stderr: 'quota exceeded\n' })), ['failed', 'quota_exhausted', '10:billing']);
  assert.deepEqual(decided(classifySeed(empty, { stderr: "your organization's prepaid balance is insufficient\n" })), ['failed', 'credit_exhausted', '10:billing']);
  assert.deepEqual(decided(classifySeed(empty)), ['failed', 'empty_response', '11']);
  assert.deepEqual(decided(classifySeed(recordedFacts(), { stderr: 'quota exceeded\n' })), ['completed', null, '12'], 'a seed with its response keeps its state');
});
