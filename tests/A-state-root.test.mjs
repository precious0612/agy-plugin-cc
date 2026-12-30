// SPDX-License-Identifier: Apache-2.0
/** @file Checks the state-root rules: the argument form, the data-folder name, the marker, mode 0700 and the write probe. */

import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { checkStateRootArgument } from '../plugins/agy/scripts/lib/state.mjs';
import { makeTempDir } from './helpers.mjs';
import { jobDirs, makeRuntime, runCompanion, settleJobs } from './runtime-fixture.mjs';

const POSIX = process.platform !== 'win32';
const RUNS_AS_ROOT = POSIX && process.getuid() === 0;

const review = (runtime, stateRoot, extra = []) =>
  runCompanion(runtime, ['review', ...(stateRoot === undefined ? [] : ['--state-root', stateRoot]), '--args', '--background', ...extra]);

test('the companion refuses a missing, relative or unsubstituted state root', (t) => {
  const runtime = makeRuntime(t, { fixture: '1.5.20/review-schema-sp07' });
  for (const stateRoot of [undefined, 'data/agy-inline/state', '${CLAUDE_PLUGIN_DATA}/state', '/state']) {
    const run = review(runtime, stateRoot);
    assert.equal(run.status, 1, String(stateRoot));
    assert.match(run.stderr, /^invalid_state_root: /, String(stateRoot));
  }
  assert.equal(existsSync(runtime.stateRoot), false);
});

test('the companion refuses the data folder of another plugin and leaves it untouched', (t) => {
  const runtime = makeRuntime(t, { fixture: '1.5.20/review-schema-sp07' });
  const foreign = join(runtime.base, 'data', 'other-plugin');
  mkdirSync(foreign);
  const run = review(runtime, join(foreign, 'state'), ['--json']);
  assert.equal(run.status, 1);
  assert.equal(JSON.parse(run.stdout).error.type, 'invalid_state_root');
  assert.equal(existsSync(join(foreign, 'state')), false);
});

test('the state-root argument requires the exact marketplace data-folder name for cached plugins and the agy- prefix otherwise', () => {
  const cached = '/u/.claude/plugins/cache/agy-plugins/agy/0.1.0';
  const local = '/work/agy-plugin-cc/plugins/agy';
  assert.equal(checkStateRootArgument('/u/.claude/plugins/data/agy-agy-plugins/state', cached).ok, true);
  assert.equal(checkStateRootArgument('/u/.claude/plugins/data/agy-other/state', cached).ok, false);
  assert.equal(checkStateRootArgument('/u/.claude/plugins/data/agy-agy-plugins-extra/state', cached).ok, false);
  assert.equal(checkStateRootArgument('/u/elsewhere/agy-agy-plugins/state', cached).ok, false);
  assert.equal(checkStateRootArgument('/u/.claude/plugins/data/agy-other/state', local).ok, true);
  assert.equal(checkStateRootArgument('/u/.claude/plugins/data/other-agy/state', local).ok, false);
});

test('the cached marketplace data-folder name replaces each punctuation character with a hyphen', () => {
  const cached = '/u/.claude/plugins/cache/Market_12.test+lab/agy/0.1.0';
  assert.equal(checkStateRootArgument('/u/.claude/plugins/data/agy-Market_12-test-lab/state', cached).ok, true);
  assert.equal(checkStateRootArgument('/u/.claude/plugins/data/agy-Market_12.test+lab/state', cached).ok, false);
});

test('roots below plugins/cache require the marketplace name and data parent at any plugin depth', () => {
  for (const root of [
    '/u/.claude/plugins/cache/market/other/0.1.0',
    '/u/.claude/plugins/cache/market/agy/0.1.0/nested',
  ]) {
    assert.equal(checkStateRootArgument('/u/.claude/plugins/data/agy-market/state', root).ok, true, root);
    assert.equal(checkStateRootArgument('/u/.claude/plugins/data/agy-other/state', root).ok, false, root);
    assert.equal(checkStateRootArgument('/u/elsewhere/agy-market/state', root).ok, false, root);
  }
});

