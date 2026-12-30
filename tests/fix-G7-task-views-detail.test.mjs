// SPDX-License-Identifier: Apache-2.0
/** @file Checks the job details that the task views show: the recorded placement, the inside paths whose names start with two dots, and the stderr tail that is masked before any cut. */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, sep } from 'node:path';
import process from 'node:process';
import { test } from 'node:test';
import { toFacts } from '../plugins/agy/scripts/lib/agy-events.mjs';
import { buildWindow, markOf, takeMark } from '../plugins/agy/scripts/lib/gate-window.mjs';
import { PROVIDERS } from '../plugins/agy/scripts/lib/handlers/status.mjs';
import * as status from '../plugins/agy/scripts/lib/handlers/status.mjs';
import { jobDetail } from '../plugins/agy/scripts/lib/job-control-status.mjs';
import { resolveStepPath, taskCensus } from '../plugins/agy/scripts/lib/kind-task.mjs';
import { redact } from '../plugins/agy/scripts/lib/redact.mjs';
import { createStartRecord } from '../plugins/agy/scripts/lib/state-sessions.mjs';
import { openRoot } from '../plugins/agy/scripts/lib/state.mjs';
import { SESSIONS, captureRun, jobIdOf, makeViewRoot, resultRecord, writeJob } from './fixtures/state/G-view-fixtures.mjs';
import { forAll, randomString } from './generators.mjs';
import { REPO_ROOT, makeTempDir } from './helpers.mjs';
import { jobDirs, makeRuntime, readJson, runCompanion, waitFor } from './runtime-fixture.mjs';

const sha256 = (text) => createHash('sha256').update(text).digest('hex');

test('M3-task-and-views#8: the job detail takes the placement that request.json records, in object and in string form', () => {
  assert.equal(jobDetail('review', { request: { placement: { kind: 'no_sandbox', rule: 7 } }, state: { state: 'completed' } }).placement, 'no_sandbox');
  assert.equal(jobDetail('gate', { request: { placement: 'hook' } }).placement, 'hook');
  assert.equal(jobDetail('task', { request: {}, state: { placement: { kind: 'in_sandbox' } } }).placement, 'in_sandbox', 'a state record still names a placement');
  assert.equal(jobDetail('task', { request: {} }).placement, null);
});

test('M3-task-and-views#8: the single-job view prints the placement of request.json', async (t) => {
  const root = makeViewRoot(t);
  const id = jobIdOf('review', Date.now() - 60_000, 'plc001');
  writeJob(root, { id, kind: 'review', sessionId: SESSIONS.a, createdMs: Date.now() - 60_000, request: { placement: { kind: 'in_sandbox', rule: 3 } }, state: { state: 'completed', phase: 'done' }, result: resultRecord(id, 'review') });
  const shown = await captureRun(() => status.run({ 'state-root': root.stateRoot, session: SESSIONS.a, args: id }, {}, PROVIDERS), root.repo);
  assert.equal(shown.code, 0, shown.stderr);
  assert.match(shown.stdout, /^Placement: in_sandbox$/m);
});

test('M3-task-and-views#6: a step path whose first segment starts with two dots stays inside the root; .. and ../ stay outside', (t) => {
  const root = makeTempDir(t);
  for (const named of ['..notes.md', '..env', join('..cache', 'a.txt'), '...', join('src', '..x')]) {
    assert.deepEqual(resolveStepPath(named, root, root), { path: named.split(sep).join('/'), outside: false }, named);
    assert.equal(resolveStepPath(join(root, named), root, root).outside, false, `${named} as an absolute path`);
  }
  for (const named of ['..', join('..', 'sibling'), join('..', '..', 'x')]) assert.equal(resolveStepPath(named, root, root).outside, true, named);
  forAll(300, 7_106, (random) => {
    const name = `..${randomString(random, 'abcxyz.-_0123456789', 12) || 'x'}`;
    assert.deepEqual(resolveStepPath(name, root, root), { path: name, outside: false }, name);
    assert.equal(resolveStepPath(join('..', name), root, root).outside, true, `../${name}`);
  });
  const census = taskCensus([{ stepIndex: 1, name: 'view_file', toolClass: 'read', lastState: 'done', open: false, path: '..notes.md' }], [], root, root);
  assert.deepEqual([census.steps[0].path, census.steps[0].outside], ['..notes.md', false]);
});

