// SPDX-License-Identifier: Apache-2.0
/** @file Checks the prompt-free permissions probe against the fake agy: its argv, its folder, its records and each failed check. */

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { STARTUP_BOUND_MS, confirmProfile } from '../plugins/agy/scripts/lib/backend-print-probe.mjs';
import { bounds } from '../plugins/agy/scripts/lib/supervision.mjs';
import { FAKE_AGY, fakeAgyEnv, makeTempDir, parseNdjson, runNode } from './helpers.mjs';
import { jobDirs, makeRuntime, readJson, runCompanion } from './runtime-fixture.mjs';

const USER_RULE = 'read_file(/secret/*)';
const USER_ASK = 'unsandboxed(fixture-ask)';
const UNSANDBOXED = 'unsandboxed(*)';
const FIXED = Object.freeze(['write_file(*)', 'command(*)', 'mcp(*)', 'execute_url(*)', UNSANDBOXED]);
const SESSION = '11111111-1111-4111-8111-111111111111';

/**
 * Runs the probe of one job folder with the fake agy in a probe mode.
 *
 * @param {import('node:test').TestContext} t - The test context.
 * @param {string} mode - The fake-agy mode.
 * @param {Record<string, string>} [extra] - Further environment variables.
 * @param {import('../plugins/agy/scripts/lib/supervision.mjs').Bounds} [supervision] - The bounds of the job class, in the shape that the worker puts into the RunSpec.
 * @returns {Promise<{dir: string, record: string, outcome: {facts?: object, error?: Error}}>} The job folder, the record folder and the result.
 */
const probeWith = async (t, mode, extra = {}, supervision = undefined) => {
  const base = makeTempDir(t);
  const dir = join(base, 'job');
  const record = join(base, 'record');
  mkdirSync(dir);
  const saved = { ...process.env };
  Object.assign(process.env, { AGYCC_AGY_PATH: FAKE_AGY, FAKE_AGY_MODE: mode, FAKE_AGY_RECORD: record, HOME: base, ...extra });
  try {
    const runSpec = {
      jobId: 'review-x-00000000',
      permissionProfile: 'review-read-only',
      settingsPath: join(dir, 'profile.json'),
      userLists: { deny: [USER_RULE], ask: [USER_ASK] },
      ...(supervision ? { supervision } : {}),
    };
    const facts = await confirmProfile(runSpec);
    return { dir, record, outcome: { facts } };
  } catch (error) {
    return { dir, record, outcome: { error } };
  } finally {
    for (const name of Object.keys(process.env)) if (!(name in saved)) delete process.env[name];
    Object.assign(process.env, saved);
  }
};

test('a matching probe runs after agy --version in the empty probe folder with the probe overlay and passes', async (t) => {
  const { dir, record, outcome } = await probeWith(t, 'R-probe');
  assert.equal(outcome.error, undefined, outcome.error?.message);
  assert.equal(outcome.facts.readable, true);
  assert.ok(outcome.facts.globalDeny.includes(USER_RULE), 'the user deny rule reaches the global list');
  assert.ok(!outcome.facts.globalDeny.includes(UNSANDBOXED));
  assert.ok(!outcome.facts.globalDeny.includes(USER_ASK));
  assert.equal(outcome.facts.confirmation.ok, true);
  assert.ok(Number.isInteger(outcome.facts.durationMs));
  const calls = parseNdjson(readFileSync(join(record, 'calls.ndjson'), 'utf8'));
  assert.deepEqual(calls.map((call) => call.kind), ['version', 'permissions']);
  const probeCall = calls[1];
  assert.deepEqual(probeCall.argv.slice(0, 4), ['-p', '/permissions', '--output-format', 'json']);
  assert.ok(!probeCall.argv.includes('--disable-slash-commands'));
  assert.equal(probeCall.cwd, join(dir, 'probe'));
  assert.equal(probeCall.argv[probeCall.argv.indexOf('--log-file') + 1], join(dir, 'probe.log'));
  const profile = JSON.parse(readFileSync(join(dir, 'profile-probe.json'), 'utf8'));
  assert.equal(profile.disableSlashCommands, false);
  assert.ok(profile.permissions.deny.includes(USER_RULE));
  assert.ok(profile.permissions.deny.includes(UNSANDBOXED));
  assert.ok(profile.permissions.deny.includes(USER_ASK), 'the overlay converts the ask to a deny');
  const stored = JSON.parse(readFileSync(join(dir, 'probe.json'), 'utf8'));
  assert.equal(stored.facts.readable, true);
  assert.match(stored.envelope, /"permissions"/);
});

