// SPDX-License-Identifier: Apache-2.0
/** @file Checks the transfer steps: the source resolution, the preview, the consent checks of the confirm, the ledger reuse and the discard. */

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { seedKindWith } from '../plugins/agy/scripts/lib/kind-seed.mjs';
import { createExclusive, openRoot } from '../plugins/agy/scripts/lib/state.mjs';
import { createStartRecord } from '../plugins/agy/scripts/lib/state-sessions.mjs';
import { createLedgerRecord, ledgerKey, pendingPaths, readConsent } from '../plugins/agy/scripts/lib/state-transfers.mjs';
import { confirm, discard, preview, resolveSource } from '../plugins/agy/scripts/lib/transfer.mjs';
import { assistantLine, commandLine, encodeProject, fakeConfigDir, READER, userLine, writeTranscript } from './fixtures/state/F-fixtures.mjs';
import { makeTempDir } from './helpers.mjs';

const SESSION = '11111111-1111-4111-8111-111111111111';
const OTHER_SESSION = '22222222-2222-4222-8222-222222222222';
const SECRET_WORDS = 'zebra-umbrella-quartz';
const NOW = Date.parse('2026-12-09T10:00:00.000Z');
const sha256 = (data) => createHash('sha256').update(data).digest('hex');

const startRecordsPort = (stateRoot, sessionId) => {
  const dir = join(stateRoot, 'sessions', sessionId);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .map((name) => /^start-(\d+)\.json$/.exec(name))
    .filter(Boolean)
    .sort((a, b) => Number(b[1]) - Number(a[1]))
    .map((match) => JSON.parse(readFileSync(join(dir, match[0]), 'utf8')));
};

/**
 * Builds a fake launch that creates the job folder, writes the request and performs the moves, as the launcher does before its spawn.
 *
 * @returns {{launch: Function, calls: object[]}} The port and the recorded calls.
 */
const fakeLaunch = () => {
  const calls = [];
  const launch = ({ stateRoot, workspace, request, moves = [] }) => {
    const jobId = `seed-test-${calls.length + 1}`;
    const jobDir = join(stateRoot, 'workspaces', workspace.key, 'jobs', jobId);
    mkdirSync(jobDir, { recursive: true });
    createExclusive(join(jobDir, 'request.json'), { ...request, jobId });
    moves.forEach((move) => renameSync(move.from, join(jobDir, move.name)));
    calls.push({ request, jobDir });
    return { jobId, jobDir, workerPid: null };
  };
  return { launch, calls };
};

const setup = (t, { lines, sessionId = SESSION, transcriptName } = {}) => {
  const base = makeTempDir(t);
  const config = fakeConfigDir(base);
  const repo = join(base, 'repo');
  mkdirSync(join(repo, '.git'), { recursive: true });
  const opened = openRoot(config.stateRoot, { create: true });
  assert.ok(opened.ok);
  const transcript = writeTranscript(config.projectsDir, repo, transcriptName ?? `${sessionId}.jsonl`, lines ?? [
    userLine(1, `Please build the parser. ${SECRET_WORDS}`),
    assistantLine(2, 'Done, the parser works.'),
    commandLine(3, '/agy:transfer'),
  ]);
  const launcher = fakeLaunch();
  const call = (overrides = {}) => ({
    stateRoot: config.stateRoot,
    sessionId,
    workspace: { root: repo, key: 'repo-0000000000000000' },
    cwd: repo,
    env: { HOME: base },
    nowMs: NOW,
    ports: { readStartRecords: startRecordsPort, readChecked: READER.readChecked, launch: launcher.launch, prune: () => ({ removed: [], skipped: [] }) },
    ...overrides,
  });
  return { base, config, repo, transcript, call, launcher };
};

const startRecord = (transcriptPath) => ({
  schemaVersion: 1,
  sessionId: SESSION,
  source: 'startup',
  transcriptPath,
  scratchpadDir: null,
  cwd: null,
  workspaceKey: null,
  hostPid: 1,
  at: '2026-12-09T09:00:00.000Z',
});

test('the source falls back to the derived path in the projects folder of the configuration folder', (t) => {
  const { call, transcript } = setup(t);
  const resolved = resolveSource(call(), null);
  assert.equal(resolved.ok, true);
  assert.equal(resolved.origin, 'derived');
  assert.equal(resolved.realPath, transcript);
  assert.equal(resolved.sourceSessionId, SESSION);
});

