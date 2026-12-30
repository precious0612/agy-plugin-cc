// SPDX-License-Identifier: Apache-2.0
/** @file Checks the scope and write tolerance of status and result. */

import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { basename, dirname, join, sep } from 'node:path';
import process from 'node:process';
import { test } from 'node:test';
import { CANCEL_PROVIDERS, run as cancel } from '../plugins/agy/scripts/lib/handlers/cancel.mjs';
import { run as result } from '../plugins/agy/scripts/lib/handlers/result.mjs';
import { PROVIDERS, run as status } from '../plugins/agy/scripts/lib/handlers/status.mjs';
import { LAUNCH_BOUND_MS } from '../plugins/agy/scripts/lib/job-control.mjs';
import { consumeTicket, createTicket } from '../plugins/agy/scripts/lib/state-tickets.mjs';
import { CONVERSATION, SESSIONS, captureRun, jobIdOf, makeViewRoot, readJsonIf, resultRecord, snapshot, writeJob } from './fixtures/state/G-view-fixtures.mjs';

const queried = [status, result];
const sessionId = SESSIONS.a;
const iso = (ms) => new Date(ms).toISOString();
const unexpectedReaper = () => assert.fail('No reaper should start');
const quiet = { ...PROVIDERS, startReaper: unexpectedReaper };
const query = async (root, run, options = {}, providers = quiet) => {
  const unexpected = [];
  const checked = providers.startReaper === unexpectedReaper
    ? { ...providers, startReaper: (...args) => { unexpected.push(args); unexpectedReaper(); } }
    : providers;
  try {
    return await captureRun(() => run({ 'state-root': root.stateRoot, session: sessionId, ...options }, {}, checked), root.repo);
  } finally {
    assert.deepEqual(unexpected, [], 'No reaper should start');
  }
};

const job = (root, createdMs, fields = {}) => {
  const id = fields.id ?? jobIdOf('task', createdMs);
  const dir = writeJob(root, { id, kind: 'task', sessionId, createdMs, ...fields });
  return { id, dir };
};

const finished = (root, createdMs, id = jobIdOf('task', createdMs)) =>
  job(root, createdMs, { id, state: { state: 'completed', phase: 'done' }, result: resultRecord(id, 'task') });

const expiredTicket = (root, ms, { owner = sessionId, followUp = null, consumed = true } = {}) => {
  const jobId = jobIdOf('task', ms);
  const ticket = {
    schemaVersion: 1, jobId, sessionId: owner, workspaceKey: root.workspace.key, mintedAt: iso(ms), expiresAt: iso(ms + 600_000), followUp,
    request: { kind: 'task', sessionId: owner, workspaceKey: root.workspace.key, workspaceRoot: root.repo, createdAt: iso(ms), taskText: 'Read the logs', followUp },
  };
  assert.ok(createTicket(root.stateRoot, ticket).ok);
  if (consumed) assert.ok(consumeTicket(root.stateRoot, root.workspace.key, jobId).ok);
  return { id: jobId, dir: join(root.jobsDir, jobId) };
};

const deny = (t, method, matches, code = 'EPERM') => {
  const original = fs[method];
  const calls = [];
  const patch = t.mock.method(fs, method, (...args) => {
    if (!matches(...args)) return original(...args);
    calls.push(args[0]);
    throw Object.assign(new Error(`${code}: ${method} ${args[0]}`), { code });
  });
  syncBuiltinESMExports();
  t.after(() => {
    patch.mock.restore();
    syncBuiltinESMExports();
  });
  return calls;
};

const querySources = [
  ['tickets', (root) => join(dirname(root.jobsDir), 'tickets'), 'EACCES'],
  ['live index', (root) => join(root.stateRoot, 'live'), 'EIO'],
];

