// SPDX-License-Identifier: Apache-2.0
/** @file Checks that a settings path with a glob before its end counts as covering the folder before that glob. */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { writablePluginFolder } from '../plugins/agy/scripts/lib/readiness.mjs';
import { contains } from '../plugins/agy/scripts/lib/readiness-gate.mjs';

const ROOT = '/Users/dev-user/dev/agy-plugin/plugins/agy';

const factsWith = (editAllowPaths) => ({
  settings: { editAllowPaths: editAllowPaths.map((value) => ({ value, scope: 'user' })) },
  folders: { workingFolder: { path: '/Users/dev-user/work', realPath: '/Users/dev-user/work' }, tmpdir: null, realPaths: {} },
  pluginFolder: { path: ROOT, realPath: ROOT },
});

test('a glob in the middle of a path covers every path under the folder before that glob', () => {
  assert.equal(contains('/Users/dev-user/dev/*/plugins/**', ROOT), true);
  assert.equal(contains('/Users/dev-user/dev/**/*.mjs', ROOT), true);
  assert.equal(contains('/Users/dev-user/dev/agy-?lugin/**', ROOT), true);
  assert.equal(contains('/Users/dev-user/dev/[ab]*/plugins', ROOT), true);
});

test('a glob path still covers nothing outside the folder before its first glob', () => {
  assert.equal(contains('/Users/dev-user/other/*/plugins/**', ROOT), false);
  assert.equal(contains('/Users/dev-user/devtools/**/*.mjs', ROOT), false);
});

test('a root under a mid-path glob Edit rule is risky, so the sandbox exclusion entry is withheld', () => {
  assert.deepEqual(writablePluginFolder(factsWith(['/Users/dev-user/dev/*/plugins/**'])), ROOT);
  assert.deepEqual(writablePluginFolder(factsWith(['/Users/dev-user/dev/**/*.mjs'])), ROOT);
  assert.deepEqual(writablePluginFolder(factsWith(['/Users/dev-user/other/*/plugins/**'])), null);
});
