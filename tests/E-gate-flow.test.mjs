// SPDX-License-Identifier: Apache-2.0
/** @file Checks gated Stops end to end through the real launcher, worker and fake agy, the gate lease, the conflict groups, resume candidates and the setup side of the gate. */

import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { test } from 'node:test';
import { version } from '../plugins/agy/scripts/lib/disclosure.mjs';
import { runGatedStop } from '../plugins/agy/scripts/lib/gate-hook.mjs';
import { failureGroup } from '../plugins/agy/scripts/lib/gate-policy.mjs';
import { markOf, takeMark } from '../plugins/agy/scripts/lib/gate-window.mjs';
import { CANDIDATE_PORTS, findCandidate } from '../plugins/agy/scripts/lib/handlers/task-resume-candidate.mjs';
import { classifyJob } from '../plugins/agy/scripts/lib/outcome.mjs';
import { identity } from '../plugins/agy/scripts/lib/process.mjs';
import { readGate, readNewestMark, createMark, writeGate } from '../plugins/agy/scripts/lib/state-gate.mjs';
import { takeLease } from '../plugins/agy/scripts/lib/state-leases.mjs';
import { createStartRecord } from '../plugins/agy/scripts/lib/state-sessions.mjs';
import { SCHEMA_VERSION, ensureWorkspace, openRoot } from '../plugins/agy/scripts/lib/state.mjs';
import { inputWorkspace } from '../plugins/agy/scripts/lib/stop-hook.mjs';
import { keyOf, workspaceKey } from '../plugins/agy/scripts/lib/workspace.mjs';
import { FAKE_AGY, PLUGIN_ROOT, makeTempDir, parseNdjson, runNode } from './helpers.mjs';
import { alive, jobDirs, readJson, settleJobs, waitFor } from './runtime-fixture.mjs';

const POSIX = process.platform !== 'win32';
const SESSION = '11111111-1111-4111-8111-111111111111';
const ENABLED_AT = '2026-12-01T00:00:00.000Z';
const COMPANION = join(PLUGIN_ROOT, 'scripts', 'agy-companion.mjs');
const HOST_VARIABLES = ['CLAUDE_PLUGIN_ROOT', 'CLAUDE_PLUGIN_DATA', 'CLAUDE_CODE_SESSION_ID', 'CLAUDE_CONFIG_DIR', 'AGYCC_DELEGATED', 'SANDBOX_RUNTIME', 'SRT_SSH_PROXY_COMMAND', 'BASH_DEFAULT_TIMEOUT_MS'];
const FAST = Object.freeze({ heartbeatMs: 300, interruptGraceMs: 1000, terminateGraceMs: 800, descendantGraceMs: 800, containmentWaitMs: 1500, pipeDrainMs: 1000 });
const FORBIDDEN = ['--dangerously-skip-permissions', '--mode', '--sandbox', '--conversation', '--continue', '--agent'];

const gitIn = (repo, home, ...args) => spawnSync('git', ['-c', 'user.email=gate@example.invalid', '-c', 'user.name=gate', ...args], { cwd: repo, env: { ...process.env, HOME: home }, encoding: 'utf8' });

/**
 * Creates a git repository with an enabled gate and a turn mark of the session, and points the worker environment at the fake agy.
 *
 * The launcher passes the environment of this process to the worker, so the fake agy, its record
 * folder and the shortened bounds go into `process.env`. The temporary folder lies outside the data
 * folder, so no sandbox grant stands the gate down.
 */
