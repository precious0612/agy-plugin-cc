// SPDX-License-Identifier: Apache-2.0
/** @file Checks the launch-ticket views of status, its inject form and cancel, the wait on a pending ticket, and the prune of a consumed ticket without a job folder. */

import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { CANCEL_PROVIDERS, run as cancelRun } from '../plugins/agy/scripts/lib/handlers/cancel.mjs';
import { PROVIDERS } from '../plugins/agy/scripts/lib/handlers/status.mjs';
import * as status from '../plugins/agy/scripts/lib/handlers/status.mjs';
import { reapWorkspace } from '../plugins/agy/scripts/lib/reaper.mjs';
import { consumeTicket, createTicket, listTickets, pruneTickets, readTicket } from '../plugins/agy/scripts/lib/state-tickets.mjs';
import { SESSIONS, captureRun, jobIdOf, makeViewRoot, readJsonIf, resultRecord, snapshot, writeJob } from './fixtures/state/G-view-fixtures.mjs';

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

// WHY: a fixture root has no live worker, so a stub stands in for the reaper start and no reaper process outlives a test.
const quietProviders = () => ({ ...PROVIDERS, startReaper: () => ({ started: false, requested: false }) });

const ticketAt = (root, { mintedMs, expiresMs, random }) => ({
  schemaVersion: 1,
  jobId: jobIdOf('task', mintedMs, random),
  sessionId: SESSIONS.a,
  workspaceKey: root.workspace.key,
  mintedAt: new Date(mintedMs).toISOString(),
  expiresAt: new Date(expiresMs).toISOString(),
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
  },
  followUp: null,
});

const minted = (root, fields) => {
  const ticket = ticketAt(root, fields);
  assert.ok(createTicket(root.stateRoot, ticket).ok);
  return ticket;
};

const statusCall = (root, args, extra = {}) =>
  captureRun(() => status.run({ 'state-root': root.stateRoot, session: SESSIONS.a, args, ...extra }, {}, quietProviders()), root.repo);

const statusJson = async (root, args) => {
  const run = await statusCall(root, args, { json: true });
  assert.equal(run.code, 0, run.stderr);
  return JSON.parse(run.stdout);
};

const tableRowOf = (text, id) => text.split('\n').find((line) => line.startsWith(`| ${id} |`)) ?? null;

test('M3-task-and-views#1: status shows a pending ticket past its expiry as expired, terminal, in the single view and outside the active table', async (t) => {
  const root = makeViewRoot(t);
  const now = Date.now();
  const expired = minted(root, { mintedMs: now - 30 * MINUTE_MS, expiresMs: now - 20 * MINUTE_MS, random: 'exp001' });
  const fresh = minted(root, { mintedMs: now - MINUTE_MS, expiresMs: now + 9 * MINUTE_MS, random: 'fre001' });
  const single = await statusJson(root, expired.jobId);
  assert.deepEqual([single.job.state, single.job.terminal, single.job.source], ['expired', true, 'ticket']);
  const overview = await statusJson(root, '');
  const listed = Object.fromEntries(overview.jobs.map((job) => [job.id, [job.state, job.terminal]]));
  assert.deepEqual(listed[expired.jobId], ['expired', true]);
  assert.deepEqual(listed[fresh.jobId], ['awaiting-launch', false], 'a ticket before its expiry still awaits its launch');
  const text = (await statusCall(root, '')).stdout;
  assert.equal(tableRowOf(text, expired.jobId), null, 'the expired ticket has no row in the active-jobs table');
  assert.match(tableRowOf(text, fresh.jobId), /\| awaiting-launch \|/);
  assert.match(text, new RegExp(`^- ${expired.jobId} \\| expired \\| rescue \\|`, 'm'));
});

test('M3-task-and-views#1: cancel without a job id skips an expired ticket and revokes the only ticket that can still launch', async (t) => {
  const root = makeViewRoot(t);
  const now = Date.now();
  const expired = minted(root, { mintedMs: now - 40 * MINUTE_MS, expiresMs: now - 30 * MINUTE_MS, random: 'exp002' });
  const fresh = minted(root, { mintedMs: now - MINUTE_MS, expiresMs: now + 9 * MINUTE_MS, random: 'fre002' });
  const providers = { ...CANCEL_PROVIDERS, startReaper: () => ({ started: false, requested: false }), ackWaitMs: 200 };
  const output = await captureRun(() => cancelRun({ 'state-root': root.stateRoot, session: SESSIONS.a, args: '' }, {}, providers), root.repo);
  assert.equal(output.code, 0, output.stderr);
  assert.match(output.stdout, new RegExp(`^Ticket ${fresh.jobId} revoked before its launch\\.$`, 'm'));
  assert.equal(readTicket(root.stateRoot, root.workspace.key, fresh.jobId).state, 'revoked');
  assert.equal(readTicket(root.stateRoot, root.workspace.key, expired.jobId).state, 'pending', 'the expired ticket is no default target');
});

