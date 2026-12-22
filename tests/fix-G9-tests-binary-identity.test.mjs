// SPDX-License-Identifier: Apache-2.0
/** @file Checks the version identity end to end: an agy binary that changes during the version probe or the permissions probe stops the run before any prompt. */

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { confirmProfile } from '../plugins/agy/scripts/lib/backend-print-probe.mjs';
import { start } from '../plugins/agy/scripts/lib/backend-print.mjs';
import { runPreflight } from '../plugins/agy/scripts/lib/preflight.mjs';
import { createStartRecord } from '../plugins/agy/scripts/lib/state-sessions.mjs';
import { openRoot } from '../plugins/agy/scripts/lib/state.mjs';
import { settleLeaks } from './B-hermetic.test.mjs';
import { FAKE_AGY, makeTempDir, parseNdjson } from './helpers.mjs';
import { jobDirs, makeRuntime, readJson, runCompanion, waitFor } from './runtime-fixture.mjs';

const SESSION = '11111111-1111-4111-8111-111111111111';

/**
 * Creates a runtime whose agy is a launcher copy that the R-binary-swap mode changes during one kind of call.
 *
 * The launcher imports the shared fake, so it behaves as the fake while its own file identity can change without touching the file that other tests run.
 *
 * @param {import('node:test').TestContext} t - The test context.
 * @param {string} fixture - The fixture as `<version>/<name>`.
 * @param {'version' | 'permissions'} swapOn - The call during which the launcher changes.
 * @returns {ReturnType<typeof makeRuntime>} The runtime.
 */
const swapRuntime = (t, fixture, swapOn) => {
  const runtime = makeRuntime(t, { fixture });
  const launcher = join(runtime.base, 'agy-launcher.mjs');
  writeFileSync(launcher, `import ${JSON.stringify(pathToFileURL(FAKE_AGY).href)};\n`);
  Object.assign(runtime.env, { AGYCC_AGY_PATH: launcher, FAKE_AGY_MODE: 'R-binary-swap', FAKE_AGY_SWAP_PATH: launcher, FAKE_AGY_SWAP_ON: swapOn });
  return runtime;
};

const callsOf = (runtime) => (existsSync(join(runtime.record, 'calls.ndjson')) ? parseNdjson(readFileSync(join(runtime.record, 'calls.ndjson'), 'utf8')) : []);

for (const swapOn of ['version', 'permissions']) {
  test(`Version identity: a review whose agy binary changes during the ${swapOn} call ends failed with profile_unconfirmed before any prompt`, async (t) => {
    const runtime = swapRuntime(t, '1.5.20/review-schema-sp07', swapOn);
    const run = runCompanion(runtime, ['review', '--state-root', runtime.stateRoot, '--session', SESSION, '--args', '--wait']);
    assert.equal(run.status, 0, run.stderr);
    const [dir] = jobDirs(runtime.stateRoot);
    const result = readJson(join(dir, 'result.json'));
    assert.deepEqual([result.slot, result.outcome.state, result.outcome.failureClass], ['3:profile_unconfirmed', 'failed', 'profile_unconfirmed']);
    if (swapOn === 'version') {
      assert.equal(result.outcome.message, 'The agy binary changed after installation selection.');
      assert.equal(existsSync(join(dir, 'probe.json')), false);
      assert.ok(!callsOf(runtime).some((call) => call.kind === 'permissions'));
    } else {
      assert.equal(result.outcome.message, 'The agy binary changed during the permissions probe.');
      assert.equal(readJson(join(dir, 'probe.json')).facts.version, 'unknown', 'the probe facts keep no version for a changed binary');
    }
    const calls = callsOf(runtime).map((call) => call.kind);
    assert.ok(calls.includes('swap'), 'the launcher changed during the run');
    assert.ok(!calls.includes('stream'), 'agy received no user event');
    assert.deepEqual(await settleLeaks(runtime), []);
  });
}