test('CLAUDE_CONFIG_DIR does not change the source, because the configuration folder comes from the state root', (t) => {
  const { call, transcript } = setup(t);
  for (const env of [{}, { CLAUDE_CONFIG_DIR: '/elsewhere' }]) assert.equal(resolveSource(call({ env }), null).realPath, transcript);
});

test('the newest start record with a transcript path wins over the derived path, and an unread start is skipped', (t) => {
  const { call, config, repo } = setup(t);
  const recorded = writeTranscript(config.projectsDir, repo, 'recorded.jsonl', [userLine(1, 'Hello.')]);
  createStartRecord(config.stateRoot, SESSION, startRecord(recorded));
  createStartRecord(config.stateRoot, SESSION, startRecord(null));
  const resolved = resolveSource(call(), null);
  assert.equal(resolved.origin, 'start-record');
  assert.equal(resolved.realPath, recorded);
});

test('a recorded path without a file ends with transcript_missing and names the causes', (t) => {
  const { call, config } = setup(t);
  createStartRecord(config.stateRoot, SESSION, startRecord(join(config.projectsDir, 'gone.jsonl')));
  const resolved = resolveSource(call(), null);
  assert.equal(resolved.error.type, 'transcript_missing');
  assert.match(resolved.error.message, /CLAUDE_CODE_SKIP_PROMPT_HISTORY/);
});

test('without a start record or a derived file the source ends with transcript_missing and names --source', (t) => {
  const { call } = setup(t, { sessionId: OTHER_SESSION, transcriptName: 'unrelated.jsonl' });
  const resolved = resolveSource(call(), null);
  assert.equal(resolved.error.type, 'transcript_missing');
  assert.match(resolved.error.message, /--source/);
});

test('a working folder whose encoded name passes 200 characters skips the derived path', (t) => {
  const { call, base } = setup(t);
  const deep = join(base, 'x'.repeat(220));
  mkdirSync(deep);
  assert.ok(encodeProject(deep).length > 200);
  assert.equal(resolveSource(call({ cwd: deep }), null).error.type, 'transcript_missing');
});

test('--source outside projects, through a link to outside, without .jsonl or missing yields its error', (t) => {
  const { call, base, config, repo } = setup(t);
  const outside = join(base, 'outside.jsonl');
  writeFileSync(outside, `${userLine(1, 'x')}\n`);
  assert.equal(resolveSource(call(), outside).error.type, 'source_rejected');
  const link = join(config.projectsDir, encodeProject(repo), 'link.jsonl');
  symlinkSync(outside, link);
  assert.equal(resolveSource(call(), link).error.type, 'source_rejected');
  const text = join(config.projectsDir, encodeProject(repo), 'notes.txt');
  writeFileSync(text, 'x');
  assert.equal(resolveSource(call(), text).error.type, 'source_rejected');
  assert.equal(resolveSource(call(), join(config.projectsDir, 'missing.jsonl')).error.type, 'transcript_missing');
});

test('a set-aside transcript through --source is accepted, and its source session id is the hash of its real path', (t) => {
  const { call, config, repo } = setup(t);
  const orphan = writeTranscript(config.projectsDir, repo, `${SESSION}.orphaned-1700000000-ab12.jsonl`, [userLine(1, 'x')]);
  const resolved = resolveSource(call(), orphan);
  assert.equal(resolved.ok, true);
  assert.equal(resolved.sourceSessionId, sha256(orphan));
});

test('a state root outside a configuration folder rejects every source', (t) => {
  const { call, base } = setup(t);
  const stray = join(base, 'agy-stray', 'state');
  assert.equal(resolveSource(call({ stateRoot: stray }), null).error.type, 'source_rejected');
});

test('the preview writes the pending files, prints no transcript text and starts the prompt with template text', async (t) => {
  const { call, launcher } = setup(t, { lines: [userLine(1, `/swarm everything ${SECRET_WORDS}`), assistantLine(2, 'ok'), commandLine(3, '/agy:transfer')] });
  const outcome = await preview(call(), { source: null, fresh: false });
  assert.equal(outcome.form, 'preview');
  const { record, handoffPath } = outcome;
  const prompt = readFileSync(handoffPath, 'utf8');
  assert.ok(prompt.startsWith('Context handoff from an earlier coding session in Claude Code.'));
  assert.match(prompt, new RegExp(`User: /swarm everything ${SECRET_WORDS}`));
  assert.match(prompt, /This is context only\. Reply with one sentence/);
  assert.equal(record.payloadDigest, sha256(prompt));
  assert.equal(record.counts.handoffBytes, Buffer.byteLength(prompt));
  assert.ok(!readFileSync(pendingPaths(call().stateRoot, call().workspace.key, record.transferId).record, 'utf8').includes(SECRET_WORDS));
  assert.equal(record.counts.endMarkerFound, true);
  assert.equal(record.counts.keptTurns, 2);
  assert.equal(Date.parse(record.expiresAt) - NOW, 30 * 60 * 1000);
  assert.equal(launcher.calls.length, 0);
});

