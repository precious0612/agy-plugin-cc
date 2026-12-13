// SPDX-License-Identifier: Apache-2.0
/** @file Checks the adversarial review: the arguments-file rules, the focus text in the request and the prompt, and the shared review path. */

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { ARGS_FILE_LIMIT, pruneInbox, readArgsFile } from '../plugins/agy/scripts/lib/handlers/cli-contract.mjs';
import { createStartRecord } from '../plugins/agy/scripts/lib/state-sessions.mjs';
import { openRoot } from '../plugins/agy/scripts/lib/state.mjs';
import { settleLeaks } from './B-hermetic.test.mjs';
import { makeTempDir, parseNdjson } from './helpers.mjs';
import { jobDirs, makeRuntime, readJson, runCompanion } from './runtime-fixture.mjs';

const POSIX = process.platform !== 'win32';
const SESSION = '11111111-1111-4111-8111-111111111111';

const inboxOf = (runtime) => {
  assert.equal(openRoot(runtime.stateRoot, { create: true }).ok, true);
  const inbox = join(runtime.stateRoot, 'inbox');
  mkdirSync(inbox, { recursive: true, mode: 0o700 });
  return inbox;
};

const adversarial = (runtime, file, ...outer) => runCompanion(runtime, ['adversarial-review', '--state-root', runtime.stateRoot, '--session', SESSION, '--args-file', file, ...outer]);