test('both fake permissions answers omit unsupported rules from every list and report them for business accounts', (t) => {
  const settings = join(makeTempDir(t), 'profile.json');
  const personal = Object.freeze({
    allow: Object.freeze(['read_url(*)']),
    ask: Object.freeze(['read_file(fixture-ask)']),
    deny: Object.freeze(['write_file(*)']),
  });
  const business = Object.freeze(Object.fromEntries(
    Object.entries(personal).map(([kind, rules]) => [kind, Object.freeze([...rules, `unsandboxed(fixture-${kind})`])]),
  ));
  writeFileSync(settings, JSON.stringify({ permissions: business }));
  for (const mode of ['', 'R-probe']) {
    for (const [account, lists] of [['', personal], ['1', business]]) {
      const out = runNode(FAKE_AGY, ['-p', '/permissions', '--output-format', 'json', '--settings', settings], {
        env: fakeAgyEnv({
          fixture: '1.5.25/permissions-sp06b',
          extra: { FAKE_AGY_MODE: mode, FAKE_AGY_BUSINESS_ACCOUNT: account, FAKE_AGY_PROBE: 'answer', FAKE_AGY_PROBE_ENVELOPE: '' },
        }),
      });
      assert.equal(out.status, 0, out.stderr);
      const envelope = JSON.parse(out.stdout);
      assert.deepEqual(envelope.command.data.permissions.at(-1), { scope: 'global', ...lists });
      assert.match(envelope.response, /global\tdeny\twrite_file\(\*\)/);
      assert.equal(envelope.response.includes('unsandboxed(fixture-deny)'), account === '1');
    }
  }
});

test('E6: a probe mismatch, an unreadable output and a model turn each fail closed with profile_unconfirmed', async (t) => {
  for (const [mode, fact] of [
    ['R-probe-mismatch', 'probe.global_deny'],
    ['R-probe-unreadable', 'probe.output'],
    ['R-probe-turn', 'probe.num_turns'],
  ]) {
    const { dir, outcome } = await probeWith(t, mode);
    assert.equal(outcome.error?.failureClass, 'profile_unconfirmed', mode);
    const problem = outcome.error.probeFacts.confirmation.problems.find((entry) => entry.fact === fact);
    assert.ok(problem, `${mode}: ${outcome.error.message}`);
    if (mode === 'R-probe-mismatch') assert.deepEqual(problem.expected, [USER_RULE]);
    assert.ok(existsSync(join(dir, 'probe.json')), 'the probe facts stay on record');
  }
  const { outcome } = await probeWith(t, 'R-probe-unreadable');
  assert.match(outcome.error.message, /unreadable probe output/);
});

test('E6: a probe missing a supported fixed rule or a supported user ask fails closed with profile_unconfirmed', async (t) => {
  for (const rule of [...FIXED, USER_ASK]) {
    const { outcome } = await probeWith(t, 'R-probe', {
      FAKE_AGY_PROBE: 'drop',
      FAKE_AGY_DROP_RULE: rule,
      ...(rule === UNSANDBOXED || rule === USER_ASK ? { FAKE_AGY_BUSINESS_ACCOUNT: '1' } : {}),
    });
    assert.equal(outcome.error?.failureClass, 'profile_unconfirmed', `${rule}: ${outcome.error?.message}`);
    const missing = outcome.error.probeFacts.confirmation.problems.find((entry) => entry.fact === 'probe.global_deny');
    assert.deepEqual(missing?.expected, [rule], `the problem names ${rule}`);
  }
});

test('E6 end to end: a review whose probe lacks write_file(*) fails closed before any prompt reaches agy', (t) => {
  const runtime = makeRuntime(t, { fixture: '1.5.20/review-schema-sp07', extra: { FAKE_AGY_MODE: 'R-probe', FAKE_AGY_PROBE: 'drop', FAKE_AGY_DROP_RULE: 'write_file(*)' } });
  const run = runCompanion(runtime, ['review', '--state-root', runtime.stateRoot, '--session', SESSION, '--args', '--wait']);
  assert.equal(run.status, 0, run.stderr);
  const [dir] = jobDirs(runtime.stateRoot);
  const result = readJson(join(dir, 'result.json'));
  assert.deepEqual([result.outcome.state, result.outcome.failureClass], ['failed', 'profile_unconfirmed']);
  const calls = parseNdjson(readFileSync(join(runtime.record, 'calls.ndjson'), 'utf8'));
  assert.deepEqual(calls.map((call) => call.kind), ['version', 'permissions'], 'the review sent no prompt and started no review run');
});