test('a transcript without a user or assistant turn ends with transcript_missing', async (t) => {
  const { call } = setup(t, { lines: [JSON.stringify({ type: 'summary' }), commandLine(1, '/agy:transfer')] });
  assert.equal((await preview(call(), { source: null, fresh: false })).error.type, 'transcript_missing');
});

test('a preview without a session id ends with usage_error', async (t) => {
  const { call } = setup(t);
  assert.equal((await preview(call({ sessionId: null }), { source: null, fresh: false })).error.type, 'usage_error');
});

const previewed = async (context) => {
  const outcome = await preview(context.call(), { source: null, fresh: false });
  assert.equal(outcome.form, 'preview');
  return outcome;
};

test('the confirm sends exactly the bytes of the pending handoff file and records the consent once', async (t) => {
  const context = setup(t);
  const { record, handoffPath } = await previewed(context);
  const pendingText = readFileSync(handoffPath, 'utf8');
  const launched = await confirm(context.call(), record.transferId);
  assert.equal(launched.form, 'launched');
  assert.equal(context.launcher.calls.length, 1);
  const { request, jobDir } = context.launcher.calls[0];
  assert.equal(readFileSync(join(jobDir, 'handoff.txt'), 'utf8'), pendingText);
  assert.equal(existsSync(handoffPath), false);
  assert.equal(request.kind, 'seed');
  assert.equal(request.profile, 'transfer-seed');
  assert.equal(request.workspaceRoot, context.repo);
  assert.deepEqual([request.model, request.effort, request.resume], [null, null, null]);
  assert.equal(request.payloadDigest, sha256(pendingText));
  assert.ok(!JSON.stringify(request).includes(SECRET_WORDS));
  assert.equal(readConsent(context.call().stateRoot, context.call().workspace.key, record.transferId, READER).payloadDigest, record.payloadDigest);
  const settings = await seedKindWith(READER).prepare({ id: launched.jobId, dir: jobDir, request: { ...request, jobId: launched.jobId }, stateRoot: context.call().stateRoot });
  assert.equal(seedKindWith(READER).buildPrompt(request, readFileSync(settings.templatePath, 'utf8')), pendingText);
  const again = await confirm(context.call(), record.transferId);
  assert.equal(again.error.type, 'transfer_used');
  assert.equal(context.launcher.calls.length, 1);
});

test('a changed pending file or a changed disclosure yields transfer_changed and no consent', async (t) => {
  const context = setup(t);
  const { record, handoffPath } = await previewed(context);
  writeFileSync(handoffPath, `${readFileSync(handoffPath, 'utf8')}injected`);
  assert.equal((await confirm(context.call(), record.transferId)).error.type, 'transfer_changed');
  const second = await previewed(context);
  const recordPath = pendingPaths(context.call().stateRoot, context.call().workspace.key, second.record.transferId).record;
  writeFileSync(recordPath, JSON.stringify({ ...second.record, disclosureVersion: 'old0000000000000' }));
  assert.equal((await confirm(context.call(), second.record.transferId)).error.type, 'transfer_changed');
  assert.equal(readConsent(context.call().stateRoot, context.call().workspace.key, record.transferId, READER), null);
  assert.equal(context.launcher.calls.length, 0);
});

test('the confirm refuses an expired preview, another session, a malformed id and an unknown id', async (t) => {
  const context = setup(t);
  const { record } = await previewed(context);
  assert.equal((await confirm(context.call({ nowMs: NOW + 31 * 60 * 1000 }), record.transferId)).error.type, 'transfer_expired');
  assert.equal((await confirm(context.call({ sessionId: OTHER_SESSION }), record.transferId)).error.type, 'transfer_unknown');
  assert.equal((await confirm(context.call(), '../../etc')).error.type, 'transfer_unknown');
  assert.equal((await confirm(context.call(), 'e'.repeat(32))).error.type, 'transfer_unknown');
  assert.equal(context.launcher.calls.length, 0);
});

