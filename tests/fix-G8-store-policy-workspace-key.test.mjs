// SPDX-License-Identifier: Apache-2.0
/** @file Checks that every workspace key names a folder that the state-root readers list: dot-named and long repository roots included. */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { test } from 'node:test';
import { prune } from '../plugins/agy/scripts/lib/state-prune.mjs';
import { isWorkspaceKey, listLive } from '../plugins/agy/scripts/lib/state-live.mjs';
import { findJobDir, listJobs } from '../plugins/agy/scripts/lib/state.mjs';
import { keyOf, workspaceKey } from '../plugins/agy/scripts/lib/workspace.mjs';
import { forAll, randomString } from './generators.mjs';
import { CALC_SOURCE, makeRuntime, runCompanion } from './runtime-fixture.mjs';

const POSIX = process.platform !== 'win32';
const SESSION = '11111111-1111-4111-8111-111111111111';
const DAY_MS = 24 * 60 * 60 * 1000;
const hashOf = (root) => createHash('sha256').update(root).digest('hex').slice(0, 16);

test('L2#1: a root folder name that starts with dots or dashes yields a key without them', () => {
  assert.equal(keyOf('/home/u/.dotrepo'), `dotrepo-${hashOf('/home/u/.dotrepo')}`);
  assert.equal(keyOf('/home/u/..-.x'), `x-${hashOf('/home/u/..-.x')}`);
  assert.equal(keyOf('/home/u/...'), `workspace-${hashOf('/home/u/...')}`, 'a name of dots only falls back to workspace');
  assert.equal(keyOf('/home/u/.emacs.d'), `emacs.d-${hashOf('/home/u/.emacs.d')}`, 'dots inside the name stay');
});

test('L2#1: a root folder name of 200 characters yields a key that the state root accepts', () => {
  const root = `/work/${'a'.repeat(200)}`;
  const key = keyOf(root);
  assert.ok(isWorkspaceKey(key), key);
  assert.ok(key.endsWith(`-${hashOf(root)}`), 'the hash of the canonical root stays whole');
  assert.ok(key.length <= 160, String(key.length));
});

test('L2#1: every generated root yields a key that the state root accepts, ends with the root hash and starts with no dot', () => {
  const alphabet = 'aZ09._- !~é漢\u0000';
  forAll(500, 67, (random) => {
    const name = randomString(random, alphabet, 260);
    const root = `/base/${name}`;
    const key = keyOf(root);
    assert.ok(isWorkspaceKey(key), JSON.stringify([name, key]));
    assert.ok(!key.startsWith('.'), key);
    assert.match(key, new RegExp(`-${hashOf(root)}$`));
  });
});

test('L2#1: a review in a dot-named repository root runs, its live entry stays valid and the prune reaches its folder', { skip: !POSIX }, async (t) => {
  const runtime = makeRuntime(t, { fixture: '1.5.20/review-schema-sp07' });
  const repo = join(runtime.base, '.dotrepo');
  mkdirSync(join(repo, 'src'), { recursive: true });
  spawnSync('git', ['init', '-q', repo], { env: { ...process.env, HOME: runtime.home } });
  writeFileSync(join(repo, 'src', 'calc.js'), CALC_SOURCE);
  const { key } = workspaceKey(repo);
  assert.ok(isWorkspaceKey(key), key);
  assert.equal(basename(realpathSync(repo)), '.dotrepo');
  const run = runCompanion(runtime, ['review', '--state-root', runtime.stateRoot, '--session', SESSION, '--args', '--wait'], { cwd: repo });
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.doesNotMatch(run.stdout, /worker_lost/);
  assert.match(run.stdout, /Outcome: completed/);
  const jobs = listJobs(runtime.stateRoot, { workspaceKey: key });
  assert.equal(jobs.length, 1, 'the readers list the job of the dot-named workspace');
  assert.equal(findJobDir(runtime.stateRoot, jobs[0].id), jobs[0].dir);
  assert.deepEqual(listLive(runtime.stateRoot).invalid, [], 'no live entry of the workspace reads as invalid');
  const report = prune(runtime.stateRoot, null, Date.now() + 40 * DAY_MS);
  assert.ok(
    report.removed.some((removal) => removal.path === jobs[0].dir && removal.reason === 'age'),
    `the prune expires the aged job folder: ${JSON.stringify(report)}`,
  );
});
