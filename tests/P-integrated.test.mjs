// SPDX-License-Identifier: Apache-2.0
/** @file Checks the setup and environment cases that need the other packages: S11, sandboxed readers, billing, git protections and sandboxed write tasks. */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { test } from 'node:test';
import { attribute } from '../plugins/agy/scripts/lib/agy-conflicts.mjs';
import { billingFacts } from '../plugins/agy/scripts/lib/agy-signatures.mjs';
import { runSetup } from '../plugins/agy/scripts/lib/handlers/setup.mjs';
import { classifyJob } from '../plugins/agy/scripts/lib/outcome.mjs';
import { createStartRecord } from '../plugins/agy/scripts/lib/state-sessions.mjs';
import { openRoot } from '../plugins/agy/scripts/lib/state.mjs';
import { workspaceKey } from '../plugins/agy/scripts/lib/workspace.mjs';
import { BASE_MS, SESSIONS, jobIdOf, makeViewRoot, runView, snapshot, writeJob } from './fixtures/state/G-view-fixtures.mjs';
import { FAKE_AGY, PLUGIN_ROOT, makeTempDir, parseNdjson, runNode } from './helpers.mjs';
import { readJson, settleJobs } from './runtime-fixture.mjs';

const POSIX = process.platform !== 'win32';
const ROOT_USER = POSIX && process.getuid() === 0;
const SESSION = '11111111-1111-4111-8111-111111111111';
const COMPANION = join(PLUGIN_ROOT, 'scripts', 'agy-companion.mjs');
const HOST_VARIABLES = ['CLAUDE_PLUGIN_ROOT', 'CLAUDE_PLUGIN_DATA', 'CLAUDE_CODE_SESSION_ID', 'CLAUDE_CONFIG_DIR', 'AGYCC_DELEGATED', 'SANDBOX_RUNTIME', 'SRT_SSH_PROXY_COMMAND', 'BASH_DEFAULT_TIMEOUT_MS', 'AGY_ADC_AUTH'];
const REVIEW = { verdict: 'approve', summary: 'No problems.', findings: [], next_steps: [] };

test('S11: no first step within the bound while a matched stdio MCP process lives: K6 refines the startup stop after the prompt', () => {
  const record = {
    digest: 'd',
    settings: {},
    parts: [{ part: 'mcpServers', scope: 'user', fileLabel: '~/.gemini/antigravity-cli/mcp_config.json', entries: [{ name: 'slow', transport: 'stdio', command: '/opt/tools/slow-mcp' }] }],
  };
  const stop = { trigger: 'startup', phase: 'after_prompt', source: 'startup_bound', at: 'x', signals: [] };
  const runFacts = { exit: { code: null, signal: 'SIGKILL', spawnError: null }, resultStatus: null, finishedReason: null, structuredOutput: null, response: null, denials: [], agyError: null, promptSent: true, pluginStop: null, agyVersion: '1.5.25', init: { cwd: '/repo' } };
  const live = attribute(runFacts, record, { profile: 'review-read-only' }, { supervision: { stop, earlyProcesses: [{ identity: { pid: 7, command: 'slow-mcp' } }] } });
  assert.deepEqual(live.map((fact) => [fact.id, fact.names]), [['K6', ['slow']]]);
  const input = { kind: 'review', request: {}, runFacts, supervisionFacts: { stop, startupStop: { promptSent: true, milestone: 'user_event' } }, jobFacts: { cancelRequested: false, runConflicts: live }, expectation: { schema: null } };
  const { outcome, slot } = classifyJob(input);
  assert.deepEqual([slot, outcome.state, outcome.failureClass, outcome.part.id], ['7:K6', 'failed', 'inherited_config_conflict', 'K6']);
  const gone = attribute(runFacts, record, { profile: 'review-read-only' }, { supervision: { stop, earlyProcesses: [] } });
  assert.deepEqual(gone, [], 'without a live matched process the stop keeps startup_timeout');
  assert.equal(classifyJob({ ...input, jobFacts: { cancelRequested: false, runConflicts: gone } }).outcome.failureClass, 'startup_timeout');
});

test('IT5 Sandboxed readers: status and result inside the sandbox write 0 files for a dead worker and show the record as pending', { skip: !POSIX || ROOT_USER }, (t) => {
  const root = makeViewRoot(t);
  const id = jobIdOf('review', BASE_MS);
  const dead = spawnSync(process.execPath, ['-e', '']).pid;
  const dir = writeJob(root, { id, kind: 'review', sessionId: SESSIONS.a, createdMs: BASE_MS, state: { state: 'running', worker: { pid: dead, pgid: null, startedAt: 'x' } } });
  const before = snapshot(root.stateRoot);
  // WHY: inside the Claude Code sandbox the state root refuses writes; the read-only folder stands in for that refusal.
  chmodSync(dir, 0o500);
  try {
    const shown = runView(root, ['status', '--state-root', root.stateRoot, '--session', SESSIONS.a, '--args', id], { SANDBOX_RUNTIME: '1' });
    assert.equal(shown.status, 0, shown.stderr);
    assert.match(shown.stdout, /terminal record pending/);
    const rendered = runView(root, ['result', '--state-root', root.stateRoot, '--session', SESSIONS.a, '--args', id], { SANDBOX_RUNTIME: '1' });
    assert.equal(rendered.status, 1);
    assert.match(rendered.stderr, new RegExp(`^usage_error: Job ${id} ended without a recorded result\\.`, 'm'));
  } finally {
    chmodSync(dir, 0o700);
  }
  assert.deepEqual(snapshot(root.stateRoot).map((line) => line.split(' ')[0]), before.map((line) => line.split(' ')[0]), 'no file appears');
});