test('E24: a probe without a result within the startup bound fails closed with profile_unconfirmed', async (t) => {
  const started = Date.now();
  const { outcome } = await probeWith(t, 'R-probe-hang', {}, bounds('review', 'review-read-only', { shorter: { 'startup.boundMs': 600 } }));
  assert.ok(Date.now() - started < 10_000);
  assert.equal(outcome.error?.failureClass, 'profile_unconfirmed');
  assert.match(outcome.error.message, /no probe result within the bound/);
  assert.equal(outcome.error.probeFacts.missedBound, true);
  assert.equal(outcome.error.probeFacts.pluginStop.signal, 'SIGTERM');
});

test('M4-gate#2 (probe bound): AGYCC_SHORT_BOUNDS reaches the permissions probe of a review through the bounds of the worker', (t) => {
  const runtime = makeRuntime(t, { fixture: '1.5.20/review-schema-sp07', extra: { FAKE_AGY_MODE: 'R-probe-hang', AGYCC_SHORT_BOUNDS: JSON.stringify({ 'startup.boundMs': 1000 }) } });
  const run = runCompanion(runtime, ['review', '--state-root', runtime.stateRoot, '--session', SESSION, '--args', '--wait']);
  assert.equal(run.status, 0, run.stderr);
  const [dir] = jobDirs(runtime.stateRoot);
  const result = readJson(join(dir, 'result.json'));
  assert.deepEqual([result?.outcome.state, result?.outcome.failureClass], ['failed', 'profile_unconfirmed']);
  const { facts } = readJson(join(dir, 'probe.json'));
  assert.deepEqual([facts.missedBound, facts.pluginStop?.signal], [true, 'SIGTERM']);
  assert.ok(facts.durationMs < STARTUP_BOUND_MS, `the probe ran ${facts.durationMs} ms, so the shortened bound did not stop it`);
});

test('review rule 2 for the probe: a probe that exits non-zero on its own fails with its rule-2 class', async (t) => {
  const { outcome } = await probeWith(t, 'R-probe', { FAKE_AGY_PROBE: 'exit2' });
  assert.equal(outcome.error?.failureClass, 'usage_error');
  assert.equal(outcome.error.probeFacts.exit.code, 2);
  assert.equal(outcome.error.reason, 'permissions_probe');
});

test('the global lists reject malformed entries, repeated scopes and inexact grants or asks while shared entries stay separate', async (t) => {
  const global = { scope: 'global', allow: ['read_url(*)'], deny: [...FIXED, USER_RULE, USER_ASK, 'another'] };
  const shared = { scope: 'shared', allow: ['command(*)'], ask: ['read_file(*)'] };
  const check = async (permissions) => {
    const envelope = { status: 'SUCCESS', num_turns: 0, command: { data: { permissions } } };
    return (await probeWith(t, 'R-probe', { FAKE_AGY_PROBE_ENVELOPE: JSON.stringify(envelope) })).outcome;
  };
  const pass = await check([shared, global]);
  assert.equal(pass.error, undefined, pass.error?.message);
  assert.equal(pass.facts.confirmation.ok, true);
  assert.deepEqual(pass.facts.globalAsk, []);
  assert.deepEqual(pass.facts.globalAllow, global.allow);
  assert.equal(pass.facts.rules.filter((rule) => rule.scope === 'shared').length, 2);
  for (const entries of [
    [global, global], [global, null], [global, {}], [global, { scope: 1 }], [global, { ...shared, allow: [null] }],
    ...[{ allow: undefined }, { allow: null }, { allow: 'read_url(*)' }, { ask: {} }, { deny: 3 }, { ask: [1] },
      { deny: [...global.deny, null] }, { allow: [...global.allow, ...global.allow] },
      { allow: [...global.allow, 'extra'] }, { ask: ['extra'] }].map((change) => [{ ...global, ...change }]),
  ]) {
    assert.equal((await check(entries)).error?.failureClass, 'profile_unconfirmed', JSON.stringify(entries));
  }
});
