// SPDX-License-Identifier: Apache-2.0
/** @file Checks the command executor against endless output, alone, because this load would disturb the timing of other tests. */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { prepare } from './executor-stage.mjs';

test('Executor: endless output stays within its bound while this process keeps working', async (t) => {
  const { run } = prepare(t);
  let ticks = 0;
  const timer = setInterval(() => (ticks += 1), 20);
  t.after(() => clearInterval(timer));
  const report = await run('yes & yes >&2', { timeoutMs: 700, maxOutputBytes: 5000 });
  assert.equal(report.ended, 'timeout');
  for (const { text, cut } of [report.stdout, report.stderr]) assert.deepEqual([text.length, cut], [5000, true]);
  assert.ok(ticks > 5, `${ticks} ticks`);
});