test('M3-task-and-views#1: the inject form shows a consumed ticket past its launch bound as terminal record pending and writes nothing', async (t) => {
  const root = makeViewRoot(t);
  const now = Date.now();
  const lost = minted(root, { mintedMs: now - 20 * MINUTE_MS, expiresMs: now - 5 * MINUTE_MS, random: 'con001' });
  assert.ok(consumeTicket(root.stateRoot, root.workspace.key, lost.jobId).ok);
  const within = minted(root, { mintedMs: now - MINUTE_MS, expiresMs: now + 9 * MINUTE_MS, random: 'con002' });
  assert.ok(consumeTicket(root.stateRoot, root.workspace.key, within.jobId).ok);
  const before = snapshot(root.stateRoot);
  const shown = await statusCall(root, undefined, { inject: true });
  assert.equal(shown.code, 0, shown.stderr);
  assert.match(tableRowOf(shown.stdout, lost.jobId), /\| terminal record pending \|/);
  assert.match(tableRowOf(shown.stdout, within.jobId), /\| launching \|/, 'a consumed ticket within its launch bound still launches');
  assert.deepEqual(snapshot(root.stateRoot), before, 'the inject form writes nothing');
});

test('L4-command-host-surface#1: a wait on a pending ticket holds its slice and ends with awaiting-launch and the next line', async (t) => {
  const root = makeViewRoot(t);
  const now = Date.now();
  const ticket = minted(root, { mintedMs: now, expiresMs: now + 9 * MINUTE_MS, random: 'wai001' });
  const startedMs = Date.now();
  const run = await statusCall(root, `${ticket.jobId} --wait --timeout-ms 1500 --poll-interval-ms 100`, { json: true });
  const elapsedMs = Date.now() - startedMs;
  assert.equal(run.code, 0, run.stderr);
  const payload = JSON.parse(run.stdout);
  assert.deepEqual([payload.job.state, payload.job.terminal], ['awaiting-launch', false]);
  assert.ok(elapsedMs >= 1400, `the call returned after ${elapsedMs} ms instead of holding its slice`);
  assert.ok(payload.waited >= 1400, `the call reports ${payload.waited} ms of waiting`);
  assert.deepEqual([payload.timeoutMs, payload.waitTimedOut], [1500, true]);
  const text = await statusCall(root, `${ticket.jobId} --wait --timeout-ms 700 --poll-interval-ms 100`);
  assert.match(text.stdout, /^Still awaiting-launch after \d+ s of waiting\./m);
  // WHY: a shell timeout of 21 s leaves a slice of 1 s, so the call ends at its slice while wait time remains.
  const sliced = await captureRun(() => status.run({ 'state-root': root.stateRoot, session: SESSIONS.a, args: `${ticket.jobId} --wait --poll-interval-ms 100` }, { BASH_DEFAULT_TIMEOUT_MS: '21000' }, quietProviders()), root.repo);
  assert.match(sliced.stdout, new RegExp(`^Still awaiting-launch after \\d+ s\\.\\nNext: status ${ticket.jobId} --wait --timeout-ms \\d+ --poll-interval-ms 100$`, 'm'));
});

test('L4-command-host-surface#1: a ticket consumed during the wait switches the wait to its job folder, which ends the call at the terminal state', async (t) => {
  const root = makeViewRoot(t);
  const now = Date.now();
  const ticket = minted(root, { mintedMs: now, expiresMs: now + 9 * MINUTE_MS, random: 'wai002' });
  const waiting = statusCall(root, `${ticket.jobId} --wait --timeout-ms 20000 --poll-interval-ms 100`, { json: true });
  await new Promise((resolve) => setTimeout(resolve, 400));
  assert.ok(consumeTicket(root.stateRoot, root.workspace.key, ticket.jobId).ok);
  writeJob(root, { id: ticket.jobId, kind: 'task', sessionId: SESSIONS.a, createdMs: Date.now(), state: { state: 'completed', phase: 'done' }, result: resultRecord(ticket.jobId, 'task') });
  const run = await waiting;
  assert.equal(run.code, 0, run.stderr);
  const payload = JSON.parse(run.stdout);
  assert.deepEqual([payload.job.state, payload.job.terminal, payload.job.source], ['completed', true, 'state']);
  assert.ok(payload.waited < 15_000, `the call waited ${payload.waited} ms after the job ended`);
});

