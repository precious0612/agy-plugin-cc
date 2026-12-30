// SPDX-License-Identifier: Apache-2.0
/** @file Checks the startup and billing catalogue S1 to S22, the startup rule slots, the version window and the agy environment policy. */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { agyEnv, agyProbeEnv } from '../plugins/agy/scripts/lib/agy-env.mjs';
import { billingFacts, startupFacts } from '../plugins/agy/scripts/lib/agy-signatures.mjs';
import { MINIMUM_VERSION, feature, notices as versionNotices, window } from '../plugins/agy/scripts/lib/agy-versions.mjs';
import { classifyJob } from '../plugins/agy/scripts/lib/outcome.mjs';
import * as startup from '../plugins/agy/scripts/lib/outcome-startup.mjs';
import { PLUGIN_ROOT } from './helpers.mjs';
import { forAll } from './generators.mjs';

const SCHEMA = JSON.parse(readFileSync(join(PLUGIN_ROOT, 'schemas', 'review-output.schema.json'), 'utf8'));
const REVIEW = { verdict: 'approve', summary: 'No problems.', findings: [], next_steps: [] };
const lines = (source, text) => text.split('\n').filter(Boolean).map((line) => ({ source, text: line }));

const runFacts = (overrides = {}) => ({
  exit: { code: 0, signal: null, spawnError: null },
  resultStatus: 'success',
  finishedReason: null,
  structuredOutput: REVIEW,
  response: 'done',
  denials: [],
  agyError: null,
  stderrTail: '',
  agyVersion: '1.5.25',
  init: { cwd: '/repo' },
  ...overrides,
});

const job = ({ kind = 'review', run = runFacts(), stderr = '', log = '', stop, preparation, schema = SCHEMA } = {}) => {
  const source = [...lines('stderr', stderr), ...lines('log', log)];
  return {
    kind,
    request: {},
    runFacts: run,
    supervisionFacts: stop ? { startupStop: stop } : null,
    jobFacts: {
      ...(preparation ? { preparation } : {}),
      startup: startupFacts(run?.agyVersion ?? '1.5.25', source),
      billing: billingFacts(run?.agyVersion ?? '1.5.25', source.filter((line) => line.source === 'stderr'), run?.agyError ?? null),
    },
    expectation: { schema: kind === 'task' ? null : schema },
  };
};

const outcomeOf = (input) => {
  const { outcome, slot, notices } = classifyJob(input);
  return { state: outcome.state, failureClass: outcome.failureClass, slot, notices };
};

const EXITED = { exit: { code: 1, signal: null, spawnError: null }, resultStatus: null, init: null, structuredOutput: null, response: null };
const BEFORE = { promptSent: false, milestone: 'init' };
const AFTER = { promptSent: true, milestone: 'user_event' };

test('S1: bind denial on stderr with exit 1 yields sandbox_blocked under rule 2', () => {
  const result = outcomeOf(job({ run: runFacts(EXITED), stderr: 'Error: listen tcp 127.0.0.1:0: bind: operation not permitted\n' }));
  assert.deepEqual([result.failureClass, result.state, result.slot], ['sandbox_blocked', 'failed', '2:startup']);
});

test('S5: a task run exits before the prompt with "authentication required": auth_required', () => {
  const result = outcomeOf(job({ kind: 'task', run: runFacts(EXITED), stderr: 'authentication required\n' }));
  assert.deepEqual([result.failureClass, result.slot], ['auth_required', '2:startup']);
});

test('S6: "secret keyring is locked" yields auth_required, keyring locked, under rule 2', () => {
  const result = outcomeOf(job({ run: runFacts(EXITED), stderr: 'failed to retrieve token: secret keyring is locked\n' }));
  assert.deepEqual([result.failureClass, result.slot], ['auth_required', '2:startup']);
  assert.deepEqual(result.notices.find((notice) => notice.id === 'startup_detail').params.detail, 'keyring_locked');
});

test('S7: a sign-in prompt on stderr stops agy at once: auth_required under rule 3', () => {
  assert.equal(startupFacts('1.5.25', lines('stderr', 'Enter the authorization code:')).stopNow, true);
  const result = outcomeOf(job({ run: runFacts({ ...EXITED, exit: { code: null, signal: 'SIGINT' } }), stderr: 'Enter the authorization code:', stop: BEFORE }));
  assert.deepEqual([result.failureClass, result.slot], ['auth_required', '3:startup']);
});

