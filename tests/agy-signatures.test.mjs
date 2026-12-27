// SPDX-License-Identifier: Apache-2.0
/** @file Checks what the plugin reads out of the error texts of agy: its account, its network, its limits, and nothing out of words that only happen to be there. */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { billingFacts, startupFacts } from '../plugins/agy/scripts/lib/agy-signatures.mjs';
import { endOf } from '../plugins/agy/scripts/lib/job-supervisor.mjs';
import { forAll } from './generators.mjs';

const VERSION = '1.6.4';
const lines = (source, text) => text.split('\n').filter(Boolean).map((line) => ({ source, text: line }));
const startupOf = (text, source = 'stderr') => startupFacts(VERSION, lines(source, text)).matches.map(({ failureClass, detail }) => `${failureClass}/${detail}`);
const billingOf = (agyError, stderr = agyError ?? '') => billingFacts(VERSION, lines('stderr', stderr), agyError);

// The end of a run that agy left with an error, or without an answer.
const endWith = (stderr, facts = {}) => {
  const { outcome, code } = endOf({
    state: 'ran', stop: null, foreign: null, startup: startupFacts(VERSION, lines('stderr', stderr)), billing: billingOf(facts.agyError ?? null, stderr),
    facts: { exit: { code: 1, signal: null, spawnError: null }, resultStatus: 'error', finishedReason: null, structuredOutput: null, response: null, denials: [], agyError: null, pluginStop: null, ...facts },
  });
  return `${outcome} ${code}`;
};

test('each known text of agy names its cause, at the start and in the end of the run', () => {
  const texts = [
    ['Error: listen tcp 127.0.0.1:0: bind: operation not permitted', 'sandbox_blocked/bind_denied', 'sandbox_blocked'],
    ['open /d/agy/tasks/k/antigravity-cli/brain/x: read-only file system', 'session_denied/session_folder', 'session_denied'],
    ['open /d/agy/tasks/k/antigravity-cli/settings.json: permission denied', undefined, 'agent_error'],
    ['authentication required', 'auth_required/signed_out', 'auth_required'],
    ['failed to retrieve token: secret keyring is locked', 'auth_required/keyring_locked', 'auth_required'],
    ['Authentication expired. Please log back in.', 'auth_required/expired', 'auth_required'],
    ['Enter the authorization code:', 'auth_required/sign_in_prompt', 'auth_required'],
    ['dial tcp: lookup cloudcode-pa.googleapis.com: no such host', 'network_error/network', 'network_error'],
    ['x509: certificate signed by unknown authority', 'network_error/network', 'network_error'],
    ['HTTP 407 Proxy Authentication Required', 'network_error/proxy', 'network_error'],
    ['captive portal detected', 'network_error/proxy', 'network_error'],
    ['Your AI credits balance is too low to continue.', undefined, 'credit_exhausted'],
    ["Your organization's prepaid balance is insufficient. Contact your administrator to add funds.", undefined, 'credit_exhausted'],
    ['You have exceeded your quota.', undefined, 'quota_exhausted'],
    ['five-hour limit reached', undefined, 'quota_exhausted'],
    ['429 Too Many Requests: rate limited', undefined, 'rate_limited'],
    ['panic: runtime error', undefined, 'agent_error'],
  ];
  for (const [text, startup, code] of texts) {
    assert.deepEqual([startupOf(text)[0], endWith(text)], [startup, `failed ${code}`], text);
    // A run that ended well without an answer has the same cause; one with an answer keeps it, whatever else was said.
    if (code !== 'agent_error') assert.equal(endWith(text, { exit: { code: 0, signal: null, spawnError: null }, resultStatus: 'success' }), `failed ${code}`, text);
    assert.equal(endWith(text, { exit: { code: 0, signal: null, spawnError: null }, resultStatus: 'success', response: 'done' }), 'completed ok', text);
  }
});

