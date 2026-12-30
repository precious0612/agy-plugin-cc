// SPDX-License-Identifier: Apache-2.0
/** @file Checks the gated Stop on the cases of the gate-hook review: the Stop-time R21 check, the missed probe bound, the mark time, the holder identity, the breaker time and the checked job reads. */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { test } from 'node:test';
import { confirmProfile } from '../plugins/agy/scripts/lib/backend-print-probe.mjs';
import { onSessionStart, runGatedStop } from '../plugins/agy/scripts/lib/gate-hook.mjs';
import { msToIso } from '../plugins/agy/scripts/lib/gate-policy.mjs';
import { markOf, takeMark } from '../plugins/agy/scripts/lib/gate-window.mjs';
import { createMark, readNewestMark, readNewestState, writeConfig, writeGate } from '../plugins/agy/scripts/lib/state-gate.mjs';
import { SCHEMA_VERSION, ensureWorkspace, openRoot } from '../plugins/agy/scripts/lib/state.mjs';
import { workspaceKey } from '../plugins/agy/scripts/lib/workspace.mjs';
import { FAKE_AGY, makeTempDir } from './helpers.mjs';

const POSIX = process.platform !== 'win32';
const SESSION = '11111111-1111-4111-8111-111111111111';
const ENABLED_AT = '2026-12-01T00:00:00.000Z';
const START_MS = Date.parse('2026-12-10T10:00:00.000Z');
const MINUTE = 60_000;
const HOLDER = Object.freeze({ pid: process.pid, startedAt: 'Thu Dec 10 10:00:00 2026', command: 'node' });
const ALLOW = Object.freeze({ decision: 'ALLOW', reason: 'fine', paths: [] });
const CONFIRMED_PROBE = JSON.stringify({ schemaVersion: SCHEMA_VERSION, facts: { missedBound: false, confirmation: { ok: true } } });

const sha256 = (text) => createHash('sha256').update(text).digest('hex');

/**
 * Creates a git repository with one commit, a state root with the gate on, and the setup mark of the session.
 */
const makeGate = async (t, { dataParts = ['data', 'agy-inline'] } = {}) => {
  const base = makeTempDir(t);
  const repo = join(base, 'repo');
  mkdirSync(join(repo, 'src'), { recursive: true });
  mkdirSync(join(base, 'tmp'));
  const git = (...args) => spawnSync('git', ['-c', 'user.email=gate@example.invalid', '-c', 'user.name=gate', ...args], { cwd: repo, env: { ...process.env, HOME: base }, encoding: 'utf8' });
  git('init', '-q');
  writeFileSync(join(repo, 'src', 'calc.js'), 'export const one = 1;\n');
  git('add', '-A');
  git('commit', '-qm', 'base');
  const data = join(base, ...dataParts);
  const stateRoot = join(data, 'state');
  assert.ok(openRoot(stateRoot, { create: true }).ok);
  const workspace = workspaceKey(repo);
  ensureWorkspace(stateRoot, workspace);
  writeGate(stateRoot, workspace.key, { schemaVersion: SCHEMA_VERSION, enabledAt: ENABLED_AT, disclosureVersion: 'v1' });
  createMark(stateRoot, workspace.key, SESSION, markOf((await takeMark(repo, 30_000)).snapshot, ENABLED_AT, 'setup'));
  return {
    base,
    repo,
    data,
    stateRoot,
    workspace,
    jobsDir: join(stateRoot, 'workspaces', workspace.key, 'jobs'),
    edit: (name, text) => writeFileSync(join(repo, name), text),
  };
};

const completed = (verdict) => ({ outcome: { state: 'completed', failureClass: null, schemaErrors: [] }, verdict });
const failed = (failureClass, files = {}) => ({ outcome: { state: 'failed', failureClass, schemaErrors: [] }, files });

/**
 * Builds a launcher that creates the job folder in the state root and records the end of the job at once, or leaves it running.
 */
