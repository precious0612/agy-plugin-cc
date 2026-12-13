// SPDX-License-Identifier: Apache-2.0
/** @file Checks that the census at the end of every fixture-runtime test fails a test that leaks a process, kills the process, and spares the processes that the test registered. */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { REPO_ROOT, makeTempDir } from './helpers.mjs';
import { alive, waitFor } from './runtime-fixture.mjs';

const FIXTURE_URL = pathToFileURL(join(REPO_ROOT, 'tests', 'runtime-fixture.mjs')).href;

// WHY: each probe test starts a sleeper whose command line names the runtime folder, as a leaked worker or agy process does.
const PROBE = `
import { spawn } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { makeRuntime } from ${JSON.stringify(FIXTURE_URL)};

const sleeper = (runtime) => {
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)', runtime.base], { stdio: 'ignore', detached: true });
  child.unref();
  appendFileSync(join(process.env.CENSUS_PROBE_DIR, 'pids'), child.pid + '\\n');
  return child.pid;
};

test('leaks', (t) => {
  sleeper(makeRuntime(t));
});

test('registers', (t) => {
  const runtime = makeRuntime(t);
  runtime.extraPids.push(sleeper(runtime));
});

test('clean', (t) => {
  makeRuntime(t);
});
`;

test('Hermetic run: the census at the end of a runtime test fails a test that leaks a process and kills every leftover process', async (t) => {
  const dir = makeTempDir(t);
  const probe = join(dir, 'census-probe.test.mjs');
  writeFileSync(probe, PROBE);
  // WHY: the runner marks its test processes with NODE_TEST_CONTEXT, which turns a nested runner into a reporter of its parent, so the probe run drops the mark.
  const env = Object.fromEntries(Object.entries({ ...process.env, CENSUS_PROBE_DIR: dir }).filter(([name]) => !name.startsWith('NODE_TEST_')));
  const run = (name) => spawnSync(process.execPath, ['--test', `--test-name-pattern=^${name}$`, probe], { cwd: dir, env, encoding: 'utf8', timeout: 60_000 });
  const leaked = run('leaks');
  assert.equal(leaked.status, 1, 'a test that leaks a process fails');
  assert.ok(leaked.stdout.includes('the census at the end of the test found leaked processes'), 'the census names the failure');
  const registered = run('registers');
  assert.equal(registered.status, 0, `a process that the test registered is no leak: ${registered.stdout}`);
  const clean = run('clean');
  assert.equal(clean.status, 0, `a test without processes passes: ${clean.stdout}`);
  const pids = readFileSync(join(dir, 'pids'), 'utf8').split('\n').filter(Boolean).map(Number);
  assert.equal(pids.length, 2);
  for (const pid of pids) assert.ok(await waitFor(() => !alive(pid), 5000), `the census killed process ${pid}`);
});
