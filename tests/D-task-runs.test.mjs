// SPDX-License-Identifier: Apache-2.0
/** @file Checks rescue task runs end to end through task-ticket, task, the worker and the fake agy: supervision rows, cancels, the run arguments, the init check, the terminal sandbox and the ticket race. */

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { readPromptTemplate } from '../plugins/agy/scripts/lib/assets.mjs';
import { CONTINUE_PROMPT_ASSET } from '../plugins/agy/scripts/lib/kind-task.mjs';
import { launch } from '../plugins/agy/scripts/lib/launch.mjs';
import { createStartRecord, readStartRecords } from '../plugins/agy/scripts/lib/state-sessions.mjs';
import { consumeTicket, readTicket } from '../plugins/agy/scripts/lib/state-tickets.mjs';
import { openRoot } from '../plugins/agy/scripts/lib/state.mjs';
import { POSIX, SESSION, bRuntime, callsOf, ledgerOf, settleLeaks, terminalResult } from './B-hermetic.test.mjs';
import { COMPANION, alive, jobDirs, readJson, runCompanion, waitFor } from './runtime-fixture.mjs';

const FAST = Object.freeze({
  heartbeatMs: 200,
  'census.otherMs': 1000,
  'census.commandWorkMs': 400,
  'census.survivorRecheckMs': 300,
  interruptGraceMs: 1000,
  terminateGraceMs: 800,
  descendantGraceMs: 800,
  containmentWaitMs: 1500,
  pipeDrainMs: 1000,
});
const WRITE_INIT = { FAKE_AGY_INIT_MODE: 'proceed-in-sandbox' };
const SYSTEM_PATH = '/usr/bin:/bin:/usr/sbin:/sbin';

/**
 * Writes the start record of the session with its scratchpad, as the SessionStart hook does, and returns the scratchpad.
 *
 * @param {object} runtime - The test runtime.
 * @returns {string} The scratchpad folder.
 */
const scratchpadOf = (runtime) => {
  const scratch = join(runtime.base, 'scratch');
  mkdirSync(scratch, { recursive: true });
  openRoot(runtime.stateRoot, { create: true });
  if (readStartRecords(runtime.stateRoot, SESSION).length === 0) {
    createStartRecord(runtime.stateRoot, SESSION, { schemaVersion: 1, sessionId: SESSION, source: 'startup', transcriptPath: null, scratchpadDir: scratch, cwd: runtime.repo, workspaceKey: null, hostPid: process.pid, at: new Date().toISOString() });
  }
  return scratch;
};

/**
 * Mints a launch ticket through task-ticket from an arguments file in the session scratchpad.
 *
 * @param {object} runtime - The test runtime.
 * @param {string} text - The raw rescue arguments.
 * @param {string[]} [flags] - The flags of the task-ticket line; a write task when absent.
 * @returns {string} The ticket id.
 */
const mintTicket = (runtime, text, flags = ['--write']) => {
  const file = join(scratchpadOf(runtime), `agy-args-${Math.random().toString(36).slice(2, 10)}.txt`);
  writeFileSync(file, text);
  const minted = runCompanion(runtime, ['task-ticket', '--state-root', runtime.stateRoot, '--session', SESSION, '--args-file', file, ...flags, '--json']);
  assert.equal(minted.status, 0, minted.stdout + minted.stderr);
  return JSON.parse(minted.stdout).ticket.jobId;
};

/**
 * Starts one rescue task through task-ticket and task, as the rescue body and the forwarder do.
 *
 * @param {object} runtime - The test runtime.
 * @param {string} text - The raw rescue arguments.
 * @param {string[]} [flags] - The flags of the task-ticket line; a write task when absent.
 * @returns {{jobId: string, dir: string}} The job.
 */
const startTask = (runtime, text, flags) => launchTask(runtime, mintTicket(runtime, text, flags));

const launchTask = (runtime, jobId) => {
  const launched = runCompanion(runtime, ['task', '--state-root', runtime.stateRoot, '--session', SESSION, '--ticket', jobId, '--json']);
  assert.equal(launched.status, 0, launched.stdout + launched.stderr);
  const dir = jobDirs(runtime.stateRoot).find((candidate) => candidate.endsWith(jobId));
  assert.ok(dir, 'the task created its job folder');
  return { jobId, dir };
};

