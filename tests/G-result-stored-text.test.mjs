// SPDX-License-Identifier: Apache-2.0
/** @file Checks how result views present stored text when job records are cut to fit. */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { RESCUE_NOTICE, renderJobOutcome, renderResult, renderStored, resultAdditions } from '../plugins/agy/scripts/lib/render-result.mjs';
import { renderReviewResult } from '../plugins/agy/scripts/lib/render-review.mjs';
import { VIEW_NOTE, conversationLines } from '../plugins/agy/scripts/lib/render-status.mjs';
import { renderTask } from '../plugins/agy/scripts/lib/render-task.mjs';
import { clean } from '../plugins/agy/scripts/lib/render-text.mjs';
import { renderTransferResult } from '../plugins/agy/scripts/lib/render-transfer.mjs';
import { BASE_MS, CONVERSATION, SESSIONS, detailedView, jobIdOf, makeViewRoot, resultRecord, runView, writeJob } from './fixtures/state/G-view-fixtures.mjs';
import { forAll, randomString } from './generators.mjs';

const NONCE = 'a1b2c3d4e5f60718';
const ADDITIONS_NONCE = 'b2c3d4e5f6071829';
const STORED_NONCE = '0000000000000000';
const STORED_NOTE = 'The result was too large to store in full, so this view shows the stored text.';
const STATES = ['completed', 'failed', 'partial', 'degraded', 'cancelled'];
const WORKSPACE = '/work/repo';
const BEGIN = (nonce) => `BEGIN AGY OUTPUT ${nonce}`;
const END = (nonce) => `END AGY OUTPUT ${nonce}`;

const taskInput = (jobId, outcome, response) => ({
  jobId, outcome, profile: 'task-write', workspaceRoot: WORKSPACE,
  result: { response, conversationId: CONVERSATION, agyVersion: '1.5.25', written: [], overlaps: [], otherChanges: [], denials: [], subagents: [] },
});

const seedInput = (jobId, outcome, response) => ({
  jobId, outcome, response, form: 'seed', workspaceRoot: WORKSPACE, conversationId: CONVERSATION, agyVersion: '1.5.25',
  handoff: { keptTurns: 1, bytes: 1024, redactions: 0, gapSummary: 'no turn left out by the budget' }, ledger: null, superseded: null,
});

const reviewInput = (jobId, outcome, response) => ({
  jobId, outcome, response, targetLabel: 'the working tree', review: null, workspaceRoot: WORKSPACE, conversationId: CONVERSATION, agyVersion: '1.5.25',
});

const RENDERERS = {
  task: { render: renderTask, input: taskInput },
  seed: { render: renderTransferResult, input: seedInput },
  review: { render: renderReviewResult, input: reviewInput },
};

const jobCase = (kind, state, response) => {
  const { input, render } = RENDERERS[kind];
  const id = jobIdOf(kind, BASE_MS);
  const failureClass = state === 'completed' ? null : 'interrupted';
  const facts = { finishedReason: 'fixture finish reason', exit: { code: 3, signal: null }, resultStatus: 'error' };
  const base = resultRecord(id, kind, { state, failureClass, facts });
  const renderInput = input(id, base.outcome, response);
  const result = { ...base, renderInput, rendered: render(renderInput, STORED_NONCE) };
  const view = detailedView({ id, kind, source: 'result', state, failureClass, terminal: true, conversationId: CONVERSATION, records: { result } });
  return { render, result, view };
};

const blockOf = (text, nonce) => {
  const lines = text.split('\n');
  const open = BEGIN(nonce);
  const close = END(nonce);
  const begin = lines.indexOf(open);
  const end = lines.indexOf(close);
  assert.ok(begin >= 0 && end > begin, `ordered boundaries for ${nonce}`);
  assert.equal(lines.lastIndexOf(open), begin, `one opening line for ${nonce}`);
  assert.equal(lines.lastIndexOf(close), end, `one closing line for ${nonce}`);
  return { begin, end, before: lines.slice(0, begin), inside: lines.slice(begin + 1, end), after: lines.slice(end + 1) };
};

const assertStoredText = (text, view, stored, nonce = NONCE) => {
  const first = blockOf(text, nonce);
  const status = view.failureClass ? `${view.state} (${view.failureClass})` : view.state;
  assert.deepEqual(first.before, ['# Agy Result', '', `Job: ${view.id}`, `Kind: ${view.kind}`, `Status: ${status}`, '', STORED_NOTE, VIEW_NOTE]);
  assert.equal(first.inside.join('\n'), clean(stored));
  assert.ok(!first.after.includes('The job has no stored result.'));
  return first;
};

