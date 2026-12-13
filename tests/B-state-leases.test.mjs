// SPDX-License-Identifier: Apache-2.0
/** @file Checks the lease store: exclusive takes, holder-only releases, one reclaimer per stale lease and the listings. */

import assert from 'node:assert/strict';
import { readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { leaseName, leasePath, listLeases, readLease, reclaimLease, releaseLease, takeLease } from '../plugins/agy/scripts/lib/state-leases.mjs';
import { openRoot } from '../plugins/agy/scripts/lib/state.mjs';
import { makeTempDir } from './helpers.mjs';

const rootOf = (t) => {
  const root = join(makeTempDir(t), 'data', 'agy-inline', 'state');
  assert.ok(openRoot(root, { create: true }).ok);
  return root;
};
const holderOf = (pid, jobId = `review-${pid}`) => ({ jobId, reaperId: null, sessionId: null, workspaceKey: 'repo-0000000000000000', holder: { pid, startedAt: `start-${pid}`, command: 'node' } });
const WRITE = { kind: 'write-slot', workspaceKey: 'repo-0000000000000000', key: null };

test('one holder takes a lease; a second take finds the record of the first', (t) => {
  const root = rootOf(t);
  const first = takeLease(root, WRITE, holderOf(11));
  const second = takeLease(root, WRITE, holderOf(12));
  assert.equal(first.taken, true);
  assert.deepEqual([second.taken, second.record.jobId, second.record.name], [false, 'review-11', 'write-slot']);
  assert.equal(leasePath(root, WRITE), join(root, 'workspaces', 'repo-0000000000000000', 'leases', 'write-slot.json'));
  assert.equal(leasePath(root, { kind: 'run-slot', workspaceKey: 'repo-0000000000000000', key: 2 }), join(root, 'leases', 'run-2.json'));
});

test('only the holder releases its lease', (t) => {
  const root = rootOf(t);
  takeLease(root, WRITE, holderOf(11));
  assert.equal(releaseLease(root, WRITE, holderOf(12).holder), false);
  assert.equal(releaseLease(root, WRITE, holderOf(11).holder), true);
  assert.equal(readLease(root, WRITE), null);
  assert.equal(releaseLease(root, WRITE, holderOf(11).holder), false);
});

test('a reclaim moves the judged stale record aside once and never a newer holder', (t) => {
  const root = rootOf(t);
  const stale = takeLease(root, WRITE, holderOf(11)).record;
  assert.equal(reclaimLease(root, WRITE, stale), true);
  assert.equal(reclaimLease(root, WRITE, stale), false, 'a second reclaimer finds nothing');
  takeLease(root, WRITE, holderOf(13));
  assert.equal(reclaimLease(root, WRITE, stale), false, 'the new holder stays');
  assert.equal(readLease(root, WRITE).jobId, 'review-13');
  assert.deepEqual(readdirSync(join(root, 'workspaces', 'repo-0000000000000000', 'leases')), ['write-slot.json']);
});

test('lease names reject keys that could leave the leases folder', () => {
  assert.equal(leaseName({ kind: 'conversation', workspaceKey: 'w', key: '00000000-0000-4000-8000-000000000001' }), 'conversation-00000000-0000-4000-8000-000000000001');
  for (const key of ['../x', 'a/b', '.hidden', '', null]) assert.throws(() => leaseName({ kind: 'transfer', workspaceKey: 'w', key }), /cannot name a file/);
  assert.throws(() => leaseName({ kind: 'nothing', workspaceKey: 'w', key: null }), /Unknown lease kind/);
});

test('listings show the leases of a workspace apart from the run slots, and an unreadable record as null', (t) => {
  const root = rootOf(t);
  takeLease(root, WRITE, holderOf(11));
  takeLease(root, { kind: 'conversation', workspaceKey: 'repo-0000000000000000', key: 'c1' }, holderOf(11));
  takeLease(root, { kind: 'run-slot', workspaceKey: 'repo-0000000000000000', key: 1 }, holderOf(11));
  writeFileSync(join(root, 'workspaces', 'repo-0000000000000000', 'leases', 'gate-s1.json'), '{broken');
  writeFileSync(join(root, 'workspaces', 'repo-0000000000000000', 'leases', 'reap-request-x.json'), '{}');
  const workspace = listLeases(root, 'repo-0000000000000000');
  assert.deepEqual(workspace.map((lease) => [lease.resource.kind, lease.resource.key, lease.record?.jobId ?? null]).toSorted(), [
    ['conversation', 'c1', 'review-11'],
    ['gate', 's1', null],
    ['write-slot', null, 'review-11'],
  ]);
  const runs = listLeases(root, null);
  assert.deepEqual(runs.map((lease) => [lease.resource.kind, lease.resource.key, lease.resource.workspaceKey]), [['run-slot', 1, 'repo-0000000000000000']]);
});
