// SPDX-License-Identifier: Apache-2.0
/** @file Checks the transfer records of the job store: pending files, consent records, the ledger key and numbered ledger records. */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync, symlinkSync, utimesSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  consentExists,
  createConsent,
  createLedgerRecord,
  ledgerKey,
  newestLedgerRecord,
  pendingPaths,
  readConsent,
  readPending,
  removePending,
  writePending,
} from '../plugins/agy/scripts/lib/state-transfers.mjs';
import { prune } from '../plugins/agy/scripts/lib/state-prune.mjs';
import { openRoot } from '../plugins/agy/scripts/lib/state.mjs';
import { READER } from './fixtures/state/F-fixtures.mjs';
import { makeTempDir } from './helpers.mjs';

const KEY = 'repo-0123456789abcdef';
const ID = 'a'.repeat(32);
const LEDGER = 'b'.repeat(32);

const pendingRecord = (overrides = {}) => ({
  schemaVersion: 1,
  transferId: ID,
  sessionId: '11111111-1111-4111-8111-111111111111',
  sourceSessionId: '22222222-2222-4222-8222-222222222222',
  sourcePath: '/config/projects/-repo/22222222-2222-4222-8222-222222222222.jsonl',
  sourceBytes: 100,
  handoffEnd: { uuid: 'u1' },
  payloadDigest: 'c'.repeat(64),
  counts: { keptTurns: 1 },
  loadDisclosure: null,
  ledgerKey: LEDGER,
  ledgerNumber: 0,
  fresh: false,
  destination: { workspaceRoot: '/repo', workspaceKey: KEY },
  createdAt: '2026-12-09T10:00:00.000Z',
  expiresAt: '2026-12-09T10:30:00.000Z',
  disclosureVersion: '0123456789abcdef',
  ...overrides,
});

const ledgerRecord = (number, overrides = {}) => ({
  schemaVersion: 1,
  key: LEDGER,
  number,
  sourceSessionId: 's',
  sourcePath: '/p',
  workspaceRoot: '/repo',
  conversationId: `conv-${number}`,
  handoffEnd: null,
  payloadDigest: 'c'.repeat(64),
  agyVersion: '1.5.25',
  seedJobId: 'seed-x',
  consentedAt: '2026-12-09T10:00:00.000Z',
  createdAt: '2026-12-09T10:01:00.000Z',
  ...overrides,
});

test('the ledger key hashes the source session, a NUL byte and the workspace root', () => {
  const expected = createHash('sha256').update('session\u0000/repo').digest('hex').slice(0, 32);
  assert.equal(ledgerKey('session', '/repo'), expected);
  assert.notEqual(ledgerKey('session', '/repo'), ledgerKey('session', '/repo2'));
  assert.notEqual(ledgerKey('sessio', 'n/repo'), ledgerKey('session', '/repo'));
});

test('writePending creates both files with mode 0600 and readPending reads the record back', (t) => {
  const root = makeTempDir(t);
  const paths = writePending(root, KEY, pendingRecord(), 'the exact prompt\n');
  assert.deepEqual(paths, pendingPaths(root, KEY, ID));
  assert.equal(readFileSync(paths.handoff, 'utf8'), 'the exact prompt\n');
  if (process.platform !== 'win32') {
    assert.equal(statSync(paths.handoff).mode & 0o777, 0o600);
    assert.equal(statSync(paths.record).mode & 0o777, 0o600);
  }
  assert.deepEqual(readPending(root, KEY, ID, READER), pendingRecord());
  assert.throws(() => writePending(root, KEY, pendingRecord(), 'again'), /exists already/);
});

test('readPending refuses a malformed id, a link, a bad schema and an id that names another record', (t) => {
  const root = makeTempDir(t);
  assert.equal(readPending(root, KEY, '../x', READER), null);
  assert.equal(readPending(root, KEY, ID, READER), null);
  const paths = pendingPaths(root, KEY, ID);
  mkdirSync(join(root, 'workspaces', KEY, 'transfers', 'pending'), { recursive: true });
  writeFileSync(join(root, 'elsewhere.json'), JSON.stringify(pendingRecord()));
  symlinkSync(join(root, 'elsewhere.json'), paths.record);
  assert.equal(readPending(root, KEY, ID, READER), null);
  const other = 'd'.repeat(32);
  writeFileSync(pendingPaths(root, KEY, other).record, JSON.stringify(pendingRecord()));
  assert.equal(readPending(root, KEY, other, READER), null);
  assert.throws(() => pendingPaths(root, KEY, 'not-an-id'), /32 hex/);
});

test('removePending removes both files and treats a missing file as removed', (t) => {
  const root = makeTempDir(t);
  const paths = writePending(root, KEY, pendingRecord(), 'x');
  assert.deepEqual(removePending(root, KEY, ID), [paths.handoff, paths.record]);
  assert.deepEqual(removePending(root, KEY, ID), []);
});

test('a consent record exists once: the second create of one transfer loses', (t) => {
  const root = makeTempDir(t);
  const consent = { schemaVersion: 1, transferId: ID, sessionId: 's', at: '2026-12-09T10:05:00.000Z', payloadDigest: 'c'.repeat(64) };
  assert.equal(consentExists(root, KEY, ID, READER), false);
  assert.equal(readConsent(root, KEY, ID, READER), null);
  assert.equal(createConsent(root, KEY, consent), true);
  assert.equal(createConsent(root, KEY, { ...consent, at: 'later' }), false);
  assert.deepEqual(readConsent(root, KEY, ID, READER), consent);
  assert.equal(consentExists(root, KEY, ID, READER), true);
});

