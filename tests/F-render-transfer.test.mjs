// SPDX-License-Identifier: Apache-2.0
/** @file Checks the transfer views: the preview without transcript text and the seed and reuse results with their resume and clean lines. */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { text as disclosureText } from '../plugins/agy/scripts/lib/disclosure.mjs';
import { handoffSummaryOf, renderTransferPreview, renderTransferResult } from '../plugins/agy/scripts/lib/render-transfer.mjs';
import { VIEWS } from '../plugins/agy/scripts/lib/render.mjs';
import { forAll, randomString } from './generators.mjs';

const NONCE = '0123456789abcdef';
const CONVERSATION = '00000000-0000-4000-8000-0000000000aa';

const counts = (overrides = {}) => ({
  keptTurns: 12,
  totalTurns: 15,
  droppedByBudget: 3,
  handoffBytes: 40_000,
  payloadBytes: 38_912,
  truncatedTurns: 1,
  redactions: { service_token: 2, email_address: 1, home_folder: 4 },
  recordTypes: { summary: 2, 'file-history-snapshot': 1, '<odd type>': 1 },
  blockTypes: { tool_result: 5, thinking: 2 },
  flagged: { isMeta: 1, isSidechain: 0 },
  unreadableLines: 0,
  lag: false,
  endMarkerFound: true,
  gapReport: ['3 older turns are left out.'],
  ...overrides,
});

const pending = (overrides = {}) => ({
  schemaVersion: 1,
  transferId: 'f'.repeat(32),
  sessionId: 's',
  sourceSessionId: 'x',
  sourcePath: '/config/projects/-repo/x.jsonl',
  sourceBytes: 1000,
  handoffEnd: { uuid: 'u' },
  payloadDigest: 'a'.repeat(64),
  counts: counts(),
  loadDisclosure: { hooksFiles: 1, mcpConfigFiles: 2, pluginManifests: 0, pluginFolders: 3, agentFiles: 4 },
  ledgerKey: 'b'.repeat(32),
  ledgerNumber: 0,
  fresh: false,
  destination: { workspaceRoot: '/work/repo', workspaceKey: 'repo-1' },
  createdAt: '2026-12-09T10:00:00.000Z',
  expiresAt: '2026-12-09T10:30:00.000Z',
  disclosureVersion: 'v',
  ...overrides,
});

const seedInput = (overrides = {}) => ({
  form: 'seed',
  jobId: 'seed-abc-123456',
  outcome: { state: 'completed', failureClass: null, schemaErrors: [] },
  conversationId: CONVERSATION,
  agyVersion: '1.5.25',
  response: 'I acknowledge the context handoff.',
  workspaceRoot: '/work/repo',
  handoff: { keptTurns: 12, bytes: 38_912, redactions: 3, gapSummary: '3 older turns left out by the budget; the transfer command was found' },
  ledger: { number: 1, created: true },
  superseded: null,
  ...overrides,
});

const ledgerRecord = (overrides = {}) => ({
  schemaVersion: 1,
  key: 'b'.repeat(32),
  number: 2,
  sourceSessionId: 'x',
  sourcePath: '/p',
  workspaceRoot: "/work/it's repo",
  conversationId: CONVERSATION,
  handoffEnd: { uuid: 'u' },
  payloadDigest: 'a'.repeat(64),
  agyVersion: '1.5.25',
  seedJobId: 'seed-old-1',
  consentedAt: '2026-12-08T10:00:00.000Z',
  createdAt: '2026-12-08T10:01:00.000Z',
  ...overrides,
});

const unquotePosix = (quoted) => quoted.slice(1, -1).replaceAll("'\\''", "'");
const unquotePowerShell = (quoted) => quoted.slice(1, -1).replaceAll("''", "'");

const resumeRoots = (output) => {
  const posix = output.match(/^Resume \(POSIX\): cd ('(?:[^']|'\\'')*') && agy --conversation (\S+)$/m);
  const shell = output.match(/^Resume \(PowerShell\): Set-Location -LiteralPath ('(?:[^']|'')*'); agy --conversation (\S+)$/m);
  return posix ? { posix: unquotePosix(posix[1]), powershell: shell ? unquotePowerShell(shell[1]) : null, ids: [posix[2], ...(shell ? [shell[2]] : [])] } : null;
};

