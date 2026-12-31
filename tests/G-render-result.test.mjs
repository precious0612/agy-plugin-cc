// SPDX-License-Identifier: Apache-2.0
/** @file Checks the result renderings: the additions inside and outside the block, the resume lines, the notices, the reaped form and the bounds. */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { guidance } from '../plugins/agy/scripts/lib/guidance.mjs';
import { jobDetail } from '../plugins/agy/scripts/lib/job-control-status.mjs';
import { RESCUE_NOTICE, renderJobOutcome, renderResult, resultAdditions } from '../plugins/agy/scripts/lib/render-result.mjs';
import { renderReviewResult } from '../plugins/agy/scripts/lib/render-review.mjs';
import { OVERLAY_NOTICE, ROOT_NOTICE, conversationLines, renderJobStatus } from '../plugins/agy/scripts/lib/render-status.mjs';
import { FAILURE_TEXT } from '../plugins/agy/scripts/lib/render-text.mjs';
import { BASE_MS, CONVERSATION, detailedView, resultRecord } from './fixtures/state/G-view-fixtures.mjs';
import { forAll, randomString } from './generators.mjs';

const AGY = Object.freeze({ finished: 'finished-marker', error: 'agy-error-marker', deny: 'soft-deny-marker', stderr: 'stderr-marker' });
const FAILURE_CLASSES = [...Object.keys(FAILURE_TEXT), 'read_only_violation', 'quota_exhausted', 'rate_limited', 'stalled', 'fanout_unverified'];

const recordFor = (kind, state, failureClass, facts = {}) =>
  resultRecord('job-x', kind, {
    state,
    failureClass,
    facts: { exit: { code: 3, signal: null }, resultStatus: 'error', finishedReason: AGY.finished, agyError: AGY.error, softDenyNotices: [AGY.deny], stderrTail: AGY.stderr, ...facts },
  });

const viewFor = (kind, record, fields = {}) =>
  detailedView({
    kind,
    state: record.outcome.state,
    failureClass: record.outcome.failureClass,
    terminal: true,
    source: 'result',
    conversationId: record.facts.conversationId,
    records: { result: record, request: fields.request ?? {} },
    ...fields,
    context: { logs: ['~/s/jobs/x/agy-log.txt', '~/s/jobs/x/stderr.log', '~/s/jobs/x/worker.log', '~/s/jobs/x/probe-log.txt'], ...fields.context },
  });

const blockOf = (text) => text.match(/^BEGIN AGY OUTPUT (\w+)\n([\s\S]*?)\nEND AGY OUTPUT \1$/m)?.[2] ?? '';

test('Result content: for every failure class the diagnostics sit outside the block and the agy strings inside it', () => {
  forAll(120, 7301, (random) => {
    const failureClass = FAILURE_CLASSES[Math.floor(random() * FAILURE_CLASSES.length)];
    const state = ['failed', 'partial', 'degraded', 'cancelled'][Math.floor(random() * 4)];
    const kind = ['review', 'task', 'seed', 'gate'][Math.floor(random() * 4)];
    const view = viewFor(kind, recordFor(kind, state, failureClass));
    const { head, block } = resultAdditions(recordFor(kind, state, failureClass), view);
    const outside = head.join('\n');
    assert.match(outside, new RegExp(`^- Exit: code 3\\. agy status: error\\. Class: ${failureClass}\\.$`, 'm'));
    assert.match(outside, /^- Logs: ~\/s\/jobs\/x\/agy-log\.txt, ~\/s\/jobs\/x\/stderr\.log, ~\/s\/jobs\/x\/worker\.log/m);
    assert.match(outside, /^- Logs: .*\/probe-log\.txt$/m, kind);
    for (const marker of Object.values(AGY)) {
      assert.ok(!outside.includes(marker), `${marker} stays out of the head`);
      assert.ok(block.join('\n').includes(marker), `${marker} sits in the block`);
    }
  });
});

