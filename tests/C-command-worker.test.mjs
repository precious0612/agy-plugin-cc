// SPDX-License-Identifier: Apache-2.0
/** @file Exercises preflight through prompt delivery and early stops with a private workspace and a fake installation. */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { readPromptTemplate, readSchema } from '../plugins/agy/scripts/lib/assets.mjs';
import { overlay } from '../plugins/agy/scripts/lib/agy-profiles.mjs';
import * as resultHandler from '../plugins/agy/scripts/lib/handlers/result.mjs';
import * as statusHandler from '../plugins/agy/scripts/lib/handlers/status.mjs';
import { ensureWorkspace, newJobId, openRoot } from '../plugins/agy/scripts/lib/state.mjs';
import { preflightJobFacts, runWorker } from '../plugins/agy/scripts/lib/worker.mjs';
import { workspaceKey } from '../plugins/agy/scripts/lib/workspace.mjs';
import { FAKE_AGY, FIXTURES, REPO_ROOT, makeTempDir, parseNdjson } from './helpers.mjs';
import { captureRun } from './fixtures/state/G-view-fixtures.mjs';
import { readJson } from './runtime-fixture.mjs';

const text = 'Investigate {{X}} verbatim';
const targets = ['distinctive-allow', 'distinctive-ask', 'distinctive-deny'];
const permissions = { allow: [`command(${targets[0]})`], ask: [`read_file(${targets[1]})`], deny: [`read_file(${targets[2]})`] };