test('M3-task-and-views#6: the gate window attributes a job write to an inside path whose name starts with two dots', async (t) => {
  const base = makeTempDir(t);
  const repo = join(base, 'repo');
  mkdirSync(repo);
  const git = (...args) => {
    const run = spawnSync('git', ['-c', 'user.email=gate@example.invalid', '-c', 'user.name=gate', ...args], { cwd: repo, env: { ...process.env, HOME: base, GIT_CONFIG_NOSYSTEM: '1' }, encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr);
  };
  git('init', '-q');
  writeFileSync(join(repo, 'a.txt'), 'a\n');
  git('add', '-A');
  git('commit', '-qm', 'base');
  const taken = await takeMark(repo, 30_000);
  assert.ok(taken.ok, taken.problem);
  const turnMark = markOf(taken.snapshot, new Date().toISOString(), 'Stop');
  writeFileSync(join(repo, '..notes.md'), 'written by the job\n');
  const job = { jobId: 'task-1', running: false, startedAt: turnMark.at, endedAt: new Date().toISOString(), writes: [{ path: join(repo, '..notes.md'), digest: sha256('written by the job\n') }], drift: null, changedPaths: [] };
  const built = await buildWindow(repo, turnMark, [job]);
  assert.ok(built.ok, built.problem);
  assert.deepEqual(built.build.window.jobPaths, [{ path: '..notes.md', jobId: 'task-1' }]);
  assert.deepEqual(built.build.window.paths.map((entry) => entry.path), []);
});

// WHY: a synthetic credential stands in for a real one, so a failing assertion prints no real secret.
const VALUE = 'Zq8x7Lm2Pp9wQe4RtY6u';
const STORED_TAIL = 8192;

// WHY: the adapter joins the stderr lines without a final line break, and the last 8,192 characters of that text start at VALUE, which a cut before the mask separates from its scheme; five long web tokens after it shrink under the mask.
const edgeText = () => {
  const jwt = `eyJhbGciOiJSUzI1NiJ9.eyJ${'a'.repeat(900)}.${'s'.repeat(300)}`;
  const after = Array.from({ length: 5 }, () => `E1213 rejected id token ${jwt}`).join('\n');
  const need = STORED_TAIL - VALUE.length - 1 - (after.length + 1);
  const lines = [...Array.from({ length: 60 }, (_, index) => `I1213 startup ${index} ${'x'.repeat(200)}`), `E1213 request header Authorization: Bearer ${VALUE}`, `${'f'.repeat(need)}\n${after}`];
  return lines.join('\n');
};

const tailOf = (stderr) => toFacts({ events: [], exit: { code: 3, signal: null }, decodeFailures: 0, stderrTail: stderr, agyVersion: '1.5.20', drain: null }).stderrTail;

test('GAP2#2: the stored stderr tail is masked before its cut and starts at a line start', () => {
  const stderr = edgeText();
  assert.ok(stderr.slice(-STORED_TAIL).startsWith(VALUE), 'the fixture puts the cut at the credential');
  const tail = tailOf(stderr);
  assert.ok(tail.length <= STORED_TAIL);
  assert.ok(!tail.includes(VALUE), 'no part of the credential survives the cut');
  assert.ok(!redact(tail, null).text.includes(VALUE), 'the view mask finds nothing left to mask');
  assert.match(tail, /\[REDACTED:web_token\]/);
  const maskedLines = new Set(redact(stderr, null).text.split('\n'));
  assert.ok(maskedLines.has(tail.split('\n')[0]), 'the tail starts with a whole line');
});

test('GAP2#2: at every cut alignment the stored tail holds no fragment of a token that the view mask cannot see', () => {
  forAll(120, 2_202, (random) => {
    const token = () => randomString(random, 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-', 175).padEnd(175, 'Q');
    const lines = Array.from({ length: 80 }, (_, index) => `I1213 call ${index} Authorization: Bearer ya29.${token()}`);
    const padding = ' '.repeat(Math.floor(random() * 264));
    const tail = tailOf(`${lines.join('\n')}\n${padding}\n`);
    const leaked = redact(tail, null).text.match(/[A-Za-z0-9_-]{30,}/g) ?? [];
    assert.deepEqual(leaked, [], `padding ${padding.length}`);
  });
});

test('GAP2#2: a rescue run whose stderr cut falls at a credential renders a result without that credential', async (t) => {
  const fixture = JSON.parse(readFileSync(join(REPO_ROOT, 'tests', 'fixtures', 'agy', '1.5.20', 'D-t1-inside-write.json'), 'utf8'));
  const scenarioDir = makeTempDir(t);
  const scenarioPath = join(scenarioDir, 'scenario.json');
  writeFileSync(scenarioPath, JSON.stringify({ ...fixture, exit: 3, stderr: `${edgeText()}\n` }));
  const runtime = makeRuntime(t, { fixture: '1.5.20/D-t1-inside-write', extra: { GEMINI_API_KEY: '', AGY_ADC_AUTH: '', FAKE_AGY_SCENARIO: scenarioPath } });
  const session = '11111111-1111-4111-8111-111111111111';
  const scratch = join(runtime.base, 'scratch');
  mkdirSync(scratch);
  openRoot(runtime.stateRoot, { create: true });
  createStartRecord(runtime.stateRoot, session, { schemaVersion: 1, sessionId: session, source: 'startup', transcriptPath: null, scratchpadDir: scratch, cwd: runtime.repo, workspaceKey: null, hostPid: process.pid, at: new Date().toISOString() });
  const argsFile = join(scratch, 'agy-args-stderredge.txt');
  writeFileSync(argsFile, 'fix the parser');
  const ticketed = runCompanion(runtime, ['task-ticket', '--state-root', runtime.stateRoot, '--session', session, '--args-file', argsFile, '--fresh', '--write', '--json']);
  assert.equal(ticketed.status, 0, ticketed.stderr + ticketed.stdout);
  const jobId = JSON.parse(ticketed.stdout).ticket.jobId;
  const launched = runCompanion(runtime, ['task', '--state-root', runtime.stateRoot, '--session', session, '--ticket', jobId, '--json']);
  assert.equal(launched.status, 0, launched.stderr + launched.stdout);
  const dirOf = () => jobDirs(runtime.stateRoot).find((dir) => dir.endsWith(jobId));
  assert.ok(await waitFor(() => dirOf() && existsSync(join(dirOf(), 'result.json')), 60_000), 'the job ended');
  await waitFor(() => !existsSync(join(runtime.stateRoot, 'live', `${jobId}.json`)), 15_000);
  const stored = readJson(join(dirOf(), 'result.json')).facts.stderrTail;
  assert.ok(!stored.includes(VALUE), 'result.json keeps no part of the credential');
  const shown = runCompanion(runtime, ['result', '--state-root', runtime.stateRoot, '--session', session, '--args', jobId]);
  assert.equal(shown.status, 0, shown.stderr);
  assert.ok(shown.stdout.includes('stderr tail:'), 'the result shows the stderr tail');
  assert.ok(!shown.stdout.includes(VALUE), 'the rendered result shows no part of the credential');
});
