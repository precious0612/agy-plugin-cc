// SPDX-License-Identifier: Apache-2.0
/** @file Checks that bounded result records preserve their rendered answers whenever possible. */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { RESULT_RECORD_BYTES } from '../plugins/agy/scripts/lib/state.mjs';
import { fitRecord } from '../plugins/agy/scripts/lib/worker.mjs';
import { forAll, randomString } from './generators.mjs';

const SMALL_LIMIT = 64 * 1024;
const JOB_KINDS = ['task', 'seed', 'review', 'gate'];
const ALPHABET = 'abcé"\\\n\u0000\u001f😀';
const bytesOf = (value) => Buffer.byteLength(`${JSON.stringify(value, null, 2)}\n`);

const coreOf = (kind) => ({
  schemaVersion: 1,
  jobId: `${kind}-123456`,
  kind,
  outcome: { state: 'completed', failureClass: null, schemaErrors: [] },
  completedAt: '2026-01-01T00:00:00.000Z',
});

const pathsOf = (count, width) => Array.from({ length: count }, (_, index) => `src/${String(index).padStart(width - 'src/.js'.length, 'p')}.js`);

const payloadOf = (kind, paths, response) => ({
  task: { task: { response, otherChanges: paths } },
  seed: { conversationId: 'conversation', handoff: { bytes: 10, digest: 'digest' }, drift: { change: { added: paths } } },
  review: { review: null, readPaths: paths },
  gate: { verdict: null, groundedPaths: paths },
}[kind]);

test('bounded results preserve identity, core fields and the whole rendered answer whenever it fits', () => {
  forAll(96, 0x31a79e, (random, index) => {
    const kind = JOB_KINDS[index % JOB_KINDS.length];
    const response = `a"\n\u0000😀${randomString(random, ALPHABET, 16)}`.repeat(Math.floor(random() * 12_000));
    const paths = pathsOf(Math.floor(random() * 900), 100);
    const core = {
      ...coreOf(kind),
      ...(random() < 0.5 ? { notices: [{ id: 'drift', params: { detail: randomString(random, ALPHABET, 400) } }] } : {}),
      ...(random() < 0.5 ? { slot: 'completed' } : {}),
      ...(index % 5 === 0 ? {} : { rendered: response }),
    };
    const payload = payloadOf(kind, paths, response);
    const details = {
      ...payload,
      renderInput: { jobId: core.jobId, ...(kind === 'task' ? { result: payload.task } : {}) },
      facts: { response },
      supervision: { stop: null, survivors: 0 },
      dropped: { events: 0, stderr: 0 },
      folderBytes: 1024,
    };
    const input = { ...core, ...details };
    const original = structuredClone(input);
    const limit = SMALL_LIMIT + Math.floor(random() * SMALL_LIMIT);
    const result = fitRecord(input, limit);

    assert.ok(bytesOf(result) <= limit);
    if (bytesOf(original) <= limit) assert.strictEqual(result, input);
    const wholeCore = { ...core, truncated: { maxChars: 1024, droppedFields: Object.keys(details), renderedWhole: true } };
    if (bytesOf(wholeCore) <= limit) assert.equal(result.rendered, original.rendered);
    assert.deepEqual(result.outcome, original.outcome);
    assert.equal(result.jobId, original.jobId);
    assert.equal(result.kind, original.kind);
    assert.equal(result.completedAt, original.completedAt);
    assert.deepEqual(input, original);
    assert.equal(Object.hasOwn(result, 'rendered'), Object.hasOwn(original, 'rendered'));
    if (result.truncated) assert.equal(result.truncated.renderedWhole, result.rendered === original.rendered);
  });
});

test('a record at the exact byte limit is returned as the same object', () => {
  const input = { ...coreOf('review'), rendered: 'Complete review.' };

  assert.strictEqual(fitRecord(input, bytesOf(input)), input);
});

test('a core-only record at the exact byte limit keeps its whole rendered answer', () => {
  const core = { ...coreOf('review'), rendered: 'r'.repeat(3000) };
  const input = { ...core, facts: { response: core.rendered } };
  const expected = {
    ...core,
    truncated: { maxChars: 1024, droppedFields: ['facts'], renderedWhole: true },
  };

  assert.deepEqual(fitRecord(input, bytesOf(expected)), expected);
});

test('a text stays whole when the cut note is as long as the removed text', () => {
  const cap = 1024;
  const response = 'r'.repeat(cap + 45);
  const prefix = '"'.repeat(cap);
  const input = { ...coreOf('review'), facts: { response, detail: `${prefix}${'"'.repeat(2000)}` } };
  const expected = {
    ...input,
    facts: { response, detail: `${prefix}\n[2000 characters cut to fit the result record]` },
    truncated: { maxChars: cap, renderedWhole: true },
  };
  // WHY: one spare byte fits the escaped note at equality, and the next escaped quote costs two.
  const limit = bytesOf(expected) + 1;

  assert.deepEqual(fitRecord(input, limit), expected);
});

test('texts just above the cap floor keep all fields when a larger common cap fits', () => {
  const paths = pathsOf(100, 1030);
  const response = 'r'.repeat(3000);
  const input = { ...coreOf('review'), rendered: response, facts: { response }, readPaths: paths };
  const expected = {
    ...input,
    facts: { response: `${'r'.repeat(1100)}\n[1900 characters cut to fit the result record]` },
    truncated: { maxChars: 1100, renderedWhole: true },
  };
  const limit = bytesOf(expected);

  assert.ok(bytesOf(input) > limit);
  assert.deepEqual(fitRecord(input, limit), expected);
});

test('a surrogate pair spanning the cap floor keeps all fields when the full pair fits', () => {
  const prefix = `${'r'.repeat(1023)}😀`;
  const response = `${prefix}${'r'.repeat(2000)}`;
  const input = { ...coreOf('review'), rendered: 'a'.repeat(SMALL_LIMIT), facts: { response } };
  const expected = {
    ...input,
    facts: { response: `${prefix}\n[2000 characters cut to fit the result record]` },
    truncated: { maxChars: 1025, renderedWhole: true },
  };

  assert.deepEqual(fitRecord(input, bytesOf(expected)), expected);
});

test('an answer too large for the core fields keeps the longest prefix that fits', () => {
  const core = coreOf('review');
  const rendered = 'a'.repeat(70_000);
  const expected = {
    ...core,
    rendered: `${'a'.repeat(65_536)}\n[4464 characters cut to fit the result record]`,
    truncated: { maxChars: 65_536, droppedFields: ['facts'], renderedWhole: false },
  };

  assert.deepEqual(fitRecord({ ...core, facts: { response: rendered }, rendered }, bytesOf(expected)), expected);
});

[70_000, 100_000].forEach((count) => {
  test(`a task keeps its whole rendered answer with two copies of ${count} changed paths`, () => {
    const rendered = 'a'.repeat(200_000);
    const task = { response: rendered, otherChanges: pathsOf(count, 110) };
    const input = { ...coreOf('task'), task, renderInput: { result: task }, rendered };
    const result = fitRecord(input, RESULT_RECORD_BYTES);

    assert.ok(bytesOf(input) > RESULT_RECORD_BYTES);
    assert.ok(bytesOf(result) <= RESULT_RECORD_BYTES);
    assert.equal(result.rendered, rendered);
    assert.deepEqual(result.truncated, { maxChars: 1024, droppedFields: ['task', 'renderInput'], renderedWhole: true });
  });
});
