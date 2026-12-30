// SPDX-License-Identifier: Apache-2.0
/** @file Checks the worker against the fake agy where a fault used to end it or to lose a record: odd conversation ids, vanished roots, failed identity reads, failed steps after the drain, oversized results and capped logs. */

import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { test } from 'node:test';
import { createStartRecord, readStartRecords } from '../plugins/agy/scripts/lib/state-sessions.mjs';
import { openRoot } from '../plugins/agy/scripts/lib/state.mjs';
import { wantsSameLease } from '../plugins/agy/scripts/lib/worker.mjs';
import { POSIX, SESSION, bRuntime, callsOf, launchReview, ledgerOf, settleLeaks, terminalResult } from './B-hermetic.test.mjs';
import { FIXTURES, REPO_ROOT, parseNdjson } from './helpers.mjs';
import { alive, jobDirs, readJson, runCompanion, waitFor } from './runtime-fixture.mjs';

const FAST = Object.freeze({
  heartbeatMs: 200,
  'census.otherMs': 1000,
  'census.commandWorkMs': 400,
  'census.survivorRecheckMs': 300,
  interruptGraceMs: 1000,
  terminateGraceMs: 800,
  descendantGraceMs: 800,
  containmentWaitMs: 1500,
  pipeDrainMs: 1000,
});
const FAULTS = join(REPO_ROOT, 'tests', 'fixtures', 'fix-G1-runtime-faults.mjs');
const RESULT_RECORD_BYTES = 16 * 1024 * 1024;

const startTask = (runtime, text) => {
  const scratch = join(runtime.base, 'scratch');
  mkdirSync(scratch, { recursive: true });
  openRoot(runtime.stateRoot, { create: true });
  if (readStartRecords(runtime.stateRoot, SESSION).length === 0) {
    createStartRecord(runtime.stateRoot, SESSION, { schemaVersion: 1, sessionId: SESSION, source: 'startup', transcriptPath: null, scratchpadDir: scratch, cwd: runtime.repo, workspaceKey: null, hostPid: process.pid, at: new Date().toISOString() });
  }
  const file = join(scratch, `agy-args-${Math.random().toString(36).slice(2, 10)}.txt`);
  writeFileSync(file, text);
  const minted = runCompanion(runtime, ['task-ticket', '--state-root', runtime.stateRoot, '--session', SESSION, '--args-file', file, '--write', '--json']);
  assert.equal(minted.status, 0, minted.stdout + minted.stderr);
  const jobId = JSON.parse(minted.stdout).ticket.jobId;
  const launched = runCompanion(runtime, ['task', '--state-root', runtime.stateRoot, '--session', SESSION, '--ticket', jobId, '--json']);
  assert.equal(launched.status, 0, launched.stdout + launched.stderr);
  return { jobId, dir: jobDirs(runtime.stateRoot).find((candidate) => candidate.endsWith(jobId)) };
};

const FLUSHING_AGY = join(REPO_ROOT, 'tests', 'fixtures', 'fix-G1-flushing-agy.mjs');

// WHY: the shared fake ends before a large pipe write flushes on macOS, so the large-output runs use a stand-in that waits for its pipes.
const taskScenario = (runtime, change) => {
  const scenario = JSON.parse(readFileSync(join(FIXTURES, '1.5.20', 'D-t1-inside-write.json'), 'utf8'));
  const path = join(runtime.base, 'task-scenario.json');
  const stream = scenario.stream.map((event) => event.event === 'init'
    ? { ...event, init: { ...event.init, permission_mode: 'proceed-in-sandbox' } }
    : event);
  writeFileSync(path, JSON.stringify(change({ ...scenario, stream })));
  Object.assign(runtime.env, { AGYCC_AGY_PATH: FLUSHING_AGY, FIX_G1_SCENARIO: path });
};

