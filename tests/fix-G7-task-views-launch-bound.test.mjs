// SPDX-License-Identifier: Apache-2.0
/** @file Checks that the launch bound of a rescue job counts from the creation of its job folder, so a ticket minted long before its launch never reads as a failed launch. */

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { CANCEL_PROVIDERS, run as cancelRun } from '../plugins/agy/scripts/lib/handlers/cancel.mjs';
import { LAUNCH_BOUND_MS } from '../plugins/agy/scripts/lib/job-control.mjs';
import { observeJob } from '../plugins/agy/scripts/lib/job-reader.mjs';
import { launch } from '../plugins/agy/scripts/lib/launch.mjs';
import { boundsInForce, needsReaper } from '../plugins/agy/scripts/lib/reaper.mjs';
import { consumeTicket, createTicket } from '../plugins/agy/scripts/lib/state-tickets.mjs';
import { COMPANION, SESSIONS, captureRun, jobIdOf, makeViewRoot, readJsonIf } from './fixtures/state/G-view-fixtures.mjs';

const MINUTE_MS = 60_000;

const ticketAt = (root, mintedMs, random) => ({
  schemaVersion: 1,
  jobId: jobIdOf('task', mintedMs, random),
  sessionId: SESSIONS.a,
  workspaceKey: root.workspace.key,
  mintedAt: new Date(mintedMs).toISOString(),
  expiresAt: new Date(mintedMs + 10 * MINUTE_MS).toISOString(),
  request: {
    schemaVersion: 1,
    kind: 'task',
    sessionId: SESSIONS.a,
    workspaceKey: root.workspace.key,
    workspaceRoot: root.workspace.root,
    cwd: root.workspace.root,
    profile: 'task-write',
    write: true,
    taskText: 'fix it',
    rawArguments: 'fix it',
    flags: {},
    model: null,
    effort: null,
    resume: null,
    wait: true,
    followUp: null,
    createdAt: new Date(mintedMs).toISOString(),
    mintedAt: new Date(mintedMs).toISOString(),
  },
  followUp: null,
});

const observeWriting = (dir, id) => observeJob(dir, id, { write: true, identityRead: false });

test('M3-task-and-views#3: a ticketed launch records the creation of its job folder, so a reader before launch.json writes no reap.json', (t) => {
  const root = makeViewRoot(t);
  const ticket = ticketAt(root, Date.now() - 2 * LAUNCH_BOUND_MS, 'bound1');
  // WHY: a workspace root that does not exist fails the spawn after the records and before launch.json, which leaves the folder in the window that a racing reader meets.
  const workspace = { root: join(root.base, 'vanished-root'), key: root.workspace.key };
  const beforeMs = Date.now();
  assert.throws(() => launch({ stateRoot: root.stateRoot, workspace, request: ticket.request, assets: [], companionPath: COMPANION }, ticket), /did not start/);
  const afterMs = Date.now();
  const dir = join(root.jobsDir, ticket.jobId);
  assert.equal(existsSync(join(dir, 'launch.json')), false, 'the folder holds no worker pid');
  assert.equal(needsReaper(root.stateRoot, { jobId: ticket.jobId, workspaceKey: root.workspace.key }, boundsInForce(undefined), Date.now()), false, 'the reaper sees a launch within its bound');
  const observed = observeWriting(dir, ticket.jobId);
  assert.deepEqual([observed.view.state, observed.view.terminal, observed.wroteReap], ['queued', false, false]);
  assert.equal(existsSync(join(dir, 'reap.json')), false, 'the reader wrote no launch_failed record');
  const request = readJsonIf(join(dir, 'request.json'));
  const createdMs = Date.parse(request.createdAt);
  assert.ok(createdMs >= beforeMs && createdMs <= afterMs, `request.json names ${request.createdAt}, not the creation of the folder`);
  assert.equal(request.mintedAt, ticket.mintedAt, 'the minting time stays beside the creation time');
  assert.equal(readJsonIf(join(dir, 'state.json')).createdAt, request.createdAt);
});

test('M3-task-and-views#3: a job folder of a ticket minted long ago that holds no record yet reads as launching', (t) => {
  const root = makeViewRoot(t);
  const id = jobIdOf('task', Date.now() - 2 * LAUNCH_BOUND_MS, 'bound2');
  const dir = join(root.jobsDir, id);
  mkdirSync(dir);
  const observed = observeWriting(dir, id);
  assert.deepEqual([observed.view.terminal, observed.wroteReap], [false, false]);
  assert.equal(existsSync(join(dir, 'reap.json')), false);
});

test('M3-task-and-views#3: the folder that a cancel creates for a consumed ticket counts its launch bound from that create', async (t) => {
  const root = makeViewRoot(t);
  const ticket = ticketAt(root, Date.now() - 2 * LAUNCH_BOUND_MS, 'bound3');
  assert.ok(createTicket(root.stateRoot, ticket).ok);
  assert.ok(consumeTicket(root.stateRoot, root.workspace.key, ticket.jobId).ok);
  const providers = { ...CANCEL_PROVIDERS, startReaper: () => ({ started: false, requested: false }), ackWaitMs: 200 };
  const beforeMs = Date.now();
  const output = await captureRun(() => cancelRun({ 'state-root': root.stateRoot, session: SESSIONS.a, args: ticket.jobId }, {}, providers), root.repo);
  assert.equal(output.code, 0, output.stderr);
  const dir = join(root.jobsDir, ticket.jobId);
  assert.equal(readJsonIf(join(dir, 'reap.json')).state, 'cancelled');
  assert.ok(Date.parse(readJsonIf(join(dir, 'request.json')).createdAt) >= beforeMs, 'request.json names the creation of the folder');
  // WHY: without reap.json the folder shows what a reader meets between the request write and the terminal write of the cancel.
  rmSync(join(dir, 'reap.json'));
  const observed = observeWriting(dir, ticket.jobId);
  assert.equal(observed.wroteReap, false, 'a reader in that window writes no launch_failed record');
});