test('S8: a silent sign-in that never ends before the bound: network_error, unanswered check', () => {
  const log = 'Print mode: not authenticated, trying silent auth\n';
  const before = outcomeOf(job({ run: runFacts(EXITED), log, stop: BEFORE }));
  const after = outcomeOf(job({ run: runFacts(EXITED), log, stop: AFTER }));
  assert.deepEqual([before.failureClass, before.slot, after.failureClass, after.slot], ['network_error', '3:startup', 'network_error', '7:startup']);
  assert.ok(after.notices.some((notice) => notice.id === 'sign_in_check_keyring'));
  assert.equal(startupFacts('1.5.25', lines('log', `${log}silent auth succeeded`)).matches.length, 0);
});

test('S9: a network, DNS or TLS text, then a non-zero exit before the prompt: network_error', () => {
  for (const text of ['dial tcp: lookup cloudcode-pa.googleapis.com: no such host', 'x509: certificate signed by unknown authority']) {
    assert.equal(outcomeOf(job({ run: runFacts(EXITED), stderr: text })).failureClass, 'network_error', text);
  }
});

test('S10: a proxy 407 or captive-portal text yields network_error under rule 2 or 8', () => {
  const before = outcomeOf(job({ run: runFacts(EXITED), stderr: 'HTTP 407 Proxy Authentication Required' }));
  const during = outcomeOf(job({ run: runFacts({ exit: { code: 1, signal: null, spawnError: null }, resultStatus: 'error' }), stderr: 'captive portal detected' }));
  assert.deepEqual([before.slot, during.failureClass, during.slot], ['2:startup', 'network_error', '8:billing']);
  const detailOf = (result) => result.notices.find((notice) => notice.id === 'startup_detail')?.params.detail;
  assert.deepEqual([before.failureClass, detailOf(before)], ['network_error', 'proxy']);
  const turn = outcomeOf(job({ run: runFacts({ exit: { code: 1, signal: null, spawnError: null }, resultStatus: 'error' }), stderr: 'HTTP 407 Proxy Authentication Required' }));
  assert.deepEqual([turn.failureClass, turn.slot, detailOf(turn)], ['network_error', '8:billing', 'proxy']);
  const stopped = outcomeOf(job({ run: runFacts(EXITED), stderr: 'Proxy Authentication Required', stop: AFTER }));
  assert.deepEqual([stopped.failureClass, stopped.slot], ['network_error', '7:startup']);
  for (const text of ['HTTP 407 Proxy Authentication Required', 'proxy authentication required', 'captive portal detected']) {
    assert.deepEqual(startupFacts('1.5.25', lines('stderr', text)).matches.map((match) => `${match.failureClass}/${match.detail}`), ['network_error/proxy'], text);
    const billing = billingFacts('1.5.25', lines('stderr', text), null);
    assert.deepEqual([billing.failureClass, billing.detail], ['network_error', 'proxy'], text);
  }
  assert.deepEqual(startupFacts('1.5.25', lines('stderr', 'authentication required')).matches.map((match) => match.detail), ['signed_out'], 'a plain sign-in text keeps its row');
});

test('S12: after the prompt, no first step within the bound and no evidence: startup_timeout', () => {
  const result = outcomeOf(job({ run: runFacts(EXITED), stop: AFTER }));
  assert.equal(result.failureClass, 'startup_timeout');
  assert.deepEqual(result.notices.find((notice) => notice.id === 'startup_milestone').params, { milestone: 'user_event' });
});

const failedTurn = { exit: { code: 1, signal: null, spawnError: null }, resultStatus: 'error' };

test('S13: AGY_ERROR non-retryable resource exhaustion with a quota text: quota_exhausted', () => {
  const run = runFacts({ ...failedTurn, agyError: 'AGY_ERROR {"status":"RESOURCE_EXHAUSTED","code":429,"retryable":false}' });
  const result = outcomeOf(job({ run, stderr: 'You have exceeded your quota.' }));
  assert.deepEqual([result.failureClass, result.slot], ['quota_exhausted', '8:billing']);
});