test('Version identity: a task whose agy binary changes during the version probe stops at the identity check before spawn', async (t) => {
  const runtime = swapRuntime(t, '1.5.20/D-t12-readonly-effect', 'version');
  const scratch = join(runtime.base, 'scratch');
  mkdirSync(scratch);
  openRoot(runtime.stateRoot, { create: true });
  createStartRecord(runtime.stateRoot, SESSION, { schemaVersion: 1, sessionId: SESSION, source: 'startup', transcriptPath: null, scratchpadDir: scratch, cwd: runtime.repo, workspaceKey: null, hostPid: process.pid, at: new Date().toISOString() });
  writeFileSync(join(scratch, 'agy-args-identity.txt'), 'explain the parser');
  const minted = runCompanion(runtime, ['task-ticket', '--state-root', runtime.stateRoot, '--session', SESSION, '--args-file', join(scratch, 'agy-args-identity.txt'), '--fresh', '--read-only', '--json']);
  assert.equal(minted.status, 0, minted.stderr + minted.stdout);
  const ticket = JSON.parse(minted.stdout).ticket.jobId;
  const launched = runCompanion(runtime, ['task', '--state-root', runtime.stateRoot, '--session', SESSION, '--ticket', ticket, '--json']);
  assert.equal(launched.status, 0, launched.stderr + launched.stdout);
  const dirOf = () => jobDirs(runtime.stateRoot).find((dir) => dir.endsWith(ticket));
  assert.ok(await waitFor(() => readJson(join(dirOf() ?? runtime.base, 'result.json')), 30_000), 'the task ended');
  const result = readJson(join(dirOf(), 'result.json'));
  assert.deepEqual([result.slot, result.outcome.state, result.outcome.failureClass], ['1', 'failed', 'profile_unconfirmed']);
  assert.equal(result.facts, null);
  assert.equal(result.outcome.message, 'The agy binary changed after installation selection.');
  assert.equal(readJson(join(dirOf(), 'state.json')).agy, undefined);
  const calls = callsOf(runtime).map((call) => call.kind);
  assert.ok(calls.includes('swap'), 'the launcher changed during the run');
  assert.ok(!calls.includes('stream'), 'agy received no user event');
  assert.deepEqual(await settleLeaks(runtime), []);
});

for (const kind of ['review', 'task']) {
  for (const version of ['1.5.31', '1.5.32']) {
    test(`${kind} rejects an installation replaced after preflight even if the replacement reports ${version}`, async (t) => {
      const dir = makeTempDir(t);
      const path = join(dir, 'launcher.mjs');
      const script = (value) => `import { appendFileSync } from 'node:fs';
        appendFileSync(${JSON.stringify(join(dir, 'calls'))}, JSON.stringify(process.argv.slice(2)) + '\\n');
        console.log('${value}');`;
      writeFileSync(path, script('1.5.31'));
      const permissionProfile = kind === 'review' ? 'review-read-only' : 'task-read-only';
      const spec = { kind, cwd: dir, permissionProfile, addDirs: [], settingsPath: join(dir, 'profile.json') };
      const checked = await runPreflight({ dir, request: { workspaceRoot: dir } }, spec, { HOME: dir, AGYCC_AGY_PATH: path }, 'darwin');
      assert.equal(checked.commandModeReason, 'version');
      writeFileSync(path + '.new', script(version));
      renameSync(path + '.new', path);
      const planned = { ...spec, ...checked, turnText: 'held', initCheck: { profile: permissionProfile, commandMode: checked.commandMode } };
      const attempt = kind === 'review' ? confirmProfile(planned) : start(planned, () => {});
      await assert.rejects(attempt, { failureClass: 'profile_unconfirmed', reason: 'binary_changed' });
      assert.deepEqual(parseNdjson(readFileSync(join(dir, 'calls'), 'utf8')), [['--version']]);
    });
  }
}
