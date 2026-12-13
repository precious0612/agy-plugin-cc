// SPDX-License-Identifier: Apache-2.0
/** @file Checks the pure /clear pairing, the lineage snapshot, the lineage membership and the session id rule over generated inputs. */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  LINEAGE_LIMIT,
  PAIR_WINDOW_MS,
  canonicalSessionId,
  inLineage,
  jobTimeMs,
  lineage,
  ownerRelation,
  pair,
  snapshotOf,
} from '../plugins/agy/scripts/lib/session-links.mjs';
import { newJobId } from '../plugins/agy/scripts/lib/state.mjs';
import { forAll, randomString } from './generators.mjs';
import { uuidOf } from './fixtures/state/A-hook-inputs.mjs';

const T0 = 1_796_800_000_000;

const half = (side, sessionId, hostPid, atMs, claimed = false) => ({
  schemaVersion: 1,
  side,
  sessionId,
  hostPid,
  atMs,
  workspaceKey: null,
  name: `${hostPid}-${side}-${sessionId}.json`,
  claimed,
});

// WHY: this model applies the hook steps to a set of halves exactly as the entries do: create, list, pair, claim the partner, claim the own half, link.
const completeInModel = (store, own, now) => {
  const { partner } = pair(own, [...store.values()], now);
  if (!partner || store.get(partner.name).claimed) return null;
  store.set(partner.name, { ...store.get(partner.name), claimed: true });
  store.set(own.name, { ...store.get(own.name), claimed: true });
  const [end, start] = own.side === 'end' ? [own, partner] : [partner, own];
  return { sessionId: start.sessionId, predecessorId: end.sessionId, clearedAtMs: Math.min(end.atMs, start.atMs) };
};

const createInModel = (store, entry) => {
  if (store.has(entry.name)) return false;
  store.set(entry.name, entry);
  return true;
};

test('/clear pairing: both hook orders with gaps from 0 to 12 s give one right link within 10 s and none above', () => {
  forAll(400, 701, (random) => {
    const [ended, started] = [uuidOf(random), uuidOf(random)];
    const hostPid = 1000 + Math.floor(random() * 50_000);
    const gap = Math.floor(random() * 12_001);
    const endFirst = random() < 0.5;
    const end = half('end', ended, hostPid, endFirst ? T0 : T0 + gap);
    const start = half('start', started, hostPid, endFirst ? T0 + gap : T0);
    const [first, second] = endFirst ? [end, start] : [start, end];
    const store = new Map();
    createInModel(store, first);
    const early = completeInModel(store, first, first.atMs);
    createInModel(store, second);
    const late = completeInModel(store, second, second.atMs);
    const links = [early, late].filter(Boolean);
    if (gap <= PAIR_WINDOW_MS) {
      assert.deepEqual(links, [{ sessionId: started, predecessorId: ended, clearedAtMs: T0 }]);
    } else {
      assert.deepEqual(links, []);
    }
  });
});

test('/clear pairing: two entries at the same moment each claim once, so exactly one link forms', () => {
  forAll(200, 702, (random) => {
    const [ended, started] = [uuidOf(random), uuidOf(random)];
    const end = half('end', ended, 42, T0 + Math.floor(random() * 50));
    const start = half('start', started, 42, T0 + Math.floor(random() * 50));
    const store = new Map([
      [end.name, end],
      [start.name, start],
    ]);
    const now = T0 + 100;
    // WHY: both entries list before either claims, so each sees the other as its partner; the rename lets only the first claim win.
    const endPairing = pair(end, [...store.values()], now);
    const startPairing = pair(start, [...store.values()], now);
    assert.equal(endPairing.partner?.name, start.name);
    assert.equal(startPairing.partner?.name, end.name);
    const winner = random() < 0.5 ? end : start;
    const loser = winner === end ? start : end;
    const link = completeInModel(store, winner, now);
    assert.ok(link);
    assert.equal(completeInModel(store, loser, now), null);
  });
});

test('/clear pairing: a missing end half, another host process and a half after the clock give no link', () => {
  forAll(200, 703, (random) => {
    const [ended, started] = [uuidOf(random), uuidOf(random)];
    const start = half('start', started, 7, T0 + 1000);
    assert.equal(pair(start, [start], T0 + 2000).reason, 'no_candidate');
    const foreign = half('end', ended, 8, T0 + Math.floor(random() * 2000));
    assert.equal(pair(start, [start, foreign], T0 + 3000).reason, 'no_candidate');
    const future = half('end', ended, 7, T0 + 5000);
    assert.equal(pair(start, [start, future], T0 + 4000).reason, 'no_candidate');
    const sameSession = half('end', started, 7, T0 + 900);
    assert.equal(pair(start, [start, sameSession], T0 + 2000).reason, 'no_candidate');
  });
});