test('a fresh write task whose init names a conversation id that cannot name a lease file ends classified, without the lease', { skip: !POSIX }, async (t) => {
  const runtime = bRuntime(t, { fixture: '1.5.20/D-t1-inside-write', mode: null, shorter: FAST, extra: { FAKE_AGY_CONVERSATION_ID: 'conv id with spaces' } });
  const { dir } = startTask(runtime, 'fix it');
  const result = await terminalResult(dir, 15_000);
  assert.equal(result.outcome.state, 'completed');
  assert.ok(readJson(join(dir, 'drain.json')).failures.some((failure) => failure.check === 'conversation_lease'));
  assert.deepEqual(await settleLeaks(runtime), []);
});

test('a removed data folder with the production heartbeat ends agy and its tool process, and the worker exits', { skip: !POSIX }, async (t) => {
  const { heartbeatMs, ...production } = FAST;
  const runtime = bRuntime(t, { fixture: '1.5.25/B-tool-group', shorter: production });
  const { dir } = launchReview(runtime);
  assert.ok(await waitFor(() => ledgerOf(dir).some((entry) => entry.origin === 'tool'), 20_000), 'the tool process is in the ledger');
  const { workerPid } = readJson(join(dir, 'launch.json'));
  const agyPid = readJson(join(dir, 'state.json')).agy.pid;
  const toolPid = callsOf(runtime).find((call) => call.kind === 'child').pid;
  rmSync(runtime.data, { recursive: true, force: true });
  assert.ok(await waitFor(() => !alive(agyPid) && !alive(toolPid), 10_000), 'agy and its tool process end');
  assert.ok(await waitFor(() => !alive(workerPid), 10_000), 'the worker exits');
  assert.deepEqual(await settleLeaks(runtime), []);
});

test('after three failed identity reads at the spawn, the census fills the agy run record of state.json', { skip: process.platform !== 'darwin' }, async (t) => {
  const runtime = bRuntime(t, { fixture: '1.5.20/review-schema-sp07', mode: null, shorter: FAST, extra: { FAKE_AGY_DELAY_MS: '300', NODE_OPTIONS: `--import=${FAULTS}`, FIX_G1_IDENTITY_FAILS: '3' } });
  const { dir } = launchReview(runtime);
  await terminalResult(dir);
  const agy = readJson(join(dir, 'state.json')).agy;
  assert.equal(typeof agy.startedAt, 'string', 'the start time of agy is recorded');
  assert.equal(typeof agy.command, 'string', 'the command name of agy is recorded');
  assert.deepEqual(await settleLeaks(runtime), []);
});

test('a step that fails after the drain sends no signal to the number that agy held', { skip: !POSIX }, async (t) => {
  const runtime = bRuntime(t, { fixture: '1.5.20/review-schema-sp07', mode: null, shorter: FAST, extra: { FAKE_AGY_DELAY_MS: '300' } });
  const kills = join(runtime.base, 'kills.ndjson');
  Object.assign(runtime.env, { NODE_OPTIONS: `--import=${FAULTS}`, FIX_G1_KILL_LOG: kills });
  const { dir } = launchReview(runtime);
  // WHY: a folder in place of stderr.log makes the read after the drain fail, which takes the worker's error path.
  mkdirSync(join(dir, 'stderr.log'));
  const { workerPid } = readJson(join(dir, 'launch.json'));
  assert.ok(await waitFor(() => !alive(workerPid), 20_000), 'the worker ends');
  assert.match(readFileSync(join(dir, 'worker.log'), 'utf8'), /EISDIR/);
  const agyPid = readJson(join(dir, 'state.json')).agy.pid;
  const signals = parseNdjson(readFileSync(kills, 'utf8')).filter((call) => call.signal !== 0 && Math.abs(call.pid) === agyPid);
  assert.deepEqual(signals, [], 'no signal reached agy or its group');
  assert.deepEqual(await settleLeaks(runtime), []);
});