const cutsOf = (stored, random) => {
  const begin = stored.indexOf(`\n${BEGIN(STORED_NONCE)}\n`) + 1;
  const end = stored.indexOf(`\n${END(STORED_NONCE)}\n`) + 1;
  assert.ok(begin > 0 && end > begin);
  const boundaries = [0, begin, begin + BEGIN(STORED_NONCE).length + 1, end, end + END(STORED_NONCE).length + 1, stored.length + 1];
  const positions = boundaries.slice(1).map((limit, i) => boundaries[i] + Math.floor(random() * (limit - boundaries[i])));
  return [0, ...positions, stored.length];
};

const generatedResponse = (random) => `${randomString(random, 'text café 🙂\r\n\t\u0007', 100)}\n\u001b[31mresponse\u001b[0m\n `;

test('cut rescue, transfer and review results close the stored text block and place additions after it', () => {
  forAll(24, 0x4701a, (random) => {
    for (const kind of Object.keys(RENDERERS)) {
      for (const state of STATES) {
        const { render, result, view } = jobCase(kind, state, generatedResponse(random));
        const stored = result.rendered;
        const rerendered = render(result.renderInput, NONCE);
        for (const position of cutsOf(stored, random)) {
          const rendered = stored.slice(0, position);
          const maxChars = position;
          const whole = position === stored.length;
          const variants = [
            { renderInput: undefined, truncated: { maxChars, renderedWhole: whole } },
            { renderInput: result.renderInput, truncated: { maxChars, renderedWhole: false } },
            // INVARIANT: The record writer sets renderedWhole only when it preserves the entire stored text.
            ...(whole ? [{ renderInput: result.renderInput, truncated: { maxChars, renderedWhole: true } }] : []),
          ];
          for (const fields of variants) {
            const record = { ...result, rendered, ...fields };
            const fromStored = renderStored({ result: record }, view, false, NONCE);
            const fromResult = renderResult(record, view, NONCE, ADDITIONS_NONCE);
            if (!rendered || (fields.renderInput && !fields.truncated.renderedWhole)) {
              const expected = fields.renderInput ? rerendered : renderJobOutcome(view);
              assert.equal(fromStored, expected);
              assert.ok(fromResult.startsWith(`${expected.trimEnd()}\n\nOwner: this session\n`));
              if (rendered) assert.ok(!fromResult.includes('The job has no stored result.'));
              continue;
            }

            assert.deepEqual(assertStoredText(fromStored, view, rendered).after, ['']);
            const first = assertStoredText(fromResult, view, rendered);
            const second = blockOf(fromResult, ADDITIONS_NONCE);
            const additions = resultAdditions({ ...record, renderInput: undefined }, view);
            assert.ok(first.end < second.begin);
            assert.deepEqual(first.after.slice(0, second.begin - first.end - 1), ['', ...additions.head, VIEW_NOTE]);
            assert.deepEqual(second.inside, additions.block);
            assert.deepEqual(second.after, [...(additions.notices.length ? ['Notices:', ...additions.notices.map((notice) => `- ${notice}`)] : []), '']);
            for (const line of conversationLines(view).block) assert.ok(second.inside.includes(line), line);
            if (kind === 'task') assert.ok(second.after.includes(`- ${RESCUE_NOTICE}`));
            if (kind === 'review' && state !== 'completed') {
              assert.ok(first.after.includes('Diagnostics:'));
              assert.ok(second.inside.includes('finished_reason: fixture finish reason'));
            }
          }
        }
      }
    }
  });
});

test('results without a truncation marker keep the kind-specific rendering for each input and wait mode', () => {
  forAll(24, 0x4701b, (random) => {
    for (const kind of Object.keys(RENDERERS)) {
      for (const state of STATES) {
        const { render, result, view } = jobCase(kind, state, generatedResponse(random));
        const fromInput = render(result.renderInput, NONCE);
        const withoutInput = kind === 'review' ? result.rendered : renderJobOutcome(view);
        const withoutDisplay = { ...result, renderInput: undefined };
        const cases = [
          [renderResult(result, view, NONCE, ADDITIONS_NONCE), `${fromInput.trimEnd()}\n\nOwner: this session\n`, true],
          [renderResult(withoutDisplay, view, NONCE, ADDITIONS_NONCE), `${withoutInput.trimEnd()}\n\nOwner: this session\n`, true],
          [renderStored({ result }, view, false, NONCE), kind === 'seed' ? fromInput : result.rendered],
          [renderStored({ result }, view, true, NONCE), kind === 'task' ? result.rendered : fromInput],
          [renderStored({ result: withoutDisplay }, view, false, NONCE), withoutInput],
          [renderStored({ result: withoutDisplay }, view, true, NONCE), withoutInput],
        ];
        for (const [text, expected, prefix] of cases) {
          if (prefix) assert.ok(text.startsWith(expected));
          else assert.equal(text, expected);
          assert.ok(!text.includes(STORED_NOTE));
        }
      }
    }
  });
});

