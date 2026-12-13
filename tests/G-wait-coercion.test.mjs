// SPDX-License-Identifier: Apache-2.0
/** @file Checks the wait values and the sliced wait: the coercion of --timeout-ms and --poll-interval-ms, the polls, the progress lines and the wait fields. */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { WAIT_DEFAULTS, coercePollIntervalMs, coerceTimeoutMs, waitInSlice } from '../plugins/agy/scripts/lib/job-wait.mjs';
import { BASE_MS, SESSIONS, jobIdOf, makeViewRoot, resultRecord, runView, writeJob } from './fixtures/state/G-view-fixtures.mjs';
import { forAll, randomString } from './generators.mjs';

const SLICE_ONE_SECOND = { BASH_DEFAULT_TIMEOUT_MS: '1000' };

test('C4 (timeout-ms): no number or 0 waits 240 s in total; a negative value becomes a wait of 0', () => {
  const table = [
    [undefined, 240_000],
    ['', 240_000],
    ['abc', 240_000],
    ['0', 240_000],
    ['-0', 240_000],
    ['-5', 0],
    ['-0.5', 0],
    ['5000', 5000],
    ['1.5', 1],
    ['0x10', 16],
    ['Infinity', Number.MAX_SAFE_INTEGER],
  ];
  for (const [value, expected] of table) assert.equal(coerceTimeoutMs(value, WAIT_DEFAULTS.timeoutMs), expected, String(value));
});

test('C4 (poll-interval-ms): no number or 0 polls every 2 s; below 100 ms polls every 100 ms', () => {
  const table = [
    [undefined, 2000],
    ['0', 2000],
    ['x', 2000],
    ['50', 100],
    ['-5', 100],
    ['99.9', 100],
    ['500', 500],
    ['100.7', 100],
  ];
  for (const [value, expected] of table) assert.equal(coercePollIntervalMs(value, WAIT_DEFAULTS.pollMs), expected, String(value));
});

test('C4: generated values coerce as the reference formula, to whole numbers, without an error', () => {
  forAll(500, 7201, (random) => {
    const value = random() < 0.5 ? randomString(random, '-0123456789.eEx+Inf', 8) : String((random() - 0.5) * 10 ** Math.floor(random() * 12));
    const timeout = coerceTimeoutMs(value, 240_000);
    const poll = coercePollIntervalMs(value, 2000);
    assert.equal(timeout, Math.min(Number.MAX_SAFE_INTEGER, Math.floor(Math.max(0, Number(value) || 240_000))), value);
    assert.equal(poll, Math.min(Number.MAX_SAFE_INTEGER, Math.floor(Math.max(100, Number(value) || 2000))), value);
    assert.ok(Number.isSafeInteger(timeout) && Number.isSafeInteger(poll));
  });
});

const fakeReader = (states) => {
  const reads = [];
  const observe = (dir, id, options) => {
    reads.push({ at: Date.now(), options });
    const state = states[Math.min(reads.length - 1, states.length - 1)];
    return { view: { id, state, phase: state, terminal: state === 'completed' }, records: {}, reapPending: false };
  };
  return { observe, reads };
};

test('Wait slices: the wait polls at the poll interval until the job ends, and passes the write rule to the reader', async () => {
  const reader = fakeReader(['running', 'running', 'running', 'completed']);
  const lines = [];
  const { observation, slice } = await waitInSlice('/none', 'review-x', { timeoutMs: 240_000, pollMs: 100, write: false, observe: reader.observe }, SLICE_ONE_SECOND, (line) => lines.push(line));
  assert.equal(observation.view.state, 'completed');
  assert.equal(reader.reads.length, 4);
  assert.ok(reader.reads.every((read) => read.options.write === false));
  const gaps = reader.reads.slice(1).map((read, index) => read.at - reader.reads[index].at);
  assert.ok(gaps.every((gap) => gap >= 90 && gap < 400), `gaps ${gaps}`);
  assert.equal(slice.sliceEnded, false);
  assert.equal(slice.totalSpent, false);
});

test('Wait slices: a negative --timeout-ms reads the job view once', async () => {
  const reader = fakeReader(['running']);
  const { slice } = await waitInSlice('/none', 'review-x', { timeoutMs: coerceTimeoutMs('-5', 240_000), pollMs: 100, write: true, observe: reader.observe }, {}, () => {});
  assert.equal(reader.reads.length, 1);
  assert.deepEqual([slice.totalSpent, slice.timeoutMs], [true, 0]);
});

test('Wait slices: a call ends at its slice while wait time remains, and a poll above the slice polls once at the slice end', async () => {
  const reader = fakeReader(['running']);
  const started = Date.now();
  const { slice } = await waitInSlice('/none', 'review-x', { timeoutMs: 240_000, pollMs: 5000, write: true, observe: reader.observe }, SLICE_ONE_SECOND, () => {});
  assert.equal(reader.reads.length, 2, 'one read at the start and one at the slice end');
  assert.ok(reader.reads[1].at - started >= 990);
  assert.deepEqual([slice.sliceEnded, slice.totalSpent, slice.sliceMs], [true, false, 1000]);
  assert.equal(slice.remainingMs, 240_000 - slice.waited);
});

