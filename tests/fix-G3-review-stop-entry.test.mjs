// SPDX-License-Identifier: Apache-2.0
/** @file Checks that the real Stop entry prints one systemMessage and exits 0 when an error reaches its top level. */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { test } from 'node:test';
import { PLUGIN_ROOT, makeTempDir } from './helpers.mjs';
import { jobDirs, makeRuntime } from './runtime-fixture.mjs';

const STOP_HOOK = join(PLUGIN_ROOT, 'scripts', 'stop-review-gate-hook.mjs');
const POSIX = process.platform !== 'win32';
const SESSION = '11111111-1111-4111-8111-111111111111';
const INTERNAL_ERROR = { systemMessage: 'agy review gate: internal error (stop_hook). Claude stops without a review.' };

const hookEnv = (runtime, root = PLUGIN_ROOT) => ({ ...runtime.env, CLAUDE_PLUGIN_ROOT: root, CLAUDE_PLUGIN_DATA: runtime.data });

const enableGate = (runtime, key) => {
  mkdirSync(join(runtime.stateRoot, 'workspaces', key), { recursive: true, mode: 0o700 });
  writeFileSync(join(runtime.stateRoot, 'workspaces', key, 'gate.json'), JSON.stringify({ schemaVersion: 1, enabledAt: '2026-12-01T00:00:00.000Z', disclosureVersion: 'v1' }));
};

test('a Stop entry whose hook module cannot load prints one systemMessage and exits 0', (t) => {
  const runtime = makeRuntime(t);
  const copy = join(makeTempDir(t), 'plugin');
  mkdirSync(join(copy, 'scripts', 'lib'), { recursive: true });
  copyFileSync(STOP_HOOK, join(copy, 'scripts', 'stop-review-gate-hook.mjs'));
  const input = JSON.stringify({ session_id: SESSION, cwd: runtime.repo, stop_hook_active: false });
  const run = spawnSync(process.execPath, [join(copy, 'scripts', 'stop-review-gate-hook.mjs'), 'Stop'], { cwd: runtime.repo, env: hookEnv(runtime, copy), input, encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout.trimEnd().includes('\n'), false, 'one line');
  assert.deepEqual(JSON.parse(run.stdout), INTERNAL_ERROR);
  assert.match(run.stderr, /^agy stop hook: /);
});

test('a Stop entry that runs in a deleted working folder prints one systemMessage and exits 0', { skip: !POSIX }, (t) => {
  const runtime = makeRuntime(t);
  enableGate(runtime, 'other-0000000000000000');
  const gone = join(makeTempDir(t), 'gone');
  mkdirSync(gone);
  const input = JSON.stringify({ session_id: SESSION, cwd: runtime.repo, stop_hook_active: false });
  // WHY: a process cannot start in a missing folder, so a shell enters the folder, removes it and then becomes the entry.
  const run = spawnSync('/bin/sh', ['-c', 'cd "$1" && rmdir "$1" && exec "$2" "$3" Stop', 'sh', gone, process.execPath, STOP_HOOK], { env: hookEnv(runtime), input, encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(JSON.parse(run.stdout), INTERNAL_ERROR);
  assert.deepEqual(jobDirs(runtime.stateRoot), [], 'no gate job starts');
});
