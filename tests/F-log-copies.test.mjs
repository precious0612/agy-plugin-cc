// SPDX-License-Identifier: Apache-2.0
/** @file Checks the masked log copies: bounded head and tail, the masking table, the reaper prefix and the removal of the raw logs. */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { reapWorkspace } from '../plugins/agy/scripts/lib/reaper.mjs';
import { redact } from '../plugins/agy/scripts/lib/redact.mjs';
import { ACTIVE, maskLogCopies, maskSelectiveProbeLog } from '../plugins/agy/scripts/lib/redact-logs.mjs';
import { BASE_MS, SESSIONS, jobIdOf, makeViewRoot, writeJob } from './fixtures/state/G-view-fixtures.mjs';
import { makeTempDir } from './helpers.mjs';
import { jobDirs, makeRuntime, runCompanion, settleJobs } from './runtime-fixture.mjs';

const HOME = '/Users/fixture-user';
const LOG = `I1209 settings: ${HOME}/.gemini/antigravity-cli/settings.json\nI1209 account person@example.invalid signed in\nI1209 token=abcdefgh12345\n`;

test('the masking switch is on', () => {
  assert.equal(ACTIVE, true);
});

test('the worker pass writes masked copies of both raw logs and removes the raw logs', (t) => {
  const dir = makeTempDir(t);
  writeFileSync(join(dir, 'agy.log'), LOG);
  writeFileSync(join(dir, 'probe.log'), LOG);
  assert.deepEqual(maskLogCopies(dir, { prefix: '', homePrefix: HOME }), { written: ['agy-log.txt', 'probe-log.txt'], removed: ['agy.log', 'probe.log'] });
  const copy = readFileSync(join(dir, 'agy-log.txt'), 'utf8');
  assert.equal(copy, redact(LOG, HOME).text);
  assert.ok(!copy.includes('person@example.invalid') && !copy.includes(HOME) && !copy.includes('abcdefgh12345'));
  assert.deepEqual(readdirSync(dir).sort(), ['agy-log.txt', 'probe-log.txt']);
  if (process.platform !== 'win32') assert.equal(statSync(join(dir, 'agy-log.txt')).mode & 0o777, 0o600);
});

test('log masking, the handoff and the gate message give the same result for the same text', (t) => {
  const dir = makeTempDir(t);
  writeFileSync(join(dir, 'agy.log'), LOG);
  maskLogCopies(dir, { prefix: '', homePrefix: HOME });
  assert.equal(readFileSync(join(dir, 'agy-log.txt'), 'utf8'), redact(LOG, HOME).text);
});

test('a missing raw log yields no copy, and a second pass keeps the first copy', (t) => {
  const dir = makeTempDir(t);
  assert.deepEqual(maskLogCopies(dir, { prefix: '', homePrefix: null }), { written: [], removed: [] });
  writeFileSync(join(dir, 'probe.log'), 'first\n');
  maskLogCopies(dir, { prefix: 'reap-', homePrefix: null });
  writeFileSync(join(dir, 'probe.log'), 'second\n');
  assert.deepEqual(maskLogCopies(dir, { prefix: 'reap-', homePrefix: null }), { written: [], removed: ['probe.log'] });
  assert.equal(readFileSync(join(dir, 'reap-probe-log.txt'), 'utf8'), 'first\n');
  assert.equal(existsSync(join(dir, 'probe.log')), false);
});

test('the reaper masks both raw probe names and removes them after the worker dies', async (t) => {
  const root = makeViewRoot(t);
  const id = jobIdOf('review', BASE_MS);
  const worker = spawnSync(process.execPath, ['-e', '']);
  assert.equal(worker.status, 0);
  const dir = writeJob(root, {
    id, kind: 'review', sessionId: SESSIONS.a, createdMs: BASE_MS,
    state: { worker: { pid: worker.pid } }, files: { 'probe.log': LOG, 'probe-denied.log': LOG },
  });
  assert.equal(await reapWorkspace(root.stateRoot, root.workspace.key, id), 0);
  assert.equal(JSON.parse(readFileSync(join(dir, 'reap.json'), 'utf8')).failureClass, 'worker_lost');
  const copy = readFileSync(join(dir, 'reap-probe-denied-log.txt'), 'utf8');
  assert.equal(copy, redact(LOG, process.env.HOME ?? process.env.USERPROFILE ?? null).text);
  assert.equal(readFileSync(join(dir, 'reap-probe-log.txt'), 'utf8'), copy);
  assert.ok(!copy.includes('person@example.invalid'));
  assert.equal(existsSync(join(dir, 'probe-denied.log')), false);
  assert.equal(existsSync(join(dir, 'probe.log')), false);
});