const fakeLauncher = (gate, finish) => {
  const launches = [];
  const launch = (request) => {
    const id = `gate-fix${launches.length + 1}-000000`;
    const dir = join(gate.jobsDir, id);
    mkdirSync(join(dir, 'assets'), { recursive: true });
    writeFileSync(join(dir, 'request.json'), JSON.stringify({ ...request.request, jobId: id }));
    request.files.forEach((file) => writeFileSync(join(dir, file.name), file.content));
    writeFileSync(join(dir, 'launch.json'), JSON.stringify({ schemaVersion: 1, workerPid: process.pid, spawnedAt: new Date().toISOString() }));
    launches.push({ ...request, jobId: id, jobDir: dir });
    const ended = finish(request, launches.length);
    if (ended) {
      Object.entries(ended.files ?? {}).forEach(([name, content]) => writeFileSync(join(dir, name), content));
      writeFileSync(join(dir, 'result.json'), JSON.stringify({ schemaVersion: 1, jobId: id, kind: 'gate', outcome: ended.outcome, verdict: ended.verdict ?? null, facts: null }));
      writeFileSync(join(dir, 'state.json'), JSON.stringify({ schemaVersion: 1, jobId: id, kind: 'gate', state: ended.outcome.state, failureClass: ended.outcome.failureClass }));
    } else {
      writeFileSync(join(dir, 'state.json'), JSON.stringify({ schemaVersion: 1, jobId: id, kind: 'gate', state: 'running', phase: 'review', worker: { pid: process.pid } }));
    }
    return { jobId: id, jobDir: dir };
  };
  return { launch, launches };
};

/**
 * Builds the injected effects of a gated Stop on a shared clock: the wall clock of the hook and the clock of the Stop entry.
 */
const stopDeps = (gate, clock, overrides = {}) => ({
  env: { HOME: gate.base, TMPDIR: join(gate.base, 'tmp') },
  cwd: gate.repo,
  now: () => clock.wall,
  sleep: async (ms) => {
    clock.wall += ms;
    clock.entry += ms;
  },
  identity: async () => HOLDER,
  lease: async () => ({ status: 'taken', release: () => {} }),
  acceptedDisclosureVersions: () => ['v1'],
  redact: (text) => text,
  grants: () => [],
  launchGate: () => ({ ok: true, placement: { kind: 'hook' } }),
  activeJobs: () => [],
  firstRunNotice: () => null,
  predecessorOf: () => null,
  jobRecords: () => [],
  fixFor: () => null,
  bounds: { deadlineMs: 720_000, pollMs: 10, windowMs: 30_000 },
  ...overrides,
});

/** Drops injected effects, so the gated Stop uses its default providers for them. */
const withDefaults = (deps, ...names) => Object.fromEntries(Object.entries(deps).filter(([name]) => !names.includes(name)));

const newClock = () => ({ wall: START_MS, entry: 1000 });

const stop = (gate, deps, clock) =>
  runGatedStop({ session_id: SESSION, cwd: gate.repo, stop_hook_active: false, last_assistant_message: 'Done.' }, gate.data, () => clock.entry, deps);

const json = (output) => (output.stdout === '' ? null : JSON.parse(output.stdout));

const stateOf = (gate) => readNewestState(gate.stateRoot, gate.workspace.key, SESSION).read.value;

/**
 * Runs the real permissions probe against the fake agy in one mode and returns the probe.json that the probe writer created.
 */
const probeRecord = async (t, mode, boundMs = null) => {
  const base = makeTempDir(t);
  const dir = join(base, 'job');
  mkdirSync(dir);
  const saved = { ...process.env };
  Object.assign(process.env, { AGYCC_AGY_PATH: FAKE_AGY, FAKE_AGY_MODE: mode, FAKE_AGY_RECORD: join(base, 'record'), HOME: base });
  try {
    // WHY: both spellings of the startup bound shorten the probe, whichever field the probe reads; without a bound the probe keeps its 35 s.
    const supervision = boundMs ? { startupBoundMs: boundMs, startup: { boundMs } } : undefined;
    await confirmProfile({ jobId: 'gate-probe-00000000', permissionProfile: 'review-read-only', settingsPath: join(dir, 'profile.json'), userLists: { deny: [] }, supervision }).catch((error) => error);
  } finally {
    for (const name of Object.keys(process.env)) if (!(name in saved)) delete process.env[name];
    Object.assign(process.env, saved);
  }
  return readFileSync(join(dir, 'probe.json'), 'utf8');
};

/**
 * Writes the folder of a finished write task that wrote one path.
 */
