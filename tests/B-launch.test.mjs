// SPDX-License-Identifier: Apache-2.0
/** @file Checks the launcher: id redraws on collisions, ticketed launches that meet an existing folder, the live entry and the request of a ticket. */

import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { readPromptTemplate, readSchema } from '../plugins/agy/scripts/lib/assets.mjs';
import { ID_REDRAWS, launch } from '../plugins/agy/scripts/lib/launch.mjs';
import { startReaper } from '../plugins/agy/scripts/lib/reaper.mjs';
import { createExclusive, ensureWorkspace, openRoot } from '../plugins/agy/scripts/lib/state.mjs';
import { SESSION, bRuntime, callsOf, killAll, namesIn, settleLeaks, useEnv } from './B-hermetic.test.mjs';
import { fakeAgyEnv, makeTempDir } from './helpers.mjs';
import { CALC_SOURCE, COMPANION, alive, leakedProcesses, readJson, waitFor } from './runtime-fixture.mjs';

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

const settleCommandProcesses = async (runtime, graceMs = 15_000) => {
  const live = () => [...new Set([...runtime.workerPids, ...namesIn(runtime.argvDir).map(Number).filter(Number.isInteger)])].filter(alive);
  await waitFor(() => live().length === 0, graceMs);
  const left = live();
  if (left.length === 0) return;
  // WHY: another folder can share the same prefix in a recorded process's command line.
  const folder = runtime.base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const namesFolder = new RegExp(String.raw`(?:^|[\s"'=])${folder}(?=$|[/\\\s"'])`);
  const owned = leakedProcesses(runtime, left).filter(({ pid, commandLine }) => left.includes(pid) && namesFolder.test(commandLine));
  killAll(owned);
  await waitFor(() => owned.every(({ pid }) => !alive(pid)), 5000);
  assert.deepEqual(left, [], 'all recorded processes ended');
};

/**
 * Creates a linked path to the state root and records each started Node process's arguments.
 *
 * @param {import('node:test').TestContext} t - The test context.
 * @returns {{base: string, stateRoot: string, env: Record<string, string>, record: string, argvDir: string, workerPids: number[]}} The runtime. Record the worker pid when launch returns it.
 */
const commandRuntime = (t) => {
  let runtime;
  const workerPids = [];
  // WHY: check the recorded pids before the temporary folder and its records are removed.
  t.after(() => (runtime ? settleCommandProcesses(runtime) : undefined));
  const base = makeTempDir(t);
  const data = join(base, 'data');
  const link = join(base, 'linked');
  const stateRoot = join(link, 'agy-inline', 'state');
  const home = join(base, 'home');
  const argvDir = join(base, 'argv');
  const preload = join(base, 'record-argv.mjs');
  mkdirSync(data);
  symlinkSync(data, link, 'junction');
  mkdirSync(home);
  mkdirSync(argvDir);
  writeFileSync(preload, [
    "import { renameSync, writeFileSync } from 'node:fs';",
    "import { join } from 'node:path';",
    `const path = join(${JSON.stringify(argvDir)}, String(process.pid));`,
    "writeFileSync(path + '.tmp', JSON.stringify(process.argv));",
    "renameSync(path + '.tmp', path);",
  ].join('\n'));
  assert.equal(openRoot(stateRoot, { create: true }).ok, true);
  assert.notEqual(realpathSync(stateRoot), stateRoot);
  const env = fakeAgyEnv({
    fixture: '1.5.20/review-schema-sp07',
    extra: { HOME: home, USERPROFILE: home, FAKE_AGY_MODE: '', NODE_OPTIONS: `--import=${pathToFileURL(preload).href}` },
  });
  runtime = { base, stateRoot, env, record: argvDir, argvDir, workerPids };
  return runtime;
};

test('command runtime cleanup reports and leaves a recorded process that names another folder', async (t) => {
  const runtime = commandRuntime(t);
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 60000)', `${runtime.base}-other`], { stdio: 'ignore' });
  const closed = new Promise((resolve) => child.once('close', resolve));
  try {
    await once(child, 'spawn');
    runtime.workerPids.push(child.pid);
    await assert.rejects(settleCommandProcesses(runtime, 0), { code: 'ERR_ASSERTION', actual: [child.pid] });
    assert.ok(alive(child.pid), 'the recorded process still lives');
  } finally {
    child.kill();
    await closed;
    runtime.workerPids.length = 0;
  }
});

const companionLine = ([, script, ...args]) => [basename(script), ...args].join(' ');

test('the worker command line keeps the supplied state root and ends with the job option', async (t) => {
  const runtime = commandRuntime(t);
  const repo = join(runtime.base, 'repo');
  mkdirSync(join(repo, 'src'), { recursive: true });
  const git = spawnSync('git', ['init', '-q', repo], { env: runtime.env, encoding: 'utf8' });
  assert.ifError(git.error);
  assert.equal(git.status, 0, git.stderr);
  writeFileSync(join(repo, 'src', 'calc.js'), CALC_SOURCE);
  const { jobId, jobDir, workerPid } = launch(launchRequestOf(t, { ...runtime, repo }));
  runtime.workerPids.push(workerPid);
  const argv = await waitFor(() => readJson(join(runtime.argvDir, String(workerPid))), 5000);
  assert.ok(argv, 'the worker recorded its arguments');
  assert.equal(companionLine(argv), `agy-companion.mjs worker --state-root ${runtime.stateRoot} --job ${jobId}`);
  assert.ok(await waitFor(() => !alive(workerPid), 15_000), 'the worker ended');
  const result = readJson(join(jobDir, 'result.json'));
  assert.equal(result?.outcome.state, 'completed', result?.outcome.failureClass ?? 'the review wrote no result');
});

for (const [jobId, suffix] of [['review-reap-000001', ' --job review-reap-000001'], [null, '']]) {
  test(`the reaper command line keeps the supplied state root ${jobId ? 'with a job' : 'without a job'}`, async (t) => {
    const runtime = commandRuntime(t);
    useEnv(t, runtime.env);
    assert.equal(startReaper(runtime.stateRoot, WORKSPACE_KEY, jobId).started, true);
    const recorded = await waitFor(() => namesIn(runtime.argvDir).find((name) => /^\d+$/.test(name)), 5000);
    assert.ok(recorded, 'the reaper recorded its arguments');
    assert.equal(companionLine(readJson(join(runtime.argvDir, recorded))), `agy-companion.mjs reap --state-root ${runtime.stateRoot} --workspace ${WORKSPACE_KEY}${suffix}`);
  });
}
