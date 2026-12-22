// SPDX-License-Identifier: Apache-2.0
/** @file Checks the status and result handlers against fixture state roots: the lineage filter, the clear time, default choices, explicit ids and reader notices. */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { test } from 'node:test';
import * as result from '../plugins/agy/scripts/lib/handlers/result.mjs';
import { PROVIDERS } from '../plugins/agy/scripts/lib/handlers/status.mjs';
import * as status from '../plugins/agy/scripts/lib/handlers/status.mjs';
import { createStartRecord } from '../plugins/agy/scripts/lib/state-sessions.mjs';
import { BASE_MS, SESSIONS, captureRun, jobIdOf, makeViewRoot, resultRecord, runView, snapshot, writeJob } from './fixtures/state/G-view-fixtures.mjs';
import { forAll } from './generators.mjs';

const POSIX = process.platform !== 'win32';
const ROOT_USER = POSIX && process.getuid() === 0;
const CLEAR_MS = BASE_MS;
const idTime = (id) => Number.parseInt(id.split('-')[1], 36);

// WHY: the store package owns the lineage and the owner relation; these doubles apply the same rule to fixture links.
const linkedProviders = (links) => ({
  ...PROVIDERS,
  lineage: (root, sessionId) => ({ sessionId, predecessors: links[sessionId] ? [links[sessionId]] : [] }),
  relation: (view, lineage) => {
    if (!view.sessionId) return 'no session';
    if (view.sessionId === lineage.sessionId) return 'this session';
    const pair = lineage.predecessors.find((entry) => entry.sessionId === view.sessionId);
    return pair && idTime(view.id) < pair.boundMs ? 'linked session' : 'other session';
  },
});

const LINKS = { [SESSIONS.b]: { sessionId: SESSIONS.a, boundMs: CLEAR_MS } };

const options = (root, session, args, extra = {}) => ({ 'state-root': root.stateRoot, session, args, ...extra });

const statusJson = async (root, session, providers, args = '') => {
  const run = await captureRun(() => status.run(options(root, session, args, { json: true }), {}, providers), root.repo);
  assert.equal(run.code, 0, run.stderr);
  return JSON.parse(run.stdout);
};

const writeLineageJobs = (root) => {
  const jobs = {
    a1: { id: jobIdOf('review', CLEAR_MS - 5000, 'aaaaa1'), sessionId: SESSIONS.a, createdMs: CLEAR_MS - 5000, terminal: true },
    a2: { id: jobIdOf('review', CLEAR_MS + 5000, 'aaaaa2'), sessionId: SESSIONS.a, createdMs: CLEAR_MS + 5000, terminal: false },
    a3: { id: jobIdOf('task', CLEAR_MS - 1000, 'aaaaa3'), sessionId: SESSIONS.a, createdMs: CLEAR_MS - 1000, terminal: false },
    b1: { id: jobIdOf('review', CLEAR_MS + 9000, 'bbbbb1'), sessionId: SESSIONS.b, createdMs: CLEAR_MS + 9000, terminal: false },
    c1: { id: jobIdOf('review', CLEAR_MS + 1000, 'ccccc1'), sessionId: SESSIONS.c, createdMs: CLEAR_MS + 1000, terminal: false },
  };
  for (const job of Object.values(jobs)) {
    const kind = job.id.split('-')[0];
    writeJob(root, {
      ...job,
      kind,
      state: job.terminal ? { state: 'completed', phase: 'done' } : { state: 'running', phase: 'running' },
      result: job.terminal ? resultRecord(job.id, kind) : undefined,
    });
  }
  return jobs;
};

