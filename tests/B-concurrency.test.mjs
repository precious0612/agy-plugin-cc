// SPDX-License-Identifier: Apache-2.0
/** @file Checks the pure concurrency policy: lease admission in creation order, stale waiters, run budgets and stale holders. */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { admit, staleHolder } from '../plugins/agy/scripts/lib/concurrency.mjs';
import { forAll } from './generators.mjs';

const holder = (jobId) => ({ schemaVersion: 1, name: 'x', jobId, reaperId: null, sessionId: null, workspaceKey: 'w', holder: { pid: 1, startedAt: 's', command: 'node' }, takenAt: 't' });
const slots = (held) => held.map((jobId, at) => ({ name: `run-${at + 1}`, workspaceKey: null, holder: jobId ? holder(jobId) : null }));
const waiter = (jobId, createdAtMs, stale = false, wants = 'run-slot') => ({ jobId, createdAtMs, wants, stale });
const job = (jobId, createdAtMs, wants = 'run-slot') => ({ jobId, createdAtMs, wants });

test('a job takes a free lease only when no older live waiter wants it', () => {
  const free = slots([null]);
  assert.deepEqual(admit(job('b', 2), free, [waiter('a', 1)]), { admitted: false, lease: null, holders: [], ahead: ['a'], staleHolders: [] });
  assert.equal(admit(job('a', 1), free, [waiter('b', 2)]).lease, 'run-1');
  assert.equal(admit(job('b', 2), free, [waiter('a', 1, true)]).admitted, true, 'a stale waiter does not count');
  assert.equal(admit(job('b', 2), free, [waiter('a', 1, false, 'write-slot')]).admitted, true, 'a waiter for another lease does not count');
  assert.equal(admit(job('b', 5), free, [waiter('a', 5)]).admitted, false, 'equal creation times sort by job id');
});

test('with a run budget of three, older waiters take the first free slots and the job the next one', () => {
  const leases = slots(['x', null, null]);
  const decision = admit(job('c', 3), leases, [waiter('a', 1)]);
  assert.deepEqual([decision.admitted, decision.lease, decision.ahead], [true, 'run-3', ['a']]);
  const full = admit(job('c', 3), slots(['x', 'y', 'z']), []);
  assert.deepEqual([full.admitted, full.holders], [false, ['x', 'y', 'z']]);
  const budgetOne = admit(job('b', 2), slots(['a']), []);
  assert.deepEqual([budgetOne.admitted, budgetOne.holders], [false, ['a']], 'a run budget of one admits no second run');
});

test('a waiter reports the holders that the caller judged stale', () => {
  const leases = [{ name: 'run-1', workspaceKey: null, holder: holder('dead'), stale: true }, { name: 'run-2', workspaceKey: null, holder: holder('live'), stale: false }];
  assert.deepEqual(admit(job('w', 1), leases, []).staleHolders, ['dead']);
});

test('admission hands the slots to the oldest live waiters across generated queues', () => {
  forAll(300, 51, (random) => {
    const budget = 1 + Math.floor(random() * 3);
    const count = 1 + Math.floor(random() * 8);
    const queue = Array.from({ length: count }, (_, at) => waiter(`job-${String(at).padStart(2, '0')}`, at * 10, random() < 0.2));
    const held = Array.from({ length: budget }, () => null);
    const order = [];
    const live = queue.filter((one) => !one.stale);
    // INVARIANT: each round every waiter asks in random order; only the admitted ones take a slot.
    for (let round = 0; round < count * 4 && order.length < Math.min(budget, live.length); round += 1) {
      const waiting = live.filter((one) => !order.includes(one.jobId));
      const asker = waiting[Math.floor(random() * waiting.length)];
      const decision = admit(job(asker.jobId, asker.createdAtMs), slots(held), waiting);
      if (decision.admitted) {
        held[Number(decision.lease.slice(4)) - 1] = asker.jobId;
        order.push(asker.jobId);
      }
    }
    // WHY: with several free slots at once the oldest waiters share them, so the taken set, not the moment order, follows creation order.
    assert.deepEqual(order.toSorted(), live.slice(0, order.length).map((one) => one.jobId));
    assert.ok(order.length <= budget);
  });
});

test('a reaper lease is stale after its age bound; other leases need a gone holder and a terminal job', () => {
  const facts = { holderAlive: false, jobTerminal: true, liveEntry: false, agySurvivor: null, ageMs: 1000 };
  assert.equal(staleHolder({ name: 'reaper', workspaceKey: 'w', holder: holder(null) }, { ...facts, holderAlive: true, ageMs: 150_001 }), true);
  assert.equal(staleHolder({ name: 'reaper', workspaceKey: 'w', holder: holder(null) }, { ...facts, ageMs: 149_000 }), false);
  assert.equal(staleHolder({ name: 'reaper', workspaceKey: 'w', holder: holder(null) }, { ...facts, ageMs: 2000, staleAfterMs: 1000 }), true);
  assert.equal(staleHolder({ name: 'write-slot', workspaceKey: 'w', holder: holder('a') }, facts), true);
  assert.equal(staleHolder({ name: 'run-1', workspaceKey: null, holder: holder('a') }, { ...facts, holderAlive: true }), false);
  assert.equal(staleHolder({ name: 'run-1', workspaceKey: null, holder: holder('a') }, { ...facts, jobTerminal: false }), false, 'a job lease needs a terminal job');
  assert.equal(staleHolder({ name: 'gate-s', workspaceKey: 'w', holder: holder(null) }, { ...facts, jobTerminal: null }), true, 'a gone Stop entry frees its gate lease');
  const conversation = { name: 'conversation-c', workspaceKey: 'w', holder: holder('a') };
  assert.equal(staleHolder(conversation, { ...facts, agySurvivor: false }), true);
  assert.equal(staleHolder(conversation, { ...facts, agySurvivor: true }), false, 'a surviving agy keeps its conversation');
  assert.equal(staleHolder(conversation, { ...facts, agySurvivor: false, liveEntry: true }), false, 'a live entry keeps the conversation');
});

test('an unknown agy process keeps all of its job leases', () => {
  const facts = { holderAlive: false, jobTerminal: true, liveEntry: true, agySurvivor: false, ageMs: 1000 };
  for (const name of ['run-1', 'write-slot', 'transfer-key', 'conversation-c']) {
    const lease = { name, workspaceKey: 'w', holder: holder('a') };
    const stale = name !== 'conversation-c';
    assert.equal(staleHolder(lease, facts), stale, name);
    assert.equal(staleHolder(lease, { ...facts, agyUnknown: false }), stale, name);
    assert.equal(staleHolder(lease, { ...facts, agyUnknown: true }), false, name);
  }
  const reaper = { name: 'reaper', workspaceKey: 'w', holder: holder(null) };
  assert.equal(staleHolder(reaper, { ...facts, agyUnknown: true, staleAfterMs: 500 }), true);
});
