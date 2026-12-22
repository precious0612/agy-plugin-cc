// SPDX-License-Identifier: Apache-2.0
/** @file Checks that write rescues send prompts only after init confirms their pinned sandbox mode. */

import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { attribute } from '../plugins/agy/scripts/lib/agy-conflicts.mjs';
import { confirm } from '../plugins/agy/scripts/lib/agy-profiles-confirm.mjs';
import { K4_PERMISSION_MODES, taskWriteProfile } from '../plugins/agy/scripts/lib/agy-profiles-task.mjs';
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

test('L1#3: the write-task init check expects the toolPermission that the write overlay pins, across versions', () => {
  const pinned = taskWriteProfile.overlay({}, {}).toolPermission;
  assert.equal(pinned, 'proceed-in-sandbox');
  forAll(200, 51, (random) => {
    const version = `1.5.${20 + Math.floor(random() * 80)}`;
    assert.equal(taskWriteProfile.expectations(version).permissionMode, pinned, version);
    const verdict = confirm(INIT_CHECK, null, initFacts(pinned), spawnOf(version));
    assert.deepEqual([verdict.ok, verdict.problems, verdict.savedPermission], [true, [], null], version);
  });
});

test('L1#3: a write task ends at K4 when init reports strict or always-proceed', () => {
  for (const version of ['1.5.25', '1.5.32']) {
    for (const reported of K4_PERMISSION_MODES) {
      const verdict = confirm(INIT_CHECK, null, initFacts(reported), spawnOf(version));
      assert.equal(verdict.ok, false, `${version} ${reported}`);
      assert.equal(verdict.savedPermission, reported, `${version} ${reported}`);
      const run = { agyVersion: version, promptSent: false, pluginStop: { phase: 'before_prompt', reason: 'init_check' }, confirmation: verdict };
      const facts = attribute(run, settingsRecord(reported), { profile: 'task-write' });
      assert.deepEqual(
        facts.map((fact) => [fact.id, fact.value, fact.confidence]),
        [['K4', reported, 'exact']],
        `${version} ${reported}`,
      );
    }
  }
});

test('L1#3: write init mismatches outside K4 fail profile confirmation', () => {
  for (const version of ['1.5.25', '1.5.32']) {
    assert.equal(confirm(INIT_CHECK, null, initFacts('proceed-in-sandbox'), spawnOf(version)).ok, true, version);
    for (const reported of ['request-review', 'accept-edits', 'unknown-mode']) {
      const verdict = confirm(INIT_CHECK, null, initFacts(reported), spawnOf(version));
      assert.deepEqual(verdict, {
        ok: false,
        savedPermission: null,
        problems: [{ fact: 'init.permission_mode', expected: 'proceed-in-sandbox', found: reported }],
      });
      const run = { agyVersion: version, promptSent: false, pluginStop: { phase: 'before_prompt', reason: 'init_check' }, confirmation: verdict };
      assert.deepEqual(attribute(run, settingsRecord(reported), { profile: 'task-write' }), []);
    }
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
  writeFileSync(argsFile, 'add a line to inside.txt');
  const minted = runCompanion(runtime, ['task-ticket', '--state-root', runtime.stateRoot, '--session', SESSION, '--args-file', argsFile, '--json']);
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

test('L1#3: a write task whose init reports proceed-in-sandbox sends its prompt and completes', { skip: !POSIX }, async (t) => {
  const { result, dir } = await plainWriteTask(t, 'proceed-in-sandbox');
  assert.equal(readJson(join(dir, 'profile.json')).toolPermission, 'proceed-in-sandbox');
  assert.deepEqual([result.outcome.state, result.outcome.failureClass, result.facts.promptSent], ['completed', null, true]);
  assert.ok(!(result.notices ?? []).some(({ id }) => id === 'stopped_mode'));
});

for (const reported of ['request-review', 'accept-edits', 'unknown-mode', 'strict', 'always-proceed']) {
  test(`L1#3: write init ${reported} stops before the prompt and records both modes`, { skip: !POSIX }, async (t) => {
    const { result } = await plainWriteTask(t, reported);
    const k4 = reported === 'strict' || reported === 'always-proceed';
    assert.equal(result.outcome.state, 'failed');
    assert.equal(result.outcome.failureClass, k4 ? 'inherited_config_conflict' : 'profile_unconfirmed');
    assert.equal(result.slot, k4 ? '3:K4' : '3:profile_unconfirmed');
    assert.equal(result.facts.promptSent, false);
    assert.equal(result.facts.pluginStop.reason, 'init_check');
    assert.deepEqual(result.notices.find(({ id }) => id === 'stopped_mode'), {
      id: 'stopped_mode',
      params: { value: reported, expected: 'proceed-in-sandbox' },
    });
    if (k4) assert.deepEqual([result.outcome.part.id, result.outcome.part.part, result.outcome.part.value], ['K4', 'toolPermission', reported]);
  });
}