test('Lineage filter: sessions A, B linked to A, and C see their lineage jobs; other sessions only reach the other-session line', async (t) => {
  const root = makeViewRoot(t);
  const jobs = writeLineageJobs(root);
  const providers = linkedProviders(LINKS);
  const asB = await statusJson(root, SESSIONS.b, providers);
  assert.deepEqual(asB.jobs.map((job) => job.id), [jobs.b1.id, jobs.a3.id, jobs.a1.id]);
  assert.deepEqual(asB.otherSessions.active.map((job) => job.id), [jobs.a2.id, jobs.c1.id]);
  const asC = await statusJson(root, SESSIONS.c, providers);
  assert.deepEqual(asC.jobs.map((job) => job.id), [jobs.c1.id]);
  assert.deepEqual(asC.otherSessions.active.map((job) => job.id), [jobs.b1.id, jobs.a2.id, jobs.a3.id]);
  assert.deepEqual([asC.otherSessions.finishedCount, asC.otherSessions.newestFinished], [1, [jobs.a1.id]]);
  const asA = await statusJson(root, SESSIONS.a, providers);
  assert.deepEqual(asA.jobs.map((job) => job.id), [jobs.a2.id, jobs.a3.id, jobs.a1.id]);
  const allB = await statusJson(root, SESSIONS.b, providers, '--all');
  assert.deepEqual(allB.jobs.map((job) => job.id), asB.jobs.map((job) => job.id), '--all keeps the lineage');
  // WHY: session B started with /clear, so its SessionStart hook left a start record; without one the session line names missing hooks.
  createStartRecord(root.stateRoot, SESSIONS.b, { schemaVersion: 1, sessionId: SESSIONS.b, source: 'clear', transcriptPath: null, scratchpadDir: null, cwd: root.repo, workspaceKey: root.workspace.key, hostPid: process.pid, at: new Date(CLEAR_MS).toISOString() });
  const text = await captureRun(() => status.run(options(root, SESSIONS.b, ''), {}, providers), root.repo);
  assert.match(text.stdout, /^Session: bbbbbbbb\. Earlier sessions linked by \/clear: 1\.$/m);
  assert.match(text.stdout, new RegExp(`^Other sessions: 2 active jobs in this workspace: ${jobs.a2.id} \\(review, running\\), ${jobs.c1.id} \\(review, running\\)\\.`, 'm'));
});

test('Lineage clear time: only jobs from before the clear reach the overview and the result of the successor', async (t) => {
  const providers = linkedProviders(LINKS);
  const cases = [];
  forAll(12, 7401, (random) => {
    cases.push(Array.from({ length: 1 + Math.floor(random() * 6) }, (_, index) => ({ offset: Math.floor((random() - 0.5) * 20_000), index, terminal: random() < 0.6 })));
  });
  for (const [at, jobs] of cases.entries()) {
    const root = makeViewRoot(t);
    const written = jobs.map(({ offset, index, terminal }) => {
      const id = jobIdOf('review', CLEAR_MS + offset, `x${String(at).padStart(2, '0')}${String(index).padStart(3, '0')}`);
      writeJob(root, { id, kind: 'review', sessionId: SESSIONS.a, createdMs: CLEAR_MS + offset, state: terminal ? { state: 'completed', phase: 'done' } : {}, result: terminal ? resultRecord(id, 'review') : undefined });
      return { id, before: offset < 0, terminal, createdMs: CLEAR_MS + offset };
    });
    const overview = await statusJson(root, SESSIONS.b, providers, '--all');
    const expected = written.filter((job) => job.before).toSorted((left, right) => right.createdMs - left.createdMs);
    assert.deepEqual(overview.jobs.map((job) => job.id).toSorted(), expected.map((job) => job.id).toSorted(), `case ${at}`);
    const after = written.filter((job) => !job.before);
    assert.equal(overview.otherSessions.active.length + overview.otherSessions.finishedCount, after.length, `case ${at}`);
    const newest = expected.find((job) => job.terminal);
    const shown = await captureRun(() => result.run(options(root, SESSIONS.b, '', { json: true }), {}, providers), root.repo);
    if (newest) assert.equal(JSON.parse(shown.stdout).job.id, newest.id, `case ${at}`);
    else assert.equal(shown.code, 1, `case ${at}`);
  }
});