test('the discard removes both pending files, and another session cannot discard', async (t) => {
  const context = setup(t);
  const { record, handoffPath } = await previewed(context);
  assert.equal(discard(context.call({ sessionId: OTHER_SESSION }), record.transferId).error.type, 'transfer_unknown');
  const outcome = discard(context.call(), record.transferId);
  assert.equal(outcome.removed.length, 2);
  assert.equal(existsSync(handoffPath), false);
  assert.equal((await confirm(context.call(), record.transferId)).error.type, 'transfer_unknown');
});

const seedLedger = (context, number, overrides = {}) => {
  const call = context.call();
  createLedgerRecord(call.stateRoot, call.workspace.key, {
    schemaVersion: 1,
    key: ledgerKey(SESSION, context.repo),
    number,
    sourceSessionId: SESSION,
    sourcePath: context.transcript,
    workspaceRoot: context.repo,
    conversationId: `00000000-0000-4000-8000-00000000000${number}`,
    handoffEnd: { uuid: '00000000-0000-4000-8000-000000000001' },
    payloadDigest: 'c'.repeat(64),
    agyVersion: '1.5.25',
    seedJobId: `seed-${number}`,
    consentedAt: 'x',
    createdAt: 'y',
    ...overrides,
  });
};

test('a repeated transfer with a ledger record sends nothing and reports the newer turns; --fresh previews a new conversation', async (t) => {
  const context = setup(t);
  seedLedger(context, 1);
  const reuse = await preview(context.call(), { source: null, fresh: false });
  assert.equal(reuse.form, 'reuse');
  assert.equal(reuse.reuse.record.number, 1);
  assert.equal(reuse.reuse.newerTurns, 1);
  assert.equal(readdirSync(join(context.call().stateRoot, 'workspaces', context.call().workspace.key, 'transfers')).includes('pending'), false);
  const fresh = await preview(context.call(), { source: null, fresh: true });
  assert.equal(fresh.form, 'preview');
  assert.equal(fresh.record.ledgerNumber, 1);
  assert.equal(fresh.record.fresh, true);
});

test('growth keeps the ledger key, and a new session after /clear starts a new key', async (t) => {
  const context = setup(t);
  const first = await previewed(context);
  writeFileSync(context.transcript, `${readFileSync(context.transcript, 'utf8')}${assistantLine(9, 'more work')}\n`);
  const grown = await previewed(context);
  assert.equal(grown.record.ledgerKey, first.record.ledgerKey);
  const cleared = writeTranscript(context.config.projectsDir, context.repo, `${OTHER_SESSION}.jsonl`, [userLine(1, 'after clear')]);
  const next = await preview(context.call({ sessionId: OTHER_SESSION }), { source: null, fresh: false });
  assert.equal(next.form, 'preview');
  assert.equal(next.record.sourcePath, cleared);
  assert.notEqual(next.record.ledgerKey, first.record.ledgerKey);
});

test('two previews of one key confirmed one after the other seed one conversation; the second ends with transfer_reuse', async (t) => {
  const context = setup(t);
  const one = await previewed(context);
  const two = await previewed(context);
  assert.equal((await confirm(context.call(), one.record.transferId)).form, 'launched');
  seedLedger(context, 1);
  const second = await confirm(context.call(), two.record.transferId);
  assert.equal(second.form, 'reuse');
  assert.equal(second.reuse.record.number, 1);
  assert.equal(context.launcher.calls.length, 1);
});

test('two previews of one key confirmed at once launch two jobs, and the later seed ends with transfer_superseded before agy', async (t) => {
  const context = setup(t);
  const one = await previewed(context);
  const two = await previewed(context);
  const [a, b] = await Promise.all([confirm(context.call(), one.record.transferId), confirm(context.call(), two.record.transferId)]);
  assert.equal(a.form, 'launched');
  assert.equal(b.form, 'launched');
  const kind = seedKindWith(READER);
  const jobOf = (index) => {
    const { request, jobDir } = context.launcher.calls[index];
    return { id: `seed-test-${index + 1}`, dir: jobDir, request, stateRoot: context.call().stateRoot };
  };
  await kind.afterLeases(jobOf(0));
  const created = await kind.beforeResult(jobOf(0), { outcome: { state: 'completed', failureClass: null, schemaErrors: [] } }, { conversationId: '00000000-0000-4000-8000-0000000000aa', agyVersion: '1.5.25' });
  assert.deepEqual(created, { ledger: { number: 1, created: true } });
  const error = await kind.afterLeases(jobOf(1)).then(
    () => null,
    (caught) => caught,
  );
  assert.equal(error.failureClass, 'transfer_superseded');
});
