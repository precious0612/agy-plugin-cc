// SPDX-License-Identifier: Apache-2.0
/** @file Checks the inject form of status and result: exit 0 on every path, no writes, no arguments, the report bound and no gate job. */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import process from 'node:process';
import { test } from 'node:test';
import { BASE_MS, SESSIONS, jobIdOf, makeViewRoot, resultRecord, runView, snapshot, writeJob } from './fixtures/state/G-view-fixtures.mjs';

const deadPid = () => spawnSync(process.execPath, ['-e', '']).pid;

const inject = (root, subcommand, ...rest) => runView(root, [subcommand, '--inject', '--state-root', root.stateRoot, '--session', SESSIONS.a, ...rest]);

test('Inject form: status --inject and result --inject exit 0 on every path, errors included, and print each error as text', (t) => {
  const root = makeViewRoot(t);
  for (const subcommand of ['status', 'result']) {
    const cases = [
      [subcommand, '--inject', '--state-root', join(root.base, 'data', 'foreign', 'state'), '--session', SESSIONS.a],
      [subcommand, '--inject', '--state-root', 'relative/state'],
      [subcommand, '--inject', '--state-root', root.stateRoot, '--args', 'review-x'],
      [subcommand, '--inject', '--state-root', root.stateRoot, '--args-file', join(root.base, 'missing.txt')],
      [subcommand, '--inject', '--state-root', root.stateRoot, 'review-x'],
      [subcommand, '--inject', '--state-root', root.stateRoot, '--unknown'],
      ...(subcommand === 'status' ? [[subcommand, '--inject', '--state-root', root.stateRoot, '--wait'], [subcommand, '--inject', '--state-root', root.stateRoot, '--timeout-ms', '5']] : []),
    ];
    for (const args of cases) {
      const run = runView(root, args);
      assert.equal(run.status, 0, `${args.join(' ')}: ${run.stderr}`);
      assert.match(run.stdout, /^[a-z_]+: /, args.join(' '));
      assert.equal(run.stderr, '', args.join(' '));
    }
  }
  const missingRoot = makeViewRoot(t);
  const fresh = runView(missingRoot, ['status', '--inject', '--state-root', join(missingRoot.base, 'data', 'agy-new', 'state'), '--session', SESSIONS.a]);
  assert.deepEqual([fresh.status, fresh.stdout.split('\n')[0]], [0, '# Status'], 'a state root that does not exist yet shows an empty overview');
  assert.match(fresh.stdout, /^No jobs recorded yet\.$/m);
});

test('Sandboxed readers: the inject form writes nothing for a dead worker and shows terminal record pending', (t) => {
  const root = makeViewRoot(t);
  const id = jobIdOf('review', BASE_MS);
  writeJob(root, { id, kind: 'review', sessionId: SESSIONS.a, createdMs: BASE_MS, state: { state: 'running', worker: { pid: deadPid(), pgid: null, startedAt: 'x' } } });
  const before = snapshot(root.stateRoot);
  const status = inject(root, 'status');
  assert.equal(status.status, 0, status.stderr);
  assert.match(status.stdout, new RegExp(`^\\| ${id} \\| review \\| terminal record pending \\|`, 'm'));
  assert.match(status.stdout, /terminal record pending\.$/m);
  const result = inject(root, 'result');
  assert.equal(result.status, 0);
  assert.match(result.stdout, /^usage_error: /);
  assert.deepEqual(snapshot(root.stateRoot), before, 'no file changed');
  const fixed = runView(root, ['status', '--state-root', root.stateRoot, '--session', SESSIONS.a, '--args', id]);
  assert.match(fixed.stdout, /failed \(worker_lost\)/, 'the next writable reader writes reap.json');
});

test('Inject form: the inject result takes the newest terminal job of the lineage and never a gate job', (t) => {
  const root = makeViewRoot(t);
  const review = jobIdOf('review', BASE_MS);
  const gate = jobIdOf('gate', BASE_MS + 1000);
  writeJob(root, { id: review, kind: 'review', sessionId: SESSIONS.a, createdMs: BASE_MS, state: { state: 'completed', phase: 'done' }, result: resultRecord(review, 'review') });
  writeJob(root, { id: gate, kind: 'gate', sessionId: SESSIONS.a, createdMs: BASE_MS + 1000, state: { state: 'completed', phase: 'done' }, result: resultRecord(gate, 'gate') });
  const run = inject(root, 'result');
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout.split('\n')[0], `Newest finished job: ${review}`);
  assert.ok(!run.stdout.includes(gate));
});

test('Inject form: the inject status keeps 20,000 characters with 70 jobs and cuts in the order of the fixed line', (t) => {
  const root = makeViewRoot(t);
  const progress = Array.from({ length: 4 }, (_, index) => JSON.stringify({ at: '2026-12-01T12:00:00.000Z', event: { kind: 'step', index, toolName: 'read_file', state: 'done' } })).join('\n');
  for (let index = 0; index < 60; index += 1) {
    const id = jobIdOf('task', BASE_MS + index, `a${String(index).padStart(5, '0')}`);
    writeJob(root, { id, kind: 'task', sessionId: SESSIONS.a, createdMs: BASE_MS + index, state: { state: 'running', phase: 'running' }, files: { 'events.ndjson': `${progress}\n`, 'worker.log': '' } });
  }
  for (let index = 0; index < 10; index += 1) {
    const id = jobIdOf('review', BASE_MS - 10_000 - index, `b${String(index).padStart(5, '0')}`);
    writeJob(root, { id, kind: 'review', sessionId: SESSIONS.a, createdMs: BASE_MS - 10_000 - index, state: { state: 'completed', phase: 'done' }, result: resultRecord(id, 'review') });
  }
  const run = inject(root, 'status');
  assert.equal(run.status, 0, run.stderr);
  assert.ok(run.stdout.length <= 20_000, `${run.stdout.length} characters`);
  // WHY: the scan reads the 60 active jobs first, as the newest, and stops at its 600 ms deadline, so a slow machine can leave folders unread; the scan notice then names the count, and the report holds what the scan read.
  const scanned = run.stdout.match(/^- Status read (\d+) of 70 job folders within its time bound\.$/m);
  const read = scanned ? Number(scanned[1]) : 70;
  const cut = run.stdout.match(/^- The report left out (\d+) recent jobs and (\d+) live details to stay within 20000 characters\./m);
  if (read === 70) assert.ok(cut && Number(cut[2]) > 0, 'the live details are cut, after the recent jobs');
  if (read > 60) assert.match(run.stdout, /^Latest finished:$/m, 'the latest finished job stays');
  assert.equal((run.stdout.match(/^\| task-/gm) ?? []).length, Math.min(read, 60), 'the table keeps every active job that the scan read');
});