test('/clear pairing: overlapping clears of one host process give no link, sequential clears each get theirs', () => {
  forAll(200, 704, (random) => {
    const [a, b, c, d] = [uuidOf(random), uuidOf(random), uuidOf(random), uuidOf(random)];
    const host = 99;
    const overlapEnds = [half('end', a, host, T0), half('end', c, host, T0 + 200)];
    const ownStart = half('start', b, host, T0 + 300);
    assert.equal(pair(ownStart, [...overlapEnds, ownStart], T0 + 400).reason, 'several_candidates');
    const rivalStart = half('start', d, host, T0 + 350);
    assert.equal(pair(ownStart, [overlapEnds[0], ownStart, rivalStart], T0 + 400).reason, 'overlapping_clear');

    const store = new Map();
    const first = [half('end', a, host, T0), half('start', b, host, T0 + 150)];
    first.forEach((entry) => createInModel(store, entry));
    assert.deepEqual(completeInModel(store, first[1], T0 + 200), { sessionId: b, predecessorId: a, clearedAtMs: T0 });
    const second = [half('end', c, host, T0 + 1000), half('start', d, host, T0 + 1100)];
    second.forEach((entry) => createInModel(store, entry));
    assert.deepEqual(completeInModel(store, second[0], T0 + 1200), { sessionId: d, predecessorId: c, clearedAtMs: T0 + 1000 });
  });
});

test('/clear pairing: two quick clears of one session form two pairs', () => {
  forAll(100, 705, (random) => {
    const [a, b, c] = [uuidOf(random), uuidOf(random), uuidOf(random)];
    const store = new Map();
    const steps = [half('end', a, 5, T0), half('start', b, 5, T0 + 100), half('end', b, 5, T0 + 400), half('start', c, 5, T0 + 500)];
    const links = steps.map((entry) => (createInModel(store, entry) ? completeInModel(store, entry, entry.atMs) : null)).filter(Boolean);
    assert.deepEqual(
      links.map((link) => [link.predecessorId, link.sessionId]),
      [
        [a, b],
        [b, c],
      ],
    );
  });
});

const chainOf = (random, length) => {
  const sessions = Array.from({ length: length + 1 }, () => uuidOf(random));
  const clears = sessions.slice(1).reduce((times, _, at) => [...times, (times[at - 1] ?? T0) + 1000 + Math.floor(random() * 60_000)], []);
  return { sessions, clears };
};

const linkRecords = ({ sessions, clears }) =>
  sessions.slice(1).reduce((records, sessionId, at) => {
    const predecessorId = sessions[at];
    const predecessorLinks = [records.get(predecessorId), records.get(records.get(predecessorId)?.lineage.at(-1)?.sessionId)].filter(Boolean);
    const snapshot = snapshotOf(sessionId, predecessorId, clears[at], lineage(predecessorId, predecessorLinks));
    return new Map([...records, [sessionId, { sessionId, predecessorId, clearedAtMs: clears[at], lineage: snapshot }]]);
  }, new Map());

test('Lineage snapshot: sequences of 1 to 40 clears keep the newest 32 pairs with bounds that never grow', () => {
  forAll(80, 706, (random) => {
    const count = 1 + Math.floor(random() * 40);
    const chain = chainOf(random, count);
    const records = linkRecords(chain);
    const newest = chain.sessions.at(-1);
    const own = records.get(newest);
    const links = [own, records.get(own.lineage.at(-1).sessionId)].filter(Boolean);
    const result = lineage(newest, links);
    const expected = chain.sessions.slice(0, -1).toReversed().slice(0, LINEAGE_LIMIT);
    assert.deepEqual(
      result.predecessors.map((entry) => entry.sessionId),
      expected,
    );
    result.predecessors.forEach((entry, at) => {
      const ownClear = chain.clears[chain.sessions.indexOf(entry.sessionId)];
      assert.ok(entry.boundMs <= ownClear);
      if (at > 0) assert.ok(entry.boundMs <= result.predecessors[at - 1].boundMs);
    });
    records.forEach((record) => assert.ok(record.lineage.length <= LINEAGE_LIMIT));
  });
});