const writeTaskJob = (gate, id, { createdMs, endedMs, path, digest }) => {
  const dir = join(gate.jobsDir, id);
  mkdirSync(dir, { recursive: true });
  const endedAt = msToIso(endedMs);
  writeFileSync(join(dir, 'request.json'), JSON.stringify({ schemaVersion: 1, jobId: id, kind: 'task', sessionId: SESSION, workspaceKey: gate.workspace.key, createdAt: msToIso(createdMs) }));
  writeFileSync(join(dir, 'state.json'), JSON.stringify({ schemaVersion: 1, jobId: id, kind: 'task', state: 'completed', failureClass: null, completedAt: endedAt }));
  writeFileSync(
    join(dir, 'result.json'),
    JSON.stringify({ schemaVersion: 1, jobId: id, kind: 'task', outcome: { state: 'completed', failureClass: null, schemaErrors: [] }, task: { digests: [{ path, digest }], otherChanges: [] }, completedAt: endedAt }),
  );
  return dir;
};

test('M4-gate#3: a home-relative allowWrite entry or Edit allow rule over the data folder stands the gated Stop down', async (t) => {
  const cases = [
    [{ sandbox: { filesystem: { allowWrite: ['~/claude/plugins'] } } }, 'agy review gate: off while an allowWrite entry (user settings) allows writes to the data folder.'],
    [{ permissions: { allow: ['Edit(~/claude/**)'] } }, 'agy review gate: off while an Edit allow rule (user settings) allows writes to the data folder.'],
    [{ sandbox: { filesystem: { allowWrite: ['~/elsewhere'] } } }, null],
  ];
  for (const [settings, notice] of cases) {
    const gate = await makeGate(t, { dataParts: ['claude', 'plugins', 'data', 'agy-inline'] });
    writeFileSync(join(gate.base, 'claude', 'settings.json'), JSON.stringify(settings));
    gate.edit('src/calc.js', 'export const one = 2;\n');
    const clock = newClock();
    const launcher = fakeLauncher(gate, () => completed(ALLOW));
    const output = json(await stop(gate, withDefaults(stopDeps(gate, clock, { launch: launcher.launch }), 'grants'), clock));
    if (notice) {
      assert.deepEqual(output, { systemMessage: notice }, JSON.stringify(settings));
      assert.equal(launcher.launches.length, 0, 'the Stop stands down before the window');
    } else {
      assert.equal(launcher.launches.length, 1, 'a grant outside the data folder leaves the gate on');
    }
  }
});

test('M5-transfer-setup-env#4: a "/path" Edit allow rule anchors at its settings source, so only the rule of the user file covers the data folder', async (t) => {
  const userRule = 'agy review gate: off while an Edit allow rule (user settings) allows writes to the data folder.';
  const cases = [
    [['claude', 'settings.json'], () => 'Edit(/plugins/**)', userRule],
    [['claude', 'settings.json'], (gate) => `Edit(/${join(gate.base, 'claude')}/**)`, userRule],
    [['repo', '.claude', 'settings.json'], () => 'Edit(/plugins/**)', null],
  ];
  for (const [fileParts, ruleOf, notice] of cases) {
    const gate = await makeGate(t, { dataParts: ['claude', 'plugins', 'data', 'agy-inline'] });
    const file = join(gate.base, ...fileParts);
    mkdirSync(join(file, '..'), { recursive: true });
    writeFileSync(file, JSON.stringify({ permissions: { allow: [ruleOf(gate)] } }));
    gate.edit('src/calc.js', 'export const one = 2;\n');
    const clock = newClock();
    const launcher = fakeLauncher(gate, () => completed(ALLOW));
    const output = json(await stop(gate, withDefaults(stopDeps(gate, clock, { launch: launcher.launch }), 'grants'), clock));
    const label = `${fileParts.join('/')}: ${ruleOf(gate)}`;
    if (notice) {
      assert.deepEqual(output, { systemMessage: notice }, label);
      assert.equal(launcher.launches.length, 0, `${label}: the Stop stands down before the window`);
    } else {
      assert.equal(launcher.launches.length, 1, `${label}: a project rule anchors at the workspace, which holds no data folder`);
    }
  }
});

