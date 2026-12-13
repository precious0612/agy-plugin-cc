// SPDX-License-Identifier: Apache-2.0
/** @file Checks the startup stop inside the print-mode adapter: a sign-in prompt starts it at once, and the drain lasts at most the startup pipe drain. */

import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { start } from '../plugins/agy/scripts/lib/backend-print.mjs';
import { cancel } from '../plugins/agy/scripts/lib/backend-print-stop.mjs';
import { bounds, livenessVerdict, stopPlan } from '../plugins/agy/scripts/lib/supervision.mjs';
import { POSIX, bRuntime, settleLeaks } from './B-hermetic.test.mjs';
import { FAKE_AGY } from './helpers.mjs';
import { waitFor } from './runtime-fixture.mjs';

const SHORT = { 'startup.helperGraceMs': 500, 'startup.startupGraceMs': 500, 'startup.pipeDrainMs': 500, 'census.otherMs': 300 };

test('IT5 check Startup stop: a sign-in prompt on stderr starts the startup stop at once, before the bound', { skip: !POSIX }, async (t) => {
  const runtime = bRuntime(t, { fixture: '1.5.25/B-startup-sign-in' });
  // WHY: the adapter reads its own environment, so this test process carries the fake agy and the temporary HOME.
  Object.assign(process.env, { AGYCC_AGY_PATH: FAKE_AGY, FAKE_AGY_MODE: 'B-script', FAKE_AGY_FIXTURE: '1.5.25/B-startup-sign-in', FAKE_AGY_RECORD: runtime.record, HOME: runtime.home });
  const dir = join(runtime.base, 'job');
  mkdirSync(dir);
  const limits = bounds('review', 'review-read-only', { platform: process.platform, shorter: SHORT });
  const runSpec = {
    jobId: 'review-sign-000001',
    kind: 'review',
    cwd: runtime.repo,
    addDirs: [],
    turnText: 'Review the change.',
    schemaPath: null,
    resume: null,
    permissionProfile: 'review-read-only',
    customizationProfile: 'inherit',
    settingsPath: join(dir, 'profile.json'),
    model: null,
    effort: null,
    logPath: join(dir, 'agy.log'),
    printTimeout: limits.printTimeout,
    supervision: limits,
  };
  const events = [];
  const handle = await start(runSpec, (event) => events.push(event), { signInPrompt: (version, line) => /enter the authorization code/.test(line) });
  const spawnedAtMs = Date.parse(handle.startedAt);
  assert.ok(await waitFor(() => handle.activity().signInPrompt, 5000), 'the adapter saw the sign-in prompt');
  const activity = handle.activity();
  const verdict = livenessVerdict(
    { ...activity, bounds: limits, agyAlive: !activity.exited, spawnedAtMs, quietSinceMs: spawnedAtMs, roots: { rootMarker: true, jobFolder: true, workspaceRoot: true }, waiterAlive: null, cancelRequested: false },
    Date.now(),
  );
  assert.deepEqual([verdict.stop, verdict.stopSource], ['startup', 'sign_in_prompt']);
  assert.ok(Date.now() - spawnedAtMs < limits.startup.boundMs, 'the stop starts before the bound');
  const steps = stopPlan({ protocolCancel: false }, process.platform, limits).startupSteps;
  const first = await cancel(handle, steps[0].target === 'leader' ? 'interrupt-leader' : steps[0].method);
  assert.equal(first.sent, true);
  const exited = await handle.exit;
  assert.equal(exited.code, 1, 'agy ended on the SIGINT to its own process');
  const drained = Date.now();
  const facts = await handle.facts;
  assert.ok(Date.now() - drained < 500 + 2000, 'the drain after a startup stop stays short');
  assert.deepEqual([facts.drain.end, facts.drain.survivors], ['stop', []]);
  assert.ok(events.some((event) => event.kind === 'ledger' && event.entry.origin === 'agy'), 'the spawn census recorded agy');
  assert.deepEqual(await settleLeaks(runtime), []);
});