for (const [name, sourcePath, code] of querySources) {
  test(`An exact job folder answers status and result while the ${name} cannot be listed`, async (t) => {
    const root = makeViewRoot(t);
    const done = finished(root, Date.now());
    deny(t, 'readdirSync', (path) => path === sourcePath(root), code);
    for (const run of queried) {
      const output = await query(root, run, { args: done.id, json: true });
      assert.equal(output.code, 0, output.stderr);
      assert.equal(JSON.parse(output.stdout).job.id, done.id);
    }
  });

  test(`Cancel still fails when the ${name} cannot be listed`, async (t) => {
    const root = makeViewRoot(t);
    const active = job(root, Date.now());
    const before = snapshot(root.stateRoot);
    deny(t, 'readdirSync', (path) => path === sourcePath(root), code);
    await assert.rejects(query(root, cancel, { args: active.id }, { ...CANCEL_PROVIDERS, startReaper: unexpectedReaper }), { code });
    assert.deepEqual(snapshot(root.stateRoot), before);
  });
}

test('An exact job wait and result answer when the live entry itself cannot be read', async (t) => {
  const root = makeViewRoot(t);
  const done = finished(root, Date.now());
  deny(t, 'lstatSync', (path) => path === join(root.stateRoot, 'live', `${done.id}.json`), 'EPERM');
  for (const run of queried) {
    const output = await query(root, run, { args: done.id, json: true, ...(run === status ? { wait: true } : {}) });
    assert.equal(output.code, 0, output.stderr);
    assert.equal(JSON.parse(output.stdout).job.id, done.id);
  }
});

test('Status and result list the remaining jobs when either or both sources cannot be read', async (t) => {
  const root = makeViewRoot(t);
  const done = finished(root, Date.now());
  const notices = [
    'The rescue tickets could not be read, so a pending rescue can be missing here.',
    'The index of running jobs could not be read, so an older running job can be missing here.',
  ];
  let missing = [];
  deny(t, 'readdirSync', (path) => missing.some((index) => path === querySources[index][1](root)), 'EIO');
  for (missing of [[0], [1], [0, 1]]) {
    const shown = await query(root, status, { json: true });
    assert.equal(shown.code, 0, shown.stderr);
    const payload = JSON.parse(shown.stdout);
    assert.ok(payload.jobs.some(({ id }) => id === done.id));
    assert.deepEqual(payload.notices.filter((notice) => notices.includes(notice)), missing.map((index) => notices[index]));
    const text = await query(root, status, { inject: true });
    for (const [index, notice] of notices.entries()) assert.equal(text.stdout.split('\n').includes(`- ${notice}`), missing.includes(index));
    const output = await query(root, result, { json: true });
    assert.equal(output.code, 0, output.stderr);
    assert.equal(JSON.parse(output.stdout).job.id, done.id);
  }
});

test('the first status and result queries show a failed launch when the live index is inaccessible', async (t) => {
  const roots = queried.map(() => makeViewRoot(t));
  const tickets = roots.map((root) => expiredTicket(root, Date.now() - 3_600_000));
  const indexes = roots.map(({ stateRoot }) => join(stateRoot, 'live'));
  const listings = deny(t, 'readdirSync', (path) => indexes.includes(path), 'EIO');
  deny(t, 'lstatSync', (path) => indexes.some((index) => dirname(path) === index));

  for (const [index, run] of queried.entries()) {
    const ticket = tickets[index];
    assert.equal(fs.existsSync(ticket.dir), false);
    const output = await query(roots[index], run, { json: true });
    assert.equal(output.code, 0, output.stdout + output.stderr);
    const payload = JSON.parse(output.stdout);
    const shown = run === status ? payload.jobs.find(({ id }) => id === ticket.id) : payload.job;
    assert.deepEqual([shown?.id, shown?.failureClass], [ticket.id, 'launch_failed']);
    assert.equal(readJsonIf(join(ticket.dir, 'reap.json')).failureClass, 'launch_failed');
  }
  assert.deepEqual(listings, indexes);
});

test('A prefix and an exact ticket ID keep the ticket-list error', async (t) => {
  const root = makeViewRoot(t);
  const ms = Date.now();
  const done = finished(root, ms);
  const ticket = expiredTicket(root, ms + 1, { consumed: false });
  deny(t, 'readdirSync', (path) => path === join(dirname(root.jobsDir), 'tickets'), 'EACCES');
  for (const run of queried) {
    for (const args of [done.id.slice(0, -1), ticket.id]) {
      await assert.rejects(query(root, run, { args }), { code: 'EACCES' });
    }
  }
});

