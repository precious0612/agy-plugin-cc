// SPDX-License-Identifier: Apache-2.0
/** @file Checks how the cancel handler writes the cancel record, waits for acknowledgment, handles a dead worker and late job records, revokes tickets, handles consumed tickets and stops at the sandbox. */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { dirname, join } from 'node:path';
import process from 'node:process';
import { test } from 'node:test';
import { CANCEL_PROVIDERS, run } from '../plugins/agy/scripts/lib/handlers/cancel.mjs';
import { usageError } from '../plugins/agy/scripts/lib/handlers/cli-contract.mjs';
import { BASE_MS, SESSIONS, captureRun, jobIdOf, makeViewRoot, readJsonIf, resultRecord, runView, writeJob } from './fixtures/state/G-view-fixtures.mjs';

const POSIX = process.platform !== 'win32';
const ROOT_USER = POSIX && process.getuid() === 0;

// WHY: the store package owns the cancel selection; this double takes the named id or the only active job of the call.
const pickTarget = (views, lineage, reference) => {
  const view = reference ? views.find((entry) => entry.id === reference) : views.find((entry) => !entry.terminal);
  return view ? { ok: true, view, notices: [] } : { ok: false, error: usageError('No active job.') };
};

const cancelProviders = (overrides = () => ({})) => {
  const calls = { reaper: [], revoke: [], reaped: [] };
  const providers = {
    ...CANCEL_PROVIDERS,
    cancelTarget: pickTarget,
    startReaper: (root, key, id) => {
      calls.reaper.push(id);
      return { started: true, requested: false };
    },
    ackWaitMs: 300,
    ...overrides(calls),
  };
  return { providers, calls };
};

const cancel = (root, providers, args = '') => captureRun(() => run({ 'state-root': root.stateRoot, session: SESSIONS.a, args }, {}, providers), root.repo);

const runningJob = (root, fields = {}) => {
  const id = jobIdOf('task', BASE_MS);
  const dir = writeJob(root, { id, kind: 'task', sessionId: SESSIONS.a, createdMs: BASE_MS, state: { state: 'running', phase: 'running', ...fields } });
  return { id, dir };
};

test('Cancel on POSIX (handler part): cancel writes cancel.json with the requesting session, and an acknowledgment within the wait starts no reaper', async (t) => {
  const root = makeViewRoot(t);
  const { id, dir } = runningJob(root);
  const { providers, calls } = cancelProviders(() => ({ ackWaitMs: 2000 }));
  setTimeout(() => {
    const state = JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8'));
    writeFileSync(join(dir, 'state.json'), JSON.stringify({ ...state, cancelAcknowledgedAt: new Date().toISOString() }));
  }, 150);
  const started = Date.now();
  const output = await cancel(root, providers, id);
  assert.equal(output.code, 0, output.stderr);
  assert.ok(Date.now() - started < 2000, 'the acknowledgment ends the wait');
  const record = readJsonIf(join(dir, 'cancel.json'));
  assert.equal(record.requestedBy, SESSIONS.a);
  assert.ok(Date.parse(record.requestedAt) > 0);
  assert.deepEqual(calls.reaper, []);
  assert.equal(output.stdout, `# Cancel\nCancel requested for ${id} (rescue). Phase: stopping.\nOwner: this session\nCheck /agy:status ${id} for the terminal state.\n`);
});

test('Cancel takeover (handler part): no acknowledgment within the wait starts the reaper for the job', async (t) => {
  const root = makeViewRoot(t);
  const { id } = runningJob(root);
  const { providers, calls } = cancelProviders();
  const output = await cancel(root, providers, id);
  assert.equal(output.code, 0, output.stderr);
  assert.deepEqual(calls.reaper, [id]);
});

test('Cancel with a dead worker (handler part): cancel writes reap.json with cancelled within 2 s and starts the reaper', async (t) => {
  const root = makeViewRoot(t);
  const dead = spawnSync(process.execPath, ['-e', '']).pid;
  const { id, dir } = runningJob(root, { worker: { pid: dead, pgid: null, startedAt: 'x' } });
  const { providers, calls } = cancelProviders();
  const started = Date.now();
  const output = await cancel(root, providers, id);
  assert.ok(Date.now() - started < 2000);
  assert.equal(output.code, 0, output.stderr);
  const reap = readJsonIf(join(dir, 'reap.json'));
  assert.deepEqual([reap.state, reap.failureClass], ['cancelled', null]);
  assert.ok(existsSync(join(dir, 'cancel.json')), 'cancel.json comes first');
  assert.deepEqual(calls.reaper, [id]);
});