test('the views are registered for the transfer preview and result', () => {
  assert.equal(VIEWS['transfer-preview'], renderTransferPreview);
  assert.equal(VIEWS['transfer-result'], renderTransferResult);
});

test('the preview shows the counts, the load disclosure, the file path and the disclosure in the design form', () => {
  const output = renderTransferPreview({ record: pending(), handoffPath: '/state/pending/f.txt', disclosure: disclosureText('transfer') }, NONCE);
  const lines = output.split('\n');
  assert.equal(lines[0], '# Transfer preview');
  assert.equal(lines[1], `Transfer: ${'f'.repeat(32)}   Expires: 2026-12-09T10:30:00.000Z`);
  assert.equal(lines[2], 'Destination: a new agy conversation in /work/repo');
  assert.match(lines[3], /^Handoff: 12 of 15 turns, 38\.0 KiB of 256 KiB; 3 older turns left out by the budget; 1 messages cut to 16 KiB$/);
  assert.equal(lines[4], 'Redactions: 2 service_token, 1 email_address; the home folder appears as ~');
  assert.equal(lines[5], 'Left out: records 1 file-history-snapshot, 1 other, 2 summary; blocks 2 thinking, 5 tool_result; flagged records 1 isMeta; 0 unreadable lines');
  assert.equal(lines[6], 'End of history: the transfer command was found');
  assert.match(lines[7], /^The seed loads every customization of this repository: 1 hooks\.json files, 2 MCP configuration files, 0 plugin manifests, 3 plugin folders and 4 agent files\./);
  assert.match(lines[8], /^Repository rules, instruction files and skills can load/);
  assert.equal(lines[9], 'Full handoff, exactly as agy receives it: /state/pending/f.txt');
  assert.ok(output.endsWith(disclosureText('transfer')));
});

test('the preview names a missing end marker, write lag and unavailable load counts', () => {
  const output = renderTransferPreview(
    { record: pending({ counts: counts({ endMarkerFound: false, lag: true }), loadDisclosure: null }), handoffPath: '/p', disclosure: 'd\n' },
    NONCE,
  );
  assert.match(output, /End of history: the end marker was not found; the newest turns can be missing; the last transcript line was incomplete/);
  assert.match(output, /counts of its hooks\.json files, MCP configuration files, plugin manifests, plugin folders and agent files are unavailable/);
});

test('a completed seed shows the conversation, the response and resume lines that parse back to the root', () => {
  for (const root of ['/work/repo', "/work/it's repo", '/work/a b/$HOME/`x`']) {
    const output = renderTransferResult(seedInput({ workspaceRoot: root }), NONCE);
    const parsed = resumeRoots(output);
    assert.deepEqual(parsed, { posix: root, powershell: root, ids: [CONVERSATION, CONVERSATION] });
    const begin = output.indexOf(`BEGIN AGY OUTPUT ${NONCE}`);
    const end = output.indexOf(`END AGY OUTPUT ${NONCE}`);
    assert.ok(begin > 0 && begin < output.indexOf('Resume (POSIX)') && output.indexOf('Resume (PowerShell)') < end);
    assert.ok(output.indexOf('I acknowledge the context handoff.') > begin);
    assert.match(output, /- agy shows one seeded turn, not the original turns of this session\./);
    assert.match(output, /- The resumed conversation runs under your own agy settings and modes, not under the seed profile\./);
    assert.doesNotMatch(output, /agy conversations clean/);
  }
});

test('generated roots without control characters always parse back from both resume lines', () => {
  forAll(300, 77, (random) => {
    const root = `/${randomString(random, "ab c'\"$`;&|\\()!*?-_.", 30)}`;
    assert.deepEqual(resumeRoots(renderTransferResult(seedInput({ workspaceRoot: root, outcome: { state: 'degraded', failureClass: 'soft_denied', schemaErrors: [] } }), NONCE)), {
      posix: root,
      powershell: root.includes('\\') ? null : root,
      ids: root.includes('\\') ? [CONVERSATION] : [CONVERSATION, CONVERSATION],
    });
  });
});