test('only a question to sign in stops agy at once, and a sign-in that never answers counts as a fault of the network', () => {
  const stops = (text, source = 'stderr') => startupFacts(VERSION, lines(source, text)).stopNow;
  assert.deepEqual([stops('Enter the authorization code:'), stops('Open this URL to sign in'), stops('authentication required'), stops('Enter the authorization code:', 'log')], [true, true, false, false]);
  const log = 'Print mode: not authenticated, trying silent auth\n';
  assert.deepEqual([startupOf(log, 'log'), startupOf(`${log}silent auth succeeded`, 'log'), startupOf(`${log}silent auth failed`, 'log')], [['network_error/sign_in_check_unanswered'], [], []]);
});

test('the fields of an error object decide, and a text quoted in another field decides nothing', () => {
  for (const line of [
    'AGY_ERROR {"status":"INTERNAL","code":500,"retryable":false,"message":"tool read_file failed at line 429"}',
    'AGY_ERROR {"status":"INTERNAL","code":500,"message":"a tool printed RESOURCE_EXHAUSTED"}',
    'AGY_ERROR {"status":"INTERNAL","usage":{"output_tokens":429}}',
    'AGY_ERROR {"status":"INTERNAL","task":"build-429","details":[{"status":"RESOURCE_EXHAUSTED"}]}',
  ]) assert.deepEqual([billingOf(line).failureClass, endWith(line, { agyError: line })], [null, 'failed agent_error'], line);
  const order = 'AGY_ERROR {"status":"RESOURCE_EXHAUSTED","message":"daily limit; retryable: true after reset","retryable":false}';
  assert.deepEqual([billingOf(order).failureClass, billingOf(order).retryable], ['quota_exhausted', false]);
  assert.equal(billingOf('AGY_ERROR {"code":429,"retryable":true}').failureClass, 'rate_limited', 'the code alone names an exhaustion');
  assert.equal(billingOf('AGY_ERROR {"error":{"code":429,"status":"RESOURCE_EXHAUSTED","message":"quota"}}', '').failureClass, 'quota_exhausted', 'the nested form');
  assert.equal(billingOf('AGY_ERROR: RESOURCE_EXHAUSTED: quota exceeded', '').failureClass, 'quota_exhausted', 'a line without an object keeps the match of its words');
  assert.equal(billingOf('AGY_ERROR: 429 retryable: true', '').failureClass, 'rate_limited');
  assert.deepEqual([billingOf(order, 'Your AI credits balance is too low').failureClass, billingOf(null, "organization's prepaid balance is insufficient").detail], ['credit_exhausted', 'organization_prepaid']);
});

test('whatever the message of an error says, only its status, its code and its own word on a retry count', () => {
  const tokens = ['429', 'RESOURCE_EXHAUSTED', 'retryable: true', 'retryable=false', '"retryable":true', 'line', 'tool', 'build-429'];
  forAll(400, 4291, (random) => {
    const pick = (options) => options[Math.floor(random() * options.length)];
    const message = Array.from({ length: 1 + Math.floor(random() * 4) }, () => pick(tokens)).join(' ');
    const other = { status: pick(['INTERNAL', 'UNAVAILABLE', 'DEADLINE_EXCEEDED', 'PERMISSION_DENIED']), code: pick([500, 503, '4', 7, null]), retryable: pick([true, false]), message };
    const plain = `AGY_ERROR ${JSON.stringify(other)}`;
    assert.notEqual(billingFacts(VERSION, [], plain).source, 'agy_error', plain);
    const retryable = pick([true, false]);
    const exhausted = pick([{ status: 'RESOURCE_EXHAUSTED' }, { code: 429 }, { http_code: '429' }]);
    const line = `AGY_ERROR ${JSON.stringify({ ...exhausted, message, retryable })}`;
    const facts = billingFacts(VERSION, [], line);
    assert.deepEqual([facts.failureClass, facts.source, facts.retryable], [retryable ? 'rate_limited' : 'quota_exhausted', 'agy_error', retryable], line);
  });
});