test('Result content: a completed job shows no diagnostics, and every result shows the owner, follow-up and billing lines', () => {
  const record = resultRecord('job-x', 'review');
  const { head, block } = resultAdditions(record, viewFor('review', record));
  assert.deepEqual(head, ['Owner: this session', 'Follow-up lineage: this job', 'Billing route: not recorded. Tokens: 1234.']);
  assert.ok(!block.join('\n').includes('finished_reason'));
  const unreported = resultRecord('job-x', 'review', { facts: { usage: null } });
  assert.match(resultAdditions(unreported, viewFor('review', unreported)).head[2], /^Billing route: not recorded\. Tokens: not reported, the result envelope holds no usage\.$/);
});

test('QA-13 and billing fields: the run line holds every value or its explicit absence', () => {
  const record = resultRecord('job-x', 'task', { facts: { agyVersion: '1.5.25', init: { model: 'gemini-x', permissionMode: 'request-review' } } });
  const view = viewFor('task', record, { request: { effort: 'high', model: 'gemini-x' } });
  const [run] = resultAdditions(record, view).block;
  assert.equal(run, 'Run: agy 1.5.25; model gemini-x; effort high; mode not recorded; permission mode request-review; fallback warning: none recorded');
  const bare = detailedView({ terminal: true, state: 'failed', records: {} });
  assert.equal(resultAdditions({}, bare).block[0], 'Run: agy not reported, no agy run recorded; model agy default, not reported; effort agy default, not reported; mode not recorded; permission mode not reported, no init event recorded; fallback warning: none recorded');
  assert.equal(jobDetail('review', { state: { billingRoute: 'plan quota' }, result: record }).billingRoute, 'plan quota');
});

const unquotePosix = (line) => line.match(/^Resume \(POSIX\): cd '(.*)' && agy --conversation (\S+)$/s);
const unquotePowerShell = (line) => line.match(/^Resume \(PowerShell\): Set-Location -LiteralPath '(.*)'; agy --conversation (\S+)$/s);

test('Result content: resume lines parse back to the workspace root in both forms for rescue, review, gate and completed or degraded seeds', () => {
  forAll(300, 7302, (random) => {
    const root = `/${randomString(random, "abc 'é\\\"$`;&|", 24)}`;
    const kind = ['task', 'review', 'gate', 'seed'][Math.floor(random() * 4)];
    const state = kind === 'seed' ? ['completed', 'degraded'][Math.floor(random() * 2)] : 'completed';
    const { block } = conversationLines(detailedView({ kind, state, terminal: true, conversationId: CONVERSATION, context: { workspaceRoot: root } }));
    const posix = unquotePosix(block[0]);
    assert.equal(posix[1].replaceAll("'\\''", "'"), root);
    assert.equal(posix[2], CONVERSATION);
    const powershell = block.map(unquotePowerShell).find(Boolean);
    assert.equal(Boolean(powershell), !root.includes('\\'), 'a POSIX root with a backslash gets no PowerShell line');
    if (!powershell) return;
    assert.equal(powershell[1].replaceAll("''", "'"), root);
    assert.equal(powershell[2], CONVERSATION);
  });
});

test('Result content: review and gate results carry the overlay notice, rescue results the rescue notice', () => {
  const review = resultRecord('job-x', 'review');
  assert.ok(resultAdditions(review, viewFor('review', review)).notices.includes(OVERLAY_NOTICE));
  assert.ok(conversationLines(viewFor('gate', review)).notices.includes(OVERLAY_NOTICE));
  const task = resultRecord('job-x', 'task');
  const notices = resultAdditions(task, viewFor('task', task)).notices;
  assert.ok(notices.includes(RESCUE_NOTICE) && !notices.includes(OVERLAY_NOTICE));
});

