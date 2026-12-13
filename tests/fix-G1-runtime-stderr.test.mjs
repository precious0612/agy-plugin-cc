// SPDX-License-Identifier: Apache-2.0
/** @file Checks that agy stderr reaches no record and no rendering unmasked: stderr.log, events.ndjson, result.json, probe.json and the review output. */

import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { stderrMasker } from '../plugins/agy/scripts/lib/backend-print.mjs';
import { confirmProfile } from '../plugins/agy/scripts/lib/backend-print-probe.mjs';
import { redact } from '../plugins/agy/scripts/lib/redact.mjs';
import { settleLeaks } from './B-hermetic.test.mjs';
import { FIXTURES, makeTempDir } from './helpers.mjs';
import { jobDirs, makeRuntime, runCompanion } from './runtime-fixture.mjs';

const SESSION = '11111111-1111-4111-8111-111111111111';

// WHY: each secret is synthetic and has the documented shape of its kind; none is a live credential.
const TOKEN = `ghp_${'F'.repeat(36)}`;
const MAIL = 'fixture.person@example.invalid';
const BEARER = 'fixtureBearer.Token-9876';
const KEY_BODY = 'MIIBOgIBAAJBAKfixtureKeyBodyLine0123456789abcdef';
const SECRETS = [TOKEN, MAIL, BEARER, KEY_BODY];

const STDERR_LINES = [
  `hook Stop: the hook failed with ${TOKEN}`,
  `AGY_ERROR {"status":"INTERNAL","code":500,"retryable":false,"message":"account ${MAIL}"}`,
  `jetski: request Authorization: Bearer ${BEARER}`,
  '-----BEGIN RSA PRIVATE KEY-----',
  KEY_BODY,
  '-----END RSA PRIVATE KEY-----',
  'jetski: no output produced, a tool required the write_file permission that headless mode cannot prompt for, so it was auto-denied',
];

const leaks = (text) => SECRETS.filter((secret) => text.includes(secret));

test('the stderr masker masks each line with the table and keeps a private key block masked across lines', () => {
  const mask = stderrMasker('/Users/fixture-user');
  const masked = STDERR_LINES.map(mask);
  assert.deepEqual(leaks(masked.join('\n')), []);
  assert.equal(masked[4], '[REDACTED:private_key]', 'a body line of an open key block is masked whole');
  assert.equal(masked[6], STDERR_LINES[6], 'a line without a secret stays');
  assert.equal(mask('logs in /Users/fixture-user/project'), 'logs in ~/project');
  assert.deepEqual(masked.map((line) => redact(line, '/Users/fixture-user').text), masked, 'a masked line masks to itself');
});

test('a review whose agy writes secrets on stderr keeps them out of every record and every output', { skip: process.platform === 'win32' }, async (t) => {
  const runtime = makeRuntime(t, { fixture: '1.5.20/R-agy-error' });
  const scenario = JSON.parse(readFileSync(join(FIXTURES, '1.5.20', 'R-agy-error.json'), 'utf8'));
  const scenarioPath = join(runtime.base, 'stderr-secrets.json');
  writeFileSync(scenarioPath, JSON.stringify({ ...scenario, stderr: `${STDERR_LINES.join('\n')}\n` }));
  runtime.env.FAKE_AGY_SCENARIO = scenarioPath;
  const waited = runCompanion(runtime, ['review', '--state-root', runtime.stateRoot, '--session', SESSION, '--args', '--wait']);
  assert.equal(waited.status, 0, waited.stderr);
  const [dir] = jobDirs(runtime.stateRoot);
  const result = JSON.parse(readFileSync(join(dir, 'result.json'), 'utf8'));
  assert.deepEqual([result.outcome.state, result.outcome.failureClass], ['partial', 'agent_error'], 'the AGY_ERROR line still decides the class');
  assert.match(result.facts.agyError, /^AGY_ERROR/);
  assert.deepEqual(result.facts.agyErrorPayload, { status: 'INTERNAL', code: '500', retryable: false }, 'the masked AGY_ERROR line still parses');
  assert.equal(result.facts.softDenyNotices.length, 1);
  const shown = runCompanion(runtime, ['result', '--state-root', runtime.stateRoot, '--session', SESSION, '--args', result.jobId]);
  const stderrLog = readFileSync(join(dir, 'stderr.log'), 'utf8');
  assert.match(stderrLog, /\[REDACTED:service_token\]/);
  for (const [name, text] of [
    ['review --wait', waited.stdout],
    ['result', shown.stdout],
    ['stderr.log', stderrLog],
    ['events.ndjson', readFileSync(join(dir, 'events.ndjson'), 'utf8')],
    ['result.json', JSON.stringify(result)],
  ]) {
    assert.deepEqual(leaks(text), [], name);
  }
  assert.deepEqual(await settleLeaks(runtime), []);
});

test('the permissions probe stores a masked stderr tail in probe.json', async (t) => {
  const base = makeTempDir(t);
  const dir = join(base, 'job');
  mkdirSync(dir);
  const fake = join(base, 'probe-agy.mjs');
  writeFileSync(fake, `if (process.argv.includes('--version')) { process.stdout.write('1.5.25\\n'); process.exit(0); }\nprocess.stderr.write(${JSON.stringify(`${STDERR_LINES.join('\n')}\n`)});\nprocess.exit(2);\n`);
  const saved = { ...process.env };
  Object.assign(process.env, { AGYCC_AGY_PATH: fake, HOME: base });
  try {
    await assert.rejects(confirmProfile({ jobId: 'review-x-00000000', permissionProfile: 'review-read-only', settingsPath: join(dir, 'profile.json'), userLists: { deny: [] } }), (error) => error.failureClass === 'usage_error');
  } finally {
    for (const name of Object.keys(process.env)) if (!(name in saved)) delete process.env[name];
    Object.assign(process.env, saved);
  }
  const probe = JSON.parse(readFileSync(join(dir, 'probe.json'), 'utf8'));
  assert.match(probe.facts.stderrTail, /\[REDACTED:email_address\]/);
  assert.deepEqual(leaks(JSON.stringify(probe)), []);
});