const missingRecord = (id) => `The record of job ${id} no longer exists. A retention limit or a removal by hand took it, so its result cannot be shown.`;
const shortWait = { wait: true, 'timeout-ms': '600', 'poll-interval-ms': '100' };

test('A wait whose job folder vanished stops on the next poll with a usage error', async (t) => {
  const root = makeViewRoot(t);
  const ms = Date.now();
  const active = job(root, ms);
  const other = finished(root, ms - 1);
  const before = snapshot(root.stateRoot).filter((file) => !file.includes(active.id));
  const attempts = deny(t, 'openSync', (path, flags) => flags === 'wx' && dirname(String(path)) === active.dir);
  let reads = 0;
  const providers = {
    ...quiet,
    observe: (dir, id, options, known) => {
      const observation = PROVIDERS.observe(dir, id, options, known);
      if (id === active.id && ++reads === 1) fs.rmSync(dir, { recursive: true });
      return observation;
    },
  };
  const output = await query(root, status, { args: active.id, ...shortWait }, providers);
  assert.deepEqual(output, { code: 1, stdout: '', stderr: `usage_error: ${missingRecord(active.id)}\n` });
  assert.equal(reads, 1);
  assert.deepEqual(attempts, []);
  assert.ok(fs.existsSync(other.dir));
  assert.deepEqual(snapshot(root.stateRoot), before);
});

test('An existing job folder that survives the first wait poll is still remembered when it vanishes', async (t) => {
  const root = makeViewRoot(t);
  const active = job(root, Date.now());
  let reads = 0;
  const providers = {
    ...quiet,
    observe: (dir, id, options, known) => {
      const observation = PROVIDERS.observe(dir, id, options, known);
      // The first read selects the job. The second read is the first poll.
      if (++reads === 2) {
        assert.equal(observation.view.terminal, false);
        fs.rmSync(dir, { recursive: true });
      }
      return observation;
    },
  };
  const output = await query(root, status, { args: active.id, ...shortWait }, providers);
  assert.deepEqual(output, { code: 1, stdout: '', stderr: `usage_error: ${missingRecord(active.id)}\n` });
  assert.equal(reads, 2);
});

test('A ticket wait keeps polling before launch and never recreates a job folder it has seen', async (t) => {
  const root = makeViewRoot(t);
  const ms = Date.now();
  const ticket = expiredTicket(root, ms, { consumed: false });
  const before = snapshot(root.stateRoot);
  let ticketReads = 0;
  let folderReads = 0;
  const providers = {
    ...quiet,
    ticketView: (entry) => {
      if (++ticketReads === 2) {
        assert.equal(fs.existsSync(ticket.dir), false);
        job(root, ms, { id: ticket.id });
      }
      return PROVIDERS.ticketView(entry);
    },
    observe: (dir, id, options, known) => {
      const observation = PROVIDERS.observe(dir, id, options, known);
      if (++folderReads === 1) fs.rmSync(dir, { recursive: true });
      return observation;
    },
    tickets: (...args) => PROVIDERS.tickets(...args).map((entry) => folderReads === 0 ? entry : {
      state: 'consumed', ticket: { ...entry.ticket, expiresAt: iso(ms - 3_600_000) },
    }),
  };
  const output = await query(root, status, { args: ticket.id, json: true, ...shortWait }, providers);
  assert.equal(output.code, 1, output.stdout);
  assert.deepEqual(JSON.parse(output.stdout), { ok: false, error: { type: 'usage_error', message: missingRecord(ticket.id) } });
  assert.deepEqual([ticketReads, folderReads], [2, 1]);
  assert.equal(fs.existsSync(ticket.dir), false);
  assert.deepEqual(snapshot(root.stateRoot), before);
});

