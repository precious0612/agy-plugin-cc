// SPDX-License-Identifier: Apache-2.0
/** @file Exercises preflight through prompt delivery and early stops with a private workspace and a fake installation. */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { readPromptTemplate, readSchema } from '../plugins/agy/scripts/lib/assets.mjs';
import { overlay } from '../plugins/agy/scripts/lib/agy-profiles.mjs';
import * as resultHandler from '../plugins/agy/scripts/lib/handlers/result.mjs';
import * as statusHandler from '../plugins/agy/scripts/lib/handlers/status.mjs';
import { launch } from '../plugins/agy/scripts/lib/launch.mjs';
import { ledgerKey } from '../plugins/agy/scripts/lib/state-transfers.mjs';
import { ensureWorkspace, newJobId, openRoot } from '../plugins/agy/scripts/lib/state.mjs';
import { preflightJobFacts, runWorker } from '../plugins/agy/scripts/lib/worker.mjs';
import { workspaceKey } from '../plugins/agy/scripts/lib/workspace.mjs';
import { FAKE_AGY, FIXTURES, REPO_ROOT, fakeAgyEnv, makeTempDir, parseNdjson } from './helpers.mjs';
import { captureRun } from './fixtures/state/G-view-fixtures.mjs';
import { randomString, seeded } from './generators.mjs';
import { COMPANION, readJson, settleJobs } from './runtime-fixture.mjs';

const text = 'Investigate {{X}} verbatim';
const targets = ['distinctive-allow', 'distinctive-ask', 'distinctive-deny'];
const permissions = { allow: [`command(${targets[0]})`], ask: [`read_file(${targets[1]})`], deny: [`read_file(${targets[2]})`] };

const launchFor = (dir, workerPid = process.pid) => {
  writeFileSync(join(dir, 'launch.json'), JSON.stringify({ schemaVersion: 1, workerPid, spawnedAt: new Date().toISOString() }));
};

const jobSnapshot = (dir) => Object.fromEntries(readdirSync(dir).toSorted().map((name) => [name, readFileSync(join(dir, name))]));

const queuedWorker = (t) => {
  const base = makeTempDir(t);
  const stateRoot = join(base, 'state');
  const workspace = workspaceKey(base);
  assert.ok(openRoot(stateRoot, { create: true }).ok);
  const jobId = newJobId('task');
  const dir = join(ensureWorkspace(stateRoot, workspace), 'jobs', jobId);
  mkdirSync(dir);
  const identity = { schemaVersion: 1, jobId, kind: 'task' };
  const state = { ...identity, state: 'queued' };
  writeFileSync(join(dir, 'state.json'), JSON.stringify(state));
  writeFileSync(join(dir, 'request.json'), JSON.stringify({ ...identity, workspaceKey: workspace.key, workspaceRoot: base, cwd: base, profile: 'task-read-only', taskText: text }));
  return { base, dir, state, stateRoot, jobId };
};

const expectRefusal = async ({ base, dir, stateRoot, jobId }, code, diagnostic) => {
  const before = jobSnapshot(dir);
  const saved = process.env.FAKE_AGY_RECORD;
  process.env.FAKE_AGY_RECORD = base;
  try {
    const refused = await captureRun(() => runWorker({ stateRoot, jobId }), base);
    assert.equal(refused.code, code, refused.stderr);
    assert.equal(refused.stdout, '');
    if (diagnostic) {
      assert.match(refused.stderr, diagnostic);
      assert.match(refused.stderr, /^[^\r\n]+\n$/);
    } else assert.equal(refused.stderr, '');
    const after = jobSnapshot(dir);
    assert.deepEqual(Object.keys(after), Object.keys(before));
    for (const [name, bytes] of Object.entries(before)) assert.ok(after[name].equals(bytes), `${name} stayed unchanged`);
    assert.equal(existsSync(join(base, 'calls.ndjson')), false);
  } finally {
    if (saved === undefined) delete process.env.FAKE_AGY_RECORD;
    else process.env.FAKE_AGY_RECORD = saved;
  }
};

