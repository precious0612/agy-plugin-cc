// SPDX-License-Identifier: Apache-2.0
/** @file Checks the result view of a gate job: the decision, the verdict, the window, the resume lines and the overlay notice. */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { OVERLAY_NOTICE, renderGateResult, resumeLines } from '../plugins/agy/scripts/lib/render-gate.mjs';
import { forAll, randomString } from './generators.mjs';

const NONCE = 'abc123abc123abc1';
const NONE = { head: [], block: [], notices: [] };

const record = (fields = {}) => ({
  jobId: 'gate-1',
  outcome: { state: 'completed', failureClass: null, schemaErrors: [] },
  facts: { conversationId: '00000000-0000-4000-8000-000000000001' },
  renderInput: {
    jobId: 'gate-1',
    outcome: { state: 'completed', failureClass: null, schemaErrors: [] },
    decision: null,
    verdict: { decision: 'BLOCK', reason: 'The loop omits n.', paths: ['src/calc.js', 'other.md'] },
    groundedPaths: ['src/calc.js'],
    denials: [{ label: 'user ask rule' }],
    window: { pathCount: 2, baseCommit: 'b'.repeat(40) },
    conversationId: '00000000-0000-4000-8000-000000000001',
    workspaceRoot: "/work/it's here",
    systemMessage: null,
  },
  gateDecision: { schemaVersion: 1, decision: 'block', source: 'verdict', failureClass: null, systemMessage: 'agy review gate: BLOCK after 12 s, job gate-1. Claude continues with the reason.', windowHash: 'h', at: '2026-12-10T10:00:00.000Z' },
  ...fields,
});

test('IT7 Result content (gate): decision, verdict, window, resume lines and the overlay notice', () => {
  const text = renderGateResult(record(), { id: 'gate-1' }, NONCE, NONE);
  const lines = text.trimEnd().split('\n');
  assert.equal(lines[0], '# Review Gate');
  assert.equal(lines[1], 'Outcome: completed   Class: none   Job: gate-1   Decision: block');
  const begin = lines.indexOf(`BEGIN AGY OUTPUT ${NONCE}`);
  const end = lines.indexOf(`END AGY OUTPUT ${NONCE}`);
  const block = lines.slice(begin + 1, end);
  assert.deepEqual(block, [
    'Conversation: 00000000-0000-4000-8000-000000000001',
    'Verdict: BLOCK',
    'Reason: The loop omits n.',
    'Paths: src/calc.js',
    `Window: 2 paths, base commit ${'b'.repeat(40)}`,
    "Resume (POSIX): cd '/work/it'\\''s here' && agy --conversation 00000000-0000-4000-8000-000000000001",
    "Resume (PowerShell): Set-Location -LiteralPath '/work/it''s here'; agy --conversation 00000000-0000-4000-8000-000000000001",
  ]);
  assert.deepEqual(lines.slice(end + 1), ['Notices:', '- agy review gate: BLOCK after 12 s, job gate-1. Claude continues with the reason.', `- ${OVERLAY_NOTICE}`]);
});

test('the gate view keeps the shared additions and never repeats their resume lines or notices', () => {
  const additions = { head: ['Owner: this session', 'Follow-up lineage: this job'], block: ['Run: agy 1.5.25', 'Resume (POSIX): shared'], notices: [OVERLAY_NOTICE] };
  const text = renderGateResult(record(), { id: 'gate-1' }, NONCE, additions);
  assert.match(text, /Decision: block\nOwner: this session\nFollow-up lineage: this job\n/);
  assert.equal(text.match(/Resume \(/g).length, 1);
  assert.equal(text.split(OVERLAY_NOTICE).length, 2);
});

test('an abandoned job shows the decision none, and a root with a control character shows no resume line', () => {
  const abandoned = record({ outcome: { state: 'failed', failureClass: 'gate_abandoned', schemaErrors: [] }, gateDecision: undefined });
  assert.match(renderGateResult(abandoned, { id: 'gate-1' }, NONCE, NONE), /Decision: none/);
  const unsafe = record({ renderInput: { ...record().renderInput, workspaceRoot: '/work/bad\nroot' } });
  const text = renderGateResult(unsafe, { id: 'gate-1' }, NONCE, NONE);
  assert.doesNotMatch(text, /Resume \(/);
  assert.match(text, /- The workspace root holds a control character or a line break, so no resume line is shown\./);
});

test('resume lines parse back to the workspace root in both forms', () => {
  forAll(200, 7474, (random) => {
    const root = `/${randomString(random, "ab c'$\"`;\\", 20)}`;
    const { lines } = resumeLines('00000000-0000-4000-8000-000000000001', root);
    const posix = /^Resume \(POSIX\): cd '(.*)' && agy --conversation /.exec(lines[0])[1].replaceAll("'\\''", "'");
    assert.equal(posix, root);
    assert.equal(lines.length, root.includes('\\') ? 1 : 2, 'a POSIX root with a backslash gets no PowerShell line');
    if (lines.length === 1) return;
    const powershell = /^Resume \(PowerShell\): Set-Location -LiteralPath '(.*)'; agy --conversation /.exec(lines[1])[1].replaceAll("''", "'");
    assert.equal(powershell, root);
  });
  assert.deepEqual(resumeLines(null, '/x'), { lines: [], notices: [] });
  assert.deepEqual(resumeLines('id with space', '/x'), { lines: [], notices: [] });
});
