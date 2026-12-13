// SPDX-License-Identifier: Apache-2.0
/** @file Checks the opt-in conversation cleanup against the fake agy: the clean call, its classification, the job kinds it covers and its records. */

import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { ACTIVE, clean, cleanupAfterRun } from '../plugins/agy/scripts/lib/agy-conversations.mjs';
import { writeDefault } from '../plugins/agy/scripts/lib/state-defaults.mjs';
import { openRoot } from '../plugins/agy/scripts/lib/state.mjs';
import { FAKE_AGY, makeTempDir, parseNdjson } from './helpers.mjs';
import { jobDirs, makeRuntime, readJson, runCompanion, waitFor } from './runtime-fixture.mjs';

const CONVERSATION = '00000000-0000-4000-8000-0000000000aa';
const INSTALLATION = Object.freeze({ path: FAKE_AGY, command: process.execPath, prefix: [FAKE_AGY], source: 'override' });

const fakeEnv = (t, mode = 'cleaned') => {
  const base = makeTempDir(t);
  const record = join(base, 'record');
  return { record, home: base, env: { ...process.env, HOME: base, FAKE_AGY_MODE: 'F-clean', FAKE_AGY_CLEAN: mode, FAKE_AGY_RECORD: record } };
};

const calls = (record) => (existsSync(join(record, 'calls.ndjson')) ? parseNdjson(readFileSync(join(record, 'calls.ndjson'), 'utf8')) : []);

test('the worker runs the cleanup after a review when setup turned it on: cleanup.json and one clean call of the review conversation', async (t) => {
  assert.equal(ACTIVE, true);
  const runtime = makeRuntime(t, { fixture: '1.5.20/review-schema-sp07' });
  openRoot(runtime.stateRoot, { create: true });
  writeDefault(runtime.stateRoot, 'conversation-cleanup', true);
  const run = runCompanion(runtime, ['review', '--state-root', runtime.stateRoot, '--session', '11111111-1111-4111-8111-111111111111', '--args', '--wait']);
  assert.equal(run.status, 0, run.stderr);
  const [dir] = jobDirs(runtime.stateRoot);
  const conversationId = readJson(join(dir, 'result.json')).facts.conversationId;
  // WHY: the cleanup runs after the terminal state, so the waiting review can return before cleanup.json exists.
  assert.ok(await waitFor(() => existsSync(join(dir, 'cleanup.json')), 15_000), 'the worker wrote cleanup.json');
  assert.deepEqual(readJson(join(dir, 'cleanup.json')).target, 'conversation');
  const cleans = calls(runtime.record).filter((call) => call.kind === 'conversations');
  assert.deepEqual(cleans.map((call) => call.argv), [['conversations', 'clean', conversationId, '--yes']]);
  assert.match(run.stdout, new RegExp(`agy --conversation ${conversationId}`), 'the result keeps its resume lines after the cleanup');
});

test('clean runs `conversations clean <id> --yes` from the repository root with the update hold and reports cleaned', async (t) => {
  const { record, env } = fakeEnv(t);
  const repo = makeTempDir(t);
  const entry = await clean(INSTALLATION, repo, CONVERSATION, { env });
  assert.equal(entry.result, 'cleaned');
  assert.equal(entry.reason, null);
  assert.deepEqual(entry.exit, { code: 0, signal: null });
  assert.equal(entry.conversationId, CONVERSATION);
  const [call] = calls(record);
  assert.deepEqual(call.argv, ['conversations', 'clean', CONVERSATION, '--yes']);
  assert.equal(call.cwd, repo);
  assert.equal(call.updateHold, 'true');
});

test('clean reports a skip of an open conversation and a failure with masked, bounded output', async (t) => {
  const skipped = fakeEnv(t, 'skipped');
  assert.equal((await clean(INSTALLATION, makeTempDir(t), CONVERSATION, { env: skipped.env })).result, 'skipped');
  const failed = fakeEnv(t, 'failed');
  const entry = await clean(INSTALLATION, makeTempDir(t), CONVERSATION, { env: failed.env });
  assert.equal(entry.result, 'failed');
  assert.equal(entry.exit.code, 1);
  assert.ok(!entry.output.includes('fixture.person@example.invalid'));
  assert.ok(!entry.output.includes(failed.home));
  assert.match(entry.output, /\[REDACTED:email_address\] in ~\/\.gemini/);
});