test('L4-command-host-surface#1: a wait on a ticket that expires during the slice stops at once with expired', async (t) => {
  const root = makeViewRoot(t);
  const now = Date.now();
  const expiresMs = now + 1000;
  const ticket = minted(root, { mintedMs: now - 10 * MINUTE_MS + 1000, expiresMs, random: 'wai003' });
  const run = await statusCall(root, `${ticket.jobId} --wait --timeout-ms 20000 --poll-interval-ms 100`, { json: true });
  const endedMs = Date.now();
  assert.equal(run.code, 0, run.stderr);
  const payload = JSON.parse(run.stdout);
  assert.deepEqual([payload.job.state, payload.job.terminal, payload.waitTimedOut], ['expired', true, false]);
  assert.ok(endedMs >= expiresMs, 'the call held while the ticket was pending');
  assert.ok(endedMs - expiresMs < 10_000, `the call ended ${endedMs - expiresMs} ms after the expiry, not at its 20 s bound`);
});

test('M3-task-and-views#7: the ticket prune records the failed launch of a consumed ticket without a job folder before it removes the ticket', async (t) => {
  const root = makeViewRoot(t);
  const now = Date.now();
  const lost = minted(root, { mintedMs: now - 3 * HOUR_MS, expiresMs: now - 2 * HOUR_MS - 50 * MINUTE_MS, random: 'pru001' });
  assert.ok(consumeTicket(root.stateRoot, root.workspace.key, lost.jobId).ok);
  const launched = minted(root, { mintedMs: now - 3 * HOUR_MS + 1, expiresMs: now - 2 * HOUR_MS - 50 * MINUTE_MS, random: 'pru002' });
  assert.ok(consumeTicket(root.stateRoot, root.workspace.key, launched.jobId).ok);
  const launchedDir = writeJob(root, { id: launched.jobId, kind: 'task', sessionId: SESSIONS.a, createdMs: now - 3 * HOUR_MS, state: { state: 'completed', phase: 'done' }, result: resultRecord(launched.jobId, 'task') });
  const before = snapshot(launchedDir);
  const removed = pruneTickets(root.stateRoot, root.workspace.key, new Date(now - HOUR_MS).toISOString());
  assert.deepEqual(removed.toSorted(), [lost.jobId, launched.jobId].toSorted());
  assert.deepEqual(listTickets(root.stateRoot, root.workspace.key), []);
  const dir = join(root.jobsDir, lost.jobId);
  assert.deepEqual([readJsonIf(join(dir, 'reap.json'))?.state, readJsonIf(join(dir, 'reap.json'))?.failureClass], ['failed', 'launch_failed']);
  assert.equal(readJsonIf(join(dir, 'request.json'))?.ticketId, lost.jobId);
  assert.deepEqual(snapshot(launchedDir), before, 'a launched job keeps its folder unchanged');
  const shown = await statusJson(root, lost.jobId);
  assert.deepEqual([shown.job.state, shown.job.failureClass], ['failed', 'launch_failed'], 'status keeps the failure after the ticket is gone');
});

test('M3-task-and-views#7: a reaper pass after the ticket retention, with no reader before it, leaves the launch_failed job of a consumed ticket', async (t) => {
  const root = makeViewRoot(t);
  const now = Date.now();
  const lost = minted(root, { mintedMs: now - 3 * HOUR_MS, expiresMs: now - 2 * HOUR_MS - 50 * MINUTE_MS, random: 'rea001' });
  assert.ok(consumeTicket(root.stateRoot, root.workspace.key, lost.jobId).ok);
  assert.equal(await reapWorkspace(root.stateRoot, root.workspace.key, null), 0);
  assert.deepEqual(listTickets(root.stateRoot, root.workspace.key), [], 'the reaper pass deletes the old ticket');
  const dir = join(root.jobsDir, lost.jobId);
  assert.ok(existsSync(dir), 'the reaper pass created the folder of the failed launch');
  assert.equal(readJsonIf(join(dir, 'reap.json'))?.failureClass, 'launch_failed');
});