for (const ticketOffset of [-10, 10]) {
  for (const json of [false, true]) {
    for (const [form, run] of [['status by ID', status], ['wait by ID', status], ['result by ID', result], ['status overview', status], ['default result', result]]) {
      const relative = ticketOffset < 0 ? 'an older' : 'a newer';
      test(`${form} in ${json ? 'JSON' : 'text'} with ${relative} expired ticket on read-only state`, async (t) => {
        const root = makeViewRoot(t);
        const ms = Date.now() - 3_600_000;
        const done = finished(root, ms);
        const running = job(root, ms + 1);
        const ticket = expiredTicket(root, ms + ticketOffset);
        const before = snapshot(root.stateRoot);
        const mkdirs = deny(t, 'mkdirSync', (path) => String(path).startsWith(`${root.stateRoot}${sep}`));
        deny(t, 'openSync', (path, flags) => flags === 'wx' && String(path).startsWith(`${root.stateRoot}${sep}`), 'EROFS');
        const named = form.endsWith('by ID');
        const options = { ...(named ? { args: done.id } : {}), json, ...(form === 'wait by ID' ? { wait: true } : {}) };
        const output = await query(root, run, options);
        assert.equal(output.code, 0, output.stderr);
        assert.ok(output.stdout.includes(done.id));
        if (json) {
          const payload = JSON.parse(output.stdout);
          if (form === 'status overview') {
            assert.equal(payload.jobs.find((view) => view.id === ticket.id)?.state, 'terminal record pending');
            assert.equal(payload.jobs.find((view) => view.id === running.id)?.state, 'running');
          } else {
            assert.equal(payload.job.id, done.id);
          }
          if (form === 'default result') assert.equal(payload.unrecordedNotice?.includes(ticket.id) ?? false, ticketOffset > 0);
        } else {
          assert.equal(output.stdout.includes(ticket.id), form === 'status overview' || (form === 'default result' && ticketOffset > 0));
          if (form === 'status overview') assert.match(output.stdout, /terminal record pending/);
        }
        assert.equal(mkdirs.length > 0, !named);
        assert.deepEqual(snapshot(root.stateRoot), before);
      });
    }
  }
}

test('The inject forms read expired tickets and put one notice for every newer unrecorded end before the result', async (t) => {
  const root = makeViewRoot(t);
  const ms = Date.now() - 3_600_000;
  const done = finished(root, ms);
  job(root, ms + 1);
  const older = expiredTicket(root, ms - 10);
  const newer = [expiredTicket(root, ms + 10), expiredTicket(root, ms + 20), job(root, ms + 30, { state: null })];
  const foreign = expiredTicket(root, ms + 40, { owner: SESSIONS.b });
  const before = snapshot(root.stateRoot);
  const mkdirs = deny(t, 'mkdirSync', (path) => String(path).startsWith(`${root.stateRoot}${sep}`));
  const shown = await query(root, status, { inject: true });
  assert.equal(shown.code, 0);
  for (const ticket of [older, ...newer]) assert.ok(shown.stdout.includes(ticket.id));
  assert.match(shown.stdout, /terminal record pending/);
  const output = await query(root, result, { inject: true });
  assert.equal(output.code, 0);
  const [notice, header] = output.stdout.split('\n');
  for (const ticket of newer) assert.ok(notice.includes(ticket.id), output.stdout);
  for (const excluded of [older, foreign]) assert.ok(!notice.includes(excluded.id));
  assert.equal(header, `Newest finished job: ${done.id}`);
  assert.deepEqual(mkdirs, []);
  assert.deepEqual(snapshot(root.stateRoot), before);
});

test('Default and injected result leave newer unrecorded gate jobs out of the notice', async (t) => {
  const root = makeViewRoot(t);
  const ms = Date.now() - 3_600_000;
  const done = finished(root, ms);
  const gate = job(root, ms + 1, { id: jobIdOf('gate', ms + 1), kind: 'gate', state: null });
  const ticket = expiredTicket(root, ms + 2);
  deny(t, 'openSync', (path, flags) => flags === 'wx' && dirname(String(path)) === gate.dir, 'EROFS');
  deny(t, 'mkdirSync', (path) => path === ticket.dir, 'EROFS');
  const notice = `Newer jobs ended without a recorded result: ${ticket.id}.`;
  const output = await query(root, result, { json: true });
  const injected = await query(root, result, { inject: true });
  assert.equal(output.code, 0, output.stderr);
  assert.equal(injected.code, 0, injected.stderr);
  const payload = JSON.parse(output.stdout);
  assert.equal(payload.job.id, done.id);
  assert.deepEqual([payload.unrecordedNotice, ...injected.stdout.split('\n').slice(0, 2)], [notice, notice, `Newest finished job: ${done.id}`]);
});

