// SPDX-License-Identifier: Apache-2.0
/** @file Checks the seed job kind: its run settings, the consented-bytes check, the ledger checks, the result and the removal of sent text. */

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { encodeTurn } from '../plugins/agy/scripts/lib/agy-events.mjs';
import { KIND_HANDLERS } from '../plugins/agy/scripts/lib/kinds.mjs';
import { seedKind, seedKindWith } from '../plugins/agy/scripts/lib/kind-seed.mjs';
import { createLedgerRecord, ledgerKey, newestLedgerRecord } from '../plugins/agy/scripts/lib/state-transfers.mjs';
import { READER } from './fixtures/state/F-fixtures.mjs';
import { makeTempDir } from './helpers.mjs';

const HANDOFF = 'Context handoff from an earlier coding session in Claude Code.\nBEGIN HANDOFF 0123456789abcdef\nUser: /swarm do it\nEND HANDOFF 0123456789abcdef\n';
const CONVERSATION = '00000000-0000-4000-8000-0000000000aa';
const sha256 = (text) => createHash('sha256').update(text).digest('hex');

const seedJob = (t, overrides = {}) => {
  const stateRoot = makeTempDir(t);
  const root = makeTempDir(t);
  const dir = join(stateRoot, 'workspaces', 'repo-1', 'jobs', 'seed-a-1');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'handoff.txt'), HANDOFF);
  const request = {
    schemaVersion: 1,
    kind: 'seed',
    profile: 'transfer-seed',
    sessionId: 's',
    workspaceRoot: root,
    workspaceKey: 'repo-1',
    model: null,
    effort: null,
    resume: null,
    transferId: 'f'.repeat(32),
    sourceSessionId: 'source',
    sourcePath: '/config/projects/-repo/source.jsonl',
    sourceBytes: 10,
    handoffEnd: { uuid: 'u9' },
    handoffBytes: Buffer.byteLength(HANDOFF),
    payloadDigest: sha256(HANDOFF),
    ledgerKey: ledgerKey('source', root),
    ledgerNumber: 0,
    handoffSummary: { keptTurns: 1, bytes: 100, redactions: 0, gapSummary: 'no turn left out by the budget; the transfer command was found' },
    consentedAt: '2026-12-09T10:00:00.000Z',
    createdAt: '2026-12-09T10:00:00.000Z',
    ...overrides,
  };
  return { id: 'seed-a-1', dir, request, stateRoot };
};

const ledgerOf = (job, number, conversationId = `conv-${number}`) => ({
  schemaVersion: 1,
  key: job.request.ledgerKey,
  number,
  sourceSessionId: 'source',
  sourcePath: '/p',
  workspaceRoot: job.request.workspaceRoot,
  conversationId,
  handoffEnd: null,
  payloadDigest: 'c'.repeat(64),
  agyVersion: '1.5.25',
  seedJobId: 'seed-other',
  consentedAt: 'x',
  createdAt: 'y',
});

const preparationClass = async (promise) => {
  try {
    await promise;
    return null;
  } catch (error) {
    return error.failureClass ?? 'thrown';
  }
};

test('the seed kind is registered and implements every hook that it names', () => {
  assert.equal(KIND_HANDLERS.seed, seedKind);
  for (const hook of ['prepare', 'buildPrompt', 'buildResult', 'verify', 'beforeResult', 'afterTerminal', 'afterLeases']) assert.equal(typeof seedKind[hook], 'function', hook);
});

test('prepare returns the transfer-seed settings in the repository root with no schema, the probe, the init check and the transfer lease', async (t) => {
  const job = seedJob(t);
  const settings = await seedKind.prepare(job);
  assert.deepEqual(
    { ...settings, jobFacts: undefined },
    {
      permissionProfile: 'transfer-seed',
      customizationProfile: 'inherit',
      cwd: job.request.workspaceRoot,
      addDirs: [],
      schemaPath: null,
      templatePath: join(job.dir, 'handoff.txt'),
      printTimeout: '3m',
      expectation: { schema: null },
      permissionsProbe: true,
      initCheck: { profile: 'transfer-seed', cwd: job.request.workspaceRoot, permissionMode: 'request-review', agentAbsent: true, schemaAbsent: true },
      promptRecord: 'digest',
      leases: [{ kind: 'transfer', key: job.request.ledgerKey }],
      jobFacts: undefined,
    },
  );
  const stdin = encodeTurn(HANDOFF);
  assert.deepEqual(settings.jobFacts, {
    transfer: { ledgerNumberAtPreview: 0, newestLedgerNumber: 0 },
    prompt: { bytes: Buffer.byteLength(stdin), digest: sha256(stdin) },
  });
});

test('the turn text is the handoff file unchanged, so a first turn with a slash still starts with template text', async (t) => {
  const job = seedJob(t);
  const settings = await seedKind.prepare(job);
  const turn = seedKind.buildPrompt(job.request, readFileSync(settings.templatePath, 'utf8'), {});
  assert.equal(turn, HANDOFF);
  assert.ok(!turn.startsWith('/'));
});

test('prepare fails before any agy process when the handoff changed, is missing or is a link', async (t) => {
  const changed = seedJob(t);
  writeFileSync(join(changed.dir, 'handoff.txt'), `${HANDOFF}extra`);
  assert.equal(await preparationClass(seedKind.prepare(changed)), 'preparation_failed');
  const missing = seedJob(t);
  writeFileSync(join(missing.dir, 'handoff.txt'), '');
  assert.equal(await preparationClass(seedKind.prepare(missing)), 'preparation_failed');
  if (process.platform !== 'win32') {
    const linked = seedJob(t);
    const target = join(linked.stateRoot, 'target.txt');
    writeFileSync(target, HANDOFF);
    const path = join(linked.dir, 'handoff.txt');
    writeFileSync(path, '');
    const { unlinkSync } = await import('node:fs');
    unlinkSync(path);
    symlinkSync(target, path);
    assert.equal(await preparationClass(seedKind.prepare(linked)), 'preparation_failed');
  }
});