const makeGate = async (t, { fixture, mode = null, shorter = {} }) => {
  const base = makeTempDir(t);
  const repo = join(base, 'repo');
  const home = join(base, 'home');
  const tmp = join(base, 'tmp');
  const record = join(base, 'record');
  mkdirSync(join(repo, 'src'), { recursive: true });
  mkdirSync(home);
  mkdirSync(tmp);
  gitIn(repo, home, 'init', '-q');
  writeFileSync(join(repo, 'src', 'calc.js'), 'export const one = 1;\n');
  gitIn(repo, home, 'add', '-A');
  gitIn(repo, home, 'commit', '-qm', 'base');
  const data = join(base, 'data', 'agy-inline');
  const stateRoot = join(data, 'state');
  assert.ok(openRoot(stateRoot, { create: true }).ok);
  const workspace = workspaceKey(repo);
  ensureWorkspace(stateRoot, workspace);
  writeGate(stateRoot, workspace.key, { schemaVersion: SCHEMA_VERSION, enabledAt: ENABLED_AT, disclosureVersion: version('gate') });
  createMark(stateRoot, workspace.key, SESSION, markOf((await takeMark(repo, 30_000)).snapshot, ENABLED_AT, 'setup'));
  for (const name of HOST_VARIABLES) delete process.env[name];
  Object.assign(process.env, { HOME: home, AGYCC_AGY_PATH: FAKE_AGY, FAKE_AGY_FIXTURE: fixture, FAKE_AGY_RECORD: record, FAKE_AGY_MODE: mode ?? '', AGYCC_SHORT_BOUNDS: JSON.stringify(shorter) });
  return { base, repo, home, data, stateRoot, workspace, record, env: { ...process.env, TMPDIR: tmp } };
};

/**
 * Builds the clock of one Stop entry: the milliseconds since the entry started, as the hook script measures its deadline.
 */
const elapsedClock = () => {
  const startedMs = Date.now();
  return () => Date.now() - startedMs;
};

// WHY: these Stops check the gate job; the first-run notice of a new state root stays out of them.
const stop = (gate, overrides = {}) =>
  runGatedStop({ session_id: SESSION, cwd: gate.repo, stop_hook_active: false, last_assistant_message: 'Done.' }, gate.data, elapsedClock(), {
    env: gate.env,
    cwd: gate.repo,
    firstRunNotice: () => null,
    bounds: { deadlineMs: 60_000, pollMs: 100, windowMs: 30_000 },
    ...overrides,
  });

const callsOf = (record) => {
  try {
    return parseNdjson(readFileSync(join(record, 'calls.ndjson'), 'utf8'));
  } catch {
    return [];
  }
};

const identityOf = async (pid, tries = 40) => {
  const found = await identity(pid);
  if (found || tries <= 1) return found;
  await new Promise((resolve) => setTimeout(resolve, 25));
  return identityOf(pid, tries - 1);
};

const onlyJob = (gate) => {
  const dirs = jobDirs(gate.stateRoot);
  assert.equal(dirs.length, 1, `jobs: ${dirs.join(', ')}`);
  return dirs[0];
};

test('IT6 Gate run: probe, init check, census, argv and cwd against the fake agy for an untracked window path; an ALLOW moves the mark', { skip: !POSIX }, async (t) => {
  const gate = await makeGate(t, { fixture: '1.5.25/E-gate-allow' });
  writeFileSync(join(gate.repo, 'src', 'added.js'), 'export const two = 2;\n');
  const before = readNewestMark(gate.stateRoot, gate.workspace.key, SESSION);
  const output = await stop(gate);
  const decided = JSON.parse(output.stdout);
  assert.equal(decided.decision, undefined, 'an ALLOW lets Claude stop');
  const [decisionLine, ...noticeLines] = decided.systemMessage.split('\n');
  assert.match(decisionLine, /^agy review gate: ALLOW for 1 changed paths after \d+ s\.$/);
  const commandsOff = process.platform === 'darwin'
    ? 'Commands stay off in this read-only job, because agy 1.5.25 is older than 1.5.32.'
    : "Commands stay off in this read-only job, because the plugin uses agy's sandbox for read-only jobs on macOS only.";
  assert.deepEqual(noticeLines, [commandsOff]);
  assert.ok(await settleJobs(gate.stateRoot));
  const dir = onlyJob(gate);
  const result = readJson(join(dir, 'result.json'));
  assert.deepEqual([result.outcome.state, result.verdict.decision], ['completed', 'ALLOW']);
  assert.equal(result.facts.confirmation.ok, true, 'the init check passed before the prompt');
  assert.ok(result.facts.census.some((entry) => entry.name === 'read_file' && entry.toolClass === 'read' && entry.done === 1), 'the census counted the read step');
  const calls = callsOf(gate.record);
  const probe = calls.findIndex((call) => call.kind === 'permissions');
  const streamAt = calls.findIndex((call) => call.kind === 'stream');
  assert.ok(probe >= 0 && probe < streamAt, 'the permissions probe ran before the review process');
  const { argv, cwd } = calls[streamAt];
  assert.equal(cwd, realpathSync(gate.repo));
  for (const flag of ['--settings', '--json-schema', '--disable-slash-commands', '--print-timeout']) assert.ok(argv.includes(flag), flag);
  for (const flag of FORBIDDEN) assert.equal(argv.includes(flag), false, flag);
  assert.equal(readJson(join(dir, 'request.json')).placement, 'hook');
  assert.equal(readJson(join(dir, 'gate-decision.json')).decision, 'allow');
  const after = readNewestMark(gate.stateRoot, gate.workspace.key, SESSION);
  assert.ok(after.number > before.number, 'the ALLOW took the next turn mark');
});