test('S14: "Your AI credits balance is too low to continue." yields credit_exhausted', () => {
  assert.equal(outcomeOf(job({ run: runFacts(failedTurn), stderr: 'Your AI credits balance is too low to continue.' })).failureClass, 'credit_exhausted');
});

test('S15: the organization prepaid balance text yields credit_exhausted, organization prepaid', () => {
  const text = "Your organization's prepaid balance is insufficient. Contact your administrator to add funds.";
  const facts = billingFacts('1.5.25', lines('stderr', text), null);
  assert.deepEqual([facts.failureClass, facts.detail], ['credit_exhausted', 'organization_prepaid']);
  assert.equal(outcomeOf(job({ run: runFacts(failedTurn), stderr: text })).failureClass, 'credit_exhausted');
});

test('S16: AGY_ERROR retryable resource exhaustion after agy retries yields rate_limited', () => {
  const run = runFacts({ ...failedTurn, agyError: 'AGY_ERROR {"status":"RESOURCE_EXHAUSTED","retryable":true}' });
  assert.equal(outcomeOf(job({ run })).failureClass, 'rate_limited');
});

test('AGY_ERROR: the payload fields decide exhaustion and retryability; quoted text in other fields decides nothing', () => {
  const billingOf = (agyError, stderr = agyError) => billingFacts('1.5.25', lines('stderr', stderr), agyError);
  const quoted = 'AGY_ERROR {"status":"INTERNAL","code":500,"retryable":false,"message":"tool read_file failed at line 429"}';
  for (const line of [
    quoted,
    'AGY_ERROR {"status":"INTERNAL","code":500,"message":"a tool printed RESOURCE_EXHAUSTED"}',
    'AGY_ERROR {"status":"INTERNAL","usage":{"output_tokens":429}}',
    'AGY_ERROR {"status":"INTERNAL","task":"build-429","details":[{"status":"RESOURCE_EXHAUSTED"}]}',
  ]) {
    assert.equal(billingOf(line).failureClass, null, line);
  }
  const result = outcomeOf(job({ run: runFacts({ ...failedTurn, agyError: quoted }), stderr: quoted }));
  assert.deepEqual([result.failureClass, result.slot], ['agent_error', '8:agent_error']);
  const order = 'AGY_ERROR {"status":"RESOURCE_EXHAUSTED","message":"daily limit; retryable: true after reset","retryable":false}';
  assert.deepEqual([billingOf(order).failureClass, billingOf(order).retryable], ['quota_exhausted', false]);
  assert.equal(billingOf('AGY_ERROR {"code":429,"retryable":true}').failureClass, 'rate_limited', 'the HTTP code alone names an exhaustion');
  assert.equal(billingOf('AGY_ERROR {"error":{"code":429,"status":"RESOURCE_EXHAUSTED","message":"quota"}}', '').failureClass, 'quota_exhausted', 'the nested error form');
  assert.equal(billingOf('AGY_ERROR: RESOURCE_EXHAUSTED: quota exceeded', '').failureClass, 'quota_exhausted', 'a line without a JSON object keeps the text match');
  assert.equal(billingOf('AGY_ERROR: 429 retryable: true', '').failureClass, 'rate_limited');
});

test('AGY_ERROR: generative; only the status, the code and the top-level retryability decide', () => {
  const tokens = ['429', 'RESOURCE_EXHAUSTED', 'retryable: true', 'retryable=false', '"retryable":true', 'line', 'tool', 'build-429'];
  forAll(400, 4291, (random) => {
    const pick = (options) => options[Math.floor(random() * options.length)];
    const message = Array.from({ length: 1 + Math.floor(random() * 4) }, () => pick(tokens)).join(' ');
    const other = { status: pick(['INTERNAL', 'UNAVAILABLE', 'DEADLINE_EXCEEDED', 'PERMISSION_DENIED']), code: pick([500, 503, '4', 7, null]), retryable: pick([true, false]), message };
    const plain = `AGY_ERROR ${JSON.stringify(other)}`;
    assert.notEqual(billingFacts('1.5.25', [], plain).source, 'agy_error', plain);
    const retryable = pick([true, false]);
    const exhausted = pick([{ status: 'RESOURCE_EXHAUSTED' }, { code: 429 }, { http_code: '429' }]);
    const line = `AGY_ERROR ${JSON.stringify({ ...exhausted, message, retryable })}`;
    const facts = billingFacts('1.5.25', [], line);
    assert.deepEqual([facts.failureClass, facts.source, facts.retryable], [retryable ? 'rate_limited' : 'quota_exhausted', 'agy_error', retryable], line);
  });
});