const cancel = (runtime, jobId) => {
  const run = runCompanion(runtime, ['cancel', '--state-root', runtime.stateRoot, '--session', SESSION, '--args', jobId, '--json']);
  assert.equal(run.status, 0, run.stdout + run.stderr);
  return JSON.parse(run.stdout);
};

const toolRunning = async (dir) => {
  const found = await waitFor(() => ledgerOf(dir).some((entry) => entry.origin === 'tool'), 20_000);
  assert.ok(found, `the census recorded the tool process; ledger origins: ${JSON.stringify(ledgerOf(dir).map((entry) => entry.origin))}`);
};

const outcomeOf = (result) => [result.outcome.state, result.outcome.failureClass];

const scriptRuntime = (t, fixture, shorter, extra = WRITE_INIT) => bRuntime(t, { fixture, mode: 'D-task-script', shorter: { ...FAST, ...shorter }, extra });

test('T5: an open run_command step with a live tool process stays silent past the quiet threshold, then the result arrives: completed', { skip: !POSIX }, async (t) => {
  const runtime = scriptRuntime(t, '1.5.25/B-silent-tool', { quietThresholdMs: 1200 });
  const { dir } = startTask(runtime, 'run the slow check');
  const result = await terminalResult(dir);
  assert.deepEqual(outcomeOf(result), ['completed', null]);
  assert.equal(result.supervision.stop, null, 'the busy evidence kept the stall stop away');
  assert.deepEqual(readJson(join(dir, 'drain.json')).signals, []);
  assert.deepEqual(ledgerOf(dir).find((entry) => entry.origin === 'tool')?.openStep, { index: 2, toolName: 'run_command' });
  assert.deepEqual(await settleLeaks(runtime), []);
});

const stalls = [
  ['T6', 'an idle hang after init, without an open step or a tool process', '1.5.25/B-e25-quiet'],
  ['T18', 'a run_command step that stays open after its process ended', '1.5.25/B-dead-command'],
  ['T24', 'a run_command step DONE while its daemon keeps running', '1.5.25/B-daemon'],
];

for (const [id, label, fixture] of stalls) {
  test(`${id}: ${label}, then quiet, ends stalled per rule 7 and containment leaves 0 survivors`, { skip: !POSIX }, async (t) => {
    const runtime = scriptRuntime(t, fixture, { quietThresholdMs: 1500 });
    const { dir } = startTask(runtime, 'fix it');
    const result = await terminalResult(dir);
    assert.equal(result.slot, '7:supervision');
    assert.deepEqual(outcomeOf(result), ['failed', 'stalled'], 'a stall without output fails');
    assert.deepEqual([result.supervision.stop.trigger, result.supervision.stop.source], ['stalled', 'quiet']);
    assert.deepEqual(readJson(join(dir, 'drain.json')).survivors, []);
    assert.deepEqual(await settleLeaks(runtime), []);
  });
}

test('T8: an open step that ignores its print timeout and SIGINT meets the backstop: timeout within the class cap', { skip: !POSIX }, async (t) => {
  const runtime = scriptRuntime(t, '1.5.25/B-e26-unknown-open', { quietThresholdMs: 1000, backstopMs: 2500, classCapMs: 15_000 });
  const { dir } = startTask(runtime, 'fix it');
  const result = await terminalResult(dir);
  assert.equal(result.slot, '7:supervision');
  assert.deepEqual(outcomeOf(result), ['failed', 'timeout']);
  assert.equal(result.supervision.stop.source, 'backstop');
  assert.deepEqual(result.supervision.stop.signals.map((signal) => signal.signal), ['SIGINT', 'SIGTERM', 'SIGKILL']);
  assert.ok(Date.parse(result.completedAt) - Date.parse(result.supervision.deadlines.spawnedAt) < 15_000, 'the job ends before the class cap');
  assert.deepEqual(await settleLeaks(runtime), []);
});

test('T16: the workspace root vanishes during the run: workspace_removed per rule 7', { skip: !POSIX }, async (t) => {
  const runtime = scriptRuntime(t, '1.5.25/B-e25-quiet', { quietThresholdMs: 60_000 });
  const { dir } = startTask(runtime, 'fix it');
  assert.ok(await waitFor(() => readJson(join(dir, 'state.json'))?.phase === 'running', 10_000), 'the task runs');
  rmSync(runtime.repo, { recursive: true, force: true });
  const result = await terminalResult(dir);
  assert.equal(result.slot, '7:supervision');
  assert.deepEqual(outcomeOf(result), ['failed', 'workspace_removed']);
  assert.equal(result.supervision.stop.source, 'workspace');
  assert.deepEqual(await settleLeaks(runtime), []);
});

