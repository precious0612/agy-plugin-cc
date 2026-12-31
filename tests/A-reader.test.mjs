// SPDX-License-Identifier: Apache-2.0
/** @file Checks how the job reader handles due reaps, files changed during the worker probe, read-only calls, unreadable records, terminal evidence, failed launches and reaping without SessionEnd. */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { observe, observeJob, observeTicket } from '../plugins/agy/scripts/lib/job-reader.mjs';
import { makeTempDir } from './helpers.mjs';
import { alive, jobDirs, makeRuntime, readJson, runCompanion, waitFor } from './runtime-fixture.mjs';

const POSIX = process.platform !== 'win32';
const SESSION = '11111111-1111-4111-8111-111111111111';
const HOUR_MS = 3_600_000;

const deadPid = () => spawnSync(process.execPath, ['-e', ''], { stdio: 'ignore' }).pid;

const writeRecords = (dir, records) => {
  Object.entries(records).forEach(([name, value]) => writeFileSync(join(dir, name), typeof value === 'string' ? value : JSON.stringify(value)));
};

const jobFolder = (t, id, records) => {
  const root = makeTempDir(t);
  const workspace = join(root, 'workspaces', 'w');
  const dir = join(workspace, 'jobs', id);
  mkdirSync(dir, { recursive: true });
  writeRecords(dir, records);
  return { root, workspace, dir };
};

const request = (id, createdMs = Date.now() - 60_000) => ({ schemaVersion: 1, jobId: id, kind: 'review', sessionId: SESSION, createdAt: new Date(createdMs).toISOString() });

test('a reader writes reap.json with worker_lost for a dead worker and asks for the reaper', (t) => {
  const id = 'review-mit00000-aaaaaa';
  const { dir } = jobFolder(t, id, { 'request.json': request(id), 'state.json': { state: 'running', phase: 'agent' }, 'launch.json': { workerPid: deadPid() } });
  const observed = observeJob(dir, id, { write: true, identityRead: false });
  assert.deepEqual([observed.view.state, observed.view.failureClass, observed.wroteReap, observed.reapPending], ['failed', 'worker_lost', true, false]);
  assert.equal(readJson(join(dir, 'reap.json')).failureClass, 'worker_lost');
  const again = observeJob(dir, id, { write: true, identityRead: false });
  assert.equal(again.wroteReap, false);
});

test('a reader that may not write reports the due reap as pending and writes nothing', (t) => {
  const id = 'review-mit00000-bbbbbb';
  const { dir } = jobFolder(t, id, { 'request.json': request(id), 'state.json': { state: 'running', phase: 'agent' }, 'launch.json': { workerPid: deadPid() } });
  const before = readdirSync(dir).sort();
  const observed = observeJob(dir, id, { write: false, identityRead: false });
  assert.deepEqual([observed.reapPending, observed.wroteReap, observed.view.terminal], [true, false, false]);
  assert.deepEqual(readdirSync(dir).sort(), before);
});

test('Reader retry: an unreadable record shows its notice, reads nothing as empty and writes no terminal record', (t) => {
  const id = 'review-mit00000-cccccc';
  const { dir } = jobFolder(t, id, { 'request.json': request(id), 'state.json': '{"state": "runn', 'launch.json': { workerPid: deadPid() } });
  const observed = observeJob(dir, id, { write: true, identityRead: false });
  assert.deepEqual(observed.view.notices, ['record unreadable: state.json']);
  assert.equal(observed.reapPending, false);
  assert.equal(existsSync(join(dir, 'reap.json')), false);
});

test('Terminal evidence: a dead worker after result.json keeps its outcome, and reap.json beside result.json wins the view', (t) => {
  const id = 'review-mit00000-dddddd';
  const result = { schemaVersion: 1, outcome: { state: 'completed', failureClass: null } };
  const { dir } = jobFolder(t, id, { 'request.json': request(id), 'state.json': { state: 'running', phase: 'agent' }, 'launch.json': { workerPid: deadPid() }, 'result.json': result });
  const kept = observeJob(dir, id, { write: true, identityRead: false });
  assert.deepEqual([kept.view.state, kept.view.source, kept.wroteReap], ['completed', 'result', false]);
  assert.equal(existsSync(join(dir, 'reap.json')), false);
  writeFileSync(join(dir, 'reap.json'), JSON.stringify({ state: 'failed', failureClass: 'worker_lost' }));
  assert.deepEqual([observe(dir, id).view.state, observe(dir, id).view.source], ['failed', 'reap']);
  writeFileSync(join(dir, 'state.json'), JSON.stringify({ state: 'completed', phase: 'done' }));
  assert.deepEqual([observe(dir, id).view.state, observe(dir, id).view.source], ['completed', 'state']);
});

const completedResult = { schemaVersion: 1, outcome: { state: 'completed', failureClass: null } };