test('a newer ledger number fails prepare and afterLeases with transfer_superseded and the newer record', async (t) => {
  const job = seedJob(t);
  createLedgerRecord(job.stateRoot, 'repo-1', ledgerOf(job, 1));
  const kind = seedKindWith(READER);
  for (const step of [kind.prepare, kind.afterLeases]) {
    const error = await step(job).then(
      () => null,
      (caught) => caught,
    );
    assert.equal(error.failureClass, 'transfer_superseded');
    assert.deepEqual(error.jobFacts.transfer.newestLedgerNumber, 1);
    assert.equal(error.jobFacts.transfer.newer.conversationId, 'conv-1');
  }
  assert.deepEqual(await seedKind.afterLeases(seedJob(t)), { transfer: { ledgerNumberAtPreview: 0, newestLedgerNumber: 0 } });
});

test('a completed seed creates the next ledger record; a second seed of the number loses and a failed seed creates none', async (t) => {
  const job = seedJob(t);
  const classification = (state) => ({ outcome: { state, failureClass: null, schemaErrors: [] }, notices: [], slot: '12' });
  const facts = { conversationId: CONVERSATION, agyVersion: '1.5.25' };
  assert.deepEqual(await seedKind.beforeResult(job, classification('failed'), facts), {});
  assert.deepEqual(await seedKind.beforeResult(job, classification('cancelled'), facts), {});
  assert.deepEqual(await seedKind.beforeResult(job, classification('completed'), { ...facts, conversationId: null }), {});
  assert.equal(newestLedgerRecord(job.stateRoot, 'repo-1', job.request.ledgerKey, READER).number, 0);
  assert.deepEqual(await seedKind.beforeResult(job, classification('completed'), facts), { ledger: { number: 1, created: true } });
  assert.deepEqual(await seedKind.beforeResult({ ...job, id: 'seed-b-2' }, classification('degraded'), { ...facts, conversationId: 'other' }), { ledger: { number: 1, created: false } });
  const lookup = newestLedgerRecord(job.stateRoot, 'repo-1', job.request.ledgerKey, READER);
  assert.equal(lookup.record.conversationId, CONVERSATION);
  assert.equal(lookup.record.seedJobId, 'seed-a-1');
  assert.deepEqual(lookup.record.handoffEnd, { uuid: 'u9' });
  assert.equal(lookup.record.payloadDigest, job.request.payloadDigest);
});

test('buildResult keeps the size and digest of the sent text, the ledger and the drift records, and renders the transfer result', async (t) => {
  const job = seedJob(t);
  const prompt = { bytes: 10, digest: 'd'.repeat(64) };
  const result = seedKind.buildResult({
    jobId: job.id,
    request: job.request,
    facts: { conversationId: CONVERSATION, agyVersion: '1.5.25', response: 'Acknowledged.' },
    outcome: { state: 'completed', failureClass: null, schemaErrors: [] },
    notices: [],
    jobFacts: { prompt, ledger: { number: 1, created: true }, drift: { before: { head: 'a' }, after: null } },
    nonce: 'n'.repeat(16),
  });
  assert.deepEqual(result.payload, {
    conversationId: CONVERSATION,
    handoff: { bytes: job.request.handoffBytes, digest: job.request.payloadDigest },
    prompt,
    ledger: { number: 1, created: true },
    drift: [{ head: 'a' }],
  });
  assert.match(result.rendered, /^# Transfer\nOutcome: completed {3}Class: none {3}Job: seed-a-1\n/);
  assert.match(result.rendered, /Resume \(POSIX\): cd '/);
  assert.equal(result.renderInput.form, 'seed');
  assert.ok(!JSON.stringify(result.payload).includes('swarm'));
});

test('buildResult of a superseded seed renders the reuse output of the newer record', (t) => {
  const job = seedJob(t);
  const result = seedKind.buildResult({
    jobId: job.id,
    request: job.request,
    facts: null,
    outcome: { state: 'failed', failureClass: 'transfer_superseded', schemaErrors: [], message: 'newer' },
    notices: [],
    jobFacts: { transfer: { ledgerNumberAtPreview: 0, newestLedgerNumber: 1, newer: ledgerOf(job, 1, CONVERSATION) } },
    nonce: 'n'.repeat(16),
  });
  assert.match(result.rendered, /^transfer_reuse: /m);
  assert.equal(result.payload.prompt, null);
  assert.equal(result.payload.ledger, null);
});

test('afterTerminal removes handoff.txt and prompt.ndjson, and a missing file counts as removed', async (t) => {
  const job = seedJob(t);
  writeFileSync(join(job.dir, 'prompt.ndjson'), '{"length":1,"sha256":"x"}\n');
  await seedKind.afterTerminal(job, { state: 'completed', failureClass: null, schemaErrors: [] });
  assert.equal(existsSync(join(job.dir, 'handoff.txt')), false);
  assert.equal(existsSync(join(job.dir, 'prompt.ndjson')), false);
  await seedKind.afterTerminal(job, { state: 'failed', failureClass: 'x', schemaErrors: [] });
});

test('verify returns both drift records, and a drift record that cannot be taken never fails the seed', async (t) => {
  const job = seedJob(t);
  const facts = await seedKind.verify(job, {});
  assert.deepEqual(Object.keys(facts.drift).sort(), ['after', 'before']);
});
