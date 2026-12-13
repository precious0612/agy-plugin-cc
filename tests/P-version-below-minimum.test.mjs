// SPDX-License-Identifier: Apache-2.0
/** @file Checks that an agy below the supported minimum still launches, also without a setup cache of the binary. */

import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { pickInstallation } from '../plugins/agy/scripts/lib/backend-print.mjs';
import { settleLeaks } from './B-hermetic.test.mjs';
import { FAKE_AGY, parseNdjson } from './helpers.mjs';
import { jobDirs, makeRuntime, readJson, runCompanion } from './runtime-fixture.mjs';

const SESSION = '11111111-1111-4111-8111-111111111111';

const envWith = (version) => ({ ...process.env, AGYCC_AGY_PATH: FAKE_AGY, FAKE_AGY_VERSION: version });

test('pickInstallation takes the first answering agy at every version, below the minimum included', () => {
  for (const version of ['0.9.99', '1.5.20', '1.5.24', '1.5.25', '1.5.26', '1.6.0', '2.0.0']) assert.equal(pickInstallation(envWith(version)).version, version);
});

test('a review on agy 1.5.20 without a setup cache is not refused for its version and reaches agy beyond the version probe', { skip: process.platform === 'win32' }, async (t) => {
  const runtime = makeRuntime(t, { fixture: '1.5.20/review-schema-sp07', extra: { FAKE_AGY_VERSION: '1.5.20' } });
  const run = runCompanion(runtime, ['review', '--state-root', runtime.stateRoot, '--session', SESSION, '--args', '--wait']);
  assert.equal(existsSync(join(runtime.stateRoot, 'installations')), false, 'no setup cache covers the binary');
  const [dir] = jobDirs(runtime.stateRoot);
  const result = readJson(join(dir, 'result.json'));
  assert.notEqual(result.slot, '1:agy_unavailable', run.stdout);
  assert.doesNotMatch(result.outcome.message ?? '', /older than the minimum/);
  const calls = parseNdjson(readFileSync(join(runtime.record, 'calls.ndjson'), 'utf8')).map((call) => call.kind);
  assert.ok(calls.some((kind) => kind !== 'version'), `the fake agy saw more than version probes: ${calls}`);
  assert.deepEqual(await settleLeaks(runtime), []);
});
