// SPDX-License-Identifier: Apache-2.0
/** @file Checks job reference and live-folder selection beyond the bounds of the workspace view scan. */

import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { test } from 'node:test';
import { CANCEL_PROVIDERS, run as cancel } from '../plugins/agy/scripts/lib/handlers/cancel.mjs';
import { run as result } from '../plugins/agy/scripts/lib/handlers/result.mjs';
import { PROVIDERS, readViews, run as status } from '../plugins/agy/scripts/lib/handlers/status.mjs';
import { cancelTarget, selectJobs } from '../plugins/agy/scripts/lib/job-control.mjs';
import { addLive } from '../plugins/agy/scripts/lib/state-live.mjs';
import { createLink } from '../plugins/agy/scripts/lib/state-sessions.mjs';
import { consumeTicket, createTicket } from '../plugins/agy/scripts/lib/state-tickets.mjs';
import { BASE_MS, SESSIONS, captureRun, jobIdOf, makeViewRoot, readJsonIf, resultRecord, snapshot, writeJob } from './fixtures/state/G-view-fixtures.mjs';
import { forAll } from './generators.mjs';

const CALLER = SESSIONS.b;
const OWNERS = [SESSIONS.a, CALLER, SESSIONS.c];
const CLEAR_MS = BASE_MS + 1000;
const iso = (ms) => new Date(ms).toISOString();
const draw = (random, count) => Math.floor(random() * count);

const linkCaller = (root) => {
  assert.ok(createLink(root.stateRoot, {
    schemaVersion: 1,
    sessionId: CALLER,
    predecessorId: SESSIONS.a,
    clearedAtMs: CLEAR_MS,
    lineage: [{ sessionId: SESSIONS.a, boundMs: CLEAR_MS }],
    hostPid: process.pid,
    endHalfAtMs: CLEAR_MS,
    startHalfAtMs: CLEAR_MS + 10,
    completedBy: 'SessionStart',
  }));
};

const storeJob = (root, { createdMs, sessionId = CALLER, finished = false, live = false, kind = 'review' }) => {
  const id = jobIdOf(kind, createdMs);
  const dir = writeJob(root, {
    id, kind, sessionId, createdMs,
    state: finished ? { state: 'completed', phase: 'done' } : {},
    result: finished ? resultRecord(id, kind) : undefined,
  });
  if (live) assert.ok(addLive(root.stateRoot, { jobId: id, workspaceKey: root.workspace.key, kind, createdAt: iso(createdMs) }));
  return { id, dir };
};

const callFor = (root, reference, everyLive = false, startedMs = Date.now() - 1000) => ({
  reference, everyLive, startedMs, sessionId: CALLER, workspaceKey: root.workspace.key, write: false, home: root.home,
});

const refused = (message) => ({ ok: false, error: { type: 'usage_error', message } });

