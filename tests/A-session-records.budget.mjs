// SPDX-License-Identifier: Apache-2.0
/** @file Measures the SessionEnd budget of the real hook entry on a crowded state root, apart from the parallel suite. */

import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { checkEndRecord, clearHalves, endInput, hostStep, runHost, sessionsDir, uuidOf } from './fixtures/state/A-hook-inputs.mjs';
import { seeded } from './generators.mjs';
import { makeRuntime, readJson } from './runtime-fixture.mjs';

const BUDGET_RUNS = process.env.CI ? 200 : 40;

const percentile = (values, share) => values.toSorted((left, right) => left - right)[Math.ceil(values.length * share) - 1];

test('SessionEnd budget: the real entry keeps p95 at or below 500 ms and every run within 1 s on a crowded root', async (t) => {
  const runtime = makeRuntime(t);
  mkdirSync(join(runtime.stateRoot, 'clear-halves'), { recursive: true, mode: 0o700 });
  const random = seeded(1105);
  for (let n = 0; n < 1000; n += 1) {
    const id = uuidOf(random);
    mkdirSync(join(sessionsDir(runtime), id), { recursive: true });
    writeFileSync(join(sessionsDir(runtime), id, 'start-1.json'), JSON.stringify({ schemaVersion: 1, sessionId: id }));
  }
  for (let n = 0; n < 100; n += 1) {
    const id = uuidOf(random);
    writeFileSync(join(runtime.stateRoot, 'clear-halves', `${n + 2}-start-${id}.json`), JSON.stringify({ schemaVersion: 1, side: 'start', sessionId: id, hostPid: n + 2, atMs: Date.now() }));
  }
  const reasons = ['clear', 'logout', 'prompt_input_exit', 'other', 'resume'];
  const steps = Array.from({ length: BUDGET_RUNS }, (_, n) => hostStep(runtime, 'SessionEnd', endInput({ sessionId: uuidOf(random), reason: reasons[n % reasons.length] })));
  // WHY: the budget holds for the entries that the real host starts, so the measurement runs them at normal priority.
  const { results } = await runHost(steps, { lowered: false });
  const durations = results.map((result) => result.durationMs);
  results.forEach((result) => assert.equal(result.status, 0, result.stderr));
  assert.ok(percentile(durations, 0.95) <= 500, `p95 ${percentile(durations, 0.95)} ms`);
  assert.ok(Math.max(...durations) <= 1000, `max ${Math.max(...durations)} ms`);
  const endHalves = () => clearHalves(runtime).filter((name) => name.includes('-end-'));
  const halvesBefore = endHalves();
  const unreadId = uuidOf(random);
  const unread = await runHost([{ ...hostStep(runtime, 'SessionEnd', null, { env: { CLAUDE_CODE_SESSION_ID: unreadId } }), unread: true }], { lowered: false });
  assert.ok(unread.results[0].durationMs <= 1000, `unread ${unread.results[0].durationMs} ms`);
  checkEndRecord(unread.results[0], readJson(join(sessionsDir(runtime), unreadId, 'end-1.json')), 'end record', (record) => assert.equal(record.reason, 'unread'));
  assert.deepEqual(endHalves(), halvesBefore, 'an unread input creates no end half');
});