test('the newest ledger number is current, and a taken number is never retried', (t) => {
  const root = makeTempDir(t);
  assert.deepEqual(newestLedgerRecord(root, KEY, LEDGER, READER), { number: 0, record: null });
  assert.equal(createLedgerRecord(root, KEY, ledgerRecord(1)), true);
  assert.equal(createLedgerRecord(root, KEY, ledgerRecord(1, { conversationId: 'other' })), false);
  assert.equal(createLedgerRecord(root, KEY, ledgerRecord(2)), true);
  const lookup = newestLedgerRecord(root, KEY, LEDGER, READER);
  assert.equal(lookup.number, 2);
  assert.equal(lookup.record.conversationId, 'conv-2');
  assert.throws(() => createLedgerRecord(root, KEY, ledgerRecord(0)), /positive integer/);
  assert.throws(() => newestLedgerRecord(root, KEY, '../x', READER), /32 hex/);
});

test('a damaged newest ledger record still counts its number, with no record', (t) => {
  const root = makeTempDir(t);
  createLedgerRecord(root, KEY, ledgerRecord(1));
  const dir = join(root, 'workspaces', KEY, 'transfers', 'ledger', LEDGER);
  writeFileSync(join(dir, '2.json'), '{broken');
  writeFileSync(join(dir, 'notes.txt'), 'ignored');
  assert.deepEqual(newestLedgerRecord(root, KEY, LEDGER, READER), { number: 2, record: null });
});

test('four processes that create one ledger number at once leave exactly one winner', async (t) => {
  const root = makeTempDir(t);
  const moduleUrl = new URL('../plugins/agy/scripts/lib/state-transfers.mjs', import.meta.url).href;
  const script = (i) => {
    const record = JSON.stringify(ledgerRecord(1, { conversationId: `c${i}` }));
    return `import(${JSON.stringify(moduleUrl)}).then((m) => process.stdout.write(String(m.createLedgerRecord(${JSON.stringify(root)}, '${KEY}', ${record}))));`;
  };
  const outputs = await Promise.all(
    Array.from({ length: 4 }, (_, i) => new Promise((resolve) => {
      const child = spawn(process.execPath, ['-e', script(i)], { stdio: ['ignore', 'pipe', 'inherit'] });
      let out = '';
      child.stdout.on('data', (chunk) => { out += chunk; });
      child.on('close', () => resolve(out));
    })),
  );
  assert.equal(outputs.filter((out) => out === 'true').length, 1);
  assert.equal(outputs.filter((out) => out === 'false').length, 3);
});

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;

const age = (path, ms) => {
  const at = new Date(Date.now() - ms);
  utimesSync(path, at, at);
};

test('Retention: the prune removes pending files after 30 min, consents after 30 days and ledger records beyond the newest two or 90 days', (t) => {
  const root = makeTempDir(t);
  openRoot(root, { create: true });
  const fresh = 'd'.repeat(32);
  writePending(root, KEY, pendingRecord(), 'old handoff');
  writePending(root, KEY, pendingRecord({ transferId: fresh }), 'new handoff');
  for (const path of Object.values(pendingPaths(root, KEY, ID))) age(path, 31 * MINUTE_MS);
  const consent = (transferId) => ({ schemaVersion: 1, transferId, sessionId: 's', at: '2026-12-09T10:05:00.000Z', payloadDigest: 'c'.repeat(64) });
  createConsent(root, KEY, consent(ID));
  createConsent(root, KEY, consent(fresh));
  const consents = join(root, 'workspaces', KEY, 'transfers', 'consents');
  age(join(consents, `${ID}.json`), 31 * DAY_MS);
  for (const number of [1, 2, 3]) createLedgerRecord(root, KEY, ledgerRecord(number));
  const stale = 'e'.repeat(32);
  for (const number of [1, 2]) createLedgerRecord(root, KEY, ledgerRecord(number, { key: stale }));
  const ledger = join(root, 'workspaces', KEY, 'transfers', 'ledger');
  for (const number of [1, 2]) age(join(ledger, stale, `${number}.json`), 91 * DAY_MS);
  const outcome = prune(root, KEY, Date.now());
  assert.deepEqual(outcome.skipped, []);
  const gone = (path) => !existsSync(path);
  assert.ok(Object.values(pendingPaths(root, KEY, ID)).every(gone), 'the expired pending record and handoff file left');
  assert.ok(!Object.values(pendingPaths(root, KEY, fresh)).some(gone), 'a fresh pending pair stays');
  assert.ok(gone(join(consents, `${ID}.json`)) && !gone(join(consents, `${fresh}.json`)), 'only the consent older than 30 days left');
  assert.deepEqual([1, 2, 3].map((number) => existsSync(join(ledger, LEDGER, `${number}.json`))), [false, true, true], 'the newest two ledger records of a key stay');
  assert.ok([1, 2].every((number) => gone(join(ledger, stale, `${number}.json`))), 'a key whose newest record is older than 90 days loses every record');
  assert.equal(outcome.removed.filter((removal) => removal.kind === 'ledger-record').length, 3);
});
