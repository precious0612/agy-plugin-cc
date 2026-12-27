// SPDX-License-Identifier: Apache-2.0
/** @file Checks that the environment of a test holds only the neutral variables of the shell and the variables that the test names. */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isNeutral, neutralEnv } from './env.mjs';
import { forAll, randomString } from './generators.mjs';

const NEUTRAL = ['PATH', 'TMPDIR', 'LANG', 'CI', 'ComSpec', 'PATHEXT', 'SystemDrive', 'SystemRoot', 'TEMP', 'TMP', 'windir', 'NODE_TEST_CONTEXT', 'NODE_TEST_WORKER_ID', 'NODE_V8_COVERAGE', 'WATCH_REPORT_DEPENDENCIES'];
const FOREIGN = ['HOME', 'USERPROFILE', 'CLAUDE_PLUGIN_ROOT', 'CLAUDE_PLUGIN_DATA', 'CLAUDE_CODE_SESSION_ID', 'CLAUDE_CONFIG_DIR', 'AGYCC_DELEGATED', 'AGY_ADC_AUTH', 'BASH_DEFAULT_TIMEOUT_MS', 'SANDBOX_RUNTIME', 'SRT_SSH_PROXY_COMMAND', 'HTTPS_PROXY', 'all_proxy', 'GEMINI_API_KEY', 'GITHUB_TOKEN', 'GIT_DIR', 'NODE_OPTIONS', 'NODE_TEST', 'PATHS', 'XPATH'];
const PINS = Object.freeze({ HOME: '/test/home' });

const pick = (random, items) => items[Math.floor(random() * items.length)];

test('neutralEnv: for any shell the result holds exactly the neutral variables of the shell and the named ones, which win', () => {
  forAll(500, 1101, (random) => {
    // WHY: the prefix keeps a random name from being a neutral one.
    const names = Array.from({ length: Math.floor(random() * 20) }, () => pick(random, [...NEUTRAL, ...FOREIGN, `X_${randomString(random, 'ABC_xyz019', 12)}`]));
    const source = Object.freeze(Object.fromEntries(names.map((name) => [name, randomString(random, 'ab /:=é\n', 8)])));
    const extra = Object.freeze({ ...PINS, ...Object.fromEntries(Array.from({ length: Math.floor(random() * 4) }, () => [pick(random, [...NEUTRAL, ...FOREIGN]), `own-${randomString(random, 'abc', 4)}`])) });
    const expected = { ...Object.fromEntries(Object.entries(source).filter(([name]) => NEUTRAL.includes(name))), ...extra };
    assert.deepEqual(neutralEnv(extra, source), expected);
  });
});

test('neutralEnv: a test that names no HOME gets an error instead of the real one of the shell', () => {
  const shell = { HOME: '/real/home', PATH: '/bin' };
  for (const extra of [{}, { HOME: undefined }]) assert.throws(() => neutralEnv(extra, shell), { name: 'TypeError', message: /HOME/ });
  assert.deepEqual(neutralEnv({ HOME: '' }, shell), { PATH: '/bin', HOME: '' }, 'a test may empty a variable on purpose');
});

test('isNeutral: the spelling of a Windows variable does not matter, a longer or shorter name does', () => {
  for (const name of ['Path', 'path', 'SYSTEMROOT', 'systemroot', 'TmpDir']) assert.ok(isNeutral(name), name);
  for (const name of ['PATH_', '_PATH', 'PAT', '', 'CI_TOKEN', 'constructor', '__proto__']) assert.ok(!isNeutral(name), name);
});