test('M4-gate#3: without TMPDIR the Stop-time R21 check takes the system temporary folder, as setup does', async (t) => {
  const gate = await makeGate(t);
  assert.ok(gate.data.startsWith(`${realpathSync(tmpdir())}/`) || gate.data.startsWith(`${realpathSync(tmpdir())}\\`), 'the data folder of the fixture lies in the temporary folder');
  gate.edit('src/calc.js', 'export const one = 2;\n');
  const clock = newClock();
  const launcher = fakeLauncher(gate, () => completed(ALLOW));
  const deps = withDefaults(stopDeps(gate, clock, { env: { HOME: gate.base }, launch: launcher.launch }), 'grants');
  assert.deepEqual(json(await stop(gate, deps, clock)), { systemMessage: 'agy review gate: off while TMPDIR allows writes to the data folder.' });
  assert.equal(launcher.launches.length, 0);
});

test('M4-gate#2: a permissions probe that missed its startup bound opens the breaker and takes the failure policy', async (t) => {
  const missed = await probeRecord(t, 'R-probe-hang', 600);
  assert.equal(JSON.parse(missed).facts.missedBound, true, 'the probe writer records the missed bound');
  const replacement = { 'probe.json': CONFIRMED_PROBE, 'probe-denied.json': missed };
  for (const [probes, policy] of [[{ 'probe.json': missed }, null], [replacement, 'block'], [replacement, 'allow']]) {
    const gate = await makeGate(t);
    if (policy) writeConfig(gate.stateRoot, gate.workspace.key, { schemaVersion: SCHEMA_VERSION, failurePolicy: policy });
    gate.edit('src/calc.js', 'export const one = 2;\n');
    const clock = newClock();
    const launcher = fakeLauncher(gate, () => failed('profile_unconfirmed', probes));
    const output = json(await stop(gate, stopDeps(gate, clock, { launch: launcher.launch }), clock));
    const decision = JSON.parse(readFileSync(join(launcher.launches[0].jobDir, 'gate-decision.json'), 'utf8'));
    assert.equal(decision.decision, policy ?? 'block');
    if (policy === 'allow') assert.deepEqual(Object.keys(output), ['systemMessage']);
    else {
      assert.equal(output.decision, 'block');
      assert.match(output.reason, /did not finish: profile_unconfirmed\./);
    }
    assert.match(output.systemMessage, /agy was unavailable \(profile_unconfirmed\)/);
    assert.deepEqual([stateOf(gate).breaker.state, stateOf(gate).breaker.failureClass], ['open', 'profile_unconfirmed']);
  }
});

test('M4-gate#2: a probe whose facts contradict the profile stays an integrity failure that allows with a notice', async (t) => {
  const mismatch = await probeRecord(t, 'R-probe-mismatch');
  assert.equal(JSON.parse(mismatch).facts.missedBound, false);
  for (const probes of [{ 'probe.json': mismatch }, { 'probe.json': CONFIRMED_PROBE, 'probe-denied.json': mismatch }]) {
    const gate = await makeGate(t);
    gate.edit('src/calc.js', 'export const one = 2;\n');
    const clock = newClock();
    const launcher = fakeLauncher(gate, () => failed('profile_unconfirmed', probes));
    const output = json(await stop(gate, stopDeps(gate, clock, { launch: launcher.launch }), clock));
    const decision = JSON.parse(readFileSync(join(launcher.launches[0].jobDir, 'gate-decision.json'), 'utf8'));
    assert.deepEqual([decision.source, decision.decision], ['integrity', 'allow']);
    assert.equal(output.decision, undefined);
    assert.match(output.systemMessage, /not reviewed \(profile_unconfirmed\), job gate-fix1-000000/);
    assert.equal(readNewestState(gate.stateRoot, gate.workspace.key, SESSION).number, 0, 'the breaker stays closed');
  }
});

test('the gate takes startup evidence from the last recorded permissions probe', async (t) => {
  const missed = JSON.stringify({ facts: { missedBound: true } });
  const passed = CONFIRMED_PROBE;
  for (const [probes, source, open] of [
    [{ 'probe.json': passed, 'probe-selective.json': missed }, 'policy', true],
    [{ 'probe.json': missed, 'probe-selective.json': passed }, 'integrity', false],
    [{ 'probe.json': passed, 'probe-selective.json': missed, 'probe-denied.json': passed }, 'integrity', false],
  ]) {
    const gate = await makeGate(t);
    gate.edit('src/calc.js', 'export const one = 2;\n');
    const clock = newClock();
    const launcher = fakeLauncher(gate, () => failed('profile_unconfirmed', probes));
    await stop(gate, stopDeps(gate, clock, { launch: launcher.launch }), clock);
    const decision = JSON.parse(readFileSync(join(launcher.launches[0].jobDir, 'gate-decision.json'), 'utf8'));
    assert.equal(decision.source, source);
    assert.equal(stateOf(gate)?.breaker.state === 'open', open);
  }
});