test('Wait slices: --poll-interval-ms 500 polls every 500 ms and 50 polls every 100 ms', async () => {
  const slow = fakeReader(['running']);
  await waitInSlice('/none', 'review-x', { timeoutMs: 240_000, pollMs: coercePollIntervalMs('500', 2000), write: true, observe: slow.observe }, SLICE_ONE_SECOND, () => {});
  assert.equal(slow.reads.length, 3);
  const fast = fakeReader(['running']);
  await waitInSlice('/none', 'review-x', { timeoutMs: 240_000, pollMs: coercePollIntervalMs('50', 2000), write: true, observe: fast.observe }, SLICE_ONE_SECOND, () => {});
  assert.ok(fast.reads.length >= 8 && fast.reads.length <= 12, `${fast.reads.length} reads`);
});

test('Wait slices: a progress line goes out at each progress interval without an extra read', async () => {
  const reader = fakeReader(['running']);
  const lines = [];
  await waitInSlice('/none', 'review-x', { timeoutMs: 240_000, pollMs: 5000, write: true, observe: reader.observe, progressMs: 200 }, SLICE_ONE_SECOND, (line) => lines.push(line));
  assert.equal(reader.reads.length, 2);
  assert.ok(lines.length >= 4, `${lines.length} progress lines`);
  assert.ok(lines.every((line) => /^Waiting for review-x: running, phase running, \d+ s so far\.\n$/.test(line)));
  assert.equal(WAIT_DEFAULTS.progressMs, 30_000);
});

const activeJob = (root, sessionId = SESSIONS.a) => {
  const id = jobIdOf('review', BASE_MS);
  writeJob(root, { id, kind: 'review', sessionId, createdMs: BASE_MS, state: { state: 'running', phase: 'running' } });
  return id;
};

const statusArgs = (root, raw, ...rest) => ['status', '--state-root', root.stateRoot, '--session', SESSIONS.a, '--args', raw, ...rest];

test('IT7-O2: status accepts --poll-interval-ms with or without --wait, and no value of either flag is a usage_error', (t) => {
  const root = makeViewRoot(t);
  const id = jobIdOf('review', BASE_MS);
  writeJob(root, { id, kind: 'review', sessionId: SESSIONS.a, createdMs: BASE_MS, state: { state: 'completed', phase: 'done' }, result: resultRecord(id, 'review') });
  for (const extra of [['--poll-interval-ms', '0'], ['--poll-interval-ms', '-5'], ['--poll-interval-ms', 'abc'], ['--timeout-ms', 'x', '--wait'], ['--timeout-ms', '-1', '--wait', '--poll-interval-ms', '1e9']]) {
    const run = runView(root, statusArgs(root, id, ...extra));
    assert.equal(run.status, 0, `${extra.join(' ')}: ${run.stderr}`);
    assert.doesNotMatch(run.stderr, /usage_error/);
  }
  const raw = runView(root, statusArgs(root, `${id} --poll-interval-ms -7 --timeout-ms nope`));
  assert.equal(raw.status, 0, raw.stderr);
  const missing = runView(root, statusArgs(root, id, '--timeout-ms'));
  assert.equal(missing.status, 1, 'a missing value keeps its usage error, as in the reference');
});

test('Wait slices: --json carries waitTimedOut and timeoutMs with their reference meaning beside the slice fields', (t) => {
  const root = makeViewRoot(t);
  const id = activeJob(root);
  const spent = JSON.parse(runView(root, statusArgs(root, id, '--wait', '--timeout-ms', '-5', '--json')).stdout);
  assert.deepEqual([spent.waitTimedOut, spent.timeoutMs, spent.sliceEnded, spent.job.state], [true, 0, false, 'running']);
  const sliced = runView(root, statusArgs(root, id, '--wait', '--timeout-ms', '5000', '--poll-interval-ms', '200', '--json'), SLICE_ONE_SECOND);
  const payload = JSON.parse(sliced.stdout);
  assert.deepEqual([payload.waitTimedOut, payload.sliceEnded, payload.timeoutMs, payload.sliceMs], [false, true, 5000, 1000]);
  assert.equal(payload.remainingMs, 5000 - payload.waited);
});

test('Wait slices: a call that ends early prints the Next line with the rest and the poll in effect; a spent total prints its line', (t) => {
  const root = makeViewRoot(t);
  const id = activeJob(root);
  const sliced = runView(root, statusArgs(root, id, '--wait', '--timeout-ms', '5000', '--poll-interval-ms', '50'), SLICE_ONE_SECOND);
  assert.equal(sliced.status, 0, sliced.stderr);
  const next = sliced.stdout.match(/^Next: status (\S+) --wait --timeout-ms (\d+) --poll-interval-ms (\d+)\n$/m);
  assert.ok(next, sliced.stdout);
  assert.deepEqual([next[1], next[3]], [id, '100']);
  assert.ok(Number(next[2]) <= 4000 && Number(next[2]) > 3000, next[2]);
  assert.ok(sliced.stdout.endsWith(`${next[0]}`), 'the Next line ends the output');
  assert.match(sliced.stdout, /^Still running after 1 s\.$/m);
  const spent = runView(root, statusArgs(root, id, '--wait', '--timeout-ms', '300'), SLICE_ONE_SECOND);
  assert.match(spent.stdout, new RegExp(`^Still running after 0 s of waiting\\. Run /agy:status ${id} --wait to wait longer\\.$`, 'm'));
  assert.doesNotMatch(spent.stdout, /^Next:/m);
});

test('Wait slices: status --wait without a job id ends with usage_error, as the reference plugin does', (t) => {
  const root = makeViewRoot(t);
  const run = runView(root, statusArgs(root, '--wait'));
  assert.equal(run.status, 1);
  assert.match(run.stderr, /^usage_error: `status --wait` requires a job id\.$/m);
});