for (const cleanup of [false, true]) {
  test(`Result answers when removal of ${cleanup ? 'an old inbox file' : 'the used arguments file'} is refused`, async (t) => {
    const root = makeViewRoot(t);
    const done = finished(root, Date.now() - 3_600_000);
    const inbox = join(root.stateRoot, 'inbox');
    fs.mkdirSync(inbox);
    const args = join(inbox, 'agy-args-current.txt');
    const old = join(inbox, 'agy-args-old.txt');
    fs.writeFileSync(args, done.id);
    fs.writeFileSync(old, '');
    fs.utimesSync(old, 1, 1);
    const denied = cleanup ? old : args;
    const removals = deny(t, 'unlinkSync', (path) => path === denied, 'EACCES');
    const output = await query(root, result, { 'args-file': args, json: true });
    assert.equal(output.code, 0, output.stderr);
    assert.equal(JSON.parse(output.stdout).job.id, done.id);
    assert.deepEqual(removals, [denied]);
    assert.equal(fs.existsSync(args), !cleanup);
  });
}

test('Status returns the recorded end when filing its reaper request is refused', async (t) => {
  const root = makeViewRoot(t);
  const stale = job(root, Date.now() - 3_600_000, { state: null });
  const attempts = deny(t, 'openSync', (path, flags) => flags === 'wx' && basename(String(path)).includes(`reap-request-${stale.id}`));
  const output = await query(root, status, { args: stale.id, json: true }, PROVIDERS);
  assert.equal(output.code, 0, output.stderr);
  assert.equal(JSON.parse(output.stdout).job.failureClass, 'launch_failed');
  assert.equal(attempts.length, 1);
});

for (const [form, run, named] of [['status overview', status, false], ['named status', status, true], ['named result', result, true]]) {
  test(`${form} requests the reaper for a stale job with a corrupt record`, async (t) => {
    const root = makeViewRoot(t);
    const stale = job(root, Date.now() - 120_000, { files: { heartbeat: '', 'cancel.json': '{' } });
    const oldBeat = (Date.now() - 90_000) / 1000;
    fs.utimesSync(join(stale.dir, 'heartbeat'), oldBeat, oldBeat);
    const requests = [];
    const providers = { ...quiet, startReaper: (...args) => requests.push(args) };
    const output = await query(root, run, named ? { args: stale.id } : {}, providers);
    assert.equal(output.code, run === result ? 1 : 0, output.stderr);
    assert.deepEqual(requests, [[root.stateRoot, root.workspace.key, stale.id]]);
    assert.equal(fs.existsSync(join(stale.dir, 'reap.json')), false);
  });
}

test('Result returns the recorded end when the reaper start is refused after its request', async (t) => {
  const root = makeViewRoot(t);
  const stale = job(root, Date.now() - 3_600_000, { state: null });
  const attempts = [];
  const spawn = childProcess.spawn;
  const patch = t.mock.method(childProcess, 'spawn', (command, args, options) => {
    if (command !== process.execPath || args[1] !== 'reap') return spawn(command, args, options);
    attempts.push(args.at(-1));
    throw Object.assign(new Error('reaper spawn refused'), { code: 'EPERM' });
  });
  syncBuiltinESMExports();
  t.after(() => {
    patch.mock.restore();
    syncBuiltinESMExports();
  });
  const output = await query(root, result, { args: stale.id, json: true }, PROVIDERS);
  assert.equal(output.code, 0, output.stderr);
  assert.equal(JSON.parse(output.stdout).job.failureClass, 'launch_failed');
  assert.deepEqual(attempts, [stale.id]);
  assert.equal(readJsonIf(join(dirname(root.jobsDir), 'leases', `reap-request-${stale.id}.json`)).jobId, stale.id);
});