test('M4-gate#4: the next mark carries the time of the window snapshot, so a task job that ends during the gate run keeps its attribution', async (t) => {
  const gate = await makeGate(t);
  gate.edit('src/calc.js', 'export const one = 2;\n');
  const clock = newClock();
  const jobText = 'export const job = 1;\n';
  const launcher = fakeLauncher(gate, (request, count) => {
    if (count === 1) {
      // WHY: the task job writes its file and ends 60 s after the snapshot, while the gate run takes 3 min.
      gate.edit('src/job.js', jobText);
      writeTaskJob(gate, 'task-mxaaaaaa-aaaaaa', { createdMs: START_MS - MINUTE, endedMs: START_MS + MINUTE, path: 'src/job.js', digest: sha256(jobText) });
      clock.wall += 3 * MINUTE;
    }
    return completed(ALLOW);
  });
  const deps = withDefaults(stopDeps(gate, clock, { launch: launcher.launch }), 'jobRecords');
  assert.match(json(await stop(gate, deps, clock)).systemMessage, /ALLOW for 1 changed paths/);
  assert.equal(readNewestMark(gate.stateRoot, gate.workspace.key, SESSION).mark.at, msToIso(START_MS));
  clock.wall += MINUTE;
  assert.deepEqual(await stop(gate, deps, clock), { stdout: '', stderr: '' }, 'the job path leaves the window, so the window is empty');
  assert.equal(launcher.launches.length, 1);
});

test('M4-gate#4: the SessionStart mark reads its time before its snapshot', async (t) => {
  const gate = await makeGate(t);
  const other = '33333333-3333-4333-8333-333333333333';
  const context = { pluginRoot: '/p', dataDir: gate.data, stateRoot: gate.stateRoot, env: {} };
  const now = () => {
    // WHY: a file that the clock read creates shows in the mark only when the clock runs before the snapshot.
    gate.edit('clock-read.txt', 'read\n');
    return START_MS;
  };
  await onSessionStart({ session_id: other, cwd: gate.repo, source: 'startup' }, context, { now });
  const taken = readNewestMark(gate.stateRoot, gate.workspace.key, other).mark;
  assert.equal(taken.at, msToIso(START_MS));
  assert.ok(
    taken.paths.some((entry) => entry.path === 'clock-read.txt'),
    'the clock read came before the snapshot',
  );
});

test('M4-gate#5: a Stop that cannot read its own identity takes no gate lease, and the next Stop of the session reviews', async (t) => {
  const gate = await makeGate(t);
  gate.edit('src/calc.js', 'export const one = 2;\n');
  const clock = newClock();
  const launcher = fakeLauncher(gate, () => completed(ALLOW));
  const unread = withDefaults(stopDeps(gate, clock, { launch: launcher.launch, identity: async () => null }), 'lease');
  assert.deepEqual(json(await stop(gate, unread, clock)), { systemMessage: 'agy review gate: internal error (identity). Claude stops without a review.' });
  assert.equal(existsSync(join(gate.stateRoot, 'workspaces', gate.workspace.key, 'leases', `gate-${SESSION}.json`)), false);
  assert.equal(launcher.launches.length, 0);
  const read = withDefaults(stopDeps(gate, clock, { launch: launcher.launch }), 'lease');
  assert.match(json(await stop(gate, read, clock)).systemMessage, /^agy review gate: ALLOW for 1 changed paths/);
  assert.equal(existsSync(join(gate.stateRoot, 'workspaces', gate.workspace.key, 'leases', `gate-${SESSION}.json`)), false, 'the holder released its lease');
});