test('A reference selects its job after the scan deadline at any age and across sessions', async (t) => {
  const cases = [];
  forAll(48, 6299, (random, index) => {
    const olderTarget = index % 3 === 0;
    const size = olderTarget ? 101 + draw(random, 20) : 1 + draw(random, 120);
    const position = olderTarget ? 100 + draw(random, size - 100) : draw(random, Math.min(size, 100));
    const owner = OWNERS[draw(random, OWNERS.length)];
    const finished = random() < 0.5;
    const exact = random() < 0.5;
    const live = random() < 0.5 && !finished;
    cases.push({ size, position, owner, finished, exact, live });
  });
  for (const [index, generated] of cases.entries()) {
    const { size, position, owner, finished, exact, live } = generated;
    const root = makeViewRoot(t);
    linkCaller(root);
    for (let slot = 0; slot < size; slot += 1) {
      const target = slot === position;
      storeJob(root, { createdMs: BASE_MS - slot, sessionId: target ? owner : CALLER, finished: target && finished, live: target && live });
    }

    const id = jobIdOf('review', BASE_MS - position);
    // WHY: distinct creation times let the prefix name only the target without using its random part.
    const reference = exact ? id : id.slice(0, -6);
    const scan = await readViews(root.stateRoot, callFor(root, reference), PROVIDERS);
    const context = `case ${index} of seed 6299: ${JSON.stringify(generated)}`;
    assert.ok(scan.views.some((view) => view.id === id), context);
    const shown = selectJobs(scan.views, scan.lineage, reference, 'status');
    assert.deepEqual(shown.jobs?.map((job) => job.id), [id], context);
    const rendered = selectJobs(scan.views, scan.lineage, reference, 'result');
    if (finished) {
      assert.deepEqual(rendered.jobs?.map((job) => [job.id, job.terminal]), [[id, true]], context);
    } else {
      assert.deepEqual(rendered, refused(`Job ${id} has not finished. Check /agy:status ${id}.`), context);
    }
    const cancelled = cancelTarget(scan.views, scan.lineage, reference);
    if (exact || owner !== SESSIONS.c) {
      assert.equal(cancelled.view?.id, id, context);
    } else {
      assert.deepEqual(cancelled, refused(`No job matches ${reference}.`), context);
    }
  }
});

test('After the deadline cancel without a reference selects among all live jobs of the lineage', async (t) => {
  const cases = [];
  forAll(24, 6012, (random) => {
    const activeOwners = Array.from({ length: draw(random, 6) }, () => (random() < 0.5 ? SESSIONS.a : CALLER));
    cases.push({ activeOwners, otherCount: 1 + draw(random, 8) + (random() < 0.15 ? 100 : 0) });
  });
  for (const [index, { activeOwners, otherCount }] of cases.entries()) {
    const root = makeViewRoot(t);
    linkCaller(root);
    const active = activeOwners.map((sessionId, slot) => storeJob(root, { createdMs: BASE_MS - slot, sessionId, live: true }).id);
    const otherLive = storeJob(root, { createdMs: BASE_MS - 10, sessionId: SESSIONS.c, live: true }).id;
    for (let slot = 1; slot <= otherCount; slot += 1) storeJob(root, { createdMs: BASE_MS + slot, finished: true });

    const call = callFor(root, null, true);
    const scan = await readViews(root.stateRoot, call, PROVIDERS);
    const context = `case ${index} of seed 6012`;
    assert.deepEqual(scan.views.map((view) => view.id), [...active, otherLive], context);
    const boundedCount = Math.min(otherCount, 100);
    assert.deepEqual(scan.notices, [`Status read 0 of ${boundedCount} job folders within its time bound.`], context);
    const selected = cancelTarget(scan.views, scan.lineage, null);
    if (active.length === 1) {
      assert.equal(selected.view?.id, active[0], context);
    } else {
      const message = active.length === 0
        ? 'No active job of this session to cancel.'
        : `${active.length} jobs are active: ${active.join(', ')}. Pass the job id to cancel.`;
      assert.deepEqual(selected, refused(message), context);
    }

    const bounded = await readViews(root.stateRoot, { ...call, everyLive: false }, PROVIDERS);
    assert.deepEqual(bounded.views, [], context);
    assert.deepEqual(bounded.notices, [`Status read 0 of ${boundedCount + active.length + 1} job folders within its time bound.`], context);
  }
});