test('S17: exit 0, empty response and a quota text: quota_exhausted (review 10, task 12)', () => {
  const empty = runFacts({ structuredOutput: null, response: '' });
  const review = outcomeOf(job({ run: empty, stderr: 'Quota exceeded for this plan.' }));
  const task = outcomeOf(job({ kind: 'task', run: empty, stderr: 'Quota exceeded for this plan.' }));
  assert.deepEqual([review.failureClass, review.slot, task.failureClass, task.slot], ['quota_exhausted', '10:billing', 'quota_exhausted', '12:billing']);
  assert.equal(outcomeOf(job({ stderr: 'Quota exceeded for this plan.' })).failureClass, null, 'a valid review keeps its result');
});

test('S18: "Authentication expired. Please log back in." in the turn: auth_required, expired', () => {
  const result = outcomeOf(job({ run: runFacts(failedTurn), stderr: 'Authentication expired. Please log back in.' }));
  assert.deepEqual([result.failureClass, result.slot], ['auth_required', '8:billing']);
});

test('S19: the permissions probe misses the bound without startup evidence: profile_unconfirmed', () => {
  assert.equal(startup.matchSlot('review', '3:startup', job({ run: runFacts(EXITED), stop: BEFORE })), null, 'the slot leaves the miss to profile_unconfirmed');
});

test('S22: exit 0 without a result line and a quota text yields quota_exhausted under rule 8', () => {
  const result = outcomeOf(job({ run: runFacts({ resultStatus: null, structuredOutput: null }), stderr: 'five-hour limit reached' }));
  assert.deepEqual([result.failureClass, result.slot], ['quota_exhausted', '8:billing']);
});

test('rule slot 1:agy_unavailable: a failed version probe before the spawn: preparation_failed', () => {
  const result = outcomeOf({ ...job({ run: null }), runFacts: null, jobFacts: { preparation: { failureClass: 'preparation_failed', reason: 'agy_unavailable' } } });
  assert.deepEqual([result.failureClass, result.state, result.slot], ['preparation_failed', 'failed', '1:agy_unavailable']);
});

test('rule slot 2:startup: startup classes after config_error and before agent_error', () => {
  assert.equal(startup.matchSlot('task', '2:startup', job({ run: runFacts(EXITED), stderr: 'authentication required' })).failureClass, 'auth_required');
  assert.equal(startup.matchSlot('task', '2:startup', job({ run: runFacts(EXITED) })), null, 'no evidence leaves agent_error to the next slot');
});

test('rule slot 3:startup: a startup stop before the prompt with evidence precedes profile_unconfirmed', () => {
  assert.equal(startup.matchSlot('review', '3:startup', job({ run: runFacts(EXITED), stderr: 'Please sign in', stop: BEFORE })).failureClass, 'auth_required');
});

test('rule slot 7:startup: a stop after the prompt with sign-in or network evidence precedes K6', () => {
  assert.equal(startup.matchSlot('task', '7:startup', job({ run: runFacts(EXITED), stderr: 'ECONNREFUSED', stop: AFTER })).failureClass, 'network_error');
  assert.equal(startup.matchSlot('task', '7:startup', job({ run: runFacts(EXITED), stop: AFTER })), null);
});

test('rule slot 7:startup_timeout: a stop after the prompt without evidence follows K6', () => {
  assert.equal(startup.matchSlot('task', '7:startup_timeout', job({ run: runFacts(EXITED), stderr: 'ECONNREFUSED', stop: AFTER })), null);
  assert.equal(startup.matchSlot('task', '7:startup_timeout', job({ run: runFacts(EXITED), stop: BEFORE })), null);
});

