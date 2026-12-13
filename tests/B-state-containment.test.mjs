// SPDX-License-Identifier: Apache-2.0
/** @file Checks the containment records: the append-only ledger, the drain reports of each stop owner and the numbered reap attempts. */

import assert from 'node:assert/strict';
import { appendFileSync, readdirSync } from 'node:fs';
import { test } from 'node:test';
import { appendLedger, createReapAttempt, readDrain, readLedger, readReapAttempts, writeDrain } from '../plugins/agy/scripts/lib/state-containment.mjs';
import { makeTempDir } from './helpers.mjs';

const ENTRY = { identity: { pid: 42, startedAt: 'Thu Dec 10 00:00:00 2026', command: 'node' }, parentPid: 41, pgid: 42, origin: 'tool', firstSeenAt: '2026-12-09T16:00:00.000Z', openStep: { index: 2, toolName: 'run_command' } };
const DRAIN = { jobId: 'review-a-1', end: 'stop', pipesClosed: true, signals: [], survivors: [], unverified: [], finalCensus: { at: 'x', liveMembers: 0 }, failures: [], completedAt: 'x' };

test('the ledger appends entries and skips lines that do not parse', (t) => {
  const dir = makeTempDir(t);
  assert.deepEqual(readLedger(dir), []);
  assert.equal(appendLedger(dir, ENTRY), true);
  appendFileSync(`${dir}/descendants.ndjson`, 'garbage\n{"identity": {"pid": "x"}}\n');
  appendLedger(dir, { ...ENTRY, identity: { ...ENTRY.identity, pid: 43 } });
  assert.deepEqual(readLedger(dir).map((entry) => entry.identity.pid), [42, 43]);
});

test('each stop owner writes its own drain report once', (t) => {
  const dir = makeTempDir(t);
  assert.equal(writeDrain(dir, { ...DRAIN, owner: 'worker' }), true);
  assert.equal(writeDrain(dir, { ...DRAIN, owner: 'worker', end: 'natural' }), false);
  assert.equal(writeDrain(dir, { ...DRAIN, owner: 'reaper' }), true);
  assert.deepEqual(readdirSync(dir).toSorted(), ['drain.json', 'reap-drain.json']);
  assert.deepEqual([readDrain(dir, 'worker').end, readDrain(dir, 'worker').schemaVersion], ['stop', 1]);
});

test('reap attempts take the next free number', (t) => {
  const dir = makeTempDir(t);
  const attempt = { jobId: 'review-a-1', reaperId: 'r', target: 'agy', failureClass: null, signals: [], failures: [], at: 'x' };
  assert.deepEqual([createReapAttempt(dir, attempt), createReapAttempt(dir, attempt), createReapAttempt(dir, { ...attempt, target: 'worker' })], [1, 2, 3]);
  assert.deepEqual(readReapAttempts(dir).map((one) => [one.attempt, one.target]), [[1, 'agy'], [2, 'agy'], [3, 'worker']]);
});