test('a cache outside plugins still requires the exact marketplace data-folder name', () => {
  const cached = '/u/seed/cache/market/agy/0.1.0';
  assert.equal(checkStateRootArgument('/u/shared/agy-market/state', cached).ok, true);
  assert.equal(checkStateRootArgument('/u/shared/agy-other/state', cached).ok, false);
});

test('nested plugin caches use the last complete plugins/cache pair', () => {
  const outer = '/u/.claude/plugins/cache/outer/agy/1';
  const inner = `${outer}/plugins/cache/inner/agy`;
  for (const root of [inner, `${inner}/plugins/cache/incomplete`]) {
    assert.equal(checkStateRootArgument(`${outer}/plugins/data/agy-inner/state`, root).ok, true, root);
    assert.equal(checkStateRootArgument('/u/.claude/plugins/data/agy-outer/state', root).ok, false, root);
  }
});

test('a root ending in an agy cache uses that marketplace and its own data-parent rule', (t) => {
  const base = makeTempDir(t);
  const plugins = join(base, 'plugins');
  const outer = join(plugins, 'cache', 'outer.market', 'tool', '1');
  const seedCache = join(outer, 'seed', 'cache', 'inner', 'agy', '0.1.7');
  const pluginCache = join(outer, 'plugins', 'cache', 'inner', 'agy', '0.1.7');
  const outerData = join(plugins, 'data');
  assert.deepEqual([
    checkStateRootArgument(join(outerData, 'agy-inner', 'state'), seedCache).ok,
    checkStateRootArgument(join(outerData, 'agy-outer-market', 'state'), seedCache).ok,
    checkStateRootArgument(join(outer, 'plugins', 'data', 'agy-inner', 'state'), pluginCache).ok,
    checkStateRootArgument(join(outerData, 'agy-inner', 'state'), pluginCache).ok,
  ], [true, false, true, false]);
});

test('the companion creates the state root with mode 0700 and its marker', { skip: !POSIX }, async (t) => {
  const runtime = makeRuntime(t, { fixture: '1.5.20/review-schema-sp07' });
  assert.equal(review(runtime, runtime.stateRoot).status, 0);
  assert.equal(statSync(runtime.stateRoot).mode & 0o777, 0o700);
  assert.equal(statSync(runtime.stateRoot).uid, process.getuid());
  assert.ok(existsSync(join(runtime.stateRoot, 'root.json')));
  assert.ok(await settleJobs(runtime.stateRoot));
});

test('the companion refuses a state root with a wider mode or a foreign marker', { skip: !POSIX }, (t) => {
  const runtime = makeRuntime(t, { fixture: '1.5.20/review-schema-sp07' });
  mkdirSync(runtime.stateRoot, { mode: 0o755 });
  chmodSync(runtime.stateRoot, 0o755);
  const wide = review(runtime, runtime.stateRoot);
  assert.equal(wide.status, 1);
  assert.match(wide.stderr, /mode 0700/);
  chmodSync(runtime.stateRoot, 0o700);
  writeFileSync(join(runtime.stateRoot, 'root.json'), JSON.stringify({ id: 'another-plugin' }));
  const foreign = review(runtime, runtime.stateRoot);
  assert.equal(foreign.status, 1);
  assert.match(foreign.stderr, /marker/);
  assert.deepEqual(jobDirs(runtime.stateRoot), []);
});

test('an unwritable state root stops the launch with sandbox_retry on stdout and creates no job folder', { skip: !POSIX || RUNS_AS_ROOT }, async (t) => {
  const runtime = makeRuntime(t, { fixture: '1.5.20/review-schema-sp07' });
  assert.equal(review(runtime, runtime.stateRoot).status, 0);
  assert.ok(await settleJobs(runtime.stateRoot));
  const before = jobDirs(runtime.stateRoot).length;
  chmodSync(runtime.stateRoot, 0o500);
  const run = (() => {
    try {
      return review(runtime, runtime.stateRoot);
    } finally {
      chmodSync(runtime.stateRoot, 0o700);
    }
  })();
  assert.equal(run.status, 1);
  assert.match(run.stdout, /^sandbox_retry: /);
  assert.match(run.stdout, /folder permissions/);
  assert.equal(jobDirs(runtime.stateRoot).length, before);
});