test('rule slot 8:billing: credit, quota, rate, sign-in and network stops follow usage_error', () => {
  for (const [text, expected] of [['AI credits balance is too low', 'credit_exhausted'], ['quota exhausted', 'quota_exhausted'], ['429 Too Many Requests: rate limited', 'rate_limited'], ['authentication required', 'auth_required'], ['ETIMEDOUT', 'network_error']]) {
    assert.equal(startup.matchSlot('review', '8:billing', job({ run: runFacts(failedTurn), stderr: text })).failureClass, expected, text);
  }
});

test('rule slot 10:billing: a review quota or credit stop precedes schema_invalid', () => {
  assert.equal(startup.matchSlot('review', '10:billing', job({ run: runFacts({ structuredOutput: { verdict: 'maybe' } }), stderr: 'AI credits balance is too low' })).failureClass, 'credit_exhausted');
});

test('rule slot 12:billing: a task quota or credit stop precedes empty_response', () => {
  assert.equal(startup.matchSlot('task', '12:billing', job({ kind: 'task', run: runFacts({ response: ' ' }), stderr: 'quota exceeded' })).failureClass, 'quota_exhausted');
  assert.equal(startup.matchSlot('task', '12:billing', job({ kind: 'task', stderr: 'quota exceeded' })), null);
});

test('IT5 Startup classes: S1 to S19 and S22 yield their rows; one state per fact combination', () => {
  const texts = ['', 'listen tcp 127.0.0.1:0: bind: operation not permitted', 'authentication required', 'secret keyring is locked', 'ECONNRESET', 'quota exceeded', 'AI credits balance is too low'];
  const stops = [undefined, BEFORE, AFTER];
  const runs = [runFacts(), runFacts(EXITED), runFacts(failedTurn), runFacts({ resultStatus: null }), runFacts({ exit: { code: null, signal: 'SIGINT', spawnError: null } })];
  forAll(400, 17, (random) => {
    const pick = (options) => options[Math.floor(random() * options.length)];
    const input = job({ kind: pick(['review', 'task', 'seed', 'gate']), run: pick(runs), stderr: pick(texts), stop: pick(stops) });
    const first = classifyJob(input);
    assert.deepEqual(classifyJob(input), first);
    // WHY: the kind rules decide the state of an end-signal match: a valid review ends degraded and a response without one partial.
    assert.ok(['completed', 'degraded', 'partial', 'failed'].includes(first.outcome.state), first.outcome.state);
    if (first.slot?.startsWith('1:') || first.slot?.startsWith('2:') || first.slot?.startsWith('3:') || first.slot?.startsWith('7:')) assert.equal(first.outcome.state, 'failed');
  });
});

test('IT5 Version window: 1.5.24 runs on the recorded entries, 1.5.25 entries, no version notice, 1.5.26 newest entries', () => {
  assert.equal(MINIMUM_VERSION, '1.5.25');
  assert.deepEqual(window('1.5.24'), { version: '1.5.24', minimum: '1.5.25', state: 'below_minimum', entry: '1.5.20', exact: false });
  assert.deepEqual(window('1.5.10'), { version: '1.5.10', minimum: '1.5.25', state: 'below_minimum', entry: '1.5.20', exact: false });
  assert.deepEqual(window('1.5.25'), { version: '1.5.25', minimum: '1.5.25', state: 'recorded', entry: '1.5.25', exact: true });
  assert.deepEqual(window('1.5.26'), { version: '1.5.26', minimum: '1.5.25', state: 'newer_than_recorded', entry: '1.5.25', exact: false });
  assert.equal(window('unknown').state, 'unknown');
  const facts = startupFacts('1.5.25', []);
  assert.deepEqual([facts.entry, facts.exact], ['1.5.20', false], 'the signature table uses the 1.5.20 entry for 1.5.25');
  const run = outcomeOf(job({ run: runFacts(EXITED), stderr: 'authentication required' }));
  assert.equal(run.notices.some((notice) => notice.id === 'signature_entry_older'), false);
  assert.deepEqual(versionNotices('1.5.26', { channel: 'homebrew', otherVersions: ['1.5.25', '1.5.26'], updaterLockAgeMs: 1000 }).map((notice) => notice.id), [
    'agy_newer_than_recorded',
    'agy_other_version',
    'agy_homebrew_channel',
    'agy_updater_lock',
  ]);
  assert.deepEqual([feature('1.5.25', 'usage'), feature('1.5.20', 'usage'), feature('1.5.25', 'nothing')], [true, false, false]);
});

