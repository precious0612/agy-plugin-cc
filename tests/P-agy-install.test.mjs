// SPDX-License-Identifier: Apache-2.0
/** @file Checks which installed agy is found, and the environment that every agy process gets. */

import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { test } from 'node:test';
import { agyEnv, agyProbeEnv } from '../plugins/agy/scripts/lib/agy-env.mjs';
import { candidates, resolve } from '../plugins/agy/scripts/lib/agy-install.mjs';
import { FAKE_AGY, installFakeAgyOnPath, makeTempDir } from './helpers.mjs';

const POSIX = process.platform !== 'win32';

test('an override that names a .mjs script starts with the running Node.js binary', () => {
  assert.deepEqual(candidates({ AGYCC_AGY_PATH: FAKE_AGY, PATH: '' }), [{ path: FAKE_AGY, command: process.execPath, prefix: [FAKE_AGY], source: 'override' }]);
});

test('PATH gives the programs with the exact name in absolute folders, then the default folder; the others are skipped with a reason', { skip: !POSIX }, (t) => {
  const base = makeTempDir(t);
  const [bin, bundle, gemini, local] = ['bin', 'Antigravity.app/bin', '.gemini/bin', '.local/bin'].map((name) => join(base, name));
  for (const folder of [bin, bundle, gemini, local]) mkdirSync(folder, { recursive: true });
  const [onPath, inBundle, , byDefault] = [bin, bundle, gemini, local].map(installFakeAgyOnPath);
  const env = { PATH: ['relative/bin', bundle, gemini, bin, bin, join(base, 'missing')].join(':'), HOME: base };
  assert.deepEqual(resolve(env, process.platform).map(({ path, reason }) => [path, reason]), [[inBundle, 'ide_folder'], [onPath, null], [byDefault, null]]);
  assert.deepEqual(candidates(env).map(({ path, source }) => [path, source]), [[onPath, 'path'], [byDefault, 'default']]);
});

test('every agy process carries the marker of this plugin, a probe also holds updates, and only a run in the sandbox of agy gets another PATH', () => {
  const parent = Object.freeze({ PATH: '/tools/bin', KEEP: 'yes' });
  assert.deepEqual(agyEnv(parent), { ...parent, AGYCC_DELEGATED: '1' });
  assert.deepEqual(agyProbeEnv(parent), { ...parent, AGYCC_DELEGATED: '1', AGY_CLI_DISABLE_AUTO_UPDATE: 'true' });
  assert.equal(agyEnv(parent, { platform: 'darwin', sandbox: true }).PATH, '/usr/bin:/bin:/usr/sbin:/sbin:/tools/bin');
  assert.equal(agyEnv(parent, { platform: 'win32', sandbox: true }).PATH, '/tools/bin');
});