test('G1 and IT6 Waiter watch: a killed Stop entry ends its gate job with gate_abandoned within one heartbeat, no cancel.json and 0 survivors', { skip: !POSIX }, async (t) => {
  const gate = await makeGate(t, { fixture: '1.5.25/E-gate-hang', mode: 'B-script', shorter: FAST });
  writeFileSync(join(gate.repo, 'src', 'added.js'), 'export const two = 2;\n');
  const waiter = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1 << 30)'], { detached: true, stdio: 'ignore' });
  waiter.unref();
  t.after(() => {
    try {
      process.kill(waiter.pid, 'SIGKILL');
    } catch {
      // WHY: the test kills the waiter itself; a second kill finds no process.
    }
  });
  const asWaiter = await identityOf(waiter.pid);
  assert.ok(asWaiter, 'the waiter process has an identity');
  // WHY: the Stop entry runs in this test process, so the waiter that the job watches is a separate process that the test can kill.
  const stopped = stop(gate, { identity: (pid) => (pid === process.pid ? asWaiter : identity(pid)) });
  assert.ok(await waitFor(() => jobDirs(gate.stateRoot).some((dir) => readJson(join(dir, 'state.json'))?.phase === 'review'), 20_000), 'the gate run reached the review phase');
  const dir = onlyJob(gate);
  assert.deepEqual(readJson(join(dir, 'request.json')).waiter.pid, asWaiter.pid);
  const agyPid = readJson(join(dir, 'state.json')).agy.pid;
  const killedAt = Date.now();
  process.kill(waiter.pid, 'SIGKILL');
  assert.ok(await waitFor(() => readJson(join(dir, 'result.json')), 15_000), 'the job ended');
  const result = readJson(join(dir, 'result.json'));
  assert.deepEqual([result.outcome.state, result.outcome.failureClass, result.slot], ['failed', 'gate_abandoned', '7:gate_abandoned']);
  assert.deepEqual([result.supervision.stop.trigger, result.supervision.stop.source], ['gate_abandoned', 'waiter']);
  assert.ok(Date.parse(result.supervision.stop.at) - killedAt < FAST.heartbeatMs + 1000, 'the stop began within one heartbeat and one supervision tick');
  assert.equal(readJson(join(dir, 'cancel.json')), undefined);
  assert.deepEqual(readJson(join(dir, 'drain.json')).survivors, []);
  assert.ok(await waitFor(() => !alive(agyPid), 5000), 'agy ended');
  await stopped;
  assert.ok(await settleJobs(gate.stateRoot));
});

test('IT6 Gate deadline, worker side: after the cancel.json of the deadline the worker ends cancelled within the class cap with 0 survivors', { skip: !POSIX }, async (t) => {
  const gate = await makeGate(t, { fixture: '1.5.25/E-gate-hang', mode: 'B-script', shorter: FAST });
  writeFileSync(join(gate.repo, 'src', 'added.js'), 'export const two = 2;\n');
  const started = Date.now();
  const output = await stop(gate, { bounds: { deadlineMs: 4000, pollMs: 100, windowMs: 30_000 } });
  assert.match(JSON.parse(output.stdout).systemMessage ?? '', /agy review gate:/);
  const dir = onlyJob(gate);
  assert.equal(readJson(join(dir, 'cancel.json')).requestedBy, SESSION, 'the Stop entry created cancel.json at the deadline');
  assert.ok(await waitFor(() => readJson(join(dir, 'result.json')), 20_000), 'the worker ended');
  const result = readJson(join(dir, 'result.json'));
  assert.equal(result.outcome.state, 'cancelled');
  assert.ok(Date.parse(result.completedAt) - started < 6 * 60_000, 'within the gate class cap');
  assert.deepEqual(readJson(join(dir, 'drain.json')).survivors, []);
  assert.ok(await settleJobs(gate.stateRoot));
});