test('T3: a cancel during an open run_command step of a write task ends cancelled, and containment ends the tool command: 0 survivors', { skip: !POSIX }, async (t) => {
  const runtime = bRuntime(t, { fixture: '1.5.20/D-t3-cancel-write', mode: null, shorter: FAST });
  const { jobId, dir } = startTask(runtime, 'fix it');
  await toolRunning(dir);
  // WHY: the fake agy appends its call record only after spawn() returns, which can follow the census that saw the process.
  assert.ok(await waitFor(() => callsOf(runtime).some((call) => call.kind === 'survivor'), 5000), 'the fake recorded the survivor call');
  const survivor = callsOf(runtime).find((call) => call.kind === 'survivor').pid;
  const requested = Date.now();
  assert.equal(cancel(runtime, jobId).ok, true);
  const result = await terminalResult(dir, 45_000);
  assert.ok(Date.now() - requested < 45_000);
  assert.deepEqual([result.slot, ...outcomeOf(result)], ['6', 'cancelled', null]);
  assert.deepEqual([result.supervision.stop.trigger, result.supervision.stop.signals[0].signal], ['cancel', 'SIGINT']);
  assert.deepEqual(readJson(join(dir, 'drain.json')).survivors, []);
  assert.ok(await waitFor(() => !alive(survivor), 5000), 'the tool command that outlived agy ended');
  assert.deepEqual(await settleLeaks(runtime), []);
});

test('T23 and IT3 check Cancel of a read-only task: a cancel in an open run_command step ends cancelled, with read_only_violation as a qualification', { skip: !POSIX }, async (t) => {
  const runtime = bRuntime(t, { fixture: '1.5.20/D-t23-readonly-cancel', mode: null, shorter: FAST });
  const { jobId, dir } = startTask(runtime, 'explain the parser', ['--read-only']);
  assert.equal(readJson(join(dir, 'request.json')).profile, 'task-read-only');
  await toolRunning(dir);
  cancel(runtime, jobId);
  const result = await terminalResult(dir, 45_000);
  assert.deepEqual([result.slot, ...outcomeOf(result)], ['6', 'cancelled', null]);
  assert.deepEqual(result.outcome.qualifications, ['read_only_violation']);
  assert.deepEqual(readJson(join(dir, 'drain.json')).survivors, []);
  assert.deepEqual(await settleLeaks(runtime), []);
});

/**
 * Writes the agy settings file of the user into the home folder of the test.
 *
 * @param {object} runtime - The test runtime.
 * @param {object} settings - The settings.
 * @returns {string} The path of the file.
 */
const saveAgySettings = (runtime, settings) => {
  const folder = join(runtime.home, '.gemini', 'antigravity-cli');
  mkdirSync(folder, { recursive: true });
  const path = join(folder, 'settings.json');
  writeFileSync(path, `${JSON.stringify(settings)}\n`);
  return path;
};

test('IT3 check Run arguments: the task-write argv pins accept-edits, passes no settings overlay, and no forbidden flag appears', { skip: !POSIX }, async (t) => {
  const runtime = bRuntime(t, { fixture: '1.5.20/D-t1-inside-write', mode: null, shorter: FAST });
  const settings = saveAgySettings(runtime, { permissions: { allow: ['command(npm test)'], ask: ['write_file(/etc/*)'], deny: ['read_file(/secret/*)'] } });
  const before = readFileSync(settings, 'utf8');
  const { dir } = startTask(runtime, '--model gemini-3-pro --effort high fix it');
  await terminalResult(dir);
  const stream = callsOf(runtime).find((call) => call.kind === 'stream');
  const argv = stream.argv;
  const pair = (flag) => argv[argv.indexOf(flag) + 1];
  assert.deepEqual([pair('--mode'), pair('--model'), pair('--effort'), pair('--input-format'), pair('--output-format')], ['accept-edits', 'gemini-3-pro', 'high', 'stream-json', 'stream-json']);
  assert.ok(argv.includes('--disable-slash-commands'));
  for (const forbidden of ['--dangerously-skip-permissions', '--continue', '--agent', '-p', '--json-schema', '--settings', '--sandbox']) assert.ok(!argv.includes(forbidden), forbidden);
  assert.ok(!argv.includes('auto'), 'no --mode auto');
  assert.equal(stream.cwd, realpathSync(runtime.repo));
  assert.doesNotMatch(argv.join(' '), /fix it/, 'the task text travels on stdin only');
  assert.equal(existsSync(join(dir, 'profile.json')), false);
  assert.equal(readFileSync(settings, 'utf8'), before, 'the settings of the user stay unchanged');
  assert.deepEqual(await settleLeaks(runtime), []);
});