// WHY: a long pipe drain lets the worker read the whole large output after agy's exit.
const { pipeDrainMs, ...LONG_DRAIN } = FAST;

test('a task response above the result bound gives a readable result.json within the bound, with the cut named', { skip: !POSIX }, async (t) => {
  const runtime = bRuntime(t, { fixture: '1.5.20/D-t1-inside-write', mode: null, shorter: LONG_DRAIN });
  const response = 'r'.repeat(5_000_000);
  taskScenario(runtime, (scenario) => ({ ...scenario, stream: scenario.stream.map((event) => (event.event === 'result' ? { ...event, result: { ...event.result, response } } : event)) }));
  const { dir, jobId } = startTask(runtime, 'fix it');
  await terminalResult(dir, 60_000);
  assert.ok(statSync(join(dir, 'result.json')).size <= RESULT_RECORD_BYTES, 'result.json stays within the reader bound');
  const result = readJson(join(dir, 'result.json'));
  assert.equal(result.outcome.state, 'completed');
  assert.ok(Number.isInteger(result.truncated?.maxChars) && result.truncated.maxChars < response.length);
  assert.match(result.facts.response, /characters cut to fit the result record\]$/);
  const shown = runCompanion(runtime, ['result', '--state-root', runtime.stateRoot, '--session', SESSION, '--args', jobId]);
  assert.doesNotMatch(shown.stdout, /No result was recorded|record unreadable/);
  assert.deepEqual(await settleLeaks(runtime), []);
});

test('stderr lines past the cap of stderr.log are counted in state.json and result.json', { skip: !POSIX }, async (t) => {
  const runtime = bRuntime(t, { fixture: '1.5.20/D-t1-inside-write', mode: null, shorter: LONG_DRAIN });
  const lines = Array.from({ length: 1_300 }, (_, n) => `jetski: progress line ${String(n).padStart(6, '0')} ${'p'.repeat(1000)}`);
  taskScenario(runtime, (scenario) => ({ ...scenario, stderr: `${lines.join('\n')}\n` }));
  const { dir } = startTask(runtime, 'fix it');
  const result = await terminalResult(dir, 60_000);
  const kept = readFileSync(join(dir, 'stderr.log'), 'utf8').split('\n').filter(Boolean).length;
  assert.ok(kept < lines.length, 'the cap kept the head of stderr only');
  assert.equal(result.dropped.stderr, lines.length - kept, 'result.json counts every line that the cap left out');
  assert.equal(result.dropped.events, 0);
  assert.ok(await waitFor(() => readJson(join(dir, 'state.json'))?.dropped?.stderr === lines.length - kept, 5000), 'state.json carries the count');
  assert.deepEqual(await settleLeaks(runtime), []);
});

test('a waiting job wants the lease of its own key: transfer and conversation keys never queue behind another key', () => {
  assert.equal(wantsSameLease({ lease: 'transfer', key: 'key-a' }, { kind: 'transfer', key: 'key-b' }), false);
  assert.equal(wantsSameLease({ lease: 'transfer', key: 'key-a' }, { kind: 'transfer', key: 'key-a' }), true);
  assert.equal(wantsSameLease({ lease: 'conversation', key: 'c-1' }, { kind: 'conversation', key: 'c-2' }), false);
  assert.equal(wantsSameLease({ lease: 'transfer' }, { kind: 'transfer', key: 'key-a' }), false, 'a wait without a recorded key names no key');
  assert.equal(wantsSameLease({ lease: 'run-slot', key: null }, { kind: 'run-slot', key: null }), true, 'run slots form one pool');
  assert.equal(wantsSameLease({ lease: 'write-slot', key: null }, { kind: 'write-slot', key: null }), true);
  assert.equal(wantsSameLease({ lease: 'write-slot', key: null }, { kind: 'run-slot', key: null }), false);
  assert.equal(wantsSameLease(undefined, { kind: 'run-slot', key: null }), false);
});