/**
 * Builds a launcher that records each launch and leaves a completed gate job with an ALLOW verdict at once.
 */
const finishedLauncher = (gate) => {
  const launches = [];
  const launch = (request) => {
    const id = `gate-lease${launches.length + 1}-000000`;
    const dir = join(gate.stateRoot, 'workspaces', request.workspace.key, 'jobs', id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'request.json'), JSON.stringify({ ...request.request, jobId: id }));
    writeFileSync(join(dir, 'launch.json'), JSON.stringify({ schemaVersion: 1, workerPid: process.pid, spawnedAt: new Date().toISOString() }));
    writeFileSync(join(dir, 'result.json'), JSON.stringify({ schemaVersion: 1, jobId: id, kind: 'gate', outcome: { state: 'completed', failureClass: null, schemaErrors: [] }, verdict: { decision: 'ALLOW', reason: 'Fine.', paths: [] }, facts: null }));
    writeFileSync(join(dir, 'state.json'), JSON.stringify({ schemaVersion: 1, jobId: id, kind: 'gate', state: 'completed', failureClass: null }));
    launches.push(id);
    return { jobId: id, jobDir: dir };
  };
  return { launch, launches };
};

test('IT6 Gate lease: two parallel Stops of one session start one run, and a lease of a dead holder is replaced', { skip: !POSIX }, async (t) => {
  const gate = await makeGate(t, { fixture: '1.5.25/E-gate-allow' });
  writeFileSync(join(gate.repo, 'src', 'added.js'), 'export const two = 2;\n');
  const launcher = finishedLauncher(gate);
  const outputs = await Promise.all([stop(gate, { launch: launcher.launch }), stop(gate, { launch: launcher.launch })]);
  assert.equal(launcher.launches.length, 1, 'one run for two Stops');
  assert.ok(outputs.some((output) => /another/.test(output.stdout)), outputs.map((output) => output.stdout).join(' | '));
  const dead = spawnSync(process.execPath, ['-e', '']);
  writeFileSync(join(gate.repo, 'src', 'added.js'), 'export const two = 3;\n');
  const resource = { kind: 'gate', workspaceKey: gate.workspace.key, key: SESSION };
  const staleHolder = { pid: dead.pid, startedAt: 'Thu Dec 10 00:00:00 2026', command: 'node' };
  assert.ok(takeLease(gate.stateRoot, resource, { jobId: null, reaperId: null, sessionId: SESSION, workspaceKey: gate.workspace.key, holder: staleHolder }).taken);
  const replaced = await stop(gate, { launch: launcher.launch });
  assert.equal(launcher.launches.length, 2, `the Stop reclaimed the lease of the dead holder: ${replaced.stdout}`);
});