const makeHost = (t, extra = {}) => {
  const base = makeTempDir(t);
  const repo = join(base, 'repo');
  const home = join(base, 'home');
  const record = join(base, 'record');
  const stateRoot = join(base, 'config', 'plugins', 'data', 'agy-inline', 'state');
  mkdirSync(join(repo, '.git'), { recursive: true });
  mkdirSync(home);
  mkdirSync(join(stateRoot, '..'), { recursive: true });
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([name]) => !HOST_VARIABLES.includes(name)));
  const env = { ...inherited, HOME: home, AGYCC_AGY_PATH: FAKE_AGY, FAKE_AGY_MODE: 'P-probes', FAKE_AGY_RECORD: record, ...extra };
  return { base, repo, home, record, stateRoot, env };
};

const captureJson = async (action) => {
  const writes = [];
  const write = process.stdout.write;
  // WHY: the test runner reports through stdout too, so the capture keeps only the setup output.
  process.stdout.write = (chunk, ...rest) => (typeof chunk === 'string' && chunk.startsWith('{"ok"') ? writes.push(chunk) > 0 : write.call(process.stdout, chunk, ...rest));
  try {
    await action();
    return JSON.parse(writes.join(''));
  } finally {
    process.stdout.write = write;
  }
};

const routeOf = async (t, settings, extraEnv = {}) => {
  const host = makeHost(t, extraEnv);
  const previous = process.cwd();
  process.chdir(host.repo);
  try {
    const out = await captureJson(() => runSetup({ 'state-root': host.stateRoot, session: SESSION, args: '', json: true }, host.env, { inventory: () => ({ record: { settings, parts: [] } }), preflight: () => [] }));
    return out.facts.billingRoute;
  } finally {
    process.chdir(previous);
  }
};

test('IT5 Billing: setup names each route, the gcp label, three distinct stop classes, and K2 names the missing key', async (t) => {
  assert.equal(await routeOf(t, { modelProvider: 'gemini' }), 'API key');
  assert.equal(await routeOf(t, {}, { AGY_ADC_AUTH: 'true' }), 'Google Cloud ADC');
  assert.equal(await routeOf(t, { gcpPresent: true }), 'Google Cloud project sign-in, billing unverified');
  assert.equal(await routeOf(t, { useG1Credits: true }), 'plan quota then AI credits');
  assert.equal(await routeOf(t, {}), 'plan quota');
  const exhausted = (retryable) => `AGY_ERROR: {"status":"RESOURCE_EXHAUSTED","code":429,"retryable":${retryable}}`;
  const classes = [
    billingFacts('1.5.25', [], exhausted(true)).failureClass,
    billingFacts('1.5.25', [], exhausted(false)).failureClass,
    billingFacts('1.5.25', [{ source: 'stderr', text: 'AI credits balance is too low' }], exhausted(false)).failureClass,
  ];
  assert.deepEqual(classes, ['rate_limited', 'quota_exhausted', 'credit_exhausted']);
  const k2 = { id: 'K2', part: 'modelProvider', scope: 'user', fileLabel: '~/.gemini/antigravity-cli/settings.json', confidence: 'exact', detection: 'preflight', failureClass: 'auth_required', value: 'gemini', missingKey: 'GEMINI_API_KEY', symptom: null, names: [] };
  const refused = classifyJob({ kind: 'review', request: {}, runFacts: null, supervisionFacts: null, jobFacts: { cancelRequested: false, preflight: { refused: true, conflicts: [k2], record: { parts: [] }, userLists: { deny: [] }, transport: 'print', reasons: [], pinned: null } }, expectation: { schema: null } });
  assert.deepEqual([refused.outcome.failureClass, refused.outcome.part.missingKey], ['auth_required', 'GEMINI_API_KEY']);
});

const fakeGitBin = (base) => {
  const bin = join(base, 'fake-git-bin');
  mkdirSync(bin);
  // WHY: setup only asks git for its version, so the fake answers --version with the version under test.
  writeFileSync(join(bin, 'git'), '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "git version $FAKE_GIT_VERSION"; exit 0; fi\nexit 1\n', { mode: 0o755 });
  return bin;
};