const observeAtProbe = (t, write, late, known = {}) => {
  const id = 'review-mit00000-hhhhhh';
  const { dir } = jobFolder(t, id, {
    'request.json': request(id),
    'state.json': { state: 'running', phase: 'agent' },
    'launch.json': { workerPid: process.pid },
  });
  const kill = t.mock.method(process, 'kill', () => {
    writeRecords(dir, late);
    throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' });
  });
  try {
    const observed = observeJob(dir, id, { write, identityRead: Boolean(known.workerIdentity) }, known);
    return { write, dir, observed };
  } finally {
    kill.mock.restore();
  }
};

for (const [state, stateFiles] of [
  ['unchanged', {}],
  ['completed', { 'state.json': { state: 'completed', phase: 'done' } }],
  ['damaged', { 'state.json': '{' }],
]) {
  for (const [result, resultFiles] of [
    ['missing', {}],
    ['completed', { 'result.json': completedResult }],
    ['damaged', { 'result.json': '{' }],
  ]) {
    test(`Reader probe: ${state} state.json and ${result} result.json`, (t) => {
      const late = { ...stateFiles, ...resultFiles };
      const observations = [true, false].map((write) => observeAtProbe(t, write, late));
      for (const { write, dir, observed } of observations) {
        const { view, records, wroteReap, reapPending } = observed;
        const path = join(dir, 'reap.json');
        if (state === 'unchanged' && result === 'missing') {
          assert.deepEqual([wroteReap, reapPending], [write, !write]);
          if (write) {
            assert.deepEqual([view.state, view.failureClass], ['failed', 'worker_lost']);
            assert.equal(readJson(path).evidence.workerPid, process.pid);
          } else {
            assert.equal(existsSync(path), false);
          }
          continue;
        }
        assert.equal(existsSync(path), false, 'no reap.json');
        assert.deepEqual([wroteReap, reapPending], [false, false]);
        if (state === 'completed' || result === 'completed') {
          assert.deepEqual([view.state, view.terminal, view.source], ['completed', true, state === 'completed' ? 'state' : 'result']);
        } else {
          assert.equal(view.terminal, false);
        }
        if (result === 'completed') assert.deepEqual(records.result, completedResult);
        const unreadable = Object.keys(late).filter((name) => late[name] === '{');
        assert.deepEqual(records.unreadable.toSorted(), unreadable.toSorted());
      }
    });
  }
}

test('Reader launch: a worker pid appears after the first read of a queued job', (t) => {
  const id = 'review-mit00000-iiiiii';
  const observations = [true, false].map((write) => {
    const now = Date.now();
    const { dir } = jobFolder(t, id, { 'request.json': request(id, now - 60_000), 'state.json': { state: 'queued' } });
    // WHY: without a recorded pid the reader skips the probe, but it still asks for the time after reading the files.
    const observed = observeJob(dir, id, { write, identityRead: false }, {
      get nowMs() {
        writeRecords(dir, { 'launch.json': { workerPid: process.pid } });
        return now;
      },
    });
    return { dir, observed };
  });
  for (const { dir, observed } of observations) {
    assert.equal(existsSync(join(dir, 'reap.json')), false, 'no reap.json');
    assert.deepEqual([observed.wroteReap, observed.reapPending, observed.view.terminal], [false, false, false]);
    assert.equal(observed.view.workerPid, process.pid);
  }
});

test('Reader probe: a late cancel.json makes the reader write a cancelled reap.json', (t) => {
  const cancel = { schemaVersion: 1, requestedAt: new Date().toISOString(), requestedBy: SESSION };
  const { dir, observed } = observeAtProbe(t, true, { 'cancel.json': cancel });
  const reap = readJson(join(dir, 'reap.json'));
  assert.deepEqual([reap.state, reap.failureClass], ['cancelled', null], 'reap.json records the cancel');
  assert.equal(observed.wroteReap, true);
  assert.deepEqual([observed.view.state, observed.view.source], ['cancelled', 'reap']);
});

test('Reader probe: a late result.json stands when the worker identity is the same', (t) => {
  const { dir, observed } = observeAtProbe(t, true, { 'result.json': completedResult }, { workerIdentity: 'same' });
  assert.equal(existsSync(join(dir, 'reap.json')), false, 'no reap.json');
  assert.deepEqual([observed.view.state, observed.view.terminal, observed.view.source], ['completed', true, 'result']);
});