test('IT6 Job attribution end to end: the path that a finished write task wrote leaves the window with its job id, and a hook edit stays in it', { skip: !POSIX }, async (t) => {
  const gate = await makeGate(t, { fixture: '1.5.25/E-gate-allow', mode: 'D-write-step' });
  const scratch = join(gate.base, 'scratch');
  mkdirSync(scratch);
  // WHY: the companion accepts an arguments file only from the scratchpad that a start record of the session names.
  createStartRecord(gate.stateRoot, SESSION, { schemaVersion: 1, sessionId: SESSION, source: 'startup', transcriptPath: null, scratchpadDir: scratch, cwd: gate.repo, workspaceKey: null, hostPid: process.pid, at: new Date().toISOString() });
  writeFileSync(join(scratch, 'agy-args-e1.txt'), '--background --write add the helper');
  const env = { ...process.env, FAKE_AGY_WRITE_FILE: 'src/written.js' };
  const minted = runNode(COMPANION, ['task-ticket', '--state-root', gate.stateRoot, '--session', SESSION, '--args-file', join(scratch, 'agy-args-e1.txt'), '--write', '--json'], { cwd: gate.repo, env });
  assert.equal(minted.status, 0, minted.stderr || minted.stdout);
  const { jobId } = JSON.parse(minted.stdout).ticket;
  const launched = runNode(COMPANION, ['task', '--state-root', gate.stateRoot, '--session', SESSION, '--ticket', jobId, '--json'], { cwd: gate.repo, env });
  assert.equal(launched.status, 0, launched.stderr || launched.stdout);
  assert.ok(await settleJobs(gate.stateRoot));
  const taskDir = join(gate.stateRoot, 'workspaces', gate.workspace.key, 'jobs', jobId);
  assert.equal(readJson(join(taskDir, 'result.json')).outcome.state, 'completed');
  writeFileSync(join(gate.repo, 'src', 'hook.js'), 'export const hook = true;\n');
  const launcher = finishedLauncher(gate);
  const output = await stop(gate, { launch: launcher.launch });
  assert.equal(launcher.launches.length, 1, output.stdout);
  const { window } = readJson(join(gate.stateRoot, 'workspaces', gate.workspace.key, 'jobs', launcher.launches[0], 'request.json'));
  assert.deepEqual(window.jobPaths, [{ path: 'src/written.js', jobId }]);
  assert.deepEqual(window.paths.map((entry) => entry.path), ['src/hook.js']);
});

const conflict = (id, fields = {}) => ({
  id,
  part: 'toolPermission',
  scope: 'user',
  fileLabel: '~/.gemini/antigravity-cli/settings.json',
  confidence: 'exact',
  detection: 'preflight',
  failureClass: id === 'K2' ? 'auth_required' : id === 'K10' ? null : 'inherited_config_conflict',
  value: null,
  missingKey: id === 'K2' ? 'GEMINI_API_KEY' : null,
  symptom: null,
  names: [],
  ...fields,
});
const RECORD = { digest: 'now', settings: {}, parts: [{ part: 'global rule', scope: 'user', fileLabel: '~/.gemini/AGENTS.md', bytes: 5, truncated: false }] };
const refusal = (conflicts) => ({ refused: conflicts.length > 0, conflicts, record: RECORD, userLists: { deny: [] }, transport: 'print', reasons: [], pinned: null });
const runFacts = (overrides = {}) => ({
  exit: { code: 0, signal: null, spawnError: null },
  resultStatus: 'success',
  finishedReason: null,
  structuredOutput: null,
  response: 'ok',
  denials: [],
  agyError: null,
  promptSent: true,
  pluginStop: null,
  conversationId: '00000000-0000-4000-8000-000000000001',
  ...overrides,
});
const INIT = { cwd: '/repo', permissionMode: 'strict', model: null, agent: null, toolCount: 60, schemaAccepted: true };
const gateInput = ({ runFacts: facts = null, jobFacts = {}, supervisionFacts = null }) => ({ kind: 'gate', request: { kind: 'gate', profile: 'review-read-only' }, runFacts: facts, supervisionFacts, jobFacts: { cancelRequested: false, ...jobFacts }, expectation: { schema: null } });
const withRun = (runConflicts) => ({ preflight: refusal([]), runConflicts });

