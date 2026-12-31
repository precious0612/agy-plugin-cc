// SPDX-License-Identifier: Apache-2.0
/** @file Checks closing decisions across worker, file and launch boundary conditions. */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { closingRecord, jobView, reapDecision } from '../plugins/agy/scripts/lib/job-control.mjs';

const cases = [
  ['result', ['absent', 'unreadable']],
  ['state', ['absent', 'queued', 'running', 'unreadable']],
  ['workerPid', [null, 4242]],
  ['wedged', [null, 'cancel', 'heartbeat']],
  ['cancelRequested', [false, true]],
  ['ageMs', [30_000, 30_001]],
].reduce((rows, [key, values]) => rows.flatMap((row) => values.map((value) => ({ ...row, [key]: value }))), [{}]);

test('closing records preserve unreadable results, classify wedges and otherwise follow the reader', () => {
  assert.equal(cases.length, 192);
  for (const row of cases) {
    const { result, state, workerPid, wedged, cancelRequested, ageMs } = row;
    const unreadable = Object.keys({ result, state }).filter((key) => row[key] === 'unreadable').map((key) => key + '.json');
    const view = jobView({
      id: 'review-test-000001',
      state: ['queued', 'running'].includes(state) ? { state } : undefined,
      launch: workerPid === null ? undefined : { workerPid },
      cancel: cancelRequested ? {} : undefined,
      unreadable,
    });
    const record = closingRecord(view, { unreadable, wedged, cancelRequested, ageMs });
    const label = JSON.stringify(row);
    if (wedged) assert.ok(record, label);
    if (result === 'unreadable') {
      assert.deepEqual(record, { state: 'failed', failureClass: 'result_unreadable' }, label);
    } else if (!wedged) {
      assert.deepEqual(record, reapDecision(view, { workerAlive: false, cancelRequested, ageMs }), label);
    } else if (cancelRequested) {
      assert.deepEqual(record, { state: 'cancelled', failureClass: null }, label);
    } else {
      const beforeRun = state === 'absent' || state === 'queued';
      assert.deepEqual(record, { state: 'failed', failureClass: beforeRun ? 'launch_failed' : 'worker_unresponsive' }, label);
    }
  }
});
