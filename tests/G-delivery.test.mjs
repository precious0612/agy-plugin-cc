// SPDX-License-Identifier: Apache-2.0
/** @file Checks background waits, JSON answers, job folders after a result view and the choice of the newest result. */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { waitSlice } from '../plugins/agy/scripts/lib/job-control-status.mjs';
import { waitLaunched } from '../plugins/agy/scripts/lib/job-wait.mjs';
import { resultPayload } from '../plugins/agy/scripts/lib/render-result.mjs';
import { BASE_MS, COMPANION, SESSIONS, jobIdOf, makeViewRoot, resultRecord, runView, writeJob } from './fixtures/state/G-view-fixtures.mjs';
import { startNode } from './helpers.mjs';

const deadPid = () => spawnSync(process.execPath, ['-e', '']).pid;
const args = (root, subcommand, ...rest) => [subcommand, '--state-root', root.stateRoot, '--session', SESSIONS.a, ...rest];

const finished = (root, offset, fields = {}) => {
  const id = jobIdOf('task', BASE_MS + offset, `a${String(offset).padStart(5, '0')}`);
  const dir = writeJob(root, { id, kind: 'task', sessionId: SESSIONS.a, createdMs: BASE_MS + offset, state: { state: 'completed', phase: 'done' }, result: resultRecord(id, 'task', fields) });
  return { id, dir };
};

test('--until-end waits past every shell timeout in one call; without it the slice stays below the shell timeout', () => {
  const total = 4 * 60 * 60 * 1000;
  assert.equal(waitSlice('60000', total, 0, true).callMs, total);
  assert.ok(waitSlice('60000', total, 0).callMs < 60_000);
});

test('--until-end needs --wait and a job id, and is no flag of the typed command', (t) => {
  const root = makeViewRoot(t);
  const { id } = finished(root, 1);
  for (const rest of [['--args', id, '--until-end'], ['--args', '', '--wait', '--until-end'], ['--args', `${id} --wait --until-end`]]) {
    const run = runView(root, args(root, 'status', ...rest));
    assert.equal(run.status, 1, rest.join(' '));
    assert.match(run.stderr, /^usage_error: /, rest.join(' '));
  }
});