test('the reaper pass writes reap- copies, and a large raw log keeps a bounded head and tail with a note', (t) => {
  const dir = makeTempDir(t);
  const middle = 'm'.repeat(1024 * 1024);
  writeFileSync(join(dir, 'agy.log'), `HEAD person@example.invalid\n${middle}\nTAIL ${HOME}/x\n`);
  assert.deepEqual(maskLogCopies(dir, { prefix: 'reap-', homePrefix: HOME }).written, ['reap-agy-log.txt']);
  const copy = readFileSync(join(dir, 'reap-agy-log.txt'), 'utf8');
  assert.ok(copy.startsWith('HEAD [REDACTED:email_address]\n'));
  assert.ok(copy.endsWith('TAIL ~/x\n'));
  assert.match(copy, /\[\d+ bytes of the raw log are not kept\]/);
  assert.ok(Buffer.byteLength(copy) < 140 * 1024);
});

test('worker and reaper masking bound the selective probe log and remove the raw file', (t) => {
  for (const prefix of ['', 'reap-']) {
    const dir = makeTempDir(t);
    const name = prefix ? 'reap-probe-denied-log.txt' : 'probe-selective-log.txt';
    writeFileSync(join(dir, 'probe-denied.log'), LOG + 'm'.repeat(1024 * 1024) + '\n' + LOG);
    if (prefix) {
      assert.deepEqual(maskLogCopies(dir, { prefix, homePrefix: HOME }), { written: [name], removed: ['probe-denied.log'] });
    } else {
      maskSelectiveProbeLog(dir, HOME);
      assert.deepEqual(readdirSync(dir), [name]);
    }
    const copy = readFileSync(join(dir, name), 'utf8');
    assert.match(copy, /bytes of the raw log are not kept/);
    assert.match(copy, /\[REDACTED:email_address\]/);
    assert.ok(!copy.includes('person@example.invalid') && !copy.includes(HOME));
    assert.ok(Buffer.byteLength(copy) < 140 * 1024);
    assert.equal(existsSync(join(dir, 'probe-denied.log')), false);
  }
});

test('a link in place of a raw log is never followed or copied', (t) => {
  const dir = makeTempDir(t);
  const outside = join(makeTempDir(t), 'secret.txt');
  writeFileSync(outside, 'outside content');
  symlinkSync(outside, join(dir, 'agy.log'));
  assert.deepEqual(maskLogCopies(dir, { prefix: '', homePrefix: null }), { written: [], removed: [] });
  assert.equal(existsSync(join(dir, 'agy-log.txt')), false);
});

test('after a worker end the job folder holds the masked agy-log.txt and no raw agy.log', async (t) => {
  const runtime = makeRuntime(t, { fixture: '1.5.20/review-schema-sp07', extra: { FAKE_AGY_MODE: 'F-log-writer' } });
  const run = runCompanion(runtime, ['review', '--state-root', runtime.stateRoot, '--session', '11111111-1111-4111-8111-111111111111', '--args', '--wait']);
  assert.equal(run.status, 0, run.stderr);
  assert.ok(await settleJobs(runtime.stateRoot));
  const [dir] = jobDirs(runtime.stateRoot);
  assert.equal(existsSync(join(dir, 'agy.log')), false);
  const copy = readFileSync(join(dir, 'agy-log.txt'), 'utf8');
  assert.match(copy, /account \[REDACTED:email_address\] signed in/);
  assert.match(copy, /settings ~\/\.gemini/);
  assert.ok(!run.stdout.includes('fixture.person@example.invalid'));
});