test('the reader folds the live entry and reads a conversation lease of an ended job as held', (t) => {
  const id = 'task-mit00000-eeeeee';
  const { root, workspace, dir } = jobFolder(t, id, {
    'request.json': { ...request(id), kind: 'task' },
    'state.json': { state: 'completed', phase: 'done', conversationId: 'conv-1' },
    'result.json': { outcome: { state: 'completed' } },
  });
  mkdirSync(join(workspace, 'leases'));
  writeFileSync(join(workspace, 'leases', 'conversation-conv-1.json'), JSON.stringify({ name: 'conversation-conv-1', jobId: id }));
  mkdirSync(join(root, 'live'));
  writeFileSync(join(root, 'live', `${id}.json`), JSON.stringify({ jobId: id }));
  assert.equal(observeJob(dir, id, { write: false, identityRead: false }).view.conversationLease, 'held');
  assert.equal(observeJob(dir, id, { write: false, identityRead: false }, { workerIdentity: 'other' }).view.state, 'completed');
});

const ticketOf = (jobId, { mintedMs, expiresMs }) => ({
  schemaVersion: 1,
  jobId,
  sessionId: SESSION,
  workspaceKey: 'w',
  mintedAt: new Date(mintedMs).toISOString(),
  expiresAt: new Date(expiresMs).toISOString(),
  request: { kind: 'task', profile: 'task-write', wait: false },
  followUp: null,
});

test('Failed launch: a consumed ticket shows as launching until its expiry plus 30 s, then a reader creates its folder with launch_failed', (t) => {
  const workspace = join(makeTempDir(t), 'workspaces', 'w');
  mkdirSync(workspace, { recursive: true });
  const now = Date.now();
  const ticket = ticketOf('task-mit00000-ffffff', { mintedMs: now - 20 * 60_000, expiresMs: now - 10 * 60_000 + 40_000 });
  const launching = observeTicket(workspace, { state: 'consumed', ticket }, { write: true }, Date.parse(ticket.expiresAt) + 20_000);
  assert.deepEqual([launching.view.state, launching.view.source], ['launching', 'ticket']);
  assert.equal(existsSync(join(workspace, 'jobs')), false);
  const readOnly = observeTicket(workspace, { state: 'consumed', ticket }, { write: false }, Date.parse(ticket.expiresAt) + 31_000);
  assert.equal(readOnly.reapPending, true);
  assert.equal(existsSync(join(workspace, 'jobs')), false);
  const failed = observeTicket(workspace, { state: 'consumed', ticket }, { write: true }, Date.parse(ticket.expiresAt) + 31_000);
  assert.deepEqual([failed.view.state, failed.view.failureClass, failed.view.sessionId, failed.view.kind], ['failed', 'launch_failed', SESSION, 'task']);
  const dir = join(workspace, 'jobs', ticket.jobId);
  assert.equal(readJson(join(dir, 'request.json')).ticketId, ticket.jobId);
  assert.equal(readJson(join(dir, 'reap.json')).failureClass, 'launch_failed');
  const later = observeTicket(workspace, { state: 'consumed', ticket }, { write: true }, Date.parse(ticket.expiresAt) + HOUR_MS);
  assert.equal(later.view.failureClass, 'launch_failed');
  const fresh = ticketOf('task-mit00000-gggggg', { mintedMs: now, expiresMs: now + 10 * 60_000 });
  assert.equal(observeTicket(workspace, { state: 'pending', ticket: fresh }, { write: true }, now).view.state, 'awaiting-launch');
  assert.equal(observeTicket(workspace, { state: 'pending', ticket: fresh }, { write: true }, now + HOUR_MS).view.state, 'expired');
  assert.equal(existsSync(join(workspace, 'jobs', fresh.jobId)), false);
});

test('Reaping without SessionEnd: after a killed worker the next status read writes reap.json', { skip: !POSIX }, async (t) => {
  const runtime = makeRuntime(t, { fixture: '1.5.20/review-schema-sp07', extra: { FAKE_AGY_DELAY_MS: '1500' } });
  const launched = runCompanion(runtime, ['review', '--state-root', runtime.stateRoot, '--session', SESSION, '--args', '--background', '--json']);
  assert.equal(launched.status, 0, launched.stderr);
  const [dir] = jobDirs(runtime.stateRoot);
  const pgid = await waitFor(() => readJson(join(dir, 'state.json'))?.agy?.pgid, 10_000);
  assert.ok(pgid, 'agy is running');
  const { workerPid } = readJson(join(dir, 'launch.json'));
  process.kill(workerPid, 'SIGKILL');
  assert.ok(await waitFor(() => !alive(workerPid), 5000));
  const id = dir.split(/[\\/]/).at(-1);
  const sandboxed = observeJob(dir, id, { write: false, identityRead: false });
  assert.deepEqual([sandboxed.reapPending, existsSync(join(dir, 'reap.json'))], [true, false]);
  const observed = observeJob(dir, id, { write: true, identityRead: false });
  assert.deepEqual([observed.wroteReap, observed.view.failureClass], [true, 'worker_lost']);
  try {
    process.kill(-pgid, 'SIGKILL');
  } catch (error) {
    assert.equal(error.code, 'ESRCH');
  }
  assert.ok(await waitFor(() => !alive(pgid), 5000), 'the orphaned agy group has ended');
});