test('An exact cancel reference still finds the folder of a consumed ticket at 601 ms', async (t) => {
  const root = makeViewRoot(t);
  const jobId = jobIdOf('task', BASE_MS);
  const ticket = {
    schemaVersion: 1, jobId, sessionId: CALLER, workspaceKey: root.workspace.key,
    mintedAt: iso(BASE_MS), expiresAt: iso(BASE_MS + 600_000), followUp: null,
    request: {
      schemaVersion: 1, kind: 'task', sessionId: CALLER, workspaceKey: root.workspace.key,
      workspaceRoot: root.workspace.root, cwd: root.workspace.root, profile: 'task-write', write: true,
      taskText: 'fix it', rawArguments: 'fix it', flags: {}, model: null, effort: null, resume: null,
      wait: false, followUp: null, createdAt: iso(BASE_MS),
    },
  };
  assert.ok(createTicket(root.stateRoot, ticket).ok);
  assert.ok(consumeTicket(root.stateRoot, root.workspace.key, jobId).ok);
  const target = storeJob(root, { createdMs: BASE_MS, kind: 'task' });
  storeJob(root, { createdMs: BASE_MS + 1 });
  storeJob(root, { createdMs: BASE_MS + 2 });

  const scan = await readViews(root.stateRoot, callFor(root, jobId, false, Date.now() - 601), PROVIDERS);
  assert.equal(cancelTarget(scan.views, scan.lineage, jobId).view?.id, jobId);
  assert.equal(scan.entries.get(jobId)?.dir, target.dir);
});

const optionsFor = (root, args) => ({ 'state-root': root.stateRoot, session: CALLER, args });

const delayed = (providers) => ({
  ...providers,
  lineage: (root, sessionId) => {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 650);
    return providers.lineage(root, sessionId);
  },
});

for (const [name, run, usePrefix] of [['status', status, true], ['result', result, false]]) {
  test(`${name} with a reference finds the job after a 650 ms provider delay`, async (t) => {
    const root = makeViewRoot(t);
    const { id } = storeJob(root, { createdMs: BASE_MS, finished: true });
    storeJob(root, { createdMs: BASE_MS + 1, finished: true });
    const options = { ...optionsFor(root, usePrefix ? id.slice(0, -6) : id), json: true };
    const output = await captureRun(() => run(options, {}, delayed(PROVIDERS)), root.repo);
    assert.equal(output.code, 0, output.stdout);
    assert.equal(JSON.parse(output.stdout).job.id, id);
  });
}

for (const named of [true, false]) {
  test(`cancel ${named ? 'with a reference' : 'without a reference'} finds the job after a 650 ms provider delay`, async (t) => {
    const root = makeViewRoot(t);
    const target = storeJob(root, { createdMs: BASE_MS, live: true });
    storeJob(root, { createdMs: BASE_MS + 1, finished: true });
    const providers = delayed({ ...CANCEL_PROVIDERS, ackWaitMs: 0, startReaper: () => ({ started: false, requested: false }) });
    const options = { ...optionsFor(root, named ? target.id : ''), json: true };
    const output = await captureRun(() => cancel(options, {}, providers), root.repo);
    assert.equal(output.code, 0, output.stdout);
    assert.equal(JSON.parse(output.stdout).job.id, target.id);
    assert.equal(readJsonIf(join(target.dir, 'cancel.json'))?.requestedBy, CALLER);
  });
}

test('status without a reference leaves a live job unread after a 650 ms provider delay', async (t) => {
  const root = makeViewRoot(t);
  storeJob(root, { createdMs: BASE_MS, live: true });
  const options = { ...optionsFor(root, ''), json: true };
  const output = await captureRun(() => status(options, {}, delayed(PROVIDERS)), root.repo);
  assert.equal(output.code, 0, output.stdout);
  const { jobs, notices } = JSON.parse(output.stdout);
  assert.deepEqual(jobs, []);
  assert.ok(notices.includes('Status read 0 of 1 job folders within its time bound.'));
});

test('cancel with an exact id reads only the named folder after a 650 ms provider delay', async (t) => {
  const root = makeViewRoot(t);
  const target = storeJob(root, { createdMs: BASE_MS, finished: true });
  storeJob(root, { createdMs: BASE_MS + 1, live: true });
  const observed = [];
  const providers = delayed({
    ...CANCEL_PROVIDERS,
    observe: (dir, id, options, known) => {
      observed.push(dir);
      return CANCEL_PROVIDERS.observe(dir, id, options, known);
    },
  });
  const options = { ...optionsFor(root, target.id), json: true };
  const output = await captureRun(() => cancel(options, {}, providers), root.repo);
  assert.equal(output.code, 0, output.stdout);
  assert.equal(JSON.parse(output.stdout).job.id, target.id);
  assert.deepEqual(observed, [target.dir]);
});