test('Cancel chain: a job with result.json keeps its outcome; a dead worker then gets no reap.json from the cancel', async (t) => {
  const root = makeViewRoot(t);
  const dead = spawnSync(process.execPath, ['-e', '']).pid;
  const id = jobIdOf('task', BASE_MS);
  const dir = writeJob(root, { id, kind: 'task', sessionId: SESSIONS.a, createdMs: BASE_MS, state: { state: 'running', worker: { pid: dead, pgid: null, startedAt: 'x' } }, result: resultRecord(id, 'task') });
  const { providers } = cancelProviders();
  const output = await cancel(root, providers, id);
  assert.match(output.stdout, new RegExp(`^Job ${id} had finished before the cancel: completed\\.$`, 'm'));
  assert.equal(readJsonIf(join(dir, 'reap.json')), undefined);
  assert.equal(readJsonIf(join(dir, 'cancel.json')), undefined, 'a terminal state that predates the cancel stands');
});

const readerReap = {
  schemaVersion: 1,
  state: 'failed',
  failureClass: 'worker_lost',
  at: new Date(BASE_MS + 60_000).toISOString(),
  evidence: { workerPid: process.pid, workerAlive: false, workerIdentity: 'unchecked', ageMs: 60_000 },
};

const lateResult = (id) => ({ 'result.json': JSON.stringify(resultRecord(id, 'task')) });

test('Cancel by exact id: the worker stores result.json and dies during selection', async (t) => {
  const root = makeViewRoot(t);
  const { id, dir } = runningJob(root);
  const kill = t.mock.method(process, 'kill', () => {
    writeFileSync(join(dir, 'result.json'), JSON.stringify(resultRecord(id, 'task')));
    throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' });
  });
  t.after(() => kill.mock.restore());
  const createReap = t.mock.fn(CANCEL_PROVIDERS.createReap);
  const { providers, calls } = cancelProviders(() => ({ createReap, workerAlive: () => false }));
  const output = await cancel(root, providers, `${id} --json`);
  assert.equal(output.code, 0, output.stderr);
  const { job, cancelPath } = JSON.parse(output.stdout);
  assert.equal(cancelPath, 'finished');
  assert.deepEqual([job.state, job.terminal, job.source], ['completed', true, 'result']);
  assert.equal(existsSync(join(dir, 'cancel.json')), false);
  assert.equal(existsSync(join(dir, 'reap.json')), false);
  assert.equal(createReap.mock.callCount(), 0);
  assert.deepEqual(calls.reaper, []);
});

const cancelAtProbe = (t, files, error) => {
  const root = makeViewRoot(t);
  const { id, dir } = runningJob(root);
  const createReap = t.mock.fn(CANCEL_PROVIDERS.createReap);
  const observe = t.mock.fn(CANCEL_PROVIDERS.observe);
  const { providers, calls } = cancelProviders(() => ({
    createReap,
    observe,
    workerAlive: () => {
      for (const [name, content] of Object.entries(files(id))) writeFileSync(join(dir, name), content);
      if (error) observe.mock.mockImplementationOnce(() => { throw error; });
      return false;
    },
  }));
  return { id, dir, createReap, calls, providers, runCancel: () => cancel(root, providers, `${id} --json`) };
};

for (const { name, files, error, state, source, writes = false } of [
  { name: 'result.json appears', files: lateResult, state: 'completed', source: 'result' },
  {
    name: 'result.json and a final state.json appear',
    files: (id) => ({ ...lateResult(id), 'state.json': JSON.stringify({ state: 'completed', phase: 'done' }) }),
    state: 'completed',
    source: 'state',
  },
  { name: 'result.json is damaged', files: () => ({ 'result.json': '{' }) },
  { name: 'state.json is damaged', files: () => ({ 'state.json': '{' }) },
  { name: 'another reader writes reap.json', files: () => ({ 'reap.json': JSON.stringify(readerReap) }), state: 'failed', source: 'reap' },
  { name: 'the next observation throws', files: () => ({}), error: new Error('Cannot observe the job') },
  { name: 'the job stays open', files: () => ({}), state: 'cancelled', source: 'reap', writes: true },
  { name: 'drain.json is damaged', files: () => ({ 'drain.json': '{' }) },
]) {
  test(`Cancel with a dead worker: ${name}`, async (t) => {
    const { id, dir, createReap, calls, runCancel } = cancelAtProbe(t, files, error);
    const output = runCancel();
    const response = error ? await assert.rejects(output, (caught) => caught === error) : await output;
    assert.ok(existsSync(join(dir, 'cancel.json')));
    assert.deepEqual(calls.reaper, [id]);
    assert.equal(createReap.mock.callCount(), writes ? 1 : 0, 'createReap calls');
    const path = join(dir, 'reap.json');
    if (writes) {
      const reap = readJsonIf(path);
      assert.deepEqual([reap.state, reap.failureClass, reap.evidence.writer], ['cancelled', null, 'cancel']);
    } else if (source === 'reap') {
      assert.equal(readFileSync(path, 'utf8'), JSON.stringify(readerReap));
    } else {
      assert.equal(existsSync(path), false, 'no reap.json');
    }
    if (error) return;
    assert.equal(response.code, 0, response.stderr);
    const { job, cancelPath } = JSON.parse(response.stdout);
    assert.equal(cancelPath, 'requested');
    if (state) assert.deepEqual([job.state, job.terminal, job.source], [state, true, source]);
    else assert.equal(job.terminal, false);
  });
}