test('a second worker leaves an already claimed job alone', async (t) => {
  const job = queuedWorker(t);
  launchFor(job.dir);
  writeFileSync(join(job.dir, 'worker-claim.json'), JSON.stringify({ schemaVersion: 1, pid: process.pid, at: new Date().toISOString() }));
  await expectRefusal(job, 0);
});

test('a worker leaves a running job without a claim alone', async (t) => {
  const job = queuedWorker(t);
  launchFor(job.dir);
  writeFileSync(join(job.dir, 'state.json'), JSON.stringify({ ...job.state, state: 'running', worker: { pid: process.pid + 1 } }));
  await expectRefusal(job, 0);
});

test('a worker leaves a finished job without a claim alone', async (t) => {
  const job = queuedWorker(t);
  launchFor(job.dir);
  writeFileSync(join(job.dir, 'state.json'), JSON.stringify({ ...job.state, state: 'completed' }));
  writeFileSync(join(job.dir, 'result.json'), JSON.stringify({ outcome: { state: 'completed' } }));
  await expectRefusal(job, 0);
});

test('a worker leaves a terminal result with a queued state alone', async (t) => {
  const job = queuedWorker(t);
  launchFor(job.dir);
  writeFileSync(join(job.dir, 'result.json'), JSON.stringify({ outcome: { state: 'completed' } }));
  await expectRefusal(job, 0);
});

test('a worker refuses a launch that names a different pid', async (t) => {
  const job = queuedWorker(t);
  launchFor(job.dir, process.pid + 1);
  await expectRefusal(job, 1, /launch\.json.*another worker/);
});

test('a worker leaves a job reaped while waiting for its launch alone', async (t) => {
  const { base, dir, stateRoot, jobId } = queuedWorker(t);
  const statePath = join(dir, 'state.json');
  const before = readFileSync(statePath);
  const saved = process.env.FAKE_AGY_RECORD;
  process.env.FAKE_AGY_RECORD = base;
  try {
    const refused = await captureRun(async () => {
      const worker = runWorker({ stateRoot, jobId });
      const lateLaunch = delay(100).then(() => {
        writeFileSync(join(dir, 'reap.json'), JSON.stringify({
          schemaVersion: 1, state: 'failed', failureClass: 'launch_failed', at: new Date().toISOString(),
        }));
        launchFor(dir);
      });
      const [code] = await Promise.all([worker, lateLaunch]);
      return code;
    }, base);
    assert.deepEqual(refused, { code: 0, stdout: '', stderr: '' });
    assert.equal(existsSync(join(dir, 'worker-claim.json')), false, 'the worker did not claim the reaped job');
    assert.deepEqual(readFileSync(statePath), before);
    assert.equal(existsSync(join(base, 'calls.ndjson')), false);
  } finally {
    if (saved === undefined) delete process.env.FAKE_AGY_RECORD;
    else process.env.FAKE_AGY_RECORD = saved;
  }
});

test('a worker stops waiting at the shortened launch bound', async (t) => {
  const job = queuedWorker(t);
  const launchBoundMs = 100;
  const saved = process.env.AGYCC_SHORT_BOUNDS;
  process.env.AGYCC_SHORT_BOUNDS = JSON.stringify({ launchBoundMs });
  try {
    const started = performance.now();
    await expectRefusal(job, 1, /launch\.json.*launch bound/);
    const elapsed = performance.now() - started;
    assert.ok(elapsed >= launchBoundMs && elapsed < 5000, `waited ${elapsed} ms`);
  } finally {
    if (saved === undefined) delete process.env.AGYCC_SHORT_BOUNDS;
    else process.env.AGYCC_SHORT_BOUNDS = saved;
  }
});

for (const name of ['state.json', 'result.json', 'reap.json', 'request.json']) {
  test(`a worker refuses an unreadable ${name}`, async (t) => {
    const job = queuedWorker(t);
    launchFor(job.dir);
    writeFileSync(join(job.dir, name), '{');
    await expectRefusal(job, 1, new RegExp(`${name.replace('.', '\\.')}.*unreadable`));
  });
}

test('a worker refuses a missing request', async (t) => {
  const job = queuedWorker(t);
  launchFor(job.dir);
  rmSync(join(job.dir, 'request.json'));
  await expectRefusal(job, 1, /request\.json.*missing/);
});