test('Lineage snapshot: a pair that completed late joins through the link record of the oldest predecessor', () => {
  forAll(100, 707, (random) => {
    const [a, b, c] = [uuidOf(random), uuidOf(random), uuidOf(random)];
    const clearAB = T0 + Math.floor(random() * 10_000);
    const clearBC = clearAB + 1000 + Math.floor(random() * 10_000);
    // WHY: the link of c formed while b had no link yet, so its snapshot holds b alone.
    const linkC = { sessionId: c, predecessorId: b, clearedAtMs: clearBC, lineage: snapshotOf(c, b, clearBC, lineage(b, [])) };
    const linkB = { sessionId: b, predecessorId: a, clearedAtMs: clearAB, lineage: snapshotOf(b, a, clearAB, lineage(a, [])) };
    assert.deepEqual(lineage(c, [linkC]).predecessors, [{ sessionId: b, boundMs: clearBC }]);
    assert.deepEqual(lineage(c, [linkC, linkB]).predecessors, [
      { sessionId: b, boundMs: clearBC },
      { sessionId: a, boundMs: clearAB },
    ]);
  });
});

test('Lineage snapshot: a repeated id ends the lineage, and a null session has an empty lineage', () => {
  const [a, b] = ['aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'];
  const loop = { sessionId: b, predecessorId: a, clearedAtMs: T0, lineage: [{ sessionId: a, boundMs: T0 }, { sessionId: b, boundMs: T0 - 5 }] };
  assert.deepEqual(lineage(b, [loop]).predecessors, [{ sessionId: a, boundMs: T0 }]);
  assert.deepEqual(lineage(null, [loop]), { sessionId: null, predecessors: [] });
  assert.deepEqual(lineage(a, [loop]), { sessionId: a, predecessors: [] });
});

test('Lineage clear time: only jobs created before the bound of a predecessor belong to the lineage', () => {
  forAll(500, 708, (random) => {
    const [current, previous, foreign] = [uuidOf(random), uuidOf(random), uuidOf(random)];
    const boundMs = T0 + Math.floor(random() * 1_000_000);
    const view = { sessionId: current, predecessors: [{ sessionId: previous, boundMs }] };
    const offset = Math.floor(random() * 200_000) - 100_000;
    const jobId = newJobId(random() < 0.5 ? 'task' : 'review', boundMs + offset);
    assert.equal(inLineage(jobId, previous, view), offset < 0);
    assert.equal(ownerRelation(jobId, previous, view), offset < 0 ? 'linked' : 'other');
    assert.equal(inLineage(jobId, current, view), true);
    assert.equal(ownerRelation(jobId, current, view), 'this');
    assert.equal(inLineage(jobId, foreign, view), false);
    assert.equal(ownerRelation(jobId, null, view), 'none');
    assert.equal(inLineage(jobId, current, { sessionId: null, predecessors: [] }), false);
  });
});

test('a session id counts only in UUID form and goes lowercase; any other value is no session', () => {
  forAll(300, 709, (random) => {
    const id = uuidOf(random);
    assert.equal(canonicalSessionId(id.toUpperCase()), id);
    assert.equal(canonicalSessionId(id), id);
    const noise = randomString(random, 'abcdef0123456789-_xyz/.', 40);
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(noise)) assert.equal(canonicalSessionId(noise), null);
  });
  for (const value of [undefined, null, 42, '', 'session-1', '11111111-1111-4111-8111-11111111111', '../11111111-1111-4111-8111-111111111111']) {
    assert.equal(canonicalSessionId(value), null, String(value));
  }
});

test('Job ids: generated ids match the form, carry their time and sort by time within one length of the time part', () => {
  const ids = Array.from({ length: 1_000_000 }, (_, at) => newJobId(['review', 'task', 'gate', 'seed'][at % 4], T0 + at));
  const form = /^(review|task|gate|seed)-[0-9a-z]+-[0-9a-z]{6}$/;
  ids.forEach((id, at) => {
    assert.ok(form.test(id), id);
    assert.equal(jobTimeMs(id), T0 + at);
  });
  const times = ids.map((id) => id.split('-')[1]);
  assert.ok(times.every((time, at) => at === 0 || time > times[at - 1]));
  assert.equal(jobTimeMs('adversarial-review-mitvfg1s-4rjntx'), Number.parseInt('mitvfg1s', 36));
  assert.equal(jobTimeMs('nonsense'), null);
  assert.throws(() => newJobId('rescue'), /No job-id prefix/);
});