test('Default choices: result takes the newest terminal job of the lineage, never a gate job, and names an active job alone', async (t) => {
  const root = makeViewRoot(t);
  const review = jobIdOf('review', BASE_MS);
  const gate = jobIdOf('gate', BASE_MS + 1000);
  writeJob(root, { id: review, kind: 'review', sessionId: SESSIONS.a, createdMs: BASE_MS, state: { state: 'completed', phase: 'done' }, result: resultRecord(review, 'review') });
  writeJob(root, { id: gate, kind: 'gate', sessionId: SESSIONS.a, createdMs: BASE_MS + 1000, state: { state: 'completed', phase: 'done' }, result: resultRecord(gate, 'gate') });
  const chosen = runView(root, ['result', '--state-root', root.stateRoot, '--session', SESSIONS.a, '--args', '', '--json']);
  assert.equal(JSON.parse(chosen.stdout).job.id, review);
  const other = makeViewRoot(t);
  const active = jobIdOf('task', BASE_MS);
  writeJob(other, { id: active, kind: 'task', sessionId: SESSIONS.a, createdMs: BASE_MS, state: { state: 'running' } });
  const refused = runView(other, ['result', '--state-root', other.stateRoot, '--session', SESSIONS.a, '--args', '']);
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, new RegExp(`^usage_error: Job ${active} has not finished\\. Check /agy:status ${active}\\.$`, 'm'));
  const named = runView(other, ['result', '--state-root', other.stateRoot, '--session', SESSIONS.a, '--args', active]);
  assert.equal(named.status, 1, 'an active job named by its id ends with the same error');
});

test('Explicit ids: an exact id finds a job of another session for status and result, with the owner line', async (t) => {
  const root = makeViewRoot(t);
  const id = jobIdOf('review', BASE_MS);
  writeJob(root, { id, kind: 'review', sessionId: SESSIONS.c, createdMs: BASE_MS, state: { state: 'completed', phase: 'done' }, result: resultRecord(id, 'review') });
  const shown = runView(root, ['status', '--state-root', root.stateRoot, '--session', SESSIONS.a, '--args', id]);
  assert.match(shown.stdout, /^Owner: another session cccccccc$/m);
  const rendered = runView(root, ['result', '--state-root', root.stateRoot, '--session', SESSIONS.a, '--args', id]);
  assert.equal(rendered.status, 0, rendered.stderr);
  assert.match(rendered.stdout, /^Owner: another session cccccccc$/m);
});

test('Explicit ids: a reference outside the pattern ends with usage_error before any file access', (t) => {
  const root = makeViewRoot(t);
  for (const subcommand of ['status', 'result', 'cancel']) {
    const run = runView(root, [subcommand, '--state-root', 'relative/state', '--session', SESSIONS.a, '--args', 'bad/ref']);
    assert.equal(run.status, 1, subcommand);
    assert.match(run.stderr, /^usage_error: /, `${subcommand}: the reference check runs before the state-root check`);
  }
});

const observingWith = (fields) => ({
  ...PROVIDERS,
  observe: (dir, id, opts) => {
    const observation = PROVIDERS.observe(dir, id, opts);
    return { ...observation, view: { ...observation.view, ...fields } };
  },
});

test('Terminal evidence (notice part): status and result show the worker_unresponsive kill notice of the reader', async (t) => {
  const root = makeViewRoot(t);
  const id = jobIdOf('review', BASE_MS);
  writeJob(root, { id, kind: 'review', sessionId: SESSIONS.a, createdMs: BASE_MS, state: { state: 'completed', phase: 'done' }, result: resultRecord(id, 'review') });
  const notice = 'The reaper killed a wedged worker after result.json: worker_unresponsive in reap-attempt-1.json.';
  const providers = observingWith({ notices: [notice] });
  const shown = await captureRun(() => status.run(options(root, SESSIONS.a, id), {}, providers), root.repo);
  assert.ok(shown.stdout.includes(`Notices:\n- ${notice}`), shown.stdout);
  const rendered = await captureRun(() => result.run(options(root, SESSIONS.a, id), {}, providers), root.repo);
  assert.ok(rendered.stdout.includes(`- ${notice}`), rendered.stdout);
  const overview = await captureRun(() => status.run(options(root, SESSIONS.a, ''), {}, providers), root.repo);
  assert.ok(overview.stdout.includes(`- ${id}: ${notice}`), 'the overview names the job of the notice');
});

test('Reader retry (notice part): an unreadable record shows its notice and the call writes nothing', async (t) => {
  const root = makeViewRoot(t);
  const id = jobIdOf('review', BASE_MS);
  writeJob(root, { id, kind: 'review', sessionId: SESSIONS.a, createdMs: BASE_MS, state: { state: 'running' } });
  const before = snapshot(root.stateRoot);
  const shown = await captureRun(() => status.run(options(root, SESSIONS.a, id), {}, observingWith({ notices: ['record unreadable: state.json'] })), root.repo);
  assert.match(shown.stdout, /^- record unreadable: state\.json$/m);
  assert.deepEqual(snapshot(root.stateRoot), before);
});