for (const [version, saved] of [['1.5.25', 'request-review'], ['1.5.32', 'proceed-in-sandbox']]) {
  test(`Write rescue on agy ${version} under the user's own ${saved}: fresh and resumed runs send the preamble, and only a saved sandbox choice leads the PATH with system folders`, { skip: !POSIX }, async (t) => {
    const runtime = bRuntime(t, {
      fixture: '1.5.20/D-t1-inside-write',
      mode: 'D-record-path',
      shorter: FAST,
      extra: { FAKE_AGY_VERSION: version, FAKE_AGY_INIT_MODE: saved },
    });
    saveAgySettings(runtime, { toolPermission: saved });
    const taskText = 'fix {{X}} with --terminal-sandbox';
    const fresh = startTask(runtime, `--effort high ${taskText}`);
    const first = await terminalResult(fresh.dir);
    const resumed = startTask(runtime, '--resume --effort max');
    const second = await terminalResult(resumed.dir);
    const calls = callsOf(runtime);
    const streams = calls.filter((call) => call.kind === 'stream');
    const paths = calls.filter((call) => call.kind === 'path');
    const preamble = readPromptTemplate('write-task');
    const continuation = readPromptTemplate('task-continue');
    assert.equal(streams.length, 2);
    assert.equal(paths.length, 2);
    for (const [index, { dir }] of [fresh, resumed].entries()) {
      const result = [first, second][index];
      assert.deepEqual(outcomeOf(result), ['completed', null]);
      assert.equal(result.facts.promptSent, true);
      assert.equal(result.facts.init.permissionMode, saved);
      assert.equal(result.facts.confirmation.ok, true);
      const { argv, stdin } = streams[index];
      assert.deepEqual(argv.slice(argv.indexOf('--mode'), argv.indexOf('--mode') + 2), ['--mode', 'accept-edits']);
      assert.ok(!argv.includes('--sandbox') && !argv.includes('--settings'));
      assert.equal(argv[argv.indexOf('--effort') + 1], index === 0 ? 'high' : 'max');
      assert.equal(argv.includes('--conversation'), index === 1);
      assert.equal(JSON.parse(stdin).message.content, preamble + (index === 0 ? taskText : continuation));
      assert.equal(readFileSync(join(dir, 'assets', 'write-task.md'), 'utf8'), preamble);
      const expectedPath = [...(saved === 'proceed-in-sandbox' ? [SYSTEM_PATH] : []), runtime.env.PATH].filter(Boolean).join(':');
      assert.equal(paths[index].path, expectedPath);
      assert.equal(existsSync(join(dir, 'profile.json')), false);
      const state = readJson(join(dir, 'state.json'));
      assert.equal(state.agy.version, version);
      assert.equal(state.preflight.pinned?.toolPermission ?? null, null, 'the plugin pins no permission for a write task');
    }
    assert.equal(streams[1].argv[streams[1].argv.indexOf('--conversation') + 1], first.facts.conversationId);
    assert.deepEqual(await settleLeaks(runtime), []);
  });
}

