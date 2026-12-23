// SPDX-License-Identifier: Apache-2.0
/** @file Checks the rescue drift comparison time for two 100,000-entry fingerprints. */

import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { test } from 'node:test';
import { changedPaths } from '../plugins/agy/scripts/lib/task-result.mjs';

const FILES = 100_000;
const BOUND_MS = 5000;

const record = (prefix, mtimeMs) => ({
  head: null,
  status: [],
  takenAt: '2026-12-23T00:00:00.000Z',
  fingerprint: {
    entries: Array.from({ length: FILES }, (_, index) => ({ path: `${prefix}${String(index).padStart(6, '0')}.txt`, type: 'file', size: 10, mtimeMs })),
    count: FILES,
    budget: FILES,
    partial: false,
  },
});

const compareWithinBudget = (t, drift) => {
  const started = performance.now();
  const paths = changedPaths(drift);
  const elapsed = performance.now() - started;
  assert.ok(elapsed < BOUND_MS, `comparison took ${elapsed.toFixed(1)} ms, budget ${BOUND_MS} ms`);
  t.diagnostic(`comparison took ${elapsed.toFixed(1)} ms`);
  return paths;
};

test('comparing 100,000 modified files takes less than 5 seconds', (t) => {
  const before = record('file-', 1);
  const after = record('file-', 2);
  assert.deepEqual(compareWithinBudget(t, { before, after }), after.fingerprint.entries.map(({ path }) => path));
});

test('comparing 100,000 removed and 100,000 added files takes less than 5 seconds', (t) => {
  const before = record('old-', 1);
  const after = record('new-', 1);
  assert.deepEqual(compareWithinBudget(t, { before, after }), [...after.fingerprint.entries, ...before.fingerprint.entries].map(({ path }) => path));
});
