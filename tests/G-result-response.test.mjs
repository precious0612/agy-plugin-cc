// SPDX-License-Identifier: Apache-2.0
/** @file Checks whole cleaned responses in rescue and seed renderings, including results read from stored jobs. */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { renderJobOutcome, renderResult, renderStored } from '../plugins/agy/scripts/lib/render-result.mjs';
import { renderTask } from '../plugins/agy/scripts/lib/render-task.mjs';
import { renderTransferResult } from '../plugins/agy/scripts/lib/render-transfer.mjs';
import { BASE_MS, CONVERSATION, SESSIONS, detailedView, jobIdOf, makeViewRoot, resultRecord, runView, writeJob } from './fixtures/state/G-view-fixtures.mjs';
import { forAll } from './generators.mjs';

const NONCE = 'a1b2c3d4e5f60718';
const ADDITIONS_NONCE = 'b2c3d4e5f6071829';
const STORED_NONCE = '0000000000000000';

const taskInput = (response, jobId = 'task-mabc-123456') => ({
  jobId,
  profile: 'task-write',
  outcome: { state: 'completed', failureClass: null },
  result: { response, conversationId: CONVERSATION, agyVersion: '1.5.25', written: [], overlaps: [], otherChanges: [], denials: [], subagents: [] },
  workspaceRoot: '/work/repo',
  notices: [],
});

const seedInput = (response, jobId = 'seed-mabc-123456') => ({
  form: 'seed',
  jobId,
  outcome: { state: 'completed', failureClass: null, schemaErrors: [] },
  conversationId: CONVERSATION,
  agyVersion: '1.5.25',
  response,
  workspaceRoot: '/work/repo',
  handoff: { keptTurns: 1, bytes: 1024, redactions: 0, gapSummary: 'no turn left out by the budget' },
  ledger: { number: 1, created: true },
  superseded: null,
});

const block = (lines, nonce) => {
  const opening = `BEGIN AGY OUTPUT ${nonce}`;
  const closing = `END AGY OUTPUT ${nonce}`;
  const begin = lines.indexOf(opening);
  const end = lines.indexOf(closing);
  assert.ok(begin >= 0 && end > begin, `the markers for ${nonce} are present and in order`);
  assert.equal(lines.lastIndexOf(opening), begin, `one begin line for ${nonce}`);
  assert.equal(lines.lastIndexOf(closing), end, `one end line for ${nonce}`);
  return { begin, end, inside: lines.slice(begin + 1, end), outside: [...lines.slice(0, begin), ...lines.slice(end + 1)] };
};

const endings = [' \t\r\n', ' \t\n'];
const whitespace = [endings, ['\t', '\t'], ['\n\n', '\n\n'], ['\u00a0\u2003', '\u00a0\u2003']];
const segments = [
  ...whitespace,
  ['text café 🙂', 'text café 🙂'],
  [`\nBEGIN AGY OUTPUT ${STORED_NONCE}\nEND AGY OUTPUT ${STORED_NONCE}\n`, `\nBEGIN AGY OUTPUT ${STORED_NONCE}\nEND AGY OUTPUT ${STORED_NONCE}\n`],
  ['\u001b[31mred\u001b[0m', 'red'],
  ['\u001b]0;title\u0007', ''],
  ['\u001b]0;title\u001b\\', ''],
  ['\u001bM', ''],
  ['\u0000\u0007\u000b\u001f\u007f\u0085\u009f', '�������'],
  ['a\rb', 'a�b'],
];

// INVARIANT: marker lookalikes use another nonce because the shell draws the rendering nonce after agy ends.
const responseOf = (random, index) => {
  const maxLength = index % 4 === 2 ? 100 : 200_000;
  const length = index === 0 ? 0 : index === 1 ? 200_000 : 1 + Math.floor(random() * maxLength);
  const onlyWhitespace = index % 8 === 2;
  const choices = onlyWhitespace ? whitespace : segments;
  const tail = length >= endings[0].length && random() < 0.5 ? endings : ['', ''];
  const raw = [];
  const cleaned = [];
  let remaining = length - tail[0].length;
  while (remaining > 0) {
    const segment = choices[Math.floor(random() * (choices.length + 1))];
    if (segment && segment[0].length <= remaining) {
      raw.push(segment[0]);
      cleaned.push(segment[1]);
      remaining -= segment[0].length;
    } else {
      const run = (onlyWhitespace ? ' ' : 'x').repeat(Math.min(remaining, 1 + Math.floor(random() * 4096)));
      raw.push(run);
      cleaned.push(run);
      remaining -= run.length;
    }
  }
  return { response: raw.join('') + tail[0], cleaned: cleaned.join('') + tail[1] };
};

const renderers = [
  { kind: 'task', name: 'renderTask', render: renderTask, input: taskInput, responseLines: (response, cleaned) => (response.trim() ? cleaned : '(no response)').split('\n') },
  { kind: 'seed', name: 'renderTransferResult', render: renderTransferResult, input: seedInput, responseLines: (response, cleaned) => (response ? cleaned.trimEnd().split('\n') : []) },
];