test('a 0.1.5 result with cut display data renders from that data in both views', () => {
  for (const kind of Object.keys(RENDERERS)) {
    const maxChars = 1024;
    const response = 'x'.repeat(2000);
    const { render, result, view } = jobCase(kind, 'completed', response);
    const { result: capped } = jobCase(kind, 'completed', `${response.slice(0, maxChars)}\n[${response.length - maxChars} characters cut to fit the result record]`);
    const record = {
      ...capped, truncated: { maxChars },
      rendered: `${result.rendered.slice(0, maxChars)}\n[${result.rendered.length - maxChars} characters cut to fit the result record]`,
    };
    const expected = render(record.renderInput, NONCE);
    for (const fresh of [false, true]) assert.equal(renderStored({ result: record }, view, fresh, NONCE), expected);
    assert.ok(renderResult(record, view, NONCE, ADDITIONS_NONCE).startsWith(`${expected.trimEnd()}\n\nOwner: this session\n`));
  }
});

test('the stored text block cleans terminal controls and keeps old boundary lines as text', () => {
  const { result, view } = jobCase('review', 'failed', 'the answer');
  const rendered = `${BEGIN(STORED_NONCE)}\r\n\u001b[31ma\u001b[0m\u0007\t \r\n${END(STORED_NONCE)}\n`;
  const record = { ...result, rendered, renderInput: undefined, truncated: { maxChars: 1024 } };
  const expected = [BEGIN(STORED_NONCE), 'a�\t ', END(STORED_NONCE), ''];
  assert.deepEqual(blockOf(renderStored({ result: record }, view, true, NONCE), NONCE).inside, expected);
  assert.deepEqual(blockOf(renderResult(record, view, NONCE, ADDITIONS_NONCE), NONCE).inside, expected);
});

test('truncation preserves the reaped and gate views', () => {
  for (const [kind, source] of [['gate', 'result'], ['task', 'reap']]) {
    const result = resultRecord(jobIdOf(kind, BASE_MS), kind, { state: 'failed', failureClass: 'worker_lost', renderInput: {} });
    const record = { ...result, truncated: { maxChars: 1024, renderedWhole: true } };
    const view = detailedView({ id: result.jobId, kind, source, terminal: true, state: 'failed', failureClass: 'worker_lost', records: { result } });
    assert.equal(renderResult(record, view, NONCE, ADDITIONS_NONCE), renderResult(result, view, NONCE, ADDITIONS_NONCE));
    assert.equal(renderStored({ result: record }, view, false, NONCE), renderStored({ result }, view, false, NONCE));
  }
});

test('result --args and --inject close a 0.1.5 core-only rescue result around its stored text', (t) => {
  const root = makeViewRoot(t);
  const kind = 'task';
  const id = jobIdOf(kind, BASE_MS);
  const state = 'completed';
  const { result } = jobCase(kind, state, `${'A line of the answer.\n'.repeat(100)}Final line.`);
  const { schemaVersion, outcome, completedAt } = result;
  const maxChars = 1024;
  assert.ok(result.rendered.indexOf(BEGIN(STORED_NONCE)) < maxChars && maxChars < result.rendered.indexOf(END(STORED_NONCE)));
  const rendered = `${result.rendered.slice(0, maxChars)}\n[${result.rendered.length - maxChars} characters cut to fit the result record]`;
  const core = { schemaVersion, jobId: id, kind, outcome, rendered, completedAt, truncated: { maxChars, droppedFields: ['task', 'renderInput', 'facts'] } };
  writeJob(root, { id, kind, sessionId: SESSIONS.a, createdMs: BASE_MS, state: { state, phase: 'done', conversationId: CONVERSATION }, result: core });

  for (const args of [['--args', id], ['--inject']]) {
    const run = runView(root, ['result', '--state-root', root.stateRoot, '--session', SESSIONS.a, ...args]);
    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.stderr, '');
    const prefix = args[0] === '--inject' ? `Newest finished job: ${id}\n\n` : '';
    assert.ok(run.stdout.startsWith(`${prefix}# Agy Result\n`));
    const report = run.stdout.slice(prefix.length);
    const codes = Array.from(report.matchAll(/^BEGIN AGY OUTPUT ([a-f0-9]{16})$/gm), ([, code]) => code).filter((code) => code !== STORED_NONCE);
    assert.equal(codes.length, 2);
    const first = assertStoredText(report, { id, kind, state }, rendered, codes[0]);
    const second = blockOf(report, codes[1]);
    assert.ok(first.end < second.begin);
    assert.ok(second.inside.some((line) => line.startsWith('Resume (POSIX): ')));
    assert.ok(second.after.includes(`- ${RESCUE_NOTICE}`));
  }
});