for (const step of ['the next observation', 'createReap']) {
  test(`Cancel with a dead worker: ${step} and startReaper both throw`, async (t) => {
    const first = new Error(`${step} failed`);
    const writing = step === 'createReap';
    const { dir, createReap, providers, runCancel } = cancelAtProbe(t, () => ({}), writing ? undefined : first);
    if (writing) createReap.mock.mockImplementationOnce(() => { throw first; });
    const startReaper = t.mock.method(providers, 'startReaper', () => { throw new Error('Cannot start the reaper'); });
    await assert.rejects(runCancel(), (caught) => caught === first);
    assert.equal(startReaper.mock.callCount(), 1);
    assert.equal(existsSync(join(dir, 'reap.json')), false);
  });
}

test('Cancel chain: a second cancel finds the record and writes nothing more', async (t) => {
  const root = makeViewRoot(t);
  const { id, dir } = runningJob(root);
  writeFileSync(join(dir, 'cancel.json'), JSON.stringify({ schemaVersion: 1, requestedAt: 'earlier', requestedBy: SESSIONS.b }));
  const { providers, calls } = cancelProviders();
  const output = await cancel(root, providers, id);
  assert.match(output.stdout, new RegExp(`^Cancel already requested for ${id} \\(rescue\\)\\.`, 'm'));
  assert.equal(readJsonIf(join(dir, 'cancel.json')).requestedBy, SESSIONS.b);
  assert.deepEqual(calls.reaper, []);
});

const ticketEntry = (state, id) => ({
  state,
  ticket: { schemaVersion: 1, jobId: id, sessionId: SESSIONS.a, workspaceKey: 'k', mintedAt: new Date(BASE_MS).toISOString(), expiresAt: new Date(BASE_MS + 600_000).toISOString(), request: { kind: 'task', profile: 'task-write', write: true, taskText: 'fix it' }, followUp: null },
});

const ticketView = ({ state, ticket }) => ({
  id: ticket.jobId,
  kind: 'task',
  sessionId: ticket.sessionId,
  state: state === 'pending' ? 'awaiting-launch' : 'launching',
  phase: null,
  terminal: false,
  failureClass: null,
  conversationId: null,
  createdAt: ticket.mintedAt,
  workerPid: null,
  source: 'ticket',
  expiresAt: ticket.expiresAt,
});

test('Cancel before agy (ticket part): a cancel of a pending ticket revokes it and creates no job folder', async (t) => {
  const root = makeViewRoot(t);
  const id = jobIdOf('task', BASE_MS);
  const { providers, calls } = cancelProviders((spy) => ({
    tickets: () => [ticketEntry('pending', id)],
    ticketView,
    revokeTicket: (stateRoot, key, jobId) => spy.revoke.push(jobId) && { ok: true },
  }));
  const output = await cancel(root, providers);
  assert.equal(output.code, 0, output.stderr);
  assert.deepEqual(calls.revoke, [id]);
  assert.match(output.stdout, new RegExp(`^Ticket ${id} revoked before its launch\\.$`, 'm'));
  assert.equal(existsSync(join(root.jobsDir, id)), false);
});

const reapedFolder = (root, spy) => (workspaceDir, jobId, request, reap) => {
  spy.reaped.push({ workspaceDir, jobId, request, reap });
  const dir = join(workspaceDir, 'jobs', jobId);
  mkdirSync(dir);
  writeFileSync(join(dir, 'request.json'), JSON.stringify({ ...request, createdAt: new Date(BASE_MS).toISOString() }));
  writeFileSync(join(dir, 'reap.json'), JSON.stringify(reap));
  return true;
};