const GATE_ROWS = [
  ['K1', gateInput({ jobFacts: { preflight: refusal([conflict('K1', { value: 'strict' })]) } }), 'inherited_config_conflict', 'integrity'],
  ['K2', gateInput({ jobFacts: { preflight: refusal([conflict('K2', { part: 'modelProvider', value: 'gemini' })]) } }), 'auth_required', 'unavailable'],
  ['K3', gateInput({ jobFacts: { preflight: refusal([conflict('K3', { part: 'CLI settings file' })]) } }), 'inherited_config_conflict', 'integrity'],
  ['K4', gateInput({ runFacts: runFacts({ exit: { code: 1, signal: null }, resultStatus: 'error', finishedReason: 'interrupted', promptSent: false, init: INIT, pluginStop: { phase: 'before_prompt', reason: 'init_check', signal: 'SIGINT', at: 'x' } }), jobFacts: withRun([conflict('K4', { detection: 'init', value: 'strict' })]) }), 'inherited_config_conflict', 'integrity'],
  ['K5', gateInput({ runFacts: runFacts({ exit: { code: 1, signal: null }, resultStatus: 'error', response: '', promptSent: false }), jobFacts: withRun([conflict('K5', { part: 'model', confidence: 'candidate', detection: 'startup', names: ['old'] })]) }), 'inherited_config_conflict', 'integrity'],
  ['K6', gateInput({ runFacts: runFacts({ resultStatus: null }), supervisionFacts: { stop: { trigger: 'startup', phase: 'after_prompt', source: 'startup_bound', at: 'x', signals: [] } }, jobFacts: withRun([conflict('K6', { part: 'mcpServers', confidence: 'candidate', detection: 'startup stop', names: ['slow'] })]) }), 'inherited_config_conflict', 'unavailable'],
  ['K7', gateInput({ runFacts: runFacts({ exit: { code: 1, signal: null }, resultStatus: 'error', response: '' }), jobFacts: withRun([conflict('K7', { part: 'hooks', detection: 'end signal', value: 'PreInvocation' })]) }), 'inherited_config_conflict', 'integrity'],
  ['K8', gateInput({ runFacts: runFacts({ response: '', denials: [{ source: 'step', kind: 'approval_unavailable', stepIndex: 2, tool: 'read_file', text: 'user denied permission for read_file' }] }), jobFacts: withRun([conflict('K8', { part: 'permissions.ask', confidence: 'candidate', scope: 'outside the inheritance record', fileLabel: null, detection: 'denial', value: 'read_file' })]) }), 'inherited_config_conflict', 'integrity'],
  ['K11', gateInput({ runFacts: runFacts({ response: '', denials: [{ source: 'step', kind: 'deny_rule', stepIndex: 2, tool: 'read_file', text: 'Matches user-configured deny rule.' }] }), jobFacts: withRun([]) }), 'soft_denied', 'integrity'],
];

test('IT6 Gate conflicts: the K1 to K11 facts of a gate job yield their class through the rule tables and their failure group through the gate policy', () => {
  for (const [id, input, failureClass, group] of GATE_ROWS) {
    const { outcome } = classifyJob(input);
    assert.equal(outcome.failureClass, failureClass, id);
    if (id !== 'K11') assert.equal(outcome.part?.id, id, id);
    assert.equal(failureGroup({ outcome, verdict: null }).group, group, id);
  }
  const k10 = classifyJob(gateInput({ runFacts: runFacts({ structuredOutput: { verdict: 'ok' } }), jobFacts: { ...withRun([conflict('K10', { symptom: 'slow_start', part: 'mcpServers', confidence: 'candidate' })]) } }));
  assert.equal(k10.outcome.state, 'completed', 'K10 adds notices only');
  assert.equal(failureGroup({ outcome: k10.outcome, verdict: { decision: 'ALLOW', reason: 'r', paths: [] } }).group, 'verdict');
});

test('IT6 Resume candidates: a gate job with a conversation is never a resume candidate; the newest rescue job of the session is', (t) => {
  const base = makeTempDir(t);
  const repo = join(base, 'repo');
  mkdirSync(join(repo, '.git'), { recursive: true });
  const stateRoot = join(base, 'data', 'agy-inline', 'state');
  assert.ok(openRoot(stateRoot, { create: true }).ok);
  const workspace = workspaceKey(repo);
  const jobsDir = join(ensureWorkspace(stateRoot, workspace), 'jobs');
  const writeTerminal = (id, kind, conversationId, createdMs) => {
    const dir = join(jobsDir, id);
    mkdirSync(dir, { recursive: true });
    const createdAt = new Date(createdMs).toISOString();
    writeFileSync(join(dir, 'request.json'), JSON.stringify({ schemaVersion: 1, jobId: id, kind, sessionId: SESSION, workspaceKey: workspace.key, workspaceRoot: workspace.root, cwd: workspace.root, profile: kind === 'task' ? 'task-write' : 'review-read-only', createdAt }));
    writeFileSync(join(dir, 'state.json'), JSON.stringify({ schemaVersion: 1, jobId: id, kind, sessionId: SESSION, workspaceKey: workspace.key, state: 'completed', phase: 'done', conversationId, createdAt, updatedAt: createdAt }));
    writeFileSync(join(dir, 'result.json'), JSON.stringify({ schemaVersion: 1, jobId: id, kind, outcome: { state: 'completed', failureClass: null, schemaErrors: [] }, facts: { conversationId, agyVersion: '1.5.25' } }));
  };
  const now = Date.now();
  writeTerminal(`gate-${(now - 1000).toString(36)}-gate01`, 'gate', '00000000-0000-4000-8000-00000000000a', now - 1000);
  assert.equal(findCandidate(stateRoot, workspace, SESSION, CANDIDATE_PORTS), null, 'a gate job alone yields no candidate');
  const task = `task-${(now - 5000).toString(36)}-task01`;
  writeTerminal(task, 'task', '00000000-0000-4000-8000-00000000000b', now - 5000);
  const candidate = findCandidate(stateRoot, workspace, SESSION, CANDIDATE_PORTS);
  assert.equal(candidate.jobId, task, 'the older rescue job is the candidate, not the newer gate job');
});