test('A missing ID and an ambiguous prefix return usage errors without upkeep', async (t) => {
  const root = makeViewRoot(t);
  const ms = Date.now() - 3_600_000;
  const expired = expiredTicket(root, ms);
  job(root, ms, { id: jobIdOf('task', ms, 'abc124'), state: null });
  const prefix = expired.id.slice(0, -1);
  const missing = jobIdOf('task', ms - 1);
  const before = snapshot(root.stateRoot);
  for (const run of queried) {
    for (const [reference, message] of [[missing, `No job matches ${missing}.`], [prefix, `The prefix ${prefix} matches 2 jobs; type a longer job id.`]]) {
      assert.deepEqual(await query(root, run, { args: reference }), { code: 1, stdout: '', stderr: `usage_error: ${message}\n` });
      assert.deepEqual(snapshot(root.stateRoot), before);
      assert.equal(fs.existsSync(expired.dir), false);
    }
  }
});

test('A short reference can name a job whose stored ID is longer than a reference', async (t) => {
  const root = makeViewRoot(t);
  const id = `task-${'x'.repeat(65)}`;
  finished(root, Date.now() - 3_600_000, id);
  for (const run of queried) {
    const output = await query(root, run, { args: 'task-x', json: true });
    assert.equal(output.code, 0, output.stderr);
    assert.equal(JSON.parse(output.stdout).job.id, id);
  }
});

test('The requested folder that cannot be listed keeps its read error', async (t) => {
  const root = makeViewRoot(t);
  const target = finished(root, Date.now() - 3_600_000);
  deny(t, 'readdirSync', (path) => path === target.dir, 'EACCES');
  for (const run of queried) await assert.rejects(query(root, run, { args: target.id }), { code: 'EACCES' });
  assert.equal(fs.existsSync(join(target.dir, 'reap.json')), false);
});

test('Status names omitted unreadable jobs in its overviews and shows an unreadable predecessor as unknown', async (t) => {
  const root = makeViewRoot(t);
  const ms = Date.now() - 3_600_000;
  const predecessor = finished(root, ms);
  const followUp = job(root, ms + 1, { request: { followUp: { predecessorId: predecessor.id, conversationId: CONVERSATION } } });
  const badEvents = job(root, ms + 2, { files: { 'events.ndjson': '' } });
  const badRecord = job(root, ms + 3, { state: null, files: { 'state.json': '{' } });
  deny(t, 'readdirSync', (path) => path === predecessor.dir, 'EACCES');
  deny(t, 'openSync', (path) => path === join(badEvents.dir, 'events.ndjson'), 'EACCES');
  const text = await query(root, status);
  const json = await query(root, status, { json: true });
  const injected = await query(root, status, { inject: true });
  const named = await query(root, status, { args: followUp.id });
  for (const output of [text, json, injected, named]) assert.equal(output.code, 0, output.stderr);
  const payload = JSON.parse(json.stdout);
  const unread = payload.notices.filter((notice) => notice.startsWith('These jobs could not be read:'));
  assert.equal(unread.length, 1);
  assert.deepEqual(unread[0].slice('These jobs could not be read: '.length, -1).split(', ').toSorted(), [predecessor.id, badEvents.id].toSorted());
  for (const output of [text, injected]) {
    assert.ok(output.stdout.split('\n').includes(`- ${unread[0]}`), output.stdout);
    assert.ok(output.stdout.includes('record unreadable: state.json'), output.stdout);
  }
  assert.ok(payload.jobs.some(({ id }) => id === badRecord.id));
  assert.doesNotMatch(named.stdout, /These jobs could not be read:/);
  assert.ok(named.stdout.includes(`Follow-up lineage: ${predecessor.id} (unknown, unknown) > this job`), named.stdout);
  assert.doesNotMatch(named.stdout, /\(pruned\)/);
});

for (const unreadable of [false, true]) {
  test(`The requested ${unreadable ? 'unreadable' : 'corrupt'} record keeps its view notice and result error`, async (t) => {
    const root = makeViewRoot(t);
    const target = job(root, Date.now() - 3_600_000);
    const record = join(target.dir, 'state.json');
    if (unreadable) deny(t, 'openSync', (path) => path === record, 'EACCES');
    else fs.writeFileSync(record, '{');
    const shown = await query(root, status, { args: target.id });
    assert.equal(shown.code, 0);
    assert.match(shown.stdout, /^- record unreadable: state\.json$/m);
    assert.deepEqual(await query(root, result, { args: target.id }), {
      code: 1, stdout: '', stderr: `usage_error: Job ${target.id} has not finished. Check /agy:status ${target.id}.\n`,
    });
    fs.writeFileSync(join(target.dir, 'result.json'), JSON.stringify(resultRecord(target.id, 'task')));
    const rendered = await query(root, result, { args: target.id });
    assert.equal(rendered.code, 0);
    assert.match(rendered.stdout, /^- record unreadable: state\.json$/m);
    assert.equal(fs.existsSync(join(target.dir, 'reap.json')), false);
  });
}