for (const legacy of [true, false, undefined]) {
  test(`A 0.1.4 write ticket and stored job with terminalSandbox ${legacy ?? 'absent'} support launch, views and follow-up`, { skip: !POSIX }, async (t) => {
    const runtime = bRuntime(t, { fixture: '1.5.20/D-t1-inside-write', mode: null, shorter: FAST });
    const jobId = mintTicket(runtime, 'fix it');
    const [key] = readdirSync(join(runtime.stateRoot, 'workspaces'));
    const pending = join(runtime.stateRoot, 'workspaces', key, 'tickets', `${jobId}.json`);
    const ticket = readJson(pending);
    const oldFields = legacy === undefined ? {} : { terminalSandbox: legacy };
    const request = {
      ...ticket.request,
      ...oldFields,
      rawArguments: legacy === true ? '--terminal-sandbox fix it' : ticket.request.rawArguments,
      flags: { ...ticket.request.flags, ...oldFields },
    };
    writeFileSync(pending, JSON.stringify({ ...ticket, request }));
    const { dir } = launchTask(runtime, jobId);
    const first = await terminalResult(dir);
    assert.deepEqual(outcomeOf(first), ['completed', null]);
    const stream = callsOf(runtime).find((call) => call.kind === 'stream');
    assert.ok(!stream.argv.includes('--sandbox'), 'an old field of a stored request turns no removed mode back on');
    assert.equal(JSON.parse(stream.stdin).message.content, readPromptTemplate('write-task') + 'fix it');
    const saved = readJson(join(dir, 'request.json'));
    assert.equal(saved.terminalSandbox, legacy);
    assert.equal(Object.hasOwn(saved, 'terminalSandbox'), legacy !== undefined);

    for (const command of ['status', 'result']) {
      const view = runCompanion(runtime, [command, '--state-root', runtime.stateRoot, '--session', SESSION, '--args', jobId, '--json']);
      assert.equal(view.status, 0, view.stdout + view.stderr);
      const shown = JSON.parse(view.stdout);
      assert.equal(shown.job.id, jobId);
      assert.equal(shown.job.state, 'completed');
    }
    const next = startTask(runtime, '--resume continue');
    assert.deepEqual(outcomeOf(await terminalResult(next.dir)), ['completed', null]);
    assert.equal(readJson(join(next.dir, 'request.json')).followUp.predecessorId, jobId);
    assert.deepEqual(await settleLeaks(runtime), []);
  });
}

test('IT3 check Init check: an init that names an agent stops agy before the prompt with profile_unconfirmed', { skip: !POSIX }, async (t) => {
  const runtime = bRuntime(t, { fixture: '1.5.20/D-t11-init-mismatch', mode: null, shorter: FAST });
  const { dir } = startTask(runtime, 'explain it', ['--read-only']);
  const result = await terminalResult(dir);
  assert.deepEqual([result.slot, ...outcomeOf(result)], ['3:profile_unconfirmed', 'failed', 'profile_unconfirmed']);
  assert.deepEqual([result.facts.promptSent, result.facts.pluginStop.reason, result.facts.init.agent], [false, 'init_check', 'iso-probe']);
  assert.ok(result.facts.confirmation.problems.some((entry) => entry.fact === 'init.agent'));
  assert.ok(!callsOf(runtime).some((call) => call.kind === 'stream' && call.stdin), 'agy received no user event');
  assert.deepEqual(await settleLeaks(runtime), []);
});

test('Ticket race: a cancel of a consumed ticket whose launcher stalls records cancelled, and the late launcher spawns no worker', { skip: !POSIX }, async (t) => {
  const runtime = bRuntime(t, { fixture: '1.5.20/D-t1-inside-write', mode: null, shorter: FAST });
  const jobId = mintTicket(runtime, 'fix it');
  const [key] = readdirSync(join(runtime.stateRoot, 'workspaces'));
  const consumed = consumeTicket(runtime.stateRoot, key, jobId);
  assert.equal(consumed.ok, true, 'the stalled launcher consumed the ticket');
  const cancelled = cancel(runtime, jobId);
  assert.equal(cancelled.ok, true);
  const dir = join(runtime.stateRoot, 'workspaces', key, 'jobs', jobId);
  assert.deepEqual([readJson(join(dir, 'reap.json')).state, readJson(join(dir, 'reap.json')).failureClass], ['cancelled', null]);
  const { ticket } = consumed;
  const late = launch(
    {
      stateRoot: runtime.stateRoot,
      workspace: { root: ticket.request.workspaceRoot, key: ticket.workspaceKey },
      request: ticket.request,
      assets: [{ name: CONTINUE_PROMPT_ASSET, content: readPromptTemplate('task-continue') }],
      companionPath: COMPANION,
    },
    ticket,
  );
  assert.deepEqual([late.workerPid, late.recorded], [null, { state: 'cancelled', failureClass: null }]);
  assert.equal(readTicket(runtime.stateRoot, key, jobId).state, 'consumed');
  assert.ok(!callsOf(runtime).some((call) => call.kind === 'stream'), 'agy never ran');
  assert.deepEqual(await settleLeaks(runtime), []);
});
