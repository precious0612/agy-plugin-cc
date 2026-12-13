// SPDX-License-Identifier: Apache-2.0
/** @file Checks that a failed census never reads as an empty process table in the containment plans of the worker and the reaper. */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { containmentPlan } from '../plugins/agy/scripts/lib/supervision.mjs';
import { forAll } from './generators.mjs';

const id = (pid, startedAt = `t${pid}`, command = 'node') => ({ pid, startedAt, command });
const ledgerEntry = (pid, origin, pgid = pid) => ({ identity: id(pid), parentPid: 1, pgid, origin, firstSeenAt: '2026-12-09T00:00:00.000Z', openStep: null });
const failedCensus = (platform = 'darwin') => ({ platform, source: 'ps', takenAtMs: 100_000, entries: [], error: 'ps failed: EAGAIN' });

test('a failed census keeps every ledger entry live for the worker, with one group signal per recorded group', () => {
  const ledger = [ledgerEntry(11, 'early', 10), ledgerEntry(12, 'tool', 12), ledgerEntry(13, 'tool', 12), ledgerEntry(14, 'other', 1)];
  const plan = containmentPlan(ledger, failedCensus());
  assert.deepEqual(plan.gone, [], 'no entry reads as gone');
  assert.deepEqual(plan.live.map((entry) => entry.identity.pid), [11, 12, 13, 14]);
  assert.deepEqual(plan.groups.map((group) => [group.pgid, group.member.pid]), [[10, 11], [12, 12]]);
  assert.deepEqual(plan.unverified, []);
  const windows = containmentPlan(ledger, failedCensus('win32'));
  assert.deepEqual([windows.groups, windows.trees.map((tree) => tree.pid)], [[], [11, 12, 13, 14]]);
});

test('a failed census in a reaper keeps the verified agy as a target and lists every other entry as unverified', () => {
  const agy = id(20);
  const ledger = [ledgerEntry(20, 'agy'), ledgerEntry(21, 'tool'), ledgerEntry(22, 'other')];
  const plan = containmentPlan(ledger, failedCensus(), [agy]);
  assert.deepEqual(plan.live.map((entry) => entry.identity.pid), [20]);
  assert.deepEqual(plan.unverified.map((entry) => entry.identity.pid), [21, 22]);
  assert.deepEqual(plan.gone, []);
});

test('generative: a failed census never drops a ledger entry; each one is live or unverified', () => {
  forAll(200, 7, (random) => {
    const ledger = Array.from({ length: 1 + Math.floor(random() * 8) }, (_, n) => ledgerEntry(100 + n, ['agy', 'early', 'tool', 'other'][n % 4], random() < 0.3 ? 1 : 100 + Math.floor(random() * 4)));
    const verified = random() < 0.5 ? undefined : [id(100)];
    const plan = containmentPlan(ledger, failedCensus(), verified);
    assert.equal(plan.gone.length, 0);
    assert.equal(plan.live.length + plan.unverified.length, ledger.length);
  });
});
