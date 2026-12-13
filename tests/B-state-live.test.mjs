// SPDX-License-Identifier: Apache-2.0
/** @file Checks the live index and the reaper requests: exclusive creates, validation of forged entries and filing order. */

import assert from 'node:assert/strict';
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { addLive, addReapRequest, hasLive, listLive, listReapRequests, removeLive, removeReapRequest } from '../plugins/agy/scripts/lib/state-live.mjs';
import { openRoot } from '../plugins/agy/scripts/lib/state.mjs';
import { makeTempDir } from './helpers.mjs';

const rootOf = (t) => {
  const root = join(makeTempDir(t), 'data', 'agy-inline', 'state');
  assert.ok(openRoot(root, { create: true }).ok);
  return root;
};
const ENTRY = { jobId: 'review-abc-123456', workspaceKey: 'repo-0000000000000000', kind: 'review', createdAt: '2026-12-09T00:00:00.000Z' };

test('a live entry is created once and removed once', (t) => {
  const root = rootOf(t);
  assert.equal(addLive(root, ENTRY), true);
  assert.equal(addLive(root, ENTRY), false);
  assert.equal(hasLive(root, ENTRY.jobId), true);
  assert.deepEqual(listLive(root), { entries: [{ schemaVersion: 1, ...ENTRY }], invalid: [] });
  assert.equal(removeLive(root, ENTRY.jobId), true);
  assert.equal(removeLive(root, ENTRY.jobId), false);
  assert.throws(() => addLive(root, { ...ENTRY, jobId: '../x' }), /cannot name a live entry/);
});

test('a link, a folder, a malformed or a forged entry counts as invalid and never as an entry', (t) => {
  const root = rootOf(t);
  const live = join(root, 'live');
  mkdirSync(live, { recursive: true });
  writeFileSync(join(live, 'review-a-1.json'), '{not json');
  writeFileSync(join(live, 'review-b-1.json'), JSON.stringify({ ...ENTRY, jobId: 'review-other' }));
  writeFileSync(join(live, 'review-c-1.json'), JSON.stringify({ ...ENTRY, jobId: 'review-c-1', workspaceKey: '../../etc' }));
  writeFileSync(join(root, 'target.json'), JSON.stringify({ ...ENTRY, jobId: 'review-d-1' }));
  symlinkSync(join(root, 'target.json'), join(live, 'review-d-1.json'));
  mkdirSync(join(live, 'review-e-1.json'));
  writeFileSync(join(live, 'not an id!.json'), '{}');
  const { entries, invalid } = listLive(root);
  assert.deepEqual(entries, []);
  assert.deepEqual(invalid.map((one) => [one.name, one.reason]).toSorted(), [
    ['not an id!.json', 'name'],
    ['review-a-1.json', 'parse'],
    ['review-b-1.json', 'schema'],
    ['review-c-1.json', 'schema'],
    ['review-d-1.json', 'link'],
    ['review-e-1.json', 'not_regular'],
  ]);
});

test('reaper requests keep the job id as their id, list in filing order and are removed once', async (t) => {
  const root = rootOf(t);
  const first = addReapRequest(root, { jobId: 'review-a-1', workspaceKey: 'repo-0000000000000000', requester: 'cancel' });
  await new Promise((resolve) => setTimeout(resolve, 5));
  const scan = addReapRequest(root, { jobId: null, workspaceKey: 'repo-0000000000000000', requester: 'session-start' });
  const again = addReapRequest(root, { jobId: 'review-a-1', workspaceKey: 'repo-0000000000000000', requester: 'reader' });
  assert.equal(first.id, 'review-a-1');
  assert.match(scan.id, /^scan-/);
  assert.equal(again.requester, 'cancel', 'a second start for the job finds the first request');
  assert.deepEqual(listReapRequests(root, 'repo-0000000000000000').map((request) => request.id), ['review-a-1', scan.id]);
  assert.equal(removeReapRequest(root, 'repo-0000000000000000', 'review-a-1'), true);
  assert.equal(removeReapRequest(root, 'repo-0000000000000000', 'review-a-1'), false);
  assert.deepEqual(listReapRequests(root, '../x'), []);
});