for (const run of queried) {
  test(`${run === status ? 'Status' : 'Result'} performs upkeep and requests a reaper only for the chosen job`, async (t) => {
    const root = makeViewRoot(t);
    const ms = Date.now() - 3_600_000;
    const chosen = job(root, ms, { state: null });
    const other = job(root, ms + 1, { state: null });
    const ticket = expiredTicket(root, ms + 2);
    const ticketsDir = join(dirname(root.jobsDir), 'tickets');
    const before = [snapshot(other.dir), snapshot(ticketsDir)];
    const requests = [];
    const providers = { ...PROVIDERS, startReaper: (...args) => requests.push(args) };
    const output = await query(root, run, { args: chosen.id, json: true }, providers);
    assert.equal(output.code, 0, output.stderr);
    assert.equal(JSON.parse(output.stdout).job.id, chosen.id);
    assert.equal(readJsonIf(join(chosen.dir, 'reap.json')).failureClass, 'launch_failed');
    assert.deepEqual([snapshot(other.dir), snapshot(ticketsDir)], before);
    assert.equal(fs.existsSync(ticket.dir), false);
    assert.deepEqual(requests, [[root.stateRoot, root.workspace.key, chosen.id]]);
  });
}

test('Status renders the follow-up lineage after recording a chosen ticket as a failed launch', async (t) => {
  const root = makeViewRoot(t);
  const ms = Date.now() - 3_600_000;
  const predecessor = finished(root, ms);
  const ticket = expiredTicket(root, ms + 1, { followUp: { predecessorId: predecessor.id, conversationId: CONVERSATION } });
  const output = await query(root, status, { args: ticket.id });
  assert.equal(output.code, 0, output.stderr);
  assert.match(output.stdout, /failed \(launch_failed\)/);
  assert.ok(output.stdout.includes(`Follow-up lineage: ${predecessor.id} (rescue, completed) > this job`));
  assert.equal(readJsonIf(join(ticket.dir, 'reap.json')).failureClass, 'launch_failed');
});

test('A refused record write leaves the folder claimed and a later status records the failed launch', async (t) => {
  const root = makeViewRoot(t);
  const ticket = expiredTicket(root, Date.now() - 3_600_000);
  let writable = false;
  const attempts = deny(t, 'openSync', (path, flags) => !writable && flags === 'wx' && dirname(String(path)) === ticket.dir);
  const pending = await query(root, status, { args: ticket.id, json: true });
  assert.equal(pending.code, 0, pending.stderr);
  assert.equal(JSON.parse(pending.stdout).job.state, 'terminal record pending');
  assert.equal(attempts.length, 1);
  assert.deepEqual(fs.readdirSync(ticket.dir), []);
  writable = true;
  const later = (Date.now() - LAUNCH_BOUND_MS - 1_000) / 1000;
  fs.utimesSync(ticket.dir, later, later);
  const output = await query(root, status, { args: ticket.id, json: true }, { ...quiet, startReaper: () => {} });
  assert.equal(output.code, 0, output.stderr);
  assert.deepEqual([JSON.parse(output.stdout).job.failureClass, readJsonIf(join(ticket.dir, 'reap.json')).failureClass], ['launch_failed', 'launch_failed']);
});