test('IT2 check Focus-text file: the estimate leaves a matching file in place, and the launch copies its text and removes it', (t) => {
  const runtime = makeRuntime(t, { fixture: '1.5.20/review-schema-sp07', extra: { FAKE_AGY_MODE: 'R-probe' } });
  const file = join(inboxOf(runtime), 'agy-args-abc123.txt');
  writeFileSync(file, '--wait look hard at "$(whoami)" and the retry loop');
  const estimate = adversarial(runtime, file, '--estimate');
  assert.equal(estimate.status, 0, estimate.stderr);
  assert.match(estimate.stdout, /Review Estimate/);
  assert.ok(existsSync(file), 'the estimate leaves the file');
  const launched = adversarial(runtime, file);
  assert.equal(launched.status, 0, launched.stderr);
  assert.equal(existsSync(file), false, 'the launch removes the file');
  assert.match(launched.stdout, /^# Adversarial Review$/m);
  const [dir] = jobDirs(runtime.stateRoot);
  const request = readJson(join(dir, 'request.json'));
  assert.deepEqual([request.variant, request.focusText], ['adversarial-review', 'look hard at "$(whoami)" and the retry loop']);
  const prompt = parseNdjson(readFileSync(join(dir, 'prompt.ndjson'), 'utf8'))[0].message.content;
  assert.match(prompt, /^<role>\nYou are performing an adversarial software review\./);
  const focusAt = prompt.indexOf('User focus: look hard at "$(whoami)" and the retry loop');
  assert.ok(focusAt > 0 && focusAt < prompt.indexOf('BEGIN UNTRUSTED REPOSITORY DATA'), 'the focus text sits outside the data block');
  assert.doesNotMatch(prompt, /codex/i);
});

test('IT2 check Focus-text file: the session scratchpad that a start record names is an accepted folder, and another session cannot use it', async (t) => {
  const runtime = makeRuntime(t, { fixture: '1.5.20/review-schema-sp07', extra: { FAKE_AGY_MODE: 'R-probe' } });
  const scratch = join(runtime.base, 'scratchpad');
  mkdirSync(scratch);
  assert.equal(openRoot(runtime.stateRoot, { create: true }).ok, true);
  createStartRecord(runtime.stateRoot, SESSION, { schemaVersion: 1, sessionId: SESSION, source: 'startup', transcriptPath: null, scratchpadDir: scratch, cwd: runtime.repo, workspaceKey: null, hostPid: process.pid, at: new Date().toISOString() });
  const file = join(scratch, 'agy-args-scratch1.txt');
  writeFileSync(file, 'check the scratchpad route');
  const other = runCompanion(runtime, ['adversarial-review', '--state-root', runtime.stateRoot, '--session', '22222222-2222-4222-8222-222222222222', '--args-file', file, '--estimate']);
  assert.equal(other.status, 1);
  assert.match(other.stderr, /^usage_error: The arguments file must sit in the session scratchpad or in the state inbox\./m);
  assert.ok(existsSync(file), 'a refused file stays');
  const launched = adversarial(runtime, file, '--wait');
  assert.equal(launched.status, 0, launched.stderr);
  assert.equal(existsSync(file), false, 'the launch removes the file');
  const [dir] = jobDirs(runtime.stateRoot);
  assert.equal(readJson(join(dir, 'request.json')).focusText, 'check the scratchpad route');
  assert.deepEqual(await settleLeaks(runtime), []);
});

test('IT2 check Focus-text file: a link, a folder, an oversized file, a wrong name and a file in another folder are refused and kept', { skip: !POSIX }, (t) => {
  const base = makeTempDir(t);
  const inbox = join(base, 'inbox');
  const other = join(base, 'other');
  mkdirSync(inbox);
  mkdirSync(other);
  const folders = [inbox];
  writeFileSync(join(base, 'target.txt'), 'outside');
  symlinkSync(join(base, 'target.txt'), join(inbox, 'agy-args-link.txt'));
  mkdirSync(join(inbox, 'agy-args-dir.txt'));
  writeFileSync(join(inbox, 'agy-args-big.txt'), 'x'.repeat(ARGS_FILE_LIMIT + 1));
  writeFileSync(join(inbox, 'agy-args-exact.txt'), 'x'.repeat(ARGS_FILE_LIMIT));
  writeFileSync(join(inbox, 'notes.txt'), 'focus');
  writeFileSync(join(other, 'agy-args-elsewhere.txt'), 'focus');
  for (const name of ['agy-args-link.txt', 'agy-args-dir.txt', 'agy-args-big.txt', 'notes.txt']) {
    const read = readArgsFile(join(inbox, name), folders);
    assert.equal(read.ok, false, name);
    assert.equal(read.error.type, 'usage_error');
    assert.ok(existsSync(join(inbox, name)), `${name} stays`);
  }
  assert.equal(readArgsFile(join(other, 'agy-args-elsewhere.txt'), folders).ok, false);
  assert.equal(readArgsFile(join(inbox, 'agy-args-exact.txt'), folders).ok, true, 'a file of 64 KiB passes');
});

test('the companion refuses an arguments file outside the accepted folders with usage_error and deletes nothing', (t) => {
  const runtime = makeRuntime(t, { fixture: '1.5.20/review-schema-sp07' });
  const file = join(runtime.base, 'agy-args-x1.txt');
  writeFileSync(file, '--wait focus');
  const run = adversarial(runtime, file);
  assert.equal(run.status, 1);
  assert.match(run.stderr, /^usage_error: The arguments file must sit in the session scratchpad or in the state inbox\./);
  assert.ok(existsSync(file));
  assert.deepEqual(jobDirs(runtime.stateRoot), []);
});

test('the inbox prune removes matching regular files older than a day and nothing else', (t) => {
  const root = makeTempDir(t);
  const inbox = join(root, 'inbox');
  mkdirSync(inbox);
  const old = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
  for (const name of ['agy-args-old.txt', 'agy-args-new.txt', 'other.txt']) writeFileSync(join(inbox, name), 'x');
  utimesSync(join(inbox, 'agy-args-old.txt'), old, old);
  utimesSync(join(inbox, 'other.txt'), old, old);
  assert.equal(pruneInbox(root, Date.now()), 1);
  assert.deepEqual(['agy-args-old.txt', 'agy-args-new.txt', 'other.txt'].map((name) => existsSync(join(inbox, name))), [false, true, true]);
});
