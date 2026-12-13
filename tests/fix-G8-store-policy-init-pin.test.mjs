// SPDX-License-Identifier: Apache-2.0
/** @file Checks the write-task init check against the toolPermission that the write overlay pins, and K4 for a reported proceed-in-sandbox without the terminal-sandbox option. */

import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { attribute } from '../plugins/agy/scripts/lib/agy-conflicts.mjs';
import { confirm } from '../plugins/agy/scripts/lib/agy-profiles-confirm.mjs';
import { K4_PERMISSION_MODES, TASK_WRITE_INIT_TABLE, taskWriteProfile } from '../plugins/agy/scripts/lib/agy-profiles-task.mjs';
import { openRoot } from '../plugins/agy/scripts/lib/state.mjs';
import { forAll } from './generators.mjs';
import { FIXTURES } from './helpers.mjs';
import { alive, jobDirs, makeRuntime, readJson, runCompanion, waitFor } from './runtime-fixture.mjs';

const POSIX = process.platform !== 'win32';
const SESSION = '11111111-1111-4111-8111-111111111111';
const CWD = '/work/repo';

const initCheck = (terminalSandbox = false) => ({ profile: 'task-write', cwd: CWD, conversationId: null, terminalSandbox });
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

test('L1#3: the write-task init check expects the toolPermission that the write overlay pins, on every version that the init table reaches', () => {
  const pinned = taskWriteProfile.overlay({}, {}).toolPermission;
  assert.equal(pinned, 'request-review');
  forAll(200, 51, (random) => {
    const version = `1.5.${20 + Math.floor(random() * 80)}`;
    assert.equal(taskWriteProfile.expectations(version).permissionMode, pinned, version);
    const verdict = confirm(initCheck(), null, initFacts(pinned), spawnOf(version));
    assert.deepEqual([verdict.ok, verdict.problems, verdict.savedPermission], [true, [], null], version);
  });
  assert.equal(TASK_WRITE_INIT_TABLE['1.5.20'], pinned, 'the 1.5.20 entry is the SP-09 run B value');
});

test('L1#3: a write task without the terminal-sandbox option ends at K4 when init reports any K4 value, proceed-in-sandbox included', () => {
  for (const version of ['1.5.20', '1.5.25']) {
    for (const reported of K4_PERMISSION_MODES) {
      const verdict = confirm(initCheck(), null, initFacts(reported), spawnOf(version));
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

test('L1#3: under the terminal-sandbox option init proceed-in-sandbox passes and request-review does not', () => {
  for (const version of ['1.5.20', '1.5.25']) {
    assert.equal(confirm(initCheck(true), null, initFacts('proceed-in-sandbox'), spawnOf(version)).ok, true, version);
    const plain = confirm(initCheck(true), null, initFacts('request-review'), spawnOf(version));
    assert.deepEqual([plain.ok, plain.savedPermission], [false, null], version);
  }
});

/**
 * Starts one plain write task (no terminal-sandbox option) through task-ticket and task, against a copy of the D-t1 fixture whose init reports the given mode.
 *
 * @param {import('node:test').TestContext} t - The test context.
 * @param {string} reported - The init permission mode of the run.
 * @returns {Promise<{result: object, dir: string}>} The result record and the job folder.
 */
const plainWriteTask = async (t, reported) => {
  const scenario = JSON.parse(readFileSync(join(FIXTURES, '1.5.20', 'D-t1-inside-write.json'), 'utf8'));
  const stream = scenario.stream.map((event) => (event.event === 'init' ? { ...event, init: { ...event.init, permission_mode: reported } } : event));
  const runtime = makeRuntime(t, {
    extra: { AGYCC_SHORT_BOUNDS: JSON.stringify({ heartbeatMs: 200, containmentWaitMs: 1500, pipeDrainMs: 1000 }) },
  });
  const scenarioPath = join(runtime.base, 'scenario.json');
  writeFileSync(scenarioPath, JSON.stringify({ ...scenario, stream }));
  runtime.env.FAKE_AGY_SCENARIO = scenarioPath;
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

test('L1#3: a plain write task whose init reports request-review sends its prompt and completes', { skip: !POSIX }, async (t) => {
  const { result, dir } = await plainWriteTask(t, 'request-review');
  assert.equal(readJson(join(dir, 'profile.json')).toolPermission, 'request-review');
  assert.deepEqual([result.outcome.state, result.outcome.failureClass], ['completed', null]);
});

test('L1#3: a plain write task whose init reports proceed-in-sandbox stops before the prompt with inherited_config_conflict at K4', { skip: !POSIX }, async (t) => {
  const { result } = await plainWriteTask(t, 'proceed-in-sandbox');
  assert.deepEqual([result.outcome.state, result.outcome.failureClass, result.slot], ['failed', 'inherited_config_conflict', '3:K4']);
  assert.deepEqual([result.outcome.part.id, result.outcome.part.part, result.outcome.part.value], ['K4', 'toolPermission', 'proceed-in-sandbox']);
});
