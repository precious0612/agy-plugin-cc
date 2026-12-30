// SPDX-License-Identifier: Apache-2.0
/** @file Checks the hook entries, early exits, the Stop fast path, session records and path notices. */

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { checkEndRecord } from './fixtures/state/A-hook-inputs.mjs';
import { PLUGIN_ROOT, runNode, startNode } from './helpers.mjs';
import { makeRuntime, readJson } from './runtime-fixture.mjs';

const SESSION_HOOK = join(PLUGIN_ROOT, 'scripts', 'session-lifecycle-hook.mjs');
const STOP_HOOK = join(PLUGIN_ROOT, 'scripts', 'stop-review-gate-hook.mjs');
const POSIX = process.platform !== 'win32';

const hookEnv = (runtime, extra = {}) => ({ ...runtime.env, CLAUDE_PLUGIN_ROOT: PLUGIN_ROOT, CLAUDE_PLUGIN_DATA: runtime.data, ...extra });

const sessionInput = (runtime, extra = {}) =>
  JSON.stringify({ session_id: '11111111-1111-4111-8111-111111111111', transcript_path: join(runtime.base, 'transcript.jsonl'), cwd: runtime.repo, source: 'startup', ...extra });

const listTree = (dir) =>
  existsSync(dir) ? readdirSync(dir, { recursive: true }).map(String).sort() : [];

test('each hook entry prints {} and writes nothing without a plugin variable or inside a delegated run', (t) => {
  const runtime = makeRuntime(t);
  const cases = [
    { CLAUDE_PLUGIN_ROOT: '' },
    { CLAUDE_PLUGIN_DATA: '' },
    { AGYCC_DELEGATED: '1' },
  ];
  for (const extra of cases) {
    for (const [script, event] of [[SESSION_HOOK, 'SessionStart'], [SESSION_HOOK, 'SessionEnd'], [STOP_HOOK, 'Stop']]) {
      const run = runNode(script, [event], { env: hookEnv(runtime, extra), input: sessionInput(runtime), cwd: runtime.repo });
      assert.equal(run.status, 0, `${event} ${JSON.stringify(extra)}`);
      assert.equal(run.stdout, '{}\n', `${event} ${JSON.stringify(extra)}`);
    }
  }
  assert.deepEqual(listTree(runtime.data), []);
});

test('the Stop entry exits at once without reading stdin while no workspace holds gate.json', async (t) => {
  const runtime = makeRuntime(t);
  const child = startNode(STOP_HOOK, ['Stop'], { env: hookEnv(runtime), cwd: runtime.repo });
  let stdout = '';
  child.stdout.on('data', (chunk) => {
    stdout += chunk;
  });
  // WHY: stdin stays open, so an entry that read it would never exit on its own.
  const code = await Promise.race([
    new Promise((resolve) => child.once('exit', resolve)),
    new Promise((resolve) => setTimeout(() => resolve('timeout'), 5000)),
  ]);
  if (code === 'timeout') child.kill('SIGKILL');
  assert.equal(code, 0);
  assert.equal(stdout, '');
  assert.deepEqual(listTree(runtime.data), []);
});

test('the Stop entry never blocks the stop while a workspace holds gate.json', (t) => {
  const runtime = makeRuntime(t);
  mkdirSync(join(runtime.stateRoot, 'workspaces', 'other-0000000000000000'), { recursive: true });
  writeFileSync(join(runtime.stateRoot, 'workspaces', 'other-0000000000000000', 'gate.json'), '{}');
  const run = runNode(STOP_HOOK, ['Stop'], { env: hookEnv(runtime), input: '{}', cwd: runtime.repo });
  assert.equal(run.status, 0);
  assert.equal(run.stdout, '');
});

test('SessionStart writes a numbered start record', (t) => {
  const runtime = makeRuntime(t);
  const first = runNode(SESSION_HOOK, ['SessionStart'], { env: hookEnv(runtime), input: sessionInput(runtime), cwd: runtime.repo });
  assert.equal(first.status, 0, first.stderr);
  assert.equal(first.stdout, '');
  assert.equal(existsSync(join(runtime.data, 'launcher')), false);
  runNode(SESSION_HOOK, ['SessionStart'], { env: hookEnv(runtime), input: sessionInput(runtime, { source: 'clear' }), cwd: runtime.repo });
  const session = join(runtime.stateRoot, 'sessions', '11111111-1111-4111-8111-111111111111');
  assert.deepEqual(readdirSync(session).sort(), ['start-1.json', 'start-2.json']);
  assert.equal(readJson(join(session, 'start-1.json')).transcriptPath, join(runtime.base, 'transcript.jsonl'));
  assert.equal(readJson(join(session, 'start-2.json')).source, 'clear');
});

test('SessionEnd writes a numbered end record and ends no job', (t) => {
  const runtime = makeRuntime(t);
  const started = performance.now();
  const run = runNode(SESSION_HOOK, ['SessionEnd'], {
    env: hookEnv(runtime),
    input: JSON.stringify({ session_id: '11111111-1111-4111-8111-111111111111', reason: 'logout' }),
    cwd: runtime.repo,
  });
  assert.equal(run.status, 0, run.stderr);
  // WHY: an entry that a loaded machine starts late passes its 800 ms deadline and rightly writes no record.
  const record = readJson(join(runtime.stateRoot, 'sessions', '11111111-1111-4111-8111-111111111111', 'end-1.json'));
  checkEndRecord({ durationMs: performance.now() - started }, record, 'end record', (written) => assert.equal(written.reason, 'logout'));
});

test('SessionStart names a plugin path that breaks the command quoting', { skip: !POSIX }, (t) => {
  const runtime = makeRuntime(t);
  for (const character of ["'", '"', '$', '`']) {
    const data = join(runtime.base, 'data', `agy-in${character}line`);
    mkdirSync(data, { recursive: true });
    const run = runNode(SESSION_HOOK, ['SessionStart'], {
      env: hookEnv(runtime, { CLAUDE_PLUGIN_DATA: data }),
      input: sessionInput(runtime),
      cwd: runtime.repo,
    });
    assert.equal(run.status, 0, run.stderr);
    const message = JSON.parse(run.stdout).systemMessage;
    assert.ok(message.includes('CLAUDE_PLUGIN_DATA') && message.includes(data), character);
  }
});