test('a background wait ends with the status and the result of the job', async (t) => {
  const root = makeViewRoot(t);
  const id = jobIdOf('task', BASE_MS);
  const dir = writeJob(root, { id, kind: 'task', sessionId: SESSIONS.a, createdMs: BASE_MS, state: { state: 'running', phase: 'running' }, files: { heartbeat: '' } });
  const child = startNode(COMPANION, args(root, 'status', '--args', id, '--wait', '--until-end', '--poll-interval-ms', '100'), { cwd: root.repo, env: { ...process.env, HOME: root.home, BASH_DEFAULT_TIMEOUT_MS: '1000' } });
  const chunks = [];
  child.stdout.on('data', (chunk) => chunks.push(chunk));
  await new Promise((resolve) => setTimeout(resolve, 1500));
  assert.equal(child.exitCode, null, 'the call outlasts the shell timeout while the job runs');
  writeFileSync(join(dir, 'result.json'), JSON.stringify(resultRecord(id, 'task')));
  const state = JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8'));
  writeFileSync(join(dir, 'state.json'), JSON.stringify({ ...state, state: 'completed', phase: 'done' }));
  const code = await new Promise((resolve) => child.once('close', resolve));
  const text = Buffer.concat(chunks).toString('utf8');
  assert.equal(code, 0, text);
  assert.match(text, new RegExp(`^${id} \\| completed \\| rescue \\|`, 'm'));
  assert.match(text, /^# Agy Result$/m);
  assert.doesNotMatch(text, /^Next: /m, 'no further command is needed');
});

test('the shared launch wait returns the usage error when its new job folder vanishes', async (t) => {
  const root = makeViewRoot(t);
  const ms = Date.now();
  const id = jobIdOf('review', ms);
  const dir = writeJob(root, { id, kind: 'review', sessionId: SESSIONS.a, createdMs: ms });
  const waiting = waitLaunched(dir, id, { BASH_DEFAULT_TIMEOUT_MS: '1000' });
  rmSync(dir, { recursive: true });
  const { error } = await waiting;
  assert.deepEqual(error, { type: 'usage_error', message: `The record of job ${id} no longer exists. A retention limit or a removal by hand took it, so its result cannot be shown.` });
  assert.equal(existsSync(dir), false);
});

test('the shared launch wait leaves a file that replaced the job folder', async (t) => {
  const root = makeViewRoot(t);
  const ms = Date.now();
  const id = jobIdOf('review', ms);
  const dir = writeJob(root, { id, kind: 'review', sessionId: SESSIONS.a, createdMs: ms });
  const waiting = waitLaunched(dir, id, { BASH_DEFAULT_TIMEOUT_MS: '1000' });
  rmSync(dir, { recursive: true });
  writeFileSync(dir, 'manual replacement');
  const { error } = await waiting;
  assert.equal(error?.type, 'usage_error');
  assert.equal(readFileSync(dir, 'utf8'), 'manual replacement');
});

test('result --json holds the answer and the denied actions as untrusted data, and the typed --json works for all three views', (t) => {
  const root = makeViewRoot(t);
  const denials = [{ source: 'step', kind: 'approval_unavailable', action: 'command', target: 'npm test' }];
  const stored = denials.map((denial) => ({ ...denial, text: 'Raw delegate message' }));
  const { id } = finished(root, 1, { facts: { response: 'The parser drops the last token.', denials: stored } });
  const payload = JSON.parse(runView(root, args(root, 'result', '--args', `${id} --json`)).stdout);
  assert.equal(payload.outcome.state, 'completed');
  assert.equal(payload.untrusted.response, 'The parser drops the last token.');
  assert.deepEqual(payload.untrusted.denials, denials, 'a denial shows although agy exited with 0');
  assert.equal(JSON.parse(runView(root, args(root, 'status', '--args', '--json')).stdout).jobs[0].id, id);
  assert.equal(JSON.parse(runView(root, args(root, 'cancel', '--args', '--json')).stdout).ok, false);
});

test('finished-result JSON omits raw messages from task and run denials and preserves their other fields', () => {
  const denial = { source: 'step', kind: 'approval_unavailable', action: 'command', tool: 'Bash', target: 'npm test', label: 'approval needed', extra: false };
  const recorded = { ...denial, text: 'Raw delegate message' };
  for (const [kind, fields] of [
    ['task', { task: { denials: [recorded] }, facts: { denials: [] } }],
    ['review', { facts: { denials: [recorded] } }],
    ['seed', { facts: { denials: [recorded] } }],
  ]) {
    const result = { kind, ...fields };
    const view = { kind, state: 'completed' };
    assert.deepEqual(resultPayload(view, { result }).untrusted.denials, [denial], kind);
  }
  assert.equal(recorded.text, 'Raw delegate message');
});

test('result --json tells a cut or unrecorded field apart from an empty one', () => {
  const view = { id: 'task-x-000001', state: 'completed', failureClass: null };
  const outcome = { state: 'completed', failureClass: null };
  const whole = resultPayload(view, { result: { outcome, facts: { response: '', denials: [] } } });
  assert.deepEqual([whole.truncated, whole.untrusted.response, whole.untrusted.denials], [null, '', []]);
  const truncated = { maxChars: 1024, droppedFields: ['task', 'facts'] };
  const cut = resultPayload(view, { result: { outcome, truncated } });
  assert.deepEqual([cut.truncated, cut.untrusted.response, cut.untrusted.denials], [truncated, null, null]);
});

test('status, result --inject and result leave the file lists of finished job folders unchanged', (t) => {
  const root = makeViewRoot(t);
  const older = finished(root, 1);
  const newest = finished(root, 2);
  const folders = [older.dir, newest.dir];
  const before = folders.map((dir) => readdirSync(dir).sort());
  assert.equal(runView(root, args(root, 'status', '--args', newest.id)).status, 0);
  assert.match(runView(root, args(root, 'result', '--inject')).stdout, new RegExp(`^Newest finished job: ${newest.id}\\n`));
  assert.equal(runView(root, args(root, 'result', '--args', older.id)).status, 0);
  assert.deepEqual(folders.map((dir) => readdirSync(dir).sort()), before);
});

test('a typed --wait --json that ends at its slice names what the next line needs', (t) => {
  const root = makeViewRoot(t);
  const id = jobIdOf('task', BASE_MS);
  writeJob(root, { id, kind: 'task', sessionId: SESSIONS.a, createdMs: BASE_MS, state: { state: 'running', phase: 'running' }, files: { heartbeat: '' } });
  const run = runView(root, args(root, 'status', '--args', `${id} --wait --json`), { BASH_DEFAULT_TIMEOUT_MS: '1000' });
  const payload = JSON.parse(run.stdout);
  assert.deepEqual([payload.sliceEnded, payload.waitTimedOut, payload.remainingMs > 0], [true, false, true]);
  assert.ok(run.stdout.includes('"sliceEnded":true'), 'the command body looks for this text');
});

test('the injected result refuses to show an older result while a newer job ended without a record', (t) => {
  const root = makeViewRoot(t);
  const older = finished(root, 1);
  const lost = jobIdOf('review', BASE_MS + 1000);
  writeJob(root, { id: lost, kind: 'review', sessionId: SESSIONS.a, createdMs: BASE_MS + 1000, state: { state: 'running', worker: { pid: deadPid(), pgid: null, startedAt: 'x' } } });
  const injected = runView(root, args(root, 'result', '--inject'));
  assert.equal(injected.status, 0);
  assert.match(injected.stdout, new RegExp(`^Newer jobs ended without a recorded result: ${lost}\\.\nNewest finished job: ${older.id}\\n`));
  const line = JSON.parse(runView(root, args(root, 'result', '--args', '', '--json')).stdout);
  assert.deepEqual([line.job.id, line.job.failureClass], [lost, 'worker_lost'], 'the result line records the end and shows the newer job');
});