const exercise = async (t, { kind = 'task', variant = 'review', settings = { permissions }, reported = 'proceed-in-sandbox', version = '1.5.32', swap, extra, cancel = false, missingTemplate = false, steps = [], envelopes, stopAtProbe, taskText = text, launchDelayMs = 0, projectFiles = false, subfolder = false } = {}) => {
  const base = makeTempDir(t);
  // WHY: the OS temporary folder is a writable mount and cannot exercise the sandboxed policy.
  const root = realpathSync(mkdtempSync(join(REPO_ROOT, 'tests', '.command-workspace-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(base, 'home');
  mkdirSync(join(home, '.gemini', 'antigravity-cli'), { recursive: true });
  if (projectFiles) {
    const projectFolder = join(home, '.gemini', 'config', 'projects');
    mkdirSync(projectFolder, { recursive: true });
    writeFileSync(join(projectFolder, 'fixture.json'), '{}');
  }
  // WHY: read-only commands need the saved sandbox choice of the user, so every case starts from it and names its own exception.
  writeFileSync(join(home, '.gemini', 'antigravity-cli', 'settings.json'), typeof settings === 'string' ? settings : JSON.stringify({ toolPermission: 'proceed-in-sandbox', ...settings }));
  execFileSync('git', ['init', '-q', root], { env: { ...process.env, HOME: home } });
  writeFileSync(join(root, 'file.txt'), 'sample');
  const cwd = subfolder ? join(root, 'subfolder') : root;
  if (subfolder) mkdirSync(cwd);
  const workspace = workspaceKey(root);
  const stateRoot = join(base, 'state');
  assert.ok(openRoot(stateRoot, { create: true }).ok);
  const jobId = newJobId(kind);
  const dir = join(ensureWorkspace(stateRoot, workspace), 'jobs', jobId);
  mkdirSync(join(dir, 'assets'), { recursive: true });
  const task = kind === 'task';
  const gate = kind === 'gate';
  const assets = gate ? ['stop-review-gate', 'tool-rules-denied', 'tool-rules-sandboxed'] : task ? ['task-continue', 'read-only-task', 'tool-rules-sandboxed', 'tool-rules-denied'] : [variant, 'boundary-instructions'];
  for (const name of assets) if (!missingTemplate || name !== 'review') writeFileSync(join(dir, 'assets', `${name}.md`), readPromptTemplate(name));
  const schema = gate ? 'stop-gate-output' : 'review-output';
  if (!task) writeFileSync(join(dir, 'assets', `${schema}.schema.json`), JSON.stringify(readSchema(schema)));
  if (gate) writeFileSync(join(dir, 'message.txt'), text);
  const request = {
    schemaVersion: 1, jobId, kind, sessionId: '11111111-1111-4111-8111-111111111111', createdAt: new Date().toISOString(),
    workspaceKey: workspace.key, workspaceRoot: root, cwd, profile: task ? 'task-read-only' : 'review-read-only',
    ...(kind === 'review' ? { variant } : {}),
    ...(gate ? {
      message: { size: Buffer.byteLength(text), digest: createHash('sha256').update(text).digest('hex') },
      window: { note: 'no_mark', baseCommit: '', head: '', paths: [], jobPaths: [] },
    } : {}),
    taskText, target: { kind: 'working-tree', scope: 'working-tree' }, flags: {},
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
    import { basename } from 'node:path';
    const dir = ${JSON.stringify(dir)};
    const envelopes = ${JSON.stringify(envelopes)};
    if (envelopes && process.argv.includes('/permissions')) {
      const at = existsSync(dir + '/probe-selective.json') ? 2 : Number(existsSync(dir + '/probe.json'));
      const state = JSON.parse(readFileSync(dir + '/state.json', 'utf8'));
      const settings = process.argv[process.argv.indexOf('--settings') + 1];
      const selective = basename(settings) === 'profile-probe-selective.json';
      if (existsSync(dir + '/prompt.ndjson') || (state.commandMode === 'sandboxed' && !selective)) process.exit(2);
      process.env.FAKE_AGY_PROBE_ENVELOPE = JSON.stringify(envelopes[at]);
      const stop = ${JSON.stringify(stopAtProbe)};
      if (stop && stop.at === at + 1) writeFileSync(dir + '/' + stop.name + '.json', '{}');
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
  const callsPath = join(base, 'calls.ndjson');
  let beforeLaunch;
  try {
    if (launchDelayMs === 0) launchFor(dir);
    const worker = runWorker({ stateRoot, jobId }, 'darwin');
    const lateLaunch = launchDelayMs === 0 ? null : delay(launchDelayMs).then(() => {
      beforeLaunch = {
        state: readJson(join(dir, 'state.json')).state,
        claim: existsSync(join(dir, 'worker-claim.json')),
        calledAgy: existsSync(callsPath),
      };
      launchFor(dir);
    });
    const [code] = await Promise.all([worker, lateLaunch]);
    assert.equal(code, 0);
  } finally {
    for (const name of Object.keys(process.env)) if (!(name in saved)) delete process.env[name];
    Object.assign(process.env, saved);
  }
  const read = (file) => readJson(join(dir, file));
  const state = read('state.json');
  const result = read('result.json');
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
  return { read, state, result, root, stateRoot, request, dir, calls, beforeLaunch };
};

test('a worker starts only after a late launch record appears', async (t) => {
  const { beforeLaunch, read, calls } = await exercise(t, {
    launchDelayMs: 100, extra: { AGYCC_SHORT_BOUNDS: JSON.stringify({ launchBoundMs: 2000 }) },
  });
  assert.deepEqual(beforeLaunch, { state: 'queued', claim: false, calledAgy: false });
  const claim = read('worker-claim.json');
  assert.equal(claim.schemaVersion, 1);
  assert.equal(claim.pid, process.pid);
  assert.ok(Date.parse(claim.at) >= Date.parse(read('launch.json').spawnedAt));
  assert.equal(calls.filter(({ kind }) => kind === 'stream').length, 1);
});

test('a request above the reader bound still starts agy', async (t) => {
  const taskText = `Task: ${'x'.repeat(256 * 1024)}`;
  const { calls } = await exercise(t, { taskText });
  const streams = calls.filter(({ kind }) => kind === 'stream');
  assert.equal(streams.length, 1);
  assert.ok(JSON.parse(streams[0].stdin).message.content.endsWith(taskText));
});

test('a launched seed completes one agy run', async (t) => {
  const base = makeTempDir(t);
  const workspace = workspaceKey(base);
  const stateRoot = join(base, 'state');
  const record = join(base, 'calls');
  const sessionId = '11111111-1111-4111-8111-111111111111';
  const request = {
    kind: 'seed', profile: 'transfer-seed', sessionId, workspaceKey: workspace.key, workspaceRoot: base,
    sourceSessionId: sessionId, sourcePath: join(base, 'transcript.jsonl'), sourceBytes: 0, handoffEnd: null,
    ledgerKey: ledgerKey(sessionId, base), ledgerNumber: 0, createdAt: new Date().toISOString(),
    handoffBytes: Buffer.byteLength(text), payloadDigest: createHash('sha256').update(text).digest('hex'),
  };
  assert.ok(openRoot(stateRoot, { create: true }).ok);
  const saved = { ...process.env };
  const started = (() => {
    Object.assign(process.env, fakeAgyEnv({ fixture: '1.5.25/seed-sp11s', record, extra: { HOME: base, USERPROFILE: base } }));
    try {
      return launch({ stateRoot, workspace, request, assets: [], files: [{ name: 'handoff.txt', content: text }], companionPath: COMPANION });
    } finally {
      for (const name of Object.keys(process.env)) if (!(name in saved)) delete process.env[name];
      Object.assign(process.env, saved);
    }
  })();
  assert.ok(await settleJobs(stateRoot, 10_000));
  const result = readJson(join(started.jobDir, 'result.json'));
  assert.equal(result.outcome.state, 'completed', JSON.stringify(result.outcome));
  assert.equal(readJson(join(started.jobDir, 'worker-claim.json')).pid, started.workerPid);
  const calls = parseNdjson(readFileSync(join(record, 'calls.ndjson'), 'utf8'));
  assert.equal(calls.filter(({ kind }) => kind === 'stream').length, 1);
});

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

test('a review without a saved sandbox choice runs without commands and says why', async (t) => {
  const { state, result, read } = await exercise(t, { kind: 'review', settings: { permissions, toolPermission: 'request-review' }, reported: 'request-review' });
  assert.deepEqual([state.commandMode, state.commandModeReason, result.outcome.state], ['denied', 'saved_mode', 'completed']);
  assert.ok(result.notices.some(({ id }) => id === 'commands_off_saved_mode'));
  assert.ok(read('profile.json').permissions.deny.includes('command(*)'));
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

const stored = (allow, scope = 'shared') => ({ scope, allow });
const grant = 'command(uv)';
const projectScope = { scope: 'project' };
const permissionsEnvelope = (scopes, { commandMode = 'sandboxed', extraDeny = [], missing = [], ask } = {}) => {
  const baseline = overlay('review-read-only', permissions, { commandMode }).permissions;
  const global = { scope: 'global', ...baseline, deny: [...baseline.deny, ...extraDeny].filter((rule) => !missing.includes(rule)) };
  if (ask) global.ask = ask;
  return { status: 'SUCCESS', num_turns: 0, command: { data: { permissions: [...scopes, global] } } };
};

const assertNoBlockedNotice = (result) => assert.ok(!result?.notices?.some(({ id }) => id === 'stored_commands_blocked'));
const probeFiles = (calls) => calls.filter(({ kind }) => kind === 'permissions').map(({ argv }) => argv[argv.indexOf('--log-file') + 1]);

for (const [kind, variant, subfolder] of [['review', 'review'], ['review', 'adversarial-review'], ['gate'], ['task', undefined, true]]) {
  test((variant ?? kind) + ' starts with the exact selective command denies confirmed in its working folder', async (t) => {
    const random = seeded(3926);
    const suffix = () => ' private fixture (' + randomString(random, 'abc "()\\', 20) + ') \\end';
    const rules = [
      'command(git "' + suffix() + '")',
      'command( regex:^git "' + suffix() + '")',
      'command(echo "' + suffix() + '")',
      'command(regex:^echo "' + suffix() + '")',
      ' command(/private/bin/uv) ',
    ];
    const scopes = [stored(rules.slice(0, 2)), stored([...rules.slice(2), rules[0]], 'project')];
    const envelopes = [permissionsEnvelope(scopes), permissionsEnvelope(scopes, { extraDeny: rules })];
    const { calls, dir, read, state, result, request, stateRoot } = await exercise(t, {
      kind, variant, envelopes, subfolder, projectFiles: true,
      extra: { FAKE_AGY_MODE: 'F-log-writer', FAKE_AGY_BUSINESS_ACCOUNT: '1' },
    });
    assert.equal(state.commandMode, 'sandboxed');
    assert.deepEqual(calls.map(({ kind }) => kind), ['version', 'permissions', 'permissions', 'stream']);
    assert.deepEqual(probeFiles(calls), [join(dir, 'probe.log'), join(dir, 'probe-denied.log')]);
    assert.deepEqual(calls.slice(1).map(({ cwd }) => cwd), Array(3).fill(request.cwd));
    const first = read('profile-probe.json');
    const { disableSlashCommands, ...confirmed } = read('profile-probe-selective.json');
    const profile = read('profile.json');
    assert.deepEqual(confirmed.permissions.deny, [...first.permissions.deny, ...rules]);
    assert.equal(disableSlashCommands, false);
    assert.ok(!Object.hasOwn(profile, 'disableSlashCommands'));
    assert.deepEqual(profile, confirmed);
    assert.equal(read('probe-selective.json').facts.confirmation.ok, true);
    assert.ok(calls.at(-1).argv.includes('--sandbox'));
    assert.ok(calls.at(-1).argv.includes('--disable-slash-commands'));
    assert.ok(!confirmed.permissions.deny.includes('command(*)'));
    assert.deepEqual(result.notices.find(({ id }) => id === 'stored_commands_blocked')?.params, { count: 5, labels: ['git', 'pattern', 'echo', 'pattern', 'uv'] });
    assert.ok(result.rendered.includes('agy has 5 stored permissions that let commands run outside its sandbox: git, pattern, echo, uv. This read-only job blocked these commands, inside the sandbox too.'));
    assert.equal(existsSync(join(dir, 'probe-selective.log')), false);
    assert.equal(existsSync(join(dir, 'probe-denied.log')), false);
    assert.doesNotMatch(readFileSync(join(dir, 'probe-selective-log.txt'), 'utf8'), /fixture\.person/);
    const show = await captureRun(() => resultHandler.run({ 'state-root': stateRoot, session: request.sessionId, args: request.jobId, json: true }, {}), request.cwd);
    assert.equal(show.code, 0, show.stderr);
    for (const file of ['state.json', 'inherited.json', 'result.json']) {
      assert.doesNotMatch(readFileSync(join(dir, file), 'utf8'), /private fixture|\/private\/bin\/uv/);
    }
    assert.doesNotMatch(show.stdout, /private fixture|\/private\/bin\/uv/);
  });
}

for (const name of ['uv', 'echo']) {
  test('the fake shared ' + name + ' grant blocks only that command in the sandbox', async (t) => {
    const rule = 'command(' + name + ')';
    const unaffected = name === 'uv' ? 'echo' : 'uv';
    const scopes = [stored([rule])];
    const envelopes = [permissionsEnvelope(scopes), permissionsEnvelope(scopes, { extraDeny: [rule] })];
    const { read, calls, result, dir } = await exercise(t, { envelopes });
    assert.equal(result.outcome.state, 'completed');
    assert.deepEqual(calls.filter(({ kind }) => kind === 'permissions').map(({ cwd }) => cwd), Array(2).fill(join(dir, 'probe')));
    assert.deepEqual(read('profile.json').permissions.deny.filter((rule) => rule.startsWith('command(')), [rule]);
    assert.ok(!read('profile.json').permissions.deny.includes('command(' + unaffected + ')'));
    assert.ok(calls.at(-1).argv.includes('--sandbox'));
  });
}

for (const [rule, notice] of [
  ['command(*)', 'commands_off_stored_wildcard'],
  ['command( * )', 'commands_off_stored_wildcard'],
  ['COMMAND(uv)', 'commands_off_stored_unclear'],
]) {
  test('a first report with ' + rule + ' uses the commands-off overlay and finishes the review', async (t) => {
    const envelopes = [
      permissionsEnvelope([stored([rule])]),
      permissionsEnvelope([], { commandMode: 'denied' }),
    ];
    const { read, result, calls, dir } = await exercise(t, { kind: 'review', reported: 'request-review', envelopes });
    assert.equal(result.outcome.state, 'completed');
    assert.deepEqual(probeFiles(calls), [join(dir, 'probe.log'), join(dir, 'probe-denied.log')]);
    assert.deepEqual(read('profile.json').permissions, read('profile-probe-denied.json').permissions);
    assert.ok(result.notices.some(({ id }) => id === notice));
    assertNoBlockedNotice(result);
  });
}

const original = stored([grant]);
const firstWithProject = permissionsEnvelope([projectScope, original]);
const deniedReport = permissionsEnvelope([], { commandMode: 'denied' });

for (const [notice, scopes, extraDeny] of [
  ['commands_off_stored_deny_missing', [projectScope, original], []],
  ['commands_off_stored_new', [projectScope, stored([grant, 'command(echo)'])], [grant]],
  ['commands_off_stored_unclear', [projectScope, stored([grant, 'command (uv)'])], [grant]],
  ['commands_off_rule', [projectScope, { ...original, deny: ['read_url(private.example)'] }], [grant]],
  ['commands_off_project_permissions', [original], [grant]],
  ['commands_off_stored_unclear', [stored([grant, 'COMMAND(uv)'])], []],
]) {
  test('a selective report falls back and completes with ' + notice + ' from ' + scopes.length + ' scopes', async (t) => {
    const envelopes = [firstWithProject, permissionsEnvelope(scopes, { extraDeny }), deniedReport];
    const { read, state, result, calls, dir, root } = await exercise(t, { kind: 'review', projectFiles: true, reported: 'request-review', envelopes });
    assert.equal(result.outcome.state, 'completed');
    assert.equal(state.commandMode, 'denied');
    assert.deepEqual(probeFiles(calls), ['probe.log', 'probe-denied.log', 'probe-denied.log'].map((file) => join(dir, file)));
    assert.deepEqual(calls.filter(({ kind }) => kind === 'permissions').map(({ cwd }) => cwd), [root, root, join(dir, 'probe')]);
    assert.deepEqual(read('profile.json').permissions.deny.filter((rule) => rule.startsWith('command(')), ['command(*)']);
    assert.ok(!calls.at(-1).argv.includes('--sandbox'));
    assert.equal(read('probe-denied.json').facts.confirmation.ok, true);
    assert.ok(result.notices.some(({ id }) => id === notice));
    assertNoBlockedNotice(result);
  });
}

for (const [label, options, problem] of [
  ['an ordinary deny missing', { extraDeny: [grant], missing: ['write_file(*)'] }, 'probe.global_deny'],
  ['both ordinary and selective denies missing', { missing: ['write_file(*)'] }, 'probe.global_deny'],
  ['a global URL ask', { extraDeny: [grant], ask: ['read_url(private.example)'] }, 'probe.global_ask'],
]) {
  test('a selective report with ' + label + ' stops the job before the prompt', async (t) => {
    const envelopes = [firstWithProject, permissionsEnvelope([projectScope, original], options)];
    const { read, calls, result, dir } = await exercise(t, { kind: 'review', projectFiles: true, envelopes });
    assert.deepEqual(calls.map(({ kind }) => kind), ['version', 'permissions', 'permissions']);
    assert.deepEqual(probeFiles(calls), [join(dir, 'probe.log'), join(dir, 'probe-denied.log')]);
    assert.equal(result.outcome.failureClass, 'profile_unconfirmed');
    assert.deepEqual(read('probe-selective.json').facts.confirmation.problems.map(({ fact }) => fact), [problem]);
    assert.equal(read('prompt.ndjson'), undefined);
    assertNoBlockedNotice(result);
  });
}

test('a read-only rescue falls back after the selective probe and confirms only its init', async (t) => {
  const envelopes = [firstWithProject, permissionsEnvelope([projectScope, original])];
  const { read, calls, result, dir, request } = await exercise(t, { reported: 'request-review', envelopes, subfolder: true, projectFiles: true });
  assert.deepEqual(calls.map(({ kind }) => kind), ['version', 'permissions', 'permissions', 'stream']);
  assert.deepEqual(probeFiles(calls), [join(dir, 'probe.log'), join(dir, 'probe-denied.log')]);
  assert.deepEqual(calls.slice(1).map(({ cwd }) => cwd), Array(3).fill(request.cwd));
  assert.equal(read('probe-denied.json'), undefined);
  assert.equal(read('profile.json').permissions.deny.includes('command(*)'), true);
  assert.equal(result.facts.confirmation.ok, true);
  assert.equal(result.outcome.state, 'completed');
  assertNoBlockedNotice(result);
});

test('cancellation in the selective probe stops before the fallback and leaves no selective notice', async (t) => {
  const envelopes = [firstWithProject, permissionsEnvelope([projectScope, original])];
  const { read, calls, result } = await exercise(t, { kind: 'review', projectFiles: true, envelopes, stopAtProbe: { name: 'cancel', at: 2 } });
  assert.deepEqual(calls.map(({ kind }) => kind), ['version', 'permissions', 'permissions']);
  assert.equal(result.outcome.state, 'cancelled');
  assert.equal(read('prompt.ndjson'), undefined);
  assertNoBlockedNotice(result);
});

test('a confirmed selective overlay gives no notice when preparation stops the run before spawn', async (t) => {
  const envelopes = [firstWithProject, permissionsEnvelope([projectScope, original], { extraDeny: [grant] })];
  const { read, calls, result } = await exercise(t, { kind: 'review', projectFiles: true, envelopes, missingTemplate: true });
  assert.deepEqual(calls.map(({ kind }) => kind), ['version', 'permissions', 'permissions']);
  assert.equal(read('probe-selective.json').facts.confirmation.ok, true);
  assert.equal(result.outcome.failureClass, 'preparation_failed');
  assert.equal(read('prompt.ndjson'), undefined);
  assertNoBlockedNotice(result);
});
