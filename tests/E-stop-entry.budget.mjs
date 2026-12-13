// SPDX-License-Identifier: Apache-2.0
/** @file Measures the real Stop entry against its p95 bound, apart from the parallel suite: the disabled path and the gate in another workspace. */

import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { STOP_HOOK, enableGate, hookEnv, runWithOpenStdin } from './fixtures/state/E-stop-entry-runs.mjs';
import { runNode } from './helpers.mjs';
import { jobDirs, makeRuntime } from './runtime-fixture.mjs';

const POSIX = process.platform !== 'win32';
const SESSION = '11111111-1111-4111-8111-111111111111';
// WHY: the design bound is 100 ms p95 in CI; a shared test host runs other test files beside this one, so the suite allows a margin and reports the measure.
const P95_BOUND_MS = 400;

/**
 * Puts a recording `git` first on PATH, so a test can tell whether the entry started a git process.
 */
const recordingGit = (runtime) => {
  const bin = join(runtime.base, 'bin');
  const log = join(runtime.base, 'git-calls.txt');
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, 'git'), `#!/bin/sh\necho "$@" >> '${log}'\nexit 1\n`);
  chmodSync(join(bin, 'git'), 0o755);
  return { path: `${bin}:${runtime.env.PATH}`, log };
};

const timedRun = (options, input) => {
  const started = process.hrtime.bigint();
  const run = runNode(STOP_HOOK, ['Stop'], { ...options, input });
  return { ...run, ms: Number(process.hrtime.bigint() - started) / 1e6 };
};

const p95 = (values) => [...values].sort((a, b) => a - b)[Math.ceil(values.length * 0.95) - 1];

test('IT6 Disabled path: real Stop entry, no gate.json, no stdin read, no process, p95 within the bound', { skip: !POSIX }, async (t) => {
  const runtime = makeRuntime(t);
  const git = recordingGit(runtime);
  const options = { env: hookEnv(runtime, { PATH: git.path }), cwd: runtime.repo };
  const open = await runWithOpenStdin(options, 5000);
  assert.equal(open.code, 0);
  assert.equal(open.stdout, '');
  const times = Array.from({ length: 30 }, () => timedRun(options, '{}')).map((run) => {
    assert.equal(run.status, 0);
    assert.equal(run.stdout, '');
    return run.ms;
  });
  t.diagnostic(`disabled path p95 ${p95(times).toFixed(1)} ms`);
  assert.ok(p95(times) <= P95_BOUND_MS, `p95 ${p95(times)} ms`);
  assert.equal(existsSync(git.log), false);
  assert.equal(existsSync(runtime.stateRoot), false);
});

test('IT6 Gate in another workspace: 1,000 workspace folders, no git process, p95 within the bound', { skip: !POSIX }, async (t) => {
  const runtime = makeRuntime(t);
  const git = recordingGit(runtime);
  for (let index = 0; index < 1000; index += 1) mkdirSync(join(runtime.stateRoot, 'workspaces', `ws${index}-0000000000000000`), { recursive: true });
  enableGate(runtime, 'ws999-0000000000000000');
  const options = { env: hookEnv(runtime, { PATH: git.path }), cwd: runtime.repo };
  const input = JSON.stringify({ session_id: SESSION, cwd: runtime.repo, stop_hook_active: false });
  const times = Array.from({ length: 30 }, () => timedRun(options, input)).map((run) => {
    assert.equal(run.status, 0);
    assert.equal(run.stdout, '');
    return run.ms;
  });
  t.diagnostic(`gate in another workspace p95 ${p95(times).toFixed(1)} ms`);
  assert.ok(p95(times) <= P95_BOUND_MS, `p95 ${p95(times)} ms`);
  assert.equal(existsSync(git.log), false);
  assert.deepEqual(jobDirs(runtime.stateRoot), []);
});
