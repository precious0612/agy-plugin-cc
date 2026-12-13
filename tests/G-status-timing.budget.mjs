// SPDX-License-Identifier: Apache-2.0
/** @file Checks the status timing: each call ends within 1 s, from the spawn to the exit, with 70 terminal folders and 10 active jobs. */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createTicket } from '../plugins/agy/scripts/lib/state-tickets.mjs';
import { BASE_MS, SESSIONS, jobIdOf, makeViewRoot, resultRecord, runView, writeJob } from './fixtures/state/G-view-fixtures.mjs';

const RUNS = 10;
const BOUND_MS = 1000;

test('Status timing: each status call ends within 1 s with 70 terminal folders and 10 active jobs of a lineage of 3 sessions', (t) => {
  const root = makeViewRoot(t);
  const sessions = [SESSIONS.a, SESSIONS.b, SESSIONS.c];
  for (let index = 0; index < 70; index += 1) {
    const id = jobIdOf('review', BASE_MS - index * 1000, `t${String(index).padStart(5, '0')}`);
    writeJob(root, { id, kind: 'review', sessionId: sessions[index % 3], createdMs: BASE_MS - index * 1000, state: { state: 'completed', phase: 'done' }, result: resultRecord(id, 'review'), files: { 'worker.log': '' } });
  }
  for (let index = 0; index < 10; index += 1) {
    const id = jobIdOf('task', BASE_MS + index * 1000, `a${String(index).padStart(5, '0')}`);
    writeJob(root, { id, kind: 'task', sessionId: sessions[index % 3], createdMs: BASE_MS + index * 1000, state: { state: 'running', phase: 'running' }, files: { 'events.ndjson': '{"at":"x","event":{"kind":"step","index":1,"toolName":"read_file","state":"done"}}\n' } });
  }
  const durations = Array.from({ length: RUNS }, (_, index) => {
    const started = process.hrtime.bigint();
    const run = runView(root, ['status', '--state-root', root.stateRoot, '--session', sessions[index % 3], '--args', index % 2 === 0 ? '' : '--all']);
    const elapsed = Number(process.hrtime.bigint() - started) / 1e6;
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /^# Status$/m);
    return elapsed;
  });
  assert.ok(durations.every((ms) => ms < BOUND_MS), `durations ${durations.map((ms) => Math.round(ms)).join(', ')} ms`);
});

const pendingTicket = (root, index) => {
  const mintedMs = Date.now() - index * 1000;
  const jobId = jobIdOf('task', mintedMs, `p${String(index).padStart(5, '0')}`);
  return {
    schemaVersion: 1,
    jobId,
    sessionId: SESSIONS.a,
    workspaceKey: root.workspace.key,
    mintedAt: new Date(mintedMs).toISOString(),
    expiresAt: new Date(mintedMs + 600_000).toISOString(),
    request: { schemaVersion: 1, kind: 'task', sessionId: SESSIONS.a, workspaceKey: root.workspace.key, workspaceRoot: root.workspace.root, cwd: root.workspace.root, profile: 'task-write', write: true, taskText: 'fix it', rawArguments: 'fix it', flags: {}, model: null, effort: null, resume: null, wait: false, followUp: null, createdAt: new Date(mintedMs).toISOString() },
    followUp: null,
  };
};

test('Status timing (ticket part): with 3 pending tickets beside 70 terminal folders, each overview lists the tickets and ends within 1 s', (t) => {
  const root = makeViewRoot(t);
  for (let index = 0; index < 70; index += 1) {
    const id = jobIdOf('review', BASE_MS - index * 1000, `t${String(index).padStart(5, '0')}`);
    writeJob(root, { id, kind: 'review', sessionId: SESSIONS.a, createdMs: BASE_MS - index * 1000, state: { state: 'completed', phase: 'done' }, result: resultRecord(id, 'review') });
  }
  const tickets = [0, 1, 2].map((index) => pendingTicket(root, index));
  tickets.forEach((ticket) => assert.ok(createTicket(root.stateRoot, ticket).ok));
  const durations = Array.from({ length: RUNS }, () => {
    const started = process.hrtime.bigint();
    const run = runView(root, ['status', '--state-root', root.stateRoot, '--session', SESSIONS.a, '--args', '', '--json']);
    const elapsed = Number(process.hrtime.bigint() - started) / 1e6;
    assert.equal(run.status, 0, run.stderr);
    const listed = JSON.parse(run.stdout).jobs.filter((job) => job.state === 'awaiting-launch').map((job) => job.id);
    assert.deepEqual(listed.toSorted(), tickets.map((ticket) => ticket.jobId).toSorted());
    return elapsed;
  });
  assert.ok(durations.every((ms) => ms < BOUND_MS), `durations ${durations.map((ms) => Math.round(ms)).join(', ')} ms`);
});