for (const damage of ['unlistable job', 'unopenable record', 'corrupt ticket', 'unreadable waiting ticket']) {
  test(`Prefix matching counts the ID in the ${damage} case and still allows an exact answer`, async (t) => {
    const root = makeViewRoot(t);
    const ms = Date.now() - 3_600_000;
    const id = jobIdOf('task', ms, 'abc12');
    const done = finished(root, ms, id);
    if (damage.endsWith('ticket')) {
      const other = expiredTicket(root, ms);
      const dir = join(dirname(root.jobsDir), 'tickets');
      const consumed = join(dir, `${other.id}.consumed`);
      if (damage === 'corrupt ticket') fs.writeFileSync(consumed, '{');
      else {
        const pending = join(dir, `${other.id}.json`);
        fs.renameSync(consumed, pending);
        deny(t, 'readFileSync', (path) => path === pending, 'EACCES');
      }
    } else {
      const other = job(root, ms);
      if (damage === 'unlistable job') deny(t, 'readdirSync', (path) => path === other.dir, 'EACCES');
      else deny(t, 'openSync', (path) => path === join(other.dir, 'state.json'), 'EACCES');
    }
    for (const run of queried) {
      const output = await query(root, run, { args: id, json: true });
      assert.equal(output.code, 0, output.stderr);
      assert.equal(JSON.parse(output.stdout).job.id, done.id);
      const list = await query(root, run, { json: true });
      assert.equal(list.code, 0, list.stderr);
      assert.ok(list.stdout.includes(done.id));
      const prefix = id.slice(0, -1);
      assert.deepEqual(await query(root, run, { args: prefix }), {
        code: 1, stdout: '', stderr: `usage_error: The prefix ${prefix} matches 2 jobs; type a longer job id.\n`,
      });
    }
  });
}

test('A refused terminal write ends the wait on its first observation without a Next line', async (t) => {
  const root = makeViewRoot(t);
  const ticket = expiredTicket(root, Date.now() - 3_600_000);
  const attempts = deny(t, 'openSync', (path, flags) => flags === 'wx' && dirname(String(path)) === ticket.dir);
  const observed = [];
  const providers = {
    ...quiet,
    observe: (...args) => { observed.push(args[1]); return PROVIDERS.observe(...args); },
  };
  const output = await query(root, status, { args: ticket.id, wait: true, 'timeout-ms': '500', 'poll-interval-ms': '100' }, providers);
  assert.equal(output.code, 0, output.stderr);
  assert.match(output.stdout, /terminal record pending/);
  assert.doesNotMatch(output.stdout, /^Next:/m);
  assert.deepEqual(observed, []);
  assert.equal(attempts.length, 1);
});

test('A refused launch record gives result an ended-job usage error', async (t) => {
  const root = makeViewRoot(t);
  const ticket = expiredTicket(root, Date.now() - 3_600_000);
  deny(t, 'mkdirSync', (path) => path === ticket.dir, 'EROFS');
  const output = await query(root, result, { args: ticket.id, json: true });
  assert.equal(output.code, 1);
  assert.deepEqual(JSON.parse(output.stdout), {
    ok: false,
    error: { type: 'usage_error', message: `Job ${ticket.id} ended without a recorded result. Check /agy:status ${ticket.id}.` },
  });
});

test('A wait uses the pending reap from the scan that checked the recorded worker identity', { skip: process.platform === 'win32' }, async (t) => {
  const root = makeViewRoot(t);
  const stale = job(root, Date.now() - 3_600_000, {
    state: { worker: { pid: process.pid, startedAt: 'earlier start', command: 'agy-companion' } },
    files: { heartbeat: '' },
  });
  const oldBeat = (Date.now() - 40_000) / 1000;
  fs.utimesSync(join(stale.dir, 'heartbeat'), oldBeat, oldBeat);
  const attempts = deny(t, 'openSync', (path, flags) => flags === 'wx' && dirname(String(path)) === stale.dir);
  const observed = [];
  const providers = {
    ...quiet,
    identity: async (pid) => ({ pid, startedAt: 'later start', command: 'node' }),
    observe: (...args) => { observed.push(args[2].identityRead); return PROVIDERS.observe(...args); },
  };
  const output = await query(root, status, { args: stale.id, wait: true, 'timeout-ms': '500', 'poll-interval-ms': '100', json: true }, providers);
  assert.equal(output.code, 0, output.stderr);
  const payload = JSON.parse(output.stdout);
  assert.deepEqual([payload.job.state, payload.waited, payload.sliceEnded, payload.waitTimedOut], ['terminal record pending', 0, false, false]);
  assert.deepEqual(observed, [false, true]);
  assert.equal(attempts.length, 1);
});