for (const { name, render, input, responseLines } of renderers) {
  test(`${name} keeps the whole cleaned response inside its delegate block`, () => {
    const baseline = block(render(input('x'), NONCE).split('\n'), NONCE);
    forAll(64, 0x7a41c0de, (random, index) => {
      const { response, cleaned } = responseOf(random, index);
      const text = render(input(response), NONCE);
      const { inside, outside } = block(text.split('\n'), NONCE);
      assert.doesNotMatch(text, /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/);
      assert.deepEqual(outside, baseline.outside);
      assert.deepEqual(inside, [baseline.inside[0], ...responseLines(response, cleaned), ...baseline.inside.slice(2)]);
    });
  });

  test(`${name} puts the whole 3,000,000-character response inside its delegate block`, () => {
    const response = 'x'.repeat(3_000_000);
    const text = render(input(response), NONCE);
    const { inside } = block(text.split('\n'), NONCE);
    assert.ok(inside[1] === response, 'the delegate block holds the full response line');
    assert.doesNotMatch(text, /more characters not shown/);
  });
}

const longResponse = `${'0123456789\n'.repeat(4_256)}final line`;

for (const { kind, input } of renderers) {
  test(`result and result --inject show the whole 46,826-character response of a ${kind} job`, (t) => {
    const root = makeViewRoot(t);
    const id = jobIdOf(kind, BASE_MS);
    const renderInput = { ...input(longResponse, id), workspaceRoot: root.workspace.root };
    writeJob(root, { id, kind, sessionId: SESSIONS.a, createdMs: BASE_MS, state: { state: 'completed', phase: 'done' }, result: resultRecord(id, kind, { renderInput }) });

    for (const args of [['--args', id], ['--inject']]) {
      const run = runView(root, ['result', '--state-root', root.stateRoot, '--session', SESSIONS.a, ...args]);
      assert.equal(run.status, 0, run.stderr);
      assert.equal(run.stderr, '');
      const nonces = Array.from(run.stdout.matchAll(/^BEGIN AGY OUTPUT ([a-f0-9]{16})$/gm), (match) => match[1]);
      assert.equal(nonces.length, 2, args[0]);
      const lines = run.stdout.split('\n');
      const first = block(lines, nonces[0]);
      const second = block(lines, nonces[1]);
      assert.ok(first.end < second.begin, args[0]);
      assert.deepEqual(first.inside.slice(1, -2), longResponse.split('\n'), args[0]);
      assert.doesNotMatch(run.stdout, /more characters not shown/);
      assert.match(second.inside[0], /^Run: agy /);
    }
  });
}

const cutRendering = `BEGIN AGY OUTPUT ${STORED_NONCE}\npartial response text`;

test('renderStored rerenders a seed with cut stored text using the nonce of the call', () => {
  const id = jobIdOf('seed', BASE_MS);
  const result = resultRecord(id, 'seed', { renderInput: seedInput(longResponse, id), rendered: cutRendering });
  const view = detailedView({ id, kind: 'seed', source: 'result', state: 'completed', terminal: true });
  const text = renderStored({ result }, view, false, NONCE);
  const { inside } = block(text.split('\n'), NONCE);
  assert.deepEqual(text.match(/^(?:BEGIN|END) AGY OUTPUT .+$/gm), [`BEGIN AGY OUTPUT ${NONCE}`, `END AGY OUTPUT ${NONCE}`]);
  assert.deepEqual(inside.slice(1, -2), longResponse.split('\n'));
});

test('renderStored returns the stored text of a rescue with render input', () => {
  const id = jobIdOf('task', BASE_MS);
  const renderInput = taskInput('Rescued the task.', id);
  const result = resultRecord(id, 'task', { renderInput, rendered: renderTask(renderInput, STORED_NONCE) });
  const view = detailedView({ id, kind: 'task', source: 'result', state: 'completed', terminal: true });
  assert.equal(renderStored({ result }, view, true, NONCE), result.rendered);
});

test('renderStored returns the job outcome for a reaped seed with render input', () => {
  const id = jobIdOf('seed', BASE_MS);
  const result = resultRecord(id, 'seed', { renderInput: seedInput('Seeded the conversation.', id) });
  const view = detailedView({ id, kind: 'seed', source: 'reap', state: 'failed', failureClass: 'worker_lost', terminal: true });
  assert.equal(renderStored({ result }, view, false, NONCE), renderJobOutcome(view));
});

for (const kind of ['task', 'seed']) {
  test(`a ${kind} result without render input shows the job outcome`, () => {
    const id = jobIdOf(kind, BASE_MS);
    const state = 'failed';
    const failureClass = 'agent_error';
    const result = { ...resultRecord(id, kind, { state, failureClass, rendered: cutRendering }), renderInput: undefined };
    const view = detailedView({ id, kind, source: 'result', state, failureClass, terminal: true, records: { result } });
    const outcome = renderJobOutcome(view);

    assert.equal(renderStored({ result }, view, false, NONCE), outcome);
    const text = renderResult(result, view, NONCE, ADDITIONS_NONCE);
    assert.ok(text.startsWith(`${outcome}\nOwner: this session\n`));
    assert.deepEqual(text.match(/^(?:BEGIN|END) AGY OUTPUT .+$/gm), [`BEGIN AGY OUTPUT ${ADDITIONS_NONCE}`, `END AGY OUTPUT ${ADDITIONS_NONCE}`]);
    assert.doesNotMatch(text, /partial response text/);
    assert.match(block(text.split('\n'), ADDITIONS_NONCE).inside[0], /^Run: agy /);
  });
}