test('IT6 Disclosure (gate) and Permutations (setup side): setup from a subfolder enables the gate of the key that the Stop entry resolves and prints the gate disclosure', async (t) => {
  const base = makeTempDir(t);
  const repo = join(base, 'repo');
  const home = join(base, 'home');
  const tmp = join(base, 'tmp');
  mkdirSync(join(repo, 'src', 'deep'), { recursive: true });
  mkdirSync(home);
  mkdirSync(tmp);
  gitIn(repo, home, 'init', '-q');
  writeFileSync(join(repo, 'src', 'calc.js'), 'export const one = 1;\n');
  gitIn(repo, home, 'add', '-A');
  gitIn(repo, home, 'commit', '-qm', 'base');
  const stateRoot = join(base, 'config', 'plugins', 'data', 'agy-inline', 'state');
  assert.ok(openRoot(stateRoot, { create: true }).ok);
  createStartRecord(stateRoot, SESSION, { schemaVersion: 1, sessionId: SESSION, source: 'startup', transcriptPath: null, scratchpadDir: null, cwd: repo, workspaceKey: null, hostPid: process.pid, at: new Date().toISOString() });
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([name]) => !HOST_VARIABLES.includes(name)));
  const env = { ...inherited, HOME: home, TMPDIR: tmp, AGYCC_AGY_PATH: FAKE_AGY, FAKE_AGY_MODE: 'P-probes', FAKE_AGY_RECORD: join(base, 'record') };
  const run = runNode(COMPANION, ['setup', '--state-root', stateRoot, '--session', SESSION, '--args', '--enable-review-gate'], { cwd: join(repo, 'src', 'deep'), env });
  assert.equal(run.status, 0, run.stderr);
  const root = realpathSync(repo);
  assert.ok(run.stdout.includes(`Review gate on for ${root}. Failure policy: block.`), run.stdout);
  const key = keyOf(root);
  const gateRecord = readGate(stateRoot, key);
  assert.equal(gateRecord.status, 'valid');
  assert.equal(gateRecord.value.disclosureVersion, version('gate'));
  assert.deepEqual(await inputWorkspace({ cwd: join(repo, 'src', 'deep') }, {}, '/'), { root, key }, 'the Stop entry resolves the key of the enabled gate');
  writeFileSync(join(repo, 'src', 'calc.js'), 'export const one = 2;\n');
  const launcher = finishedLauncher({ stateRoot });
  const gated = await runGatedStop({ session_id: SESSION, cwd: join(repo, 'src', 'deep'), stop_hook_active: false, last_assistant_message: 'Done.' }, join(stateRoot, '..'), elapsedClock(), {
    env,
    cwd: join(repo, 'src', 'deep'),
    firstRunNotice: () => null,
    launch: launcher.launch,
    bounds: { deadlineMs: 60_000, pollMs: 100, windowMs: 30_000 },
  });
  assert.equal(launcher.launches.length, 1, `the Stop of the subfolder found the gate that setup enabled in the same state root: ${gated.stdout}`);
});