test('a root with a control character or a line break gets no resume line and a notice', () => {
  for (const root of ['/work/a\nb', '/work/a\u0007b', '/work/a b']) {
    const output = renderTransferResult(seedInput({ workspaceRoot: root }), NONCE);
    assert.equal(resumeRoots(output), null);
    assert.match(output, /no resume line is shown/);
  }
});

test('a failed seed shows its conversation id and the clean command and no resume line', () => {
  const output = renderTransferResult(seedInput({ outcome: { state: 'failed', failureClass: 'seed_tool_action', schemaErrors: [] }, ledger: null }), NONCE);
  assert.match(output, new RegExp(`Conversation: ${CONVERSATION}`));
  assert.match(output, new RegExp(`agy conversations clean ${CONVERSATION} --yes`));
  assert.equal(resumeRoots(output), null);
  assert.match(output, /Outcome: failed {3}Class: seed_tool_action {3}Job: seed-abc-123456/);
  assert.match(output, /agy ran a tool step during the seed/);
});

test('a seed cancelled after init shows its conversation id and neither a resume line nor the clean command', () => {
  const output = renderTransferResult(seedInput({ outcome: { state: 'cancelled', failureClass: null, schemaErrors: [] }, ledger: null }), NONCE);
  assert.match(output, new RegExp(`Conversation: ${CONVERSATION}`));
  assert.equal(resumeRoots(output), null);
  assert.doesNotMatch(output, /conversations clean/);
});

test('a failed seed without a conversation id shows no block line about a conversation', () => {
  const output = renderTransferResult(seedInput({ outcome: { state: 'failed', failureClass: 'preparation_failed', schemaErrors: [], message: 'The handoff changed.' }, conversationId: null, response: null, ledger: null }), NONCE);
  assert.doesNotMatch(output, /BEGIN AGY OUTPUT/);
  assert.match(output, /The handoff changed\./);
});

test('a completed seed whose ledger create lost keeps its resume lines and adds the clean command and a notice', () => {
  const output = renderTransferResult(seedInput({ ledger: { number: 1, created: false } }), NONCE);
  assert.ok(resumeRoots(output));
  assert.match(output, /agy conversations clean/);
  assert.match(output, /Another seed of this session recorded its conversation first/);
});

test('the reuse output names the conversation, its resume lines, the newer turns and --fresh', () => {
  const output = renderTransferResult({ form: 'reuse', reuse: { record: ledgerRecord(), newerTurns: 4 } }, NONCE);
  assert.match(output, /^transfer_reuse: /m);
  assert.deepEqual(resumeRoots(output), { posix: "/work/it's repo", powershell: "/work/it's repo", ids: [CONVERSATION, CONVERSATION] });
  assert.match(output, /Newer turns since that transfer: 4/);
  assert.match(output, /\/agy:transfer --fresh/);
  assert.match(renderTransferResult({ form: 'reuse', reuse: { record: ledgerRecord(), newerTurns: null } }, NONCE), /Newer turns since that transfer: unknown/);
  assert.match(renderTransferResult({ form: 'reuse', reuse: { record: null, newerTurns: null } }, NONCE), /cannot be read/);
});

test('a superseded seed shows the reuse output of the newer record', () => {
  const output = renderTransferResult(
    seedInput({ outcome: { state: 'failed', failureClass: 'transfer_superseded', schemaErrors: [] }, conversationId: null, superseded: { record: ledgerRecord(), newerTurns: null } }),
    NONCE,
  );
  assert.match(output, /^transfer_reuse: /m);
  assert.ok(resumeRoots(output));
});

test('a conversation id with shell characters gets neither a resume nor a clean line', () => {
  const output = renderTransferResult(seedInput({ conversationId: 'x; rm -rf /', outcome: { state: 'failed', failureClass: 'agent_error', schemaErrors: [] } }), NONCE);
  assert.doesNotMatch(output, /Resume|conversations clean/);
});

test('the handoff summary counts the redactions and names the gaps', () => {
  assert.deepEqual(handoffSummaryOf(counts()), {
    keptTurns: 12,
    bytes: 38_912,
    redactions: 7,
    gapSummary: '3 older turns left out by the budget; 1 messages cut to 16 KiB; the transfer command was found',
  });
});