test('Failed launch (cancel part): a cancel that finds a consumed ticket without a folder creates it with request.json and a cancelled reap.json', async (t) => {
  const root = makeViewRoot(t);
  const id = jobIdOf('task', BASE_MS);
  const { providers, calls } = cancelProviders((spy) => ({ tickets: () => [ticketEntry('consumed', id)], ticketView, createReapedJob: reapedFolder(root, spy) }));
  const output = await cancel(root, providers, id);
  assert.equal(output.code, 0, output.stderr);
  assert.equal(calls.reaped.length, 1);
  const [{ workspaceDir, request, reap }] = calls.reaped;
  assert.equal(workspaceDir, join(root.stateRoot, 'workspaces', root.workspace.key));
  assert.deepEqual([request.jobId, request.kind, request.sessionId, request.taskText], [id, 'task', SESSIONS.a, 'fix it']);
  assert.deepEqual([reap.state, reap.failureClass], ['cancelled', null]);
  assert.match(output.stdout, new RegExp(`^Cancel requested for ${id} \\(rescue\\)\\.`, 'm'));
});

test('Cancel propagates a refused failed-launch record write from another ticket in its scan', async (t) => {
  const root = makeViewRoot(t);
  const target = runningJob(root);
  const id = jobIdOf('task', BASE_MS - 1);
  const dir = join(root.jobsDir, id);
  const refused = Object.assign(new Error('Failed-launch record write refused'), { code: 'EPERM' });
  const open = fs.openSync;
  const patch = t.mock.method(fs, 'openSync', (path, flags, ...args) => {
    if (flags === 'wx' && dirname(String(path)) === dir) throw refused;
    return open(path, flags, ...args);
  });
  syncBuiltinESMExports();
  t.after(() => {
    patch.mock.restore();
    syncBuiltinESMExports();
  });
  const entry = ticketEntry('consumed', id);
  entry.ticket.expiresAt = '2000-01-01T00:00:00.000Z';
  const { providers } = cancelProviders(() => ({
    tickets: () => [entry],
    // WHY: cancel scans read-only, so the provider requests the write to exercise a refusal at the shared scan boundary.
    observeTicket: (stateRoot, key, ticket, write, deferRefusedWrite) => {
      assert.equal(write, false);
      return CANCEL_PROVIDERS.observeTicket(stateRoot, key, ticket, true, deferRefusedWrite);
    },
    ackWaitMs: 0,
  }));
  await assert.rejects(cancel(root, providers, target.id), (error) => error === refused);
  assert.ok(existsSync(dir));
  assert.equal(existsSync(join(target.dir, 'cancel.json')), false);
});

test('Ticket race (cancel part): a revocation that loses to the consumption, and a folder create that loses to the launcher, take the job path', async (t) => {
  const root = makeViewRoot(t);
  const id = jobIdOf('task', BASE_MS);
  const dir = writeJob(root, { id, kind: 'task', sessionId: SESSIONS.a, createdMs: BASE_MS, state: { state: 'running' } });
  const { providers, calls } = cancelProviders((spy) => ({
    liveJobIds: () => [],
    tickets: () => [ticketEntry('pending', `${id}x`)],
    ticketView: (entry) => ({ ...ticketView(entry), id }),
    revokeTicket: (stateRoot, key, jobId) => spy.revoke.push(jobId) && { ok: false, reason: 'consumed' },
    createReapedJob: (...args) => spy.reaped.push(args) && false,
    cancelTarget: (views) => ({ ok: true, view: views.find((view) => view.source === 'ticket'), notices: [] }),
  }));
  const output = await cancel(root, providers);
  assert.equal(output.code, 0, output.stderr);
  assert.deepEqual([calls.revoke.length, calls.reaped.length], [1, 1]);
  assert.ok(existsSync(join(dir, 'cancel.json')), 'the job that the launcher created gets the cancel record');
});

test('Sandbox stops (cancel): a root that refuses a write ends with sandbox_retry on stdout before cancel.json', { skip: !POSIX || ROOT_USER }, (t) => {
  const root = makeViewRoot(t);
  const { id, dir } = runningJob(root);
  chmodSync(root.stateRoot, 0o500);
  try {
    const output = runView(root, ['cancel', '--state-root', root.stateRoot, '--session', SESSIONS.a, '--args', id]);
    assert.equal(output.status, 1);
    assert.match(output.stdout, /^sandbox_retry: /);
  } finally {
    chmodSync(root.stateRoot, 0o700);
  }
  assert.equal(existsSync(join(dir, 'cancel.json')), false);
});

test('Default choices (cancel part): the cancel selection decides the target, and its error ends the call with usage_error', async (t) => {
  const root = makeViewRoot(t);
  runningJob(root);
  const { providers } = cancelProviders(() => ({ cancelTarget: () => ({ ok: false, error: usageError('Several jobs are active. Name one job id.') }) }));
  const output = await cancel(root, providers);
  assert.equal(output.code, 1);
  assert.match(output.stderr, /^usage_error: Several jobs are active\. Name one job id\.$/m);
});