test('IT3-O21: status and result list the survivors of a dead worker from the view of reap-drain.json', async (t) => {
  const root = makeViewRoot(t);
  const id = jobIdOf('review', BASE_MS);
  writeJob(root, { id, kind: 'review', sessionId: SESSIONS.a, createdMs: BASE_MS, state: { state: 'running' }, reap: { schemaVersion: 1, state: 'failed', failureClass: 'worker_lost', at: new Date(BASE_MS).toISOString(), evidence: {} } });
  const providers = observingWith({ survivors: [{ identity: { pid: 4242, startedAt: 'x', command: 'sleep' }, origin: 'tool' }] });
  for (const handler of [status, result]) {
    const run = await captureRun(() => handler.run(options(root, SESSIONS.a, id), {}, providers), root.repo);
    assert.match(run.stdout, /^Survivors: pid 4242 sleep \(tool\)$/m);
  }
});

test('Sandboxed readers: status in a read-only job folder writes nothing, shows terminal record pending and starts no reaper', { skip: !POSIX || ROOT_USER }, async (t) => {
  const root = makeViewRoot(t);
  const id = jobIdOf('review', BASE_MS);
  const dead = spawnSync(process.execPath, ['-e', '']).pid;
  const dir = writeJob(root, { id, kind: 'review', sessionId: SESSIONS.a, createdMs: BASE_MS, state: { state: 'running', worker: { pid: dead, pgid: null, startedAt: 'x' } } });
  const starts = [];
  const providers = { ...PROVIDERS, startReaper: (...args) => starts.push(args) ?? { started: true, requested: false } };
  const before = snapshot(root.stateRoot);
  chmodSync(dir, 0o500);
  const shown = await (async () => {
    try {
      return await captureRun(() => status.run(options(root, SESSIONS.a, id), {}, providers), root.repo);
    } finally {
      chmodSync(dir, 0o700);
    }
  })();
  assert.match(shown.stdout.split('\n')[1], /\| terminal record pending \|/);
  assert.match(shown.stdout, /^- The worker is gone; terminal record pending\.$/m);
  assert.deepEqual(snapshot(root.stateRoot).map((line) => line.split(' ')[0]), before.map((line) => line.split(' ')[0]), 'no file appears');
  assert.deepEqual(starts, []);
  const next = await captureRun(() => status.run(options(root, SESSIONS.a, id), {}, providers), root.repo);
  assert.match(next.stdout, /failed \(worker_lost\)/);
  assert.ok(existsSync(join(dir, 'reap.json')), 'the next writable reader writes reap.json');
});


test('recorded command mode reaches the job detail, status text and both JSON views', async (t) => {
  const root = makeViewRoot(t);
  const examples = [
    ['review', 'sandboxed', {}, 'sandboxed'], ['task', 'denied', { profile: 'task-read-only' }, 'denied'],
    ['review', undefined, {}, null], ['task', 'denied', { profile: 'task-write', write: true }, null],
    ['task', 'future', { profile: 'task-read-only' }, null], ['seed', 'denied', { profile: 'transfer-seed' }, null],
  ];
  for (const [index, [kind, commandMode, request, expected]] of examples.entries()) {
    const createdMs = Date.now() + index;
    const id = jobIdOf(kind, createdMs);
    writeJob(root, {
      id, kind, sessionId: SESSIONS.a, createdMs, request,
      state: { state: 'completed', phase: 'done', ...(commandMode === undefined ? {} : { commandMode }) },
      result: resultRecord(id, kind),
    });
    const args = options(root, SESSIONS.a, id);
    const output = await captureRun(() => status.run(args, {}), root.repo);
    assert.equal(output.code, 0, output.stderr);
    assert.deepEqual(output.stdout.match(/^Commands: .*$/gm), expected === null ? null : [`Commands: ${expected}`]);
    if (expected) assert.match(output.stdout, /Placement: [^\n]*\nCommands: /);
    assert.equal((await statusJson(root, SESSIONS.a, PROVIDERS, id)).job.commandMode, expected);
    const jsonResult = await captureRun(() => result.run({ ...args, json: true }, {}), root.repo);
    assert.equal(jsonResult.code, 0, jsonResult.stderr);
    assert.equal(JSON.parse(jsonResult.stdout).job.commandMode, expected);
  }
});