test('IT5 Git protections: setup names the missing protections of fake git 1.8.4, 2.14.6, 2.35.5 and 2.40.2', { skip: !POSIX }, (t) => {
  const expected = {
    '1.8.4': ['literal-pathspecs', 'optional-locks', 'fsmonitor-off', 'attr-source'],
    '2.14.6': ['optional-locks', 'fsmonitor-off', 'attr-source'],
    '2.35.5': ['fsmonitor-off', 'attr-source'],
    '2.40.2': ['attr-source'],
  };
  for (const [gitVersion, missing] of Object.entries(expected)) {
    const host = makeHost(t);
    const bin = fakeGitBin(host.base);
    const run = runNode(COMPANION, ['setup', '--state-root', host.stateRoot, '--session', SESSION, '--args', '', '--json'], { cwd: host.repo, env: { ...host.env, PATH: `${bin}:${host.env.PATH}`, FAKE_GIT_VERSION: gitVersion } });
    assert.equal(run.status, 0, run.stderr);
    const out = JSON.parse(run.stdout);
    assert.deepEqual(out.facts.git.protections.missing, missing, gitVersion);
    const r7 = out.checks.find((check) => check.id === 'R7');
    assert.deepEqual([r7.state, r7.params.version, r7.params.missing], ['warn', gitVersion, missing.join(', ')], gitVersion);
    const text = runNode(COMPANION, ['setup', '--state-root', host.stateRoot, '--session', SESSION, '--args', ''], { cwd: host.repo, env: { ...host.env, PATH: `${bin}:${host.env.PATH}`, FAKE_GIT_VERSION: gitVersion } });
    assert.match(text.stdout, new RegExp(`^ {2}git ${gitVersion.replaceAll('.', '\\.')}$`, 'm'));
  }
});

test('IT5 Write sandbox: a write task passes no sandbox flag or overlay, and the saved sandbox choice of the user puts the system folders first on PATH', { skip: !POSIX }, async (t) => {
  const base = makeTempDir(t);
  const repo = join(base, 'repo');
  const home = join(base, 'home');
  const scratch = join(base, 'scratch');
  const record = join(base, 'record');
  mkdirSync(repo);
  mkdirSync(home);
  mkdirSync(scratch);
  spawnSync('git', ['init', '-q', repo], { env: { ...process.env, HOME: home } });
  writeFileSync(join(repo, 'notes.txt'), 'notes\n');
  const stateRoot = join(base, 'data', 'agy-inline', 'state');
  assert.ok(openRoot(stateRoot, { create: true }).ok);
  createStartRecord(stateRoot, SESSION, { schemaVersion: 1, sessionId: SESSION, source: 'startup', transcriptPath: null, scratchpadDir: scratch, cwd: repo, workspaceKey: null, hostPid: process.pid, at: new Date().toISOString() });
  writeFileSync(join(scratch, 'agy-args-p1.txt'), '--background --write run the tests');
  mkdirSync(join(home, '.gemini', 'antigravity-cli'), { recursive: true });
  writeFileSync(join(home, '.gemini', 'antigravity-cli', 'settings.json'), '{"toolPermission":"proceed-in-sandbox"}');
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([name]) => !HOST_VARIABLES.includes(name)));
  const env = { ...inherited, HOME: home, AGYCC_AGY_PATH: FAKE_AGY, FAKE_AGY_FIXTURE: '1.5.25/task-write-sandbox-sp13', FAKE_AGY_MODE: 'P-env-path', FAKE_AGY_RECORD: record };
  const minted = runNode(COMPANION, ['task-ticket', '--state-root', stateRoot, '--session', SESSION, '--args-file', join(scratch, 'agy-args-p1.txt'), '--write', '--json'], { cwd: repo, env });
  assert.equal(minted.status, 0, minted.stderr || minted.stdout);
  const { jobId } = JSON.parse(minted.stdout).ticket;
  const launched = runNode(COMPANION, ['task', '--state-root', stateRoot, '--session', SESSION, '--ticket', jobId, '--json'], { cwd: repo, env });
  assert.equal(launched.status, 0, launched.stderr || launched.stdout);
  assert.ok(await settleJobs(stateRoot));
  const dir = join(stateRoot, 'workspaces', workspaceKey(repo).key, 'jobs', jobId);
  assert.equal(readJson(join(dir, 'result.json')).outcome.state, 'completed', JSON.stringify(readJson(join(dir, 'result.json')).outcome));
  const calls = parseNdjson(readFileSync(join(record, 'calls.ndjson'), 'utf8'));
  const stream = calls.find((call) => call.kind === 'stream');
  for (const flag of ['--sandbox', '--settings']) assert.ok(!stream.argv.includes(flag), flag);
  assert.deepEqual(stream.argv.slice(stream.argv.indexOf('--mode'), stream.argv.indexOf('--mode') + 2), ['--mode', 'accept-edits']);
  const runEnv = calls.find((call) => call.kind === 'env' && call.argv.includes('--input-format'));
  assert.ok(runEnv.path.startsWith('/usr/bin:/bin:/usr/sbin:/sbin:'), runEnv.path);
});