const exercise = async (t, { kind = 'task', settings = { permissions }, reported = 'proceed-in-sandbox', version = '1.5.32', swap, extra, cancel = false, missingTemplate = false, steps = [], envelopes, stopAtProbe } = {}) => {
  const base = makeTempDir(t);
  // WHY: the OS temporary folder is a writable mount and cannot exercise the sandboxed policy.
  const root = realpathSync(mkdtempSync(join(REPO_ROOT, 'tests', '.command-workspace-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(base, 'home');
  mkdirSync(join(home, '.gemini', 'antigravity-cli'), { recursive: true });
  writeFileSync(join(home, '.gemini', 'antigravity-cli', 'settings.json'), typeof settings === 'string' ? settings : JSON.stringify(settings));
  execFileSync('git', ['init', '-q', root], { env: { ...process.env, HOME: home } });
  writeFileSync(join(root, 'file.txt'), 'sample');
  const workspace = workspaceKey(root);
  const stateRoot = join(base, 'state');
  assert.ok(openRoot(stateRoot, { create: true }).ok);
  const jobId = newJobId(kind);
  const dir = join(ensureWorkspace(stateRoot, workspace), 'jobs', jobId);
  mkdirSync(join(dir, 'assets'), { recursive: true });
  const task = kind === 'task';
  const gate = kind === 'gate';
  const assets = gate ? ['stop-review-gate', 'tool-rules-denied', 'tool-rules-sandboxed'] : task ? ['task-continue', 'read-only-task', 'tool-rules-sandboxed', 'tool-rules-denied'] : ['review', 'boundary-instructions'];
  for (const name of assets) if (!missingTemplate || name !== 'review') writeFileSync(join(dir, 'assets', `${name}.md`), readPromptTemplate(name));
  const schema = gate ? 'stop-gate-output' : 'review-output';
  if (!task) writeFileSync(join(dir, 'assets', `${schema}.schema.json`), JSON.stringify(readSchema(schema)));
  if (gate) writeFileSync(join(dir, 'message.txt'), text);
  const request = {
    schemaVersion: 1, jobId, kind, sessionId: '11111111-1111-4111-8111-111111111111', createdAt: new Date().toISOString(),
    workspaceKey: workspace.key, workspaceRoot: root, cwd: root, profile: task ? 'task-read-only' : 'review-read-only',
    ...(gate ? {
      message: { size: Buffer.byteLength(text), digest: createHash('sha256').update(text).digest('hex') },
      window: { note: 'no_mark', baseCommit: '', head: '', paths: [], jobPaths: [] },
    } : {}),
    taskText: text, target: { kind: 'working-tree', scope: 'working-tree' }, flags: {},
  };
  writeFileSync(join(dir, 'request.json'), JSON.stringify(request));
  writeFileSync(join(dir, 'state.json'), JSON.stringify({ schemaVersion: 1, state: 'queued', jobId, kind }));
  const scenario = readJson(join(FIXTURES, '1.5.20/review-schema-sp07.json'));
  scenario.stream[0].init.permission_mode = reported;
  scenario.stream.splice(scenario.stream.findIndex(({ event }) => event === 'result'), 0, ...steps);
  const scenarioPath = join(base, 'scenario.json');
  writeFileSync(scenarioPath, JSON.stringify(scenario));
  const launcher = join(base, 'launcher.mjs');
  const inherited = join(dir, 'inherited.json');
  writeFileSync(launcher, `
    import { existsSync, readFileSync, writeFileSync } from 'node:fs';
    const dir = ${JSON.stringify(dir)};
    const envelopes = ${JSON.stringify(envelopes)};
    if (envelopes && process.argv.includes('/permissions')) {
      const second = existsSync(dir + '/probe.json');
      const state = JSON.parse(readFileSync(dir + '/state.json', 'utf8'));
      if (existsSync(dir + '/prompt.ndjson') || state.commandMode === 'sandboxed') process.exit(2);
      process.env.FAKE_AGY_PROBE_ENVELOPE = JSON.stringify(envelopes[Number(second)]);
      const stop = ${JSON.stringify(stopAtProbe)};
      if (stop && stop.at === Number(second) + 1) writeFileSync(dir + '/' + stop.name + '.json', '{}');
    }
    if (envelopes && process.argv.includes('--input-format')) {
      writeFileSync(dir + '/stream-path.json', JSON.stringify(process.env.PATH));
      if (${gate}) writeFileSync(dir + '/gate-digest.json', readFileSync(dir + '/prompt.ndjson'));
    }
    if (process.argv.includes('--version') && ${cancel}) writeFileSync(${JSON.stringify(join(dir, 'cancel.json'))}, '{}');
    if (process.argv.includes('--version') && !existsSync(${JSON.stringify(inherited)})) process.exit(2);
    await import(${JSON.stringify(pathToFileURL(FAKE_AGY).href)});
  `);
  const saved = { ...process.env };
  Object.assign(process.env, {
    HOME: home, USERPROFILE: home, AGYCC_AGY_PATH: launcher, FAKE_AGY_VERSION: version, GEMINI_API_KEY: '',
    FAKE_AGY_SCENARIO: scenarioPath, FAKE_AGY_RECORD: base,
    ...(swap ? { FAKE_AGY_MODE: 'R-binary-swap', FAKE_AGY_SWAP_PATH: launcher, FAKE_AGY_SWAP_ON: swap } : {}),
    ...extra,
  });
  try {
    assert.equal(await runWorker({ stateRoot, jobId }, 'darwin'), 0);
  } finally {
    for (const name of Object.keys(process.env)) if (!(name in saved)) delete process.env[name];
    Object.assign(process.env, saved);
  }
  const read = (file) => readJson(join(dir, file));
  const state = read('state.json');
  const result = read('result.json');
  const callsPath = join(base, 'calls.ndjson');
  const calls = existsSync(callsPath) ? parseNdjson(readFileSync(callsPath, 'utf8')) : [];
  if (stopAtProbe?.name === 'reap') return { read, result, calls };
  assert.ok(existsSync(inherited), JSON.stringify(result?.outcome));
  for (const name of ['inherited.json', 'state.json', 'result.json']) {
    for (const target of targets) assert.ok(!readFileSync(join(dir, name), 'utf8').includes(target), name);
  }
  const jobFacts = preflightJobFacts({ ...state.preflight, record: read('inherited.json'), userLists: permissions }, read('probe.json')?.facts);
  for (const target of targets) assert.ok(!JSON.stringify(jobFacts).includes(target));
  assert.equal(jobFacts.commandMode, state.commandMode);
  assert.equal(jobFacts.expectedPermissionMode, state.expectedPermissionMode);
  return { read, state, result, root, stateRoot, request, dir, calls };
};

for (const sandbox of [true, false]) {
  test(`a ${sandbox ? 'sandboxed' : 'denied'} read-only rescue passes the expected PATH to agy`, async (t) => {
    const path = `/tools/bin:${process.env.PATH}`;
    const { state, calls, result } = await exercise(t, {
      version: sandbox ? '1.5.32' : '1.5.31',
      reported: sandbox ? 'proceed-in-sandbox' : 'request-review',
      extra: { FAKE_AGY_MODE: 'D-record-path', PATH: path },
    });
    assert.equal(state.commandMode, sandbox ? 'sandboxed' : 'denied');
    assert.deepEqual((result.notices ?? []).filter(({ id }) => id === 'commands_off_version'),
      sandbox ? [] : [{ id: 'commands_off_version', params: { version: '1.5.31' } }]);
    assert.equal(calls.find(({ kind }) => kind === 'path')?.path, sandbox ? `/usr/bin:/bin:/usr/sbin:/sbin:${path}` : path);
  });

  test(`a ${sandbox ? 'sandboxed' : 'denied'} rescue sends literal task text after the frozen rules with exactly one version check`, async (t) => {
    const mode = sandbox ? 'sandboxed' : 'denied';
    const settings = sandbox ? { permissions } : { permissions, toolPermission: 'always-proceed' };
    const { state, read, result, calls } = await exercise(t, { settings, reported: sandbox ? 'proceed-in-sandbox' : 'always-proceed' });
    assert.equal(state.commandMode, mode, JSON.stringify(result.outcome));
    assert.equal(state.commandModeReason, sandbox ? null : 'saved_mode');
    assert.equal(state.preflight.installation.version, '1.5.32');
    assert.equal(state.preflight.pinned.terminalSandbox, sandbox);
    assert.deepEqual(calls.map(({ kind }) => kind), sandbox ? ['version', 'permissions', 'stream'] : ['version', 'stream']);
    const sent = calls.at(-1);
    assert.equal(sent.argv.includes('--sandbox'), sandbox);
    assert.equal(read('profile.json').permissions.deny.includes('command(*)'), !sandbox);
    assert.deepEqual(read('profile.json').permissions.deny.slice(-2), [...permissions.deny, ...permissions.ask]);
    const prompt = read('prompt.ndjson');
    assert.deepEqual(JSON.parse(sent.stdin), prompt);
    assert.equal(prompt.message.content, `Rules for this read-only run:\n${readPromptTemplate('tool-rules-' + mode)}\nTask:\n${text}`);
  });
}

for (const reported of ['always-proceed', 'strict', 'request-review', 'other']) {
  test(`sandboxed init stops on ${reported} and records both permission values`, async (t) => {
    const { state, result, calls } = await exercise(t, { reported });
    assert.equal(state.commandMode, 'sandboxed');
    assert.equal(state.initPermissionMode, reported);
    assert.equal(state.expectedPermissionMode, 'proceed-in-sandbox');
    assert.equal(result.facts.promptSent, false);
    assert.deepEqual(result.notices.filter(({ id }) => id === 'stopped_mode'), [
      { id: 'stopped_mode', params: { value: reported, expected: 'proceed-in-sandbox' } },
    ]);
    assert.deepEqual(result.facts.confirmation.problems, [{ fact: 'init.permission_mode', expected: state.expectedPermissionMode, found: reported }]);
    const k4 = ['always-proceed', 'strict'].includes(reported);
    assert.equal(result.outcome.failureClass, k4 ? 'inherited_config_conflict' : 'profile_unconfirmed');
    if (k4) assert.equal(result.outcome.part.id, 'K4');
    assert.ok(!calls.some((call) => call.stdin));
  });
}

for (const [id, settings] of [['K1', { toolPermission: 'strict' }], ['K2', { modelProvider: 'gemini' }], ['K3', '{']]) {
  test(`${id} leaves inheritance and refusal facts before any agy process or prompt`, async (t) => {
    const { state, read, result, calls } = await exercise(t, { settings });
    assert.equal(state.preflight.refused, true);
    assert.equal(result.outcome.part.id, id);
    assert.equal(read('prompt.ndjson'), undefined);
    assert.deepEqual(calls, []);
  });
}

test('a failed version call preserves inheritance and the agy_unavailable reason', async (t) => {
  const { state, read, result, calls } = await exercise(t, { version: 'bad' });
  assert.equal(state.preflight.refused, false);
  assert.equal(state.preflight.installation, null);
  assert.equal(result.slot, '1:agy_unavailable');
  assert.equal(read('prompt.ndjson'), undefined);
  assert.deepEqual(calls.map(({ kind }) => kind), ['version']);
});

for (const [kind, swap] of [['review', 'permissions'], ['task', 'version'], ['task', 'other']]) {
  test(`${kind} detects a binary change during ${swap} before sending any text`, async (t) => {
    const { state, result, calls } = await exercise(t, { kind, swap, version: '1.5.31', reported: 'request-review' });
    assert.equal(state.commandMode, 'denied');
    assert.equal(result.outcome.failureClass, 'profile_unconfirmed');
    if (swap === 'other') assert.equal(result.facts.confirmation.problems[0].fact, 'identity');
    else {
      assert.match(result.outcome.message, /binary changed/);
      assert.equal(result.facts, null);
    }
    assert.deepEqual(result.notices.filter(({ id }) => id === 'stopped_binary'), [{ id: 'stopped_binary', params: {} }]);
    assert.equal(calls.filter((call) => call.kind === 'version').length, 1);
    assert.ok(calls.some((call) => call.kind === 'swap'));
    assert.ok(!calls.some((call) => call.stdin));
  });
}

test('a sandboxed review records and sends the sandboxed boundary', async (t) => {
  const command = { event: 'step_update', step_update: { state: 'DONE', step_index: 101, step_type: 'tool', tool_name: 'run_command', tool_info: { name: 'run_command' } } };
  const { read, state, calls, result } = await exercise(t, { kind: 'review', steps: [command] });
  assert.equal(state.commandMode, 'sandboxed');
  const probe = read('probe.json').facts;
  assert.equal(probe.confirmation.ok, true);
  assert.ok(probe.expectedDeny.includes('unsandboxed(*)'));
  assert.ok(!probe.globalDeny.includes('unsandboxed(*)'));
  assert.deepEqual(calls.map(({ kind }) => kind), ['version', 'permissions', 'stream']);
  assert.equal(result.outcome.state, 'completed');
  assert.ok(result.facts.toolSteps.some(({ name }) => name === 'run_command'));
  assert.notEqual(result.outcome.failureClass, 'read_only_violation');
  assert.deepEqual(result.renderInput.effectTargets, []);
  const prompt = read('prompt.ndjson');
  assert.deepEqual(JSON.parse(calls.at(-1).stdin), prompt);
  assert.ok(prompt.message.content.includes(readPromptTemplate('tool-rules-sandboxed').trimEnd()));
  assert.ok(!prompt.message.content.includes(readPromptTemplate('tool-rules-denied').trimEnd()));
});

test('a sandboxed review completes with the business-account permissions answer', async (t) => {
  const deny = 'unsandboxed(fixture-deny)';
  const ask = 'unsandboxed(fixture-ask)';
  const { read, state, calls, result } = await exercise(t, {
    kind: 'review',
    settings: { permissions: { deny: [deny], ask: [ask] } },
    extra: { FAKE_AGY_BUSINESS_ACCOUNT: '1' },
  });
  assert.equal(state.commandMode, 'sandboxed');
  const probe = read('probe.json').facts;
  assert.equal(probe.confirmation.ok, true);
  assert.deepEqual(probe.globalDeny, probe.expectedDeny);
  assert.ok(['unsandboxed(*)', deny, ask].every((rule) => probe.globalDeny.includes(rule)));
  assert.equal(result.outcome.state, 'completed');
  assert.deepEqual(calls.map(({ kind }) => kind), ['version', 'permissions', 'stream']);
});

test('a qualifying review with saved always-proceed records and sends the denied boundary', async (t) => {
  const { read, state, result, calls } = await exercise(t, { kind: 'review', settings: { permissions, toolPermission: 'always-proceed' }, reported: 'always-proceed' });
  assert.equal(state.commandModeReason, 'saved_mode', JSON.stringify(result.outcome));
  assert.deepEqual(calls.map(({ kind }) => kind), ['version', 'permissions', 'stream']);
  assert.equal(read('profile.json').toolPermission, 'request-review');
  assert.ok(read('profile.json').permissions.deny.includes('command(*)'));
  const prompt = read('prompt.ndjson');
  assert.deepEqual(JSON.parse(calls.at(-1).stdin), prompt);
  assert.ok(prompt.message.content.includes(readPromptTemplate('tool-rules-denied').trimEnd()));
  assert.ok(!prompt.message.content.includes(readPromptTemplate('tool-rules-sandboxed').trimEnd()));
  assert.doesNotMatch(prompt.message.content, /\{\{(INPUT_NONCE|TOOL_RULES)\}\}/);
});

test('a sandboxed rescue keeps its decision on a permissions mismatch and sends no task', async (t) => {
  const { read, state, result, calls } = await exercise(t, { extra: { FAKE_AGY_MODE: 'R-probe', FAKE_AGY_PROBE: 'mismatch' } });
  assert.equal(state.commandMode, 'sandboxed');
  assert.equal(state.preflight.pinned.terminalSandbox, true);
  assert.equal(result.outcome.failureClass, 'profile_unconfirmed');
  assert.deepEqual(calls.map(({ kind }) => kind), ['version', 'permissions']);
  const { confirmation } = read('probe.json').facts;
  assert.equal(confirmation.ok, false);
  const missing = confirmation.problems.find(({ fact }) => fact === 'probe.global_deny');
  assert.deepEqual(missing?.expected, permissions.ask);
  assert.equal(read('prompt.ndjson'), undefined);
});

test('cancellation after selection keeps the decision without creating a prompt', async (t) => {
  const { read, state, calls } = await exercise(t, { cancel: true });
  assert.equal(state.state, 'cancelled');
  assert.equal(state.commandMode, 'sandboxed');
  assert.equal(read('prompt.ndjson'), undefined);
  assert.deepEqual(calls.map(({ kind }) => kind), ['version']);
});

test('a missing review template after selection keeps the decision and ends the job', async (t) => {
  const { read, state, result, calls } = await exercise(t, { kind: 'review', missingTemplate: true });
  assert.equal(state.commandMode, 'sandboxed');
  assert.equal(result.outcome.failureClass, 'preparation_failed');
  assert.equal(read('prompt.ndjson'), undefined);
  assert.deepEqual(calls.map(({ kind }) => kind), ['version', 'permissions']);
});

for (const list of ['ask', 'deny']) {
  test(`a read_url ${list} in the settings file selects denied with the rule preserved`, async (t) => {
    const rule = 'read_url(distinctive-ask)';
    const settings = { permissions: { [list]: [rule] } };
    const { state, read } = await exercise(t, { settings, reported: 'request-review' });
    assert.equal(state.commandModeReason, 'read_url_rule');
    assert.ok(read('profile.json').permissions.deny.includes(rule));
  });
}

const deniedRead = {
  event: 'step_update',
  step_update: {
    state: 'ERROR', step_index: 100, step_type: 'tool', tool_name: 'read_file',
    tool_info: { name: 'read_file', parameters: { Path: 'requested.txt' },
      error: { type: 'TOOL_ERROR', message: 'Permission denied for read_file(requested.txt). Matches user-configured deny rule.' } },
  },
};

test('the worker stores denial labels for reviews and read-only rescues, and result renders them inside the delegate block', async (t) => {
  for (const kind of ['review', 'task']) {
    const { result, root, stateRoot, request, dir } = await exercise(t, {
      kind, steps: [deniedRead], settings: { permissions: { ask: ['read_file(distinctive-ask)'] } },
    });
    assert.equal(result.outcome.failureClass, 'soft_denied');
    const denials = kind === 'review' ? result.renderInput.denials : result.task.denials;
    assert.deepEqual(denials.map(({ label }) => label), ['user ask rule']);
    const args = { 'state-root': stateRoot, session: request.sessionId, args: request.jobId };
    const shown = await captureRun(() => resultHandler.run(args, {}), root);
    assert.equal(shown.code, 0, shown.stderr);
    assert.match(shown.stdout, /BEGIN AGY OUTPUT[^]*Denied actions:[^]*\(user ask rule\)[^]*END AGY OUTPUT/);
    if (kind === 'review') {
      assert.match(shown.stdout, /^- Logs: .*probe-log\.txt/m);
      assert.doesNotMatch(shown.stdout, /^- Logs: .*probe-denied-log\.txt/m);
    }
    const status = await captureRun(() => statusHandler.run(args, {}), root);
    assert.equal(status.code, 0, status.stderr);
    assert.doesNotMatch(status.stdout, /user ask rule/);

    delete denials[0].label;
    if (kind === 'task') delete result.renderInput.result.denials[0].label;
    writeFileSync(join(dir, 'result.json'), JSON.stringify(result));
    const legacy = await captureRun(() => resultHandler.run(args, {}), root);
    assert.match(legacy.stdout, /Denied actions:\n- read_file:/);
    assert.doesNotMatch(legacy.stdout, /user ask rule/);
  }
});

const privateTarget = 'scope-target.invalid';
const scopeEnvelopes = (scope, list, action = 'read_url') => ['sandboxed', 'denied'].map((commandMode) => {
  const effective = overlay('review-read-only', permissions, { commandMode }).permissions;
  const rule = `${action}(${privateTarget})`;
  const global = { scope: 'global', ...effective };
  const shared = { scope: 'shared' };
  const entry = scope === 'global' ? global : shared;
  entry[list] = [...(entry[list] ?? []), rule];
  return { status: 'SUCCESS', num_turns: 0, command: { data: { permissions: [shared, global] } } };
});

for (const kind of ['review', 'task', 'gate']) {
  for (const [scope, list] of [['shared', 'deny'], ['shared', 'ask'], ['global', 'deny']]) {
    test(`${kind} switches off commands for a ${scope} read_url ${list} before building its prompt`, async (t) => {
      const path = `/custom/bin:${process.env.PATH}`;
      const { read, state, calls, result, stateRoot, root, request, dir } = await exercise(t, {
        kind, reported: 'request-review', envelopes: scopeEnvelopes(scope, list), extra: { FAKE_AGY_MODE: 'F-log-writer', PATH: path },
        steps: kind === 'review' ? [deniedRead] : [],
      });
      const second = kind !== 'task';
      assert.deepEqual(calls.map((call) => call.kind), ['version', 'permissions', ...(second ? ['permissions'] : []), 'stream']);
      for (const record of [state, state.preflight]) {
        assert.equal(record.commandMode, 'denied');
        assert.equal(record.commandModeReason, 'read_url_rule');
      }
      assert.equal(state.preflight.pinned.terminalSandbox, false);
      assert.equal(state.preflight.pinned.toolPermission, 'request-review');
      assert.equal(state.expectedPermissionMode, 'request-review');
      assert.equal(state.initPermissionMode, state.expectedPermissionMode);
      assert.equal(result.facts.confirmation.ok, true);
      assert.ok(result.notices.some(({ id }) => id === 'commands_off_rule'));
      assert.equal(read('probe.json').facts.confirmation.ok, true);
      assert.equal(read('profile-probe.json').permissions.deny.includes('command(*)'), false);
      assert.equal(read('probe-denied.json')?.facts.confirmation.ok, second ? true : undefined);
      const profile = read('profile.json');
      assert.ok(profile.permissions.deny.includes('command(*)'));
      if (second) assert.deepEqual(read('profile-probe-denied.json').permissions, profile.permissions);
      const sent = calls.at(-1);
      assert.equal(sent.argv.includes('--sandbox'), false);
      assert.equal(read('stream-path.json'), path);
      const prompt = JSON.parse(sent.stdin);
      assert.ok(prompt.message.content.includes(readPromptTemplate('tool-rules-denied').trimEnd()));
      assert.ok(!prompt.message.content.includes(readPromptTemplate('tool-rules-sandboxed').trimEnd()));
      if (kind === 'gate') {
        assert.equal(read('gate-digest.json').sha256, createHash('sha256').update(sent.stdin).digest('hex'));
        assert.equal(read('prompt.ndjson'), undefined);
      } else assert.deepEqual(read('prompt.ndjson'), prompt);
      for (const name of ['state.json', 'inherited.json', 'result.json']) {
        assert.ok(!readFileSync(join(dir, name), 'utf8').includes(privateTarget), name);
      }
      const args = { 'state-root': stateRoot, session: request.sessionId, args: request.jobId };
      if (kind === 'review') {
        const scan = await statusHandler.readViews(stateRoot, {
          workspaceKey: request.workspaceKey, sessionId: request.sessionId, reference: request.jobId, write: false, startedMs: Date.now(),
        }, statusHandler.PROVIDERS);
        assert.ok(scan.views.find(({ id }) => id === request.jobId).context.logs.some((log) => log.endsWith('/probe-denied-log.txt')));
        assert.equal(result.outcome.failureClass, 'soft_denied');
      }
      for (const handler of [statusHandler, resultHandler]) {
        const shown = await captureRun(() => handler.run(args, {}), root);
        assert.equal(shown.code, 0, shown.stderr);
        assert.doesNotMatch(shown.stdout, /^Probe logs:/m);
        if (handler === statusHandler) assert.match(shown.stdout, /^Commands: denied$/m);
        else if (result.outcome.state === 'completed') assert.doesNotMatch(shown.stdout, /^- Logs:/m);
        else {
          const logs = shown.stdout.match(/^- Logs: .*$/m)?.[0] ?? '';
          assert.match(logs, /probe-log\.txt/);
          assert.equal(logs.includes('probe-denied-log.txt'), second && kind !== 'review');
        }
      }
      assert.ok(existsSync(join(dir, 'probe-log.txt')));
      assert.equal(existsSync(join(dir, 'probe-denied-log.txt')), second);
      if (second) {
        const { argv } = calls[2];
        assert.equal(argv[argv.indexOf('--log-file') + 1], join(dir, 'probe-denied.log'));
        assert.ok(!existsSync(join(dir, 'probe-denied.log')));
        assert.doesNotMatch(readFileSync(join(dir, 'probe-denied-log.txt'), 'utf8'), /fixture\.person/);
      }
    });
  }

  test(`${kind} keeps the sandbox with a shared read_file deny and no second confirmation`, async (t) => {
    const { state, result, calls } = await exercise(t, { kind, envelopes: scopeEnvelopes('shared', 'deny', 'read_file') });
    assert.equal(state.commandMode, 'sandboxed');
    assert.equal(state.commandModeReason, null);
    assert.deepEqual(calls.map((call) => call.kind), ['version', 'permissions', 'stream']);
    assert.ok(calls.at(-1).argv.includes('--sandbox'));
    assert.equal(result.facts.confirmation.ok, true);
  });
}

test('a failed replacement confirmation keeps both records and stops before the prompt', async (t) => {
  const envelopes = scopeEnvelopes('shared', 'ask');
  const { read, calls, result, state } = await exercise(t, { kind: 'review', envelopes: [envelopes[0], envelopes[0]] });
  assert.equal(state.commandMode, 'denied');
  assert.equal(result.outcome.failureClass, 'profile_unconfirmed');
  assert.deepEqual(calls.map(({ kind }) => kind), ['version', 'permissions', 'permissions']);
  assert.equal(read('probe.json').facts.confirmation.ok, true);
  assert.equal(read('probe-denied.json').facts.confirmation.ok, false);
  assert.equal(read('prompt.ndjson'), undefined);
});

for (const name of ['cancel', 'reap']) {
  for (const at of [1, 2]) {
    test(`${name} during permissions call ${at} prevents the next step`, async (t) => {
      const { read, calls, result } = await exercise(t, { kind: 'review', envelopes: scopeEnvelopes('shared', 'deny'), stopAtProbe: { name, at } });
      assert.deepEqual(calls.map(({ kind }) => kind), ['version', ...Array(at).fill('permissions')]);
      assert.equal(read('prompt.ndjson'), undefined);
      if (name === 'cancel') assert.equal(result.outcome.state, 'cancelled');
      else assert.equal(result, undefined);
    });
  }
}

test('a multiline status remains in the permission record and never reaches plugin text', async (t) => {
  const status = 'unexpected status from agy\nforged message';
  const [envelope] = scopeEnvelopes('shared', 'deny');
  const { read, result } = await exercise(t, { kind: 'review', envelopes: [{ ...envelope, status }] });
  assert.equal(result.outcome.failureClass, 'profile_unconfirmed');
  assert.equal(read('probe.json').facts.status, status);
  assert.match(result.rendered, /unexpected status/);
  assert.doesNotMatch(JSON.stringify(result), /forged message|status from agy/);
  assert.equal(read('prompt.ndjson'), undefined);
});