test('C2: review and gate results print both resume lines', () => {
  for (const kind of ['review', 'gate']) {
    const record = resultRecord('job-x', kind);
    const lines = conversationLines(viewFor(kind, record));
    assert.equal(lines.block.length, 2, kind);
    assert.match(lines.block[0], /^Resume \(POSIX\): /);
  }
  const record = resultRecord('job-x', 'review');
  assert.match(resultAdditions(record, viewFor('review', record)).block.join('\n'), /^Resume \(PowerShell\): /m);
});

test('Result content: a failed seed shows its conversation id and the clean command, a cancelled seed only its id, neither a resume line', () => {
  const failed = conversationLines(detailedView({ kind: 'seed', state: 'failed', terminal: true, conversationId: CONVERSATION }));
  assert.deepEqual(failed.block, [`Conversation: ${CONVERSATION}`, `Clean: agy conversations clean ${CONVERSATION} --yes`]);
  const cancelled = conversationLines(detailedView({ kind: 'seed', state: 'cancelled', terminal: true, conversationId: CONVERSATION }));
  assert.deepEqual(cancelled.block, [`Conversation: ${CONVERSATION}`]);
});

test('Result content: a root with a control character or a line break gets no resume line and a notice', () => {
  for (const root of ['/work/a\nb', '/work/a\u0007b', '/work/\u009b']) {
    const lines = conversationLines(detailedView({ terminal: true, state: 'completed', conversationId: CONVERSATION, context: { workspaceRoot: root } }));
    assert.deepEqual(lines.block, []);
    assert.ok(lines.notices.includes(ROOT_NOTICE));
  }
  assert.deepEqual(conversationLines(detailedView({ conversationId: 'not-a-uuid' })).block, [], 'an id outside the UUID form gets no resume line');
});

test('Result content: a reaped job shows its evidence, its class, its logs and the no-result line', () => {
  const reap = { schemaVersion: 1, state: 'failed', failureClass: 'worker_lost', at: new Date(BASE_MS).toISOString(), evidence: { workerPid: 4242, workerAlive: false } };
  const view = detailedView({ state: 'failed', failureClass: 'worker_lost', terminal: true, source: 'reap', context: { logs: ['~/j/worker.log', '~/j/reap-agy-log.txt'] } });
  const text = renderResult(reap, view, 'aaaa0000aaaa0000', 'bbbb1111bbbb1111');
  assert.match(text, /^Status: failed \(worker_lost\)$/m);
  assert.match(text, /^No result was recorded for this job\.$/m);
  assert.match(text, /^- Exit: none, agy did not start\. agy status: none, no result line\. Class: worker_lost\.$/m);
  assert.match(text, /^- Logs: ~\/j\/reap-agy-log\.txt, ~\/j\/worker\.log$/m);
  assert.match(blockOf(text), /^Evidence: \{"workerPid":4242,"workerAlive":false\}$/m);
});

test('T4: a reaped job with an unreadable result names the file and the status command', () => {
  const reap = { schemaVersion: 1, state: 'failed', failureClass: 'result_unreadable', at: new Date(BASE_MS).toISOString(), evidence: { workerPid: 4242, workerAlive: false } };
  const view = detailedView({ state: reap.state, failureClass: reap.failureClass, terminal: true, source: 'reap' });
  const text = renderResult(reap, view, 'aaaa0000aaaa0000', 'bbbb1111bbbb1111');
  assert.match(text, /result\.json/);
  assert.ok(text.includes(`/agy:status ${view.id}`));
  assert.ok(FAILURE_TEXT.result_unreadable.includes('/agy:status <job id>'));
  assert.ok(!text.includes('No result was recorded for this job.'));
  assert.ok(!text.includes('<job id>'));
  const outcome = renderJobOutcome(view);
  assert.ok(outcome.includes(`/agy:status ${view.id}`));
  assert.ok(!outcome.includes('<job id>'));
  const advice = guidance('result_unreadable').text;
  assert.ok(!advice.includes('<job id>'));
  assert.match(advice, /result\.json.*folder.*\/agy:status.*job id.*log.*Try again\.$/);
});

