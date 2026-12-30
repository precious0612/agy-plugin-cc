// SPDX-License-Identifier: Apache-2.0
/** @file Checks that write rescues run under the permission mode of the user and stop before the prompt only under strict. */

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { attribute } from '../plugins/agy/scripts/lib/agy-conflicts.mjs';
import { confirm } from '../plugins/agy/scripts/lib/agy-profiles-confirm.mjs';
import { taskWriteProfile } from '../plugins/agy/scripts/lib/agy-profiles-task.mjs';
import { renderNotice } from '../plugins/agy/scripts/lib/render-notice.mjs';
import { openRoot } from '../plugins/agy/scripts/lib/state.mjs';
import { forAll } from './generators.mjs';
import { alive, jobDirs, makeRuntime, readJson, runCompanion, waitFor } from './runtime-fixture.mjs';

const POSIX = process.platform !== 'win32';
const SESSION = '11111111-1111-4111-8111-111111111111';
const CWD = '/work/repo';

const INIT_CHECK = Object.freeze({ profile: 'task-write', cwd: CWD, conversationId: null });
const spawnOf = (version) => ({ permissionProfile: 'task-write', cwd: CWD, spawn: { version } });
const initFacts = (permissionMode) => ({ cwd: CWD, permissionMode, model: null, agent: null, toolCount: 60, schemaAccepted: false, conversationId: 'c' });
const settingsRecord = (toolPermission) => ({
  schemaVersion: 1,
  digest: 'd',
  readScope: 'task',
  settings: { fileLabel: '~/.gemini/antigravity-cli/settings.json', present: true, readable: true, toolPermission, permissions: {} },
  parts: [],
  environment: { geminiApiKey: false, adcAuth: false },
  readErrors: [],
});

const OWN_MODES = ['request-review', 'accept-edits', 'proceed-in-sandbox', 'always-proceed', 'a-later-mode'];

test('L1#3: the write-task init check accepts every permission mode of the user but strict, across versions', () => {
  forAll(200, 51, (random) => {
    const version = `1.5.${20 + Math.floor(random() * 80)}`;
    const reported = OWN_MODES[Math.floor(random() * OWN_MODES.length)];
    assert.equal(taskWriteProfile.expectations(version).permissionMode, null, version);
    const verdict = confirm(INIT_CHECK, null, initFacts(reported), spawnOf(version));
    assert.deepEqual([verdict.ok, verdict.problems, verdict.savedPermission], [true, [], null], `${version} ${reported}`);
  });
});

test('L1#3: a write task ends at K4 when init reports strict', () => {
  for (const version of ['1.5.25', '1.5.32']) {
    const verdict = confirm(INIT_CHECK, null, initFacts('strict'), spawnOf(version));
    assert.deepEqual(verdict, {
      ok: false,
      savedPermission: 'strict',
      problems: [{ fact: 'init.permission_mode', expected: 'a mode other than strict', found: 'strict' }],
    });
    const run = { agyVersion: version, promptSent: false, pluginStop: { phase: 'before_prompt', reason: 'init_check' }, confirmation: verdict };
    const facts = attribute(run, settingsRecord('strict'), { profile: 'task-write' });
    assert.deepEqual(facts.map((fact) => [fact.id, fact.value, fact.confidence]), [['K4', 'strict', 'exact']], version);
  }
});

/**
 * Starts one write task through task-ticket and task, with fake agy reporting the given init mode.
 *
 * @param {import('node:test').TestContext} t - The test context.
 * @param {string} reported - The init permission mode of the run.
 * @returns {Promise<{result: object, dir: string}>} The result record and the job folder.
 */
const plainWriteTask = async (t, reported) => {
  const runtime = makeRuntime(t, {
    fixture: '1.5.20/D-t1-inside-write',
    extra: {
      FAKE_AGY_INIT_MODE: reported,
      AGYCC_SHORT_BOUNDS: JSON.stringify({ heartbeatMs: 200, containmentWaitMs: 1500, pipeDrainMs: 1000 }),
    },
  });
  openRoot(runtime.stateRoot, { create: true });
  mkdirSync(join(runtime.stateRoot, 'inbox'), { recursive: true, mode: 0o700 });
  const argsFile = join(runtime.stateRoot, 'inbox', 'agy-args-initpin.txt');
  writeFileSync(argsFile, '--write add a line to inside.txt');
  const minted = runCompanion(runtime, ['task-ticket', '--state-root', runtime.stateRoot, '--session', SESSION, '--args-file', argsFile, '--write', '--json']);
  assert.equal(minted.status, 0, minted.stdout + minted.stderr);
  const jobId = JSON.parse(minted.stdout).ticket.jobId;
  const launched = runCompanion(runtime, ['task', '--state-root', runtime.stateRoot, '--session', SESSION, '--ticket', jobId, '--json']);
  assert.equal(launched.status, 0, launched.stdout + launched.stderr);
  const dir = jobDirs(runtime.stateRoot).find((candidate) => candidate.endsWith(jobId));
  assert.ok(dir, 'the task created its job folder');
  const workerEnded = () => {
    const pid = readJson(join(dir, 'launch.json'))?.workerPid;
    return Number.isInteger(pid) && pid > 0 && !alive(pid);
  };
  const done = await waitFor(() => Boolean(readJson(join(dir, 'result.json'))) && workerEnded(), 45_000);
  assert.ok(done, 'the task reached its result and its worker ended');
  return { result: readJson(join(dir, 'result.json')), dir };
};

for (const reported of ['request-review', 'proceed-in-sandbox', 'always-proceed']) {
  test(`L1#3: a write task under the user's own ${reported} sends its prompt, completes and writes no settings overlay`, { skip: !POSIX }, async (t) => {
    const { result, dir } = await plainWriteTask(t, reported);
    assert.equal(existsSync(join(dir, 'profile.json')), false);
    assert.deepEqual([result.outcome.state, result.outcome.failureClass, result.facts.promptSent], ['completed', null, true]);
    assert.ok(!(result.notices ?? []).some(({ id }) => id === 'stopped_mode'));
  });
}

test('L1#3: a write task under strict stops before the prompt and names the mode', { skip: !POSIX }, async (t) => {
  const { result } = await plainWriteTask(t, 'strict');
  assert.equal(result.outcome.state, 'failed');
  assert.equal(result.outcome.failureClass, 'inherited_config_conflict');
  assert.equal(result.slot, '3:K4');
  assert.equal(result.facts.promptSent, false);
  assert.equal(result.facts.pluginStop.reason, 'init_check');
  const stop = result.notices.find(({ id }) => id === 'stopped_mode');
  assert.deepEqual(stop, { id: 'stopped_mode', params: { value: 'strict', expected: null } });
  assert.equal(renderNotice(stop, 'task'), 'agy reported Tool Permission strict, so the job stopped before its prompt.');
  assert.deepEqual([result.outcome.part.id, result.outcome.part.part, result.outcome.part.value], ['K4', 'toolPermission', 'strict']);
});
