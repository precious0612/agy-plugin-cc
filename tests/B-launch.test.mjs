// SPDX-License-Identifier: Apache-2.0
/** @file Checks the launcher: id redraws on collisions, ticketed launches that meet an existing folder, the live entry and the request of a ticket. */

import assert from 'node:assert/strict';
import { mkdirSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { readPromptTemplate, readSchema } from '../plugins/agy/scripts/lib/assets.mjs';
import { ID_REDRAWS, launch } from '../plugins/agy/scripts/lib/launch.mjs';
import { createExclusive, ensureWorkspace, openRoot } from '../plugins/agy/scripts/lib/state.mjs';
import { SESSION, bRuntime, callsOf, namesIn, settleLeaks, useEnv } from './B-hermetic.test.mjs';
import { COMPANION, alive, readJson, waitFor } from './runtime-fixture.mjs';

const WORKSPACE_KEY = 'repo-0000000000000000';

/**
 * Creates the runtime of a direct launch: the review fixture, and a fake that records the HOME of every agy call.
 *
 * @param {import('node:test').TestContext} t - The test context.
 * @returns {ReturnType<typeof bRuntime>} The runtime.
 */
const launchRuntime = (t) => bRuntime(t, { fixture: '1.5.20/review-schema-sp07', mode: 'C-record-home' });

// WHY: the review handler records the real path of the repository root, which the init check compares with agy's cwd.
const requestOf = (runtime) => ({ schemaVersion: 1, kind: 'review', profile: 'review-read-only', sessionId: SESSION, workspaceKey: WORKSPACE_KEY, workspaceRoot: realpathSync(runtime.repo), createdAt: new Date().toISOString() });

const ASSETS = [
  { name: 'review.md', content: readPromptTemplate('review') },
  { name: 'boundary-instructions.md', content: readPromptTemplate('boundary-instructions') },
  { name: 'review-output.schema.json', content: `${JSON.stringify(readSchema('review-output'), null, 2)}\n` },
];

// WHY: the launcher passes its own environment to the worker, so the runtime environment, with its HOME and the fake agy, goes into the test process first.
const launchRequestOf = (t, runtime) => {
  useEnv(t, runtime.env);
  openRoot(runtime.stateRoot, { create: true });
  return { stateRoot: runtime.stateRoot, workspace: { root: realpathSync(runtime.repo), key: WORKSPACE_KEY }, request: requestOf(runtime), assets: ASSETS, companionPath: COMPANION };
};

const jobsDirOf = (runtime) => join(runtime.stateRoot, 'workspaces', WORKSPACE_KEY, 'jobs');

const workerEnded = async (runtime, result) => {
  assert.ok(await waitFor(() => !alive(result.workerPid), 15_000), 'the worker ended');
  assert.equal(readJson(join(result.jobDir, 'state.json')).state, 'completed');
  const homes = callsOf(runtime).filter((call) => call.kind === 'home').map((call) => call.home);
  assert.ok(homes.length > 0, 'the fake agy recorded its calls in the runtime');
  assert.deepEqual([...new Set(homes)], [runtime.home], 'every agy call of the worker ran under the runtime HOME');
  assert.deepEqual(await settleLeaks(runtime), []);
};

test('IT7 check Job ids (launcher part): a collision of the folder create draws a new random part', async (t) => {
  const runtime = launchRuntime(t);
  const launchRequest = launchRequestOf(t, runtime);
  ensureWorkspace(runtime.stateRoot, launchRequest.workspace);
  const draws = ['review-a-000001', 'review-a-000002', 'review-a-000003', 'review-a-000004'];
  draws.slice(0, 3).forEach((id) => mkdirSync(join(jobsDirOf(runtime), id)));
  const queue = [...draws];
  const result = launch(launchRequest, null, { drawId: () => queue.shift() });
  assert.equal(result.jobId, 'review-a-000004');
  assert.ok(Number.isInteger(result.workerPid));
  assert.equal(readJson(join(result.jobDir, 'request.json')).jobId, 'review-a-000004');
  const launched = readJson(join(result.jobDir, 'launch.json'));
  assert.equal(Date.parse(launched.ackDeadline) - Date.parse(launched.spawnedAt), 30_000);
  await workerEnded(runtime, result);
  assert.ok(await waitFor(() => !namesIn(join(runtime.stateRoot, 'live')).includes('review-a-000004.json'), 5000), 'the worker removed its live entry');
});

test('IT7 check Job ids (launcher part): a launch stops after 8 redraws that all collide and spawns no worker', (t) => {
  const runtime = launchRuntime(t);
  const launchRequest = launchRequestOf(t, runtime);
  ensureWorkspace(runtime.stateRoot, launchRequest.workspace);
  mkdirSync(join(jobsDirOf(runtime), 'task-same-000001'));
  const draws = { count: 0 };
  assert.throws(
    () =>
      launch(launchRequest, null, {
        drawId: () => {
          draws.count += 1;
          return 'task-same-000001';
        },
      }),
    /new draws collided/,
  );
  assert.equal(draws.count, ID_REDRAWS + 1);
  assert.deepEqual(namesIn(join(jobsDirOf(runtime), 'task-same-000001')), [], 'no record and no worker for the colliding folder');
  assert.deepEqual(namesIn(join(runtime.stateRoot, 'live')), []);
});

const ticketOf = (runtime, jobId) => ({
  schemaVersion: 1,
  jobId,
  sessionId: SESSION,
  workspaceKey: WORKSPACE_KEY,
  mintedAt: '2026-12-09T10:00:00.000Z',
  expiresAt: '2026-12-09T10:10:00.000Z',
  request: requestOf(runtime),
  followUp: { predecessorId: 'task-old-000001', conversationId: 'c-0001', cwd: runtime.repo, agyVersion: '1.5.25' },
});

for (const [label, reap] of [
  ['a folder that the cancel handler created', { state: 'cancelled', failureClass: null }],
  ['a folder that a reader created after the launch bound', { state: 'failed', failureClass: 'launch_failed' }],
]) {
  test(`IT3 check Ticket race and Failed launch (launcher part): a ticketed launch that meets ${label} spawns no worker`, (t) => {
    const runtime = launchRuntime(t);
    const launchRequest = launchRequestOf(t, runtime);
    ensureWorkspace(runtime.stateRoot, launchRequest.workspace);
    const jobId = 'task-ticket-000001';
    const dir = join(jobsDirOf(runtime), jobId);
    mkdirSync(dir);
    createExclusive(join(dir, 'reap.json'), { schemaVersion: 1, ...reap, at: '2026-12-09T10:00:00.000Z', evidence: {} });
    const result = launch({ ...launchRequest, request: ticketOf(runtime, jobId).request }, ticketOf(runtime, jobId));
    assert.deepEqual(result, { jobId, jobDir: dir, workerPid: null, recorded: reap });
    assert.deepEqual(namesIn(dir), ['reap.json'], 'the launcher wrote nothing into the folder');
    assert.deepEqual(namesIn(join(runtime.stateRoot, 'live')), []);
  });
}

test('a ticketed launch keeps the ticket id and records the ticket, the minting time, the profile and the follow-up target', async (t) => {
  const runtime = launchRuntime(t);
  const launchRequest = launchRequestOf(t, runtime);
  const ticket = ticketOf(runtime, 'task-ticket-000002');
  const result = launch({ ...launchRequest, request: ticket.request }, ticket);
  assert.equal(result.jobId, ticket.jobId);
  const request = readJson(join(result.jobDir, 'request.json'));
  assert.deepEqual([request.ticketId, request.mintedAt, request.profile, request.followUp.conversationId], [ticket.jobId, ticket.mintedAt, 'review-read-only', 'c-0001']);
  await workerEnded(runtime, result);
});

test('a worker whose kind handler throws before the terminal state still ends its process', async (t) => {
  const runtime = launchRuntime(t);
  const launchRequest = launchRequestOf(t, runtime);
  const result = launch({ ...launchRequest, request: { ...requestOf(runtime), kind: 'task', profile: 'task-read-only' } });
  assert.ok(await waitFor(() => !alive(result.workerPid), 15_000), 'the worker process ended');
  assert.deepEqual(await settleLeaks(runtime), []);
});