test('A reference without a job folder or a ticket fails in each handler', async (t) => {
  const root = makeViewRoot(t);
  storeJob(root, { createdMs: BASE_MS + 1, finished: true });
  const before = snapshot(root.stateRoot);
  const reference = jobIdOf('review', BASE_MS);
  for (const [name, run] of [['status', status], ['result', result], ['cancel', cancel]]) {
    const output = await captureRun(() => run(optionsFor(root, reference), {}), root.repo);
    assert.deepEqual(output, { code: 1, stdout: '', stderr: `usage_error: No job matches ${reference}.\n` }, name);
    assert.deepEqual(snapshot(root.stateRoot), before, name);
  }
});

test('Status with a reference and no state root reports that the job does not exist', async (t) => {
  const root = makeViewRoot(t);
  const stateRoot = join(root.base, 'data', 'agy-new', 'state');
  const reference = jobIdOf('review', BASE_MS);
  const options = { ...optionsFor(root, reference), 'state-root': stateRoot };
  const output = await captureRun(() => status(options, {}), root.repo);
  assert.deepEqual(output, { code: 1, stdout: '', stderr: `usage_error: No job ${reference} exists.\n` });
  assert.equal(existsSync(stateRoot), false);
});

test('The time bound notice counts only the bounded candidates and reads', async (t) => {
  const root = makeViewRoot(t);
  const reference = 'task';
  const { id } = storeJob(root, { createdMs: BASE_MS, finished: true, kind: 'task' });
  const createdMs = BASE_MS + 1;
  writeJob(root, { id: jobIdOf('review', createdMs, 'task01'), kind: 'review', sessionId: CALLER, createdMs });
  for (let slot = 1; slot <= 101; slot += 1) storeJob(root, { createdMs: BASE_MS - slot, finished: true });
  const call = callFor(root, reference);
  const observed = [];
  const providers = {
    ...PROVIDERS,
    observe: (dir, jobId, options, known) => {
      observed.push(jobId);
      return PROVIDERS.observe(dir, jobId, options, known);
    },
  };
  const named = await readViews(root.stateRoot, call, providers);
  assert.deepEqual(observed, [id]);
  assert.deepEqual(named.views.map((view) => view.id), [id]);
  assert.deepEqual(named.notices, ['Status read 0 of 99 job folders within its time bound.']);

  const overview = await readViews(root.stateRoot, { ...call, reference: null }, PROVIDERS);
  assert.deepEqual(overview.views, []);
  assert.deepEqual(overview.notices, ['Status read 0 of 100 job folders within its time bound.']);
});

test('The required and bounded passes observe each folder once and return newest first', async (t) => {
  const root = makeViewRoot(t);
  const oldest = storeJob(root, { createdMs: BASE_MS, live: true }).id;
  const middle = storeJob(root, { createdMs: BASE_MS + 1 }).id;
  const newest = storeJob(root, { createdMs: BASE_MS + 2 }).id;
  for (const [reference, everyLive, observationOrder] of [[middle, false, [middle, newest, oldest]], [null, true, [oldest, newest, middle]]]) {
    const counts = new Map();
    const providers = {
      ...PROVIDERS,
      observe: (dir, id, options, known) => {
        counts.set(id, (counts.get(id) ?? 0) + 1);
        return PROVIDERS.observe(dir, id, options, known);
      },
    };
    const scan = await readViews(root.stateRoot, callFor(root, reference, everyLive, Date.UTC(2100, 0, 1)), providers);
    assert.deepEqual([...counts], observationOrder.map((id) => [id, 1]));
    assert.deepEqual([...scan.entries.keys()], [newest, middle, oldest]);
    assert.deepEqual(scan.notices, []);
  }
});