test('IT5 Update hold: every probe holds updates; job runs hold only while the hold is on', () => {
  const parent = { PATH: '/bin', AGY_CLI_DISABLE_AUTO_UPDATE: 'false' };
  const on = { values: { 'update-hold': { value: true, source: 'setup' } }, invalid: [] };
  const off = { values: { 'update-hold': { value: false, source: 'code' } }, invalid: [] };
  assert.equal(agyProbeEnv(parent).AGY_CLI_DISABLE_AUTO_UPDATE, 'true');
  assert.equal(agyEnv(parent, 'darwin', 'review', on).AGY_CLI_DISABLE_AUTO_UPDATE, 'true');
  assert.equal(agyEnv(parent, 'darwin', 'review', off).AGY_CLI_DISABLE_AUTO_UPDATE, 'false', 'the user value passes while the hold is off');
});

test('IT5 Environment: the fake records the full environment plus AGYCC_DELEGATED and sandbox PATH', () => {
  const parent = { PATH: '/opt/homebrew/bin:/usr/bin', SECRET: 'kept', SSH_TTY: '/dev/ttys001' };
  assert.deepEqual(agyEnv(parent), { ...parent, AGYCC_DELEGATED: '1' });
  assert.equal(agyEnv(parent, 'darwin', 'task-write', null, { sandbox: true }).PATH, '/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin:/usr/bin');
  assert.equal(agyEnv({ Path: 'C:\\bin' }, 'win32', 'task-write', null, { sandbox: true }).Path, 'C:\\bin');
  assert.equal(agyEnv(parent, 'linux', 'task-write').PATH, parent.PATH);
  assert.equal(agyEnv(parent, 'linux', 'review').SECRET, 'kept');
});

test('no agy process receives the variables of the Claude Code session or of its plugins; the variables of the user stay', () => {
  const host = {
    CLAUDECODE: '1', CLAUDE_PLUGIN_ROOT: '/plugins/other', CLAUDE_PLUGIN_DATA: '/data/other plugin', CLAUDE_CODE_OAUTH_TOKEN: 'secret', CLAUDE_CONFIG_DIR: '/c',
    ANTHROPIC_API_KEY: 'secret', PLUGIN_ROOT: '/plugins/other', PLUGIN_DATA: '/data/other', claude_env_file: '/tmp/env',
    OTHER_COMPANION_SESSION_ID: 's', OTHER_COMPANION_TRANSCRIPT_PATH: '/c/projects/t.jsonl',
  };
  const own = { PATH: '/bin', HOME: '/home/ü', GEMINI_API_KEY: 'own', MY_PLUGIN_DATA: 'own', COMPANION_NAME: 'own', XCLAUDE_X: 'own', NODE_EXTRA_CA_CERTS: '/ca.pem' };
  for (const job of ['probe', 'review', 'gate', 'seed', 'task-read-only', 'task-write']) {
    const { AGYCC_DELEGATED, AGY_CLI_DISABLE_AUTO_UPDATE, ...rest } = agyEnv({ ...host, ...own }, 'linux', job);
    assert.equal(AGYCC_DELEGATED, '1');
    assert.equal(AGY_CLI_DISABLE_AUTO_UPDATE, job === 'probe' ? 'true' : undefined);
    assert.deepEqual(rest, own, job);
  }
});

test('a sandbox flag puts system folders first for every job class on a defined non-Windows platform', () => {
  const parent = { PATH: '/tools/bin' };
  for (const job of ['review', 'gate', 'task-read-only', 'task-write']) {
    for (const platform of ['linux', 'darwin', 'win32', undefined]) {
      const expected = platform && platform !== 'win32' ? '/usr/bin:/bin:/usr/sbin:/sbin:/tools/bin' : parent.PATH;
      assert.equal(agyEnv(parent, platform, job, null, { sandbox: true }).PATH, expected);
      assert.equal(agyEnv(parent, platform, job, null, { sandbox: false }).PATH, parent.PATH);
    }
  }
});