test('IT3-O21: a reaped result lists the survivors of reap-drain.json inside its block', () => {
  const view = detailedView({ state: 'failed', failureClass: 'worker_lost', terminal: true, source: 'reap', context: { survivors: ['pid 77 node (tool)', 'pid 78 sh (unverified)'] } });
  const { block } = resultAdditions({ evidence: {} }, view);
  assert.ok(block.includes('Survivors: pid 77 node (tool); pid 78 sh (unverified)'));
});

test('Result content: the result renders the review again in its own block, then the additions in a block with a second nonce', () => {
  const renderInput = { jobId: 'job-x', targetLabel: 'the working tree', outcome: { state: 'completed', failureClass: null }, review: { verdict: 'approve', summary: 'ok', findings: [], next_steps: [] }, conversationId: CONVERSATION, agyVersion: '1.5.25', denialCount: 0, decodeFailures: 0, response: null, workspaceRoot: '/work/repo' };
  const record = { ...resultRecord('job-x', 'review'), renderInput };
  const text = renderResult(record, viewFor('review', record), '1111111111111111', '2222222222222222');
  assert.ok(text.startsWith(renderReviewResult(renderInput, '1111111111111111').trimEnd()), 'the kind rendering comes first, unchanged');
  assert.equal(text.match(/^BEGIN AGY OUTPUT 1111111111111111$/gm).length, 1);
  assert.equal(text.match(/^BEGIN AGY OUTPUT 2222222222222222$/gm).length, 1);
  assert.match(text, /^Owner: this session\nFollow-up lineage: this job\nBilling route: not recorded\. Tokens: 1234\.$/m);
  // WHY: the review rendering prints the resume lines and the overlay notice, so the additions add no second copy.
  assert.equal(text.match(/^Resume \(POSIX\): /gm).length, 1);
  assert.equal(text.split(OVERLAY_NOTICE).length - 1, 1);
});

test('Renderer bounds: AGY_ERROR keeps 2 KiB and the stderr tail 4 KiB, each with a truncation note', () => {
  const record = recordFor('review', 'failed', 'agent_error', { agyError: 'e'.repeat(3000), stderrTail: `${'h'.repeat(5000)}TAILEND` });
  const block = resultAdditions(record, viewFor('review', record)).block.join('\n');
  assert.match(block, /^AGY_ERROR: e{2048} \[952 more characters not shown\]$/m);
  const tail = block.split('stderr tail:\n')[1].split('\n')[0];
  assert.ok(tail.startsWith(`${'h'.repeat(4089)}TAILEND`) && tail.endsWith('[911 earlier characters not shown]'), tail.slice(-60));
});

test('QA-13 and billing fields: a finished single-job view shows the billing line and an active one the tokens so far', () => {
  const finished = detailedView({ terminal: true, state: 'completed', records: { result: resultRecord('job-x', 'review'), state: { billingRoute: 'plan quota' } } });
  assert.match(renderJobStatus({ ...finished, timing: { elapsedMs: 1000 } }, 'n'), /^Billing route: plan quota\. Tokens: 1234\.$/m);
  const active = detailedView({ facts: { usageSoFar: 77, subagents: { active: 0, seen: 0 }, eventCount: null, lastStep: null } });
  assert.match(renderJobStatus({ ...active, timing: { elapsedMs: 1000, quietLine: null } }, 'n'), /^Tokens so far: 77\.$/m);
});

test('task diagnostics list only existing masked probe logs', () => {
  const record = recordFor('task', 'failed', 'profile_unconfirmed');
  for (const logs of [[], ['~/job/probe-log.txt'], ['~/job/reap-probe-log.txt']]) {
    const { head } = resultAdditions(record, viewFor('task', record, { context: { logs } }));
    assert.equal(head.at(-1), `- Logs: ${logs[0] ?? 'none exist'}`);
  }
});
