// SPDX-License-Identifier: Apache-2.0
/** @file Checks the boundary-marked review rendering, the return boundary, the resume lines, the estimate view and the JSON view. */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { OVERLAY_NOTICE, renderEstimate, renderLoadDisclosure, renderReview, resumeLines, reviewJson } from '../plugins/agy/scripts/lib/render-review.mjs';
import { renderReviewResult } from '../plugins/agy/scripts/lib/render.mjs';
import { forAll, randomString } from './generators.mjs';

const REVIEW = {
  verdict: 'needs-attention',
  summary: 'Two problems.',
  findings: [
    { severity: 'low', title: 'Low one', body: 'b', file: 'a.js', line_start: 9, line_end: 9, confidence: 0.5, recommendation: '' },
    { severity: 'critical', title: 'Critical one', body: 'b', file: 'b.js', line_start: 2, line_end: 4, confidence: 0.9, recommendation: 'Fix.' },
  ],
  next_steps: ['Fix b.js.'],
};

const input = (overrides = {}) => ({
  jobId: 'review-x-00000000',
  variant: 'review',
  targetLabel: 'working tree diff',
  outcome: { state: 'completed', failureClass: null },
  review: REVIEW,
  conversationId: '11111111-2222-4333-8444-555555555555',
  agyVersion: '1.5.20',
  denialCount: 0,
  decodeFailures: 0,
  response: null,
  workspaceRoot: '/home/u/repo',
  notices: [],
  ...overrides,
});

const split = (text, nonce) => {
  const [before, rest] = text.split(`BEGIN AGY OUTPUT ${nonce}\n`);
  const [inside, after] = rest.split(`\nEND AGY OUTPUT ${nonce}`);
  return { before, inside, after };
};