test('M4-gate#1: a slow failure opens the breaker when the run ends, so the next Stop within the cool-down starts no run', async (t) => {
  const gate = await makeGate(t);
  gate.edit('src/calc.js', 'export const one = 2;\n');
  const clock = newClock();
  const launcher = fakeLauncher(gate, () => {
    clock.wall += 9 * MINUTE;
    return failed('timeout');
  });
  const deps = stopDeps(gate, clock, { launch: launcher.launch });
  const first = json(await stop(gate, deps, clock));
  assert.equal(first.decision, 'block');
  assert.match(first.systemMessage, /The gate tries again after 2026-12-10 10:14 UTC\./);
  assert.equal(stateOf(gate).breaker.openedAt, msToIso(START_MS + 9 * MINUTE));
  assert.equal(stateOf(gate).lastDecision.at, msToIso(START_MS + 9 * MINUTE));
  clock.wall += MINUTE / 2;
  gate.edit('src/calc.js', 'export const one = 3;\n');
  assert.match(json(await stop(gate, deps, clock)).systemMessage, /agy was unavailable \(timeout\)\. The gate tries again after 2026-12-10 10:14 UTC\./);
  assert.equal(launcher.launches.length, 1, 'the open breaker starts no second run');
});

test('M4-gate#1: at the gate deadline the breaker opens at the deadline, not at the start of the Stop', async (t) => {
  const gate = await makeGate(t);
  gate.edit('src/calc.js', 'export const one = 2;\n');
  const clock = { wall: START_MS, entry: 0 };
  const launcher = fakeLauncher(gate, () => null);
  const output = json(await stop(gate, stopDeps(gate, clock, { launch: launcher.launch, bounds: { deadlineMs: 720_000, pollMs: MINUTE, windowMs: 30_000 } }), clock));
  assert.match(output.reason, /did not finish: gate_deadline\./);
  assert.equal(stateOf(gate).breaker.openedAt, msToIso(START_MS + 12 * MINUTE));
  assert.match(output.systemMessage, /The gate tries again after 2026-12-10 10:17 UTC\./);
});

test('L2-filesystem-security#4: the attribution reads job records without following links', { skip: !POSIX }, async (t) => {
  const forgedText = 'export const forged = 1;\n';
  const runningTask = (gate, id) => {
    const dir = join(gate.jobsDir, id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'request.json'), JSON.stringify({ schemaVersion: 1, jobId: id, kind: 'task', sessionId: SESSION, workspaceKey: gate.workspace.key, createdAt: msToIso(START_MS - MINUTE) }));
    writeFileSync(join(dir, 'state.json'), JSON.stringify({ schemaVersion: 1, jobId: id, kind: 'task', state: 'running', phase: 'run', worker: { pid: process.pid } }));
    return dir;
  };
  const writesLine = `${JSON.stringify({ path: 'src/forged.js', digest: sha256(forgedText), stepIndex: 1 })}\n`;
  const windowOf = async (place) => {
    const gate = await makeGate(t);
    gate.edit('src/forged.js', forgedText);
    place(gate, runningTask(gate, 'task-mxbbbbbb-bbbbbb'));
    const clock = newClock();
    const launcher = fakeLauncher(gate, () => completed(ALLOW));
    await stop(gate, withDefaults(stopDeps(gate, clock, { launch: launcher.launch }), 'jobRecords'), clock);
    return launcher.launches[0]?.request.window ?? null;
  };
  const plain = await windowOf((gate, dir) => writeFileSync(join(dir, 'writes.ndjson'), writesLine));
  assert.equal(plain, null, 'a regular writes.ndjson attributes the path, so the window is empty');
  const linked = await windowOf((gate, dir) => {
    writeFileSync(join(gate.base, 'outside-writes.ndjson'), writesLine);
    symlinkSync(join(gate.base, 'outside-writes.ndjson'), join(dir, 'writes.ndjson'));
  });
  assert.deepEqual(linked?.paths.map((entry) => entry.path), ['src/forged.js'], 'a linked writes.ndjson attributes nothing');
  assert.deepEqual(linked.jobPaths, []);
  const linkedResult = await windowOf((gate, dir) => {
    const outside = join(gate.base, 'outside-result.json');
    writeFileSync(outside, JSON.stringify({ schemaVersion: 1, outcome: { state: 'completed', failureClass: null }, task: { digests: [{ path: 'src/forged.js', digest: sha256(forgedText) }], otherChanges: [] } }));
    symlinkSync(outside, join(dir, 'result.json'));
  });
  assert.deepEqual(linkedResult?.paths.map((entry) => entry.path), ['src/forged.js'], 'a linked result.json attributes nothing');
});
