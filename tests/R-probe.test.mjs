// SPDX-License-Identifier: Apache-2.0
/** @file Checks the prompt-free permissions probe against the fake agy: its argv, its folder, its records and each failed check. */

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { STARTUP_BOUND_MS, confirmProfile } from '../plugins/agy/scripts/lib/backend-print-probe.mjs';
import { maskLogCopies } from '../plugins/agy/scripts/lib/redact-logs.mjs';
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
 * @param {string[]} [userAllow] - The user's allow rules.
 * @param {object} [options] - The profile and command policy, optionally with a shared job folder or synthetic log line.
 * @returns {Promise<{dir: string, record: string, outcome: {facts?: object, error?: Error}}>} The job folder, the record folder and the result.
 */
const probeWith = async (t, mode, extra = {}, supervision = undefined, userAllow = [], options = {}) => {
  const base = makeTempDir(t);
  const { dir = join(base, 'job'), logLine, ...policy } = options;
  const record = join(base, 'record');
  const cwd = join(base, 'workspace', 'subfolder');
  mkdirSync(dir, { recursive: true });
  mkdirSync(cwd, { recursive: true });
  const launcher = join(base, 'launcher.mjs');
  if (logLine) writeFileSync(launcher, `
    import { appendFileSync } from 'node:fs';
    const flag = process.argv.indexOf('--log-file');
    if (flag >= 0) appendFileSync(process.argv[flag + 1], ${JSON.stringify(logLine)});
    await import(${JSON.stringify(pathToFileURL(FAKE_AGY).href)});
  `);
  const saved = { ...process.env };
  Object.assign(process.env, { AGYCC_AGY_PATH: logLine ? launcher : FAKE_AGY, FAKE_AGY_MODE: mode, FAKE_AGY_RECORD: record, HOME: base, ...extra });
  try {
    const runSpec = {
      jobId: 'review-x-00000000',
      permissionProfile: 'review-read-only',
      settingsPath: join(dir, 'profile.json'),
      userLists: { allow: userAllow, deny: [USER_RULE], ask: [USER_ASK] },
      cwd,
      ...policy,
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

test('a selective project probe runs in the actual subfolder and records ordinary and selective denies', async (t) => {
  const extraCommandDeny = ['command(uv)', 'command(regex:^echo "example (arg)" \\end)'];
  const { dir, record, outcome } = await probeWith(t, 'R-probe', {}, undefined, [], {
    permissionProfile: 'task-read-only', commandMode: 'sandboxed', projectPermissions: true, extraCommandDeny,
  });
  assert.equal(outcome.error, undefined, outcome.error?.message);
  assert.equal(outcome.facts.confirmation.ok, true);
  assert.deepEqual(outcome.facts.scopes, ['project', 'shared', 'global']);
  assert.deepEqual(outcome.facts.expectedDeny, [...outcome.facts.ordinaryDeny, ...extraCommandDeny]);
  const calls = parseNdjson(readFileSync(join(record, 'calls.ndjson'), 'utf8'));
  assert.deepEqual(calls.map(({ kind }) => kind), ['version', 'permissions']);
  const probe = calls[1];
  assert.equal(probe.cwd, join(dir, '..', 'workspace', 'subfolder'));
  assert.equal(probe.argv[probe.argv.indexOf('--settings') + 1], join(dir, 'profile-probe-selective.json'));
  assert.equal(probe.argv[probe.argv.indexOf('--log-file') + 1], join(dir, 'probe-denied.log'));
  assert.equal(existsSync(join(dir, 'probe.json')), false);
  const facts = JSON.parse(readFileSync(join(dir, 'probe-selective.json'), 'utf8')).facts;
  assert.ok(extraCommandDeny.every((rule) => facts.globalDeny.includes(rule)));
});

const selectiveLogPolicy = { commandMode: 'sandboxed', extraCommandDeny: ['command(uv)'], logLine: 'selective fixture.person@example.invalid\n' };
const probeLogArgument = ({ record }) => {
  const probe = parseNdjson(readFileSync(join(record, 'calls.ndjson'), 'utf8')).find(({ kind }) => kind === 'permissions');
  return probe.argv[probe.argv.indexOf('--log-file') + 1];
};

test('a selective probe leaves no masked copy when agy writes no log', async (t) => {
  const probe = await probeWith(t, 'R-probe', {}, undefined, [], {
    commandMode: 'sandboxed', extraCommandDeny: ['command(uv)'],
  });
  assert.ifError(probe.outcome.error);
  assert.equal(probe.outcome.facts.confirmation.ok, true);
  assert.equal(existsSync(probeLogArgument(probe)), false);
  assert.equal(existsSync(join(probe.dir, 'probe-selective-log.txt')), false);
});

test('a selective probe fails when its raw log is a directory', async (t) => {
  const dir = makeTempDir(t);
  mkdirSync(join(dir, 'probe-denied.log'));
  const { outcome } = await probeWith(t, 'R-probe', {}, undefined, [], {
    dir, commandMode: 'sandboxed', extraCommandDeny: ['command(uv)'],
  });
  assert.match(outcome.error?.message ?? '', /not a readable regular file/);
  assert.equal(existsSync(join(dir, 'probe-selective-log.txt')), false);
});

test('a failed selective probe leaves its masked copy before returning the error', async (t) => {
  const probe = await probeWith(t, 'R-probe', { FAKE_AGY_PROBE: 'exit2' }, undefined, [], selectiveLogPolicy);
  assert.equal(probe.outcome.error?.failureClass, 'usage_error');
  assert.ok(existsSync(join(probe.dir, 'probe-selective-log.txt')));
  assert.equal(readFileSync(join(probe.dir, 'probe-selective-log.txt'), 'utf8'), 'selective [REDACTED:email_address]\n');
  assert.equal(existsSync(probeLogArgument(probe)), false);
});

test('the denied probe reuses the raw name and its masked copy contains only its own log', async (t) => {
  const selective = await probeWith(t, 'R-probe', {}, undefined, [], selectiveLogPolicy);
  assert.ifError(selective.outcome.error);
  const { dir } = selective;
  const denied = await probeWith(t, 'R-probe', {}, undefined, [], {
    dir, logLine: 'denied another.person@example.invalid\n', commandMode: 'denied', reconfirm: true,
  });
  assert.ifError(denied.outcome.error);
  assert.equal(probeLogArgument(denied), probeLogArgument(selective));
  maskLogCopies(dir, { prefix: '', homePrefix: null });
  assert.equal(readFileSync(join(dir, 'probe-selective-log.txt'), 'utf8'), 'selective [REDACTED:email_address]\n');
  assert.equal(readFileSync(join(dir, 'probe-denied-log.txt'), 'utf8'), 'denied [REDACTED:email_address]\n');
  assert.equal(existsSync(probeLogArgument(denied)), false);
});

test('a selective probe cannot confirm when its masked copy cannot be created', async (t) => {
  const dir = makeTempDir(t);
  mkdirSync(join(dir, 'probe-selective-log.txt'));
  const { outcome } = await probeWith(t, 'R-probe', {}, undefined, [], { ...selectiveLogPolicy, dir });
  assert.match(outcome.error?.message ?? '', /probe-selective-log\.txt/);
});

test('a transfer probe stays in the empty folder beside project permissions', async (t) => {
  const { dir, record, outcome } = await probeWith(t, 'R-probe', {}, undefined, [], {
    permissionProfile: 'transfer-seed', projectPermissions: true,
  });
  assert.equal(outcome.error, undefined, outcome.error?.message);
  const calls = parseNdjson(readFileSync(join(record, 'calls.ndjson'), 'utf8'));
  assert.deepEqual(calls.map(({ kind }) => kind), ['version', 'permissions']);
  assert.equal(calls[1].cwd, join(dir, 'probe'));
  assert.equal(calls[1].argv[calls[1].argv.indexOf('--settings') + 1], join(dir, 'profile-probe.json'));
  assert.equal(existsSync(join(dir, 'probe-selective.json')), false);
});

const probeReport = (t, permissions, userAllow) => {
  const envelope = { status: 'SUCCESS', num_turns: 0, command: { data: { permissions } } };
  return probeWith(t, 'R-probe', { FAKE_AGY_PROBE_ENVELOPE: JSON.stringify(envelope) }, undefined, userAllow);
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

test('the global lists reject malformed entries, repeated scopes and further grants or asks while shared entries stay separate', async (t) => {
  const global = { scope: 'global', allow: ['read_url(*)'], deny: [...FIXED, USER_RULE, USER_ASK, 'another'] };
  const shared = { scope: 'shared', allow: ['command(*)'], ask: ['read_file(*)'] };
  const check = async (permissions) => (await probeReport(t, permissions, global.allow)).outcome;
  const pass = await check([shared, global]);
  assert.equal(pass.error, undefined, pass.error?.message);
  assert.equal(pass.facts.confirmation.ok, true);
  assert.deepEqual(pass.facts.globalAsk, []);
  assert.deepEqual(pass.facts.globalAllow, global.allow);
  assert.equal(pass.facts.rules.filter((rule) => rule.scope === 'shared').length, 2);
  for (const allow of [undefined, [], [...global.allow, ...global.allow], ['  read_url(*)  ']]) {
    assert.equal((await check([{ ...global, allow }])).error, undefined, JSON.stringify(allow));
  }
  const foreign = await check([{ ...global, allow: ['read_url(docs.example)'] }]);
  assert.equal(foreign.error?.failureClass, 'profile_unconfirmed', 'read_url(docs.example)');
  assert.deepEqual(foreign.error.probeFacts.confirmation.problems.map(({ fact }) => fact), ['probe.global_allow']);
  for (const entries of [
    [global, global], [global, null], [global, {}], [global, { scope: 1 }], [global, { ...shared, allow: [null] }],
    ...[{ allow: null }, { allow: 'read_url(*)' }, { ask: {} }, { deny: 3 }, { ask: [1] },
      { deny: [...global.deny, null] }, { allow: [...global.allow, 'command(ls)'] },
      { allow: [...global.allow, 'extra'] }, { ask: ['extra'] }].map((change) => [{ ...global, ...change }]),
  ]) {
    assert.equal((await check(entries)).error?.failureClass, 'profile_unconfirmed', JSON.stringify(entries));
  }
});

for (const [name, lists, userAllow, fact] of [
  ['a web wildcard outside the overlay', { allow: ['read_url(*)'] }, [], 'probe.global_allow'],
  ['a web rule in the global ask list', { ask: ['read_url(docs.example)'] }, ['read_url(docs.example)'], 'probe.global_ask'],
]) {
  test(`the probe refuses ${name} before the prompt`, async (t) => {
    const global = { scope: 'global', deny: [...FIXED, USER_RULE, USER_ASK], ...lists };
    const { dir, record, outcome } = await probeReport(t, [global], userAllow);
    assert.equal(outcome.error?.failureClass, 'profile_unconfirmed');
    assert.deepEqual(outcome.error.probeFacts.confirmation.problems.map((problem) => problem.fact), [fact]);
    assert.deepEqual(parseNdjson(readFileSync(join(record, 'calls.ndjson'), 'utf8')).map((call) => call.kind), ['version', 'permissions']);
    assert.equal(existsSync(join(dir, 'prompt.ndjson')), false);
  });
}