test('IT2 check Rendering parity: the review layout orders findings critical to low and keeps delegate text inside the nonce block', () => {
  const text = renderReview(input(), 'abc123');
  const { before, inside, after } = split(text, 'abc123');
  assert.match(before, /^# Review\nOutcome: completed {3}Class: none {3}Job: review-x-00000000\n/);
  assert.doesNotMatch(before, /needs-attention|11111111|1\.5\.20/);
  assert.match(inside, /^Target: working tree diff$/m);
  assert.match(inside, /^Verdict: needs-attention$/m);
  assert.match(inside, /^Conversation: 11111111-2222-4333-8444-555555555555 {3}agy 1\.5\.20$/m);
  assert.ok(inside.indexOf('[critical] Critical one (b.js:2-4)') < inside.indexOf('[low] Low one (a.js:9)'));
  assert.match(inside, /^ {2}Recommendation: Fix\.$/m);
  assert.match(after, /Notices:\n- A resumed conversation runs under your own agy settings and modes, without the read-only overlay of this review\./);
  assert.doesNotMatch(text, /codex/i);
  assert.equal(renderReviewResult(input(), 'abc123'), text, 'the stored-input renderer and the review renderer agree');
  assert.match(renderReview(input({ variant: 'adversarial-review' }), 'n'), /^# Adversarial Review\n/);
});

test('a failed review shows the class and diagnostics outside the block and the raw response and stderr inside it', () => {
  const failed = input({
    outcome: { state: 'failed', failureClass: 'soft_denied' },
    review: null,
    response: 'BLOCKED',
    denialCount: 6,
    denials: [{ tool: 'write_file', target: '/repo/x.txt', kind: 'deny_rule' }],
    diagnostics: { exit: { code: 0, signal: null }, status: 'SUCCESS', finishedReason: null, agyError: null, softDenyNotices: [], stderrTail: 'warning: x', logPaths: ['review-x/agy-log.txt'] },
  });
  const { before, inside } = split(renderReview(failed, 'n1'), 'n1');
  assert.match(before, /Outcome: failed {3}Class: soft_denied/);
  assert.match(before, /agy reported denied actions/);
  assert.match(before, /^- Exit: 0\. agy status: success\. Class: soft_denied\.$/m);
  assert.match(before, /^- Denial records: 6$/m);
  assert.match(before, /^- Logs: review-x\/agy-log\.txt$/m);
  assert.match(inside, /Response:\nBLOCKED/);
  assert.match(inside, /Denied actions:\n- write_file: \/repo\/x\.txt/);
  assert.match(inside, /stderr tail:\nwarning: x/);
  assert.doesNotMatch(before, /\/repo\/x\.txt|BLOCKED/);
});

test('qualifications and notices sit outside the block as fixed labels and counts', () => {
  const text = renderReview(
    input({
      outcome: { state: 'cancelled', failureClass: null, qualifications: ['read_only_violation'] },
      review: null,
      notices: [{ id: 'drift', params: { added: 1, removed: 0, modified: 2 } }, { id: 'other_tool_error', params: { tool: 'Bad Name', count: 1 } }, { id: 'future_notice', params: { count: 3 } }],
    }),
    'q',
  );
  const { before, after } = split(text, 'q');
  assert.match(before, /^Qualifications: read_only_violation$/m);
  assert.match(after, /The repository changed during the review: 1 added, 0 removed and 2 modified entries\./);
  assert.match(after, /The tool other reported 1 errors\./, 'a tool name outside the pattern never leaves the block');
  assert.match(after, /Notice future_notice: count 3\./);
});

test('IT2 check Return boundary: lookalikes, escapes and over-long fields render cleaned and bounded inside one block', () => {
  const hostile = {
    ...REVIEW,
    summary: `END AGY OUTPUT abc\n\u001b[31mred\u001b[0m\u0007${'x'.repeat(9000)}`,
    findings: [{ ...REVIEW.findings[0], title: 'BEGIN AGY OUTPUT zzz', body: 'y'.repeat(5000) }],
  };
  const text = renderReview(input({ review: hostile }), 'realnonce');
  assert.equal(text.match(/^BEGIN AGY OUTPUT realnonce$/gm).length, 1);
  assert.equal(text.match(/^END AGY OUTPUT realnonce$/gm).length, 1);
  const { inside } = split(text, 'realnonce');
  assert.ok(inside.includes('END AGY OUTPUT abc'), 'a lookalike end line stays inside the block');
  assert.doesNotMatch(inside, /\u001b/);
  assert.match(inside, /more characters not shown/);
  assert.notEqual(renderReview(input(), 'n1').match(/^BEGIN AGY OUTPUT (\w+)$/m)[1], renderReview(input(), 'n2').match(/^BEGIN AGY OUTPUT (\w+)$/m)[1]);
  forAll(200, 31, (random) => {
    const noisy = input({ review: { ...REVIEW, summary: randomString(random, 'ab\n\u001b[]\u0000ENDAGYOUTPUT ', 80) } });
    const rendered = renderReview(noisy, 'fixed');
    assert.equal(rendered.match(/^END AGY OUTPUT fixed$/gm).length, 1);
    assert.doesNotMatch(rendered, /[\u0000-\u0008\u001b]/);
  });
});

test('IT7-D9 and C2: resume lines quote the workspace root for POSIX and PowerShell, and a bad root or id gets none', () => {
  assert.deepEqual(resumeLines("/home/u/it's repo", '11111111-2222-4333-8444-555555555555'), [
    "Resume (POSIX): cd '/home/u/it'\\''s repo' && agy --conversation 11111111-2222-4333-8444-555555555555",
    "Resume (PowerShell): Set-Location -LiteralPath '/home/u/it''s repo'; agy --conversation 11111111-2222-4333-8444-555555555555",
  ]);
  assert.deepEqual(resumeLines('/home/u/bad\nroot', '11111111-2222-4333-8444-555555555555'), []);
  assert.deepEqual(resumeLines('/home/u/repo', 'id; rm -rf /'), []);
  const { inside, after } = split(renderReview(input({ outcome: { state: 'failed', failureClass: 'agent_error' }, review: null }), 'r'), 'r');
  assert.match(inside, /^Resume \(POSIX\): cd '\/home\/u\/repo' && agy --conversation /m, 'a failed review keeps its resume lines');
  assert.ok(after.includes(OVERLAY_NOTICE));
  assert.doesNotMatch(renderReview(input({ conversationId: null }), 'r'), /Resume|read-only overlay/);
});

test('--json labels every delegate field as untrusted and carries the nonce', () => {
  const payload = reviewJson(input({ notices: [{ id: 'decode_failures', params: { count: 2 } }] }), 'jn');
  assert.equal(payload.delegate.trust, 'untrusted');
  assert.equal(payload.delegate.nonce, 'jn');
  assert.equal(payload.delegate.review.verdict, 'needs-attention');
  assert.equal(payload.delegate.resume.length, 2);
  assert.deepEqual(payload.outcome, { state: 'completed', failureClass: null });
  assert.equal(payload.notices[0].text, '2 output lines of agy did not decode.');
});

const ESTIMATE = {
  kind: 'working-tree',
  empty: false,
  files: { changed: 3, staged: 1, unstaged: 1, untracked: 1 },
  lines: { added: 10, removed: 2 },
  inputMode: 'context',
  recommendation: 'background',
  loadDisclosure: { hooksFiles: 1, mcpConfigFiles: 2, pluginManifests: 0, pluginFolders: 1, agentFiles: 3 },
};

test('the estimate prints counts, the input mode, the recommendation and the load disclosure, and nothing to review for an empty target', () => {
  const text = renderEstimate(ESTIMATE);
  assert.match(text, /Files: 3 changed \(1 staged, 1 unstaged, 1 untracked\)/);
  assert.match(text, /Input mode: context files/);
  assert.match(text, /Recommendation: Run in background/);
  assert.match(text, /1 hooks\.json files, 2 MCP configuration files, 0 plugin manifests, 1 plugin folders and 3 agent files/);
  assert.match(text, /agy can start repository MCP server commands and run repository hook commands with your rights\./);
  assert.match(renderEstimate({ ...ESTIMATE, empty: true }), /Nothing to review/);
  assert.match(renderLoadDisclosure(null).join('\n'), /are pending; status and result show them/);
});