test('a clean call past its bound is stopped and fails', async (t) => {
  const { env } = fakeEnv(t, 'slow');
  const started = Date.now();
  const entry = await clean(INSTALLATION, makeTempDir(t), CONVERSATION, { env, boundMs: 300, killGraceMs: 200 });
  assert.equal(entry.result, 'failed');
  assert.match(entry.reason, /network bound/);
  assert.ok(Date.now() - started < 10_000);
});

test('an id with argv-unsafe characters fails without a call', async (t) => {
  const { record, env } = fakeEnv(t);
  assert.equal((await clean(INSTALLATION, makeTempDir(t), '--all', { env })).result, 'failed');
  assert.deepEqual(calls(record), []);
});

const job = (t, kind, extra = {}) => ({ id: `${kind}-1`, dir: makeTempDir(t), stateRoot: makeTempDir(t), request: { kind, workspaceRoot: makeTempDir(t), write: false, ...extra } });

const portsWith = (enabled, recorded) => ({
  readDefaults: () => ({ values: { 'conversation-cleanup': { value: enabled, source: enabled ? 'setup' : 'code' } }, invalid: [] }),
  candidates: () => [INSTALLATION],
  clean: async (installation, cwd, id) => {
    recorded.push({ cwd, id });
    return { conversationId: id, result: 'cleaned', reason: null, exit: { code: 0, signal: null }, output: '', at: 'now' };
  },
});

test('with the cleanup off no clean call runs for any job kind', async (t) => {
  const recorded = [];
  for (const kind of ['review', 'gate', 'task', 'seed']) {
    assert.equal(await cleanupAfterRun(job(t, kind), { conversationId: CONVERSATION }, {}, portsWith(false, recorded)), null);
  }
  assert.deepEqual(recorded, []);
});

test('with the cleanup on, review and gate jobs clean their conversation, and rescue, task and seed conversations stay', async (t) => {
  const recorded = [];
  const ports = portsWith(true, recorded);
  const review = job(t, 'review');
  assert.deepEqual((await cleanupAfterRun(review, { conversationId: CONVERSATION }, {}, ports)).target, 'conversation');
  assert.equal((await cleanupAfterRun(job(t, 'gate'), { conversationId: CONVERSATION }, {}, ports)).entries.length, 1);
  for (const kind of ['task', 'seed']) assert.equal(await cleanupAfterRun(job(t, kind, { write: true }), { conversationId: CONVERSATION }, {}, ports), null);
  assert.equal(await cleanupAfterRun(job(t, 'review'), { conversationId: null }, {}, ports), null);
  assert.equal(recorded.length, 2);
  assert.equal(recorded[0].cwd, review.request.workspaceRoot);
});

test('an ACP write task cleans one recorded empty session per id and never its own conversation', async (t) => {
  const recorded = [];
  const record = await cleanupAfterRun(job(t, 'task', { write: true }), { conversationId: CONVERSATION, transport: 'acp', emptySessionIds: ['e1', 'e2'] }, {}, portsWith(true, recorded));
  assert.equal(record.target, 'empty-sessions');
  assert.deepEqual(recorded.map((call) => call.id), ['e1', 'e2']);
});

test('the value that the worker read before its spawn wins over the defaults file', async (t) => {
  const recorded = [];
  assert.equal(await cleanupAfterRun({ ...job(t, 'review'), cleanup: false }, { conversationId: CONVERSATION }, {}, portsWith(true, recorded)), null);
  assert.ok(await cleanupAfterRun({ ...job(t, 'review'), cleanup: true }, { conversationId: CONVERSATION }, {}, portsWith(false, recorded)));
});

test('C2: a failed clean returns its record only and leaves result.json and state.json unchanged', async (t) => {
  const { env } = fakeEnv(t, 'failed');
  const review = job(t, 'review');
  const result = JSON.stringify({ outcome: { state: 'completed' }, rendered: 'Resume (POSIX): cd x' });
  const state = JSON.stringify({ state: 'completed' });
  writeFileSync(join(review.dir, 'result.json'), result);
  writeFileSync(join(review.dir, 'state.json'), state);
  const record = await cleanupAfterRun({ ...review, cleanup: true }, { conversationId: CONVERSATION }, env, { candidates: () => [INSTALLATION] });
  assert.equal(record.entries[0].result, 'failed');
  assert.equal(readFileSync(join(review.dir, 'result.json'), 'utf8'), result);
  assert.equal(readFileSync(join(review.dir, 'state.json'), 'utf8'), state);
});

test('without an agy installation every entry fails and no call runs', async (t) => {
  const record = await cleanupAfterRun({ ...job(t, 'gate'), cleanup: true }, { conversationId: CONVERSATION }, {}, { candidates: () => [] });
  assert.equal(record.entries[0].result, 'failed');
});
