// SPDX-License-Identifier: Apache-2.0
/** @file Checks the task result: written files, overlaps, other changes, denials and subagents from the census-marked facts. */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { NO_WRITES, buildTaskResult, changedPaths, overlapPaths, writtenPaths } from '../plugins/agy/scripts/lib/task-result.mjs';
import { forAll } from './generators.mjs';

const step = (overrides) => ({ stepIndex: 2, name: 'write_file', toolClass: 'effect', lastState: 'done', open: false, path: 'src/a.js', outside: false, fanOut: false, ...overrides });

const facts = (overrides = {}) => ({
  exit: { code: 0, signal: null, spawnError: null },
  conversationId: 'conv-1',
  resultStatus: 'success',
  finishedReason: null,
  response: 'Done.',
  denials: [],
  agyError: null,
  agyVersion: '1.5.25',
  toolSteps: [],
  subagents: [],
  ...overrides,
});

const fingerprint = (entries, partial = false) => ({ entries, count: entries.length, budget: 100000, partial });
const entry = (path, mtimeMs, type = 'file', size = 10) => ({ path, type, size, mtimeMs });
const drift = (before, after, statusBefore = [], statusAfter = []) => ({
  before: { head: 'abc', status: statusBefore, fingerprint: before, takenAt: '2026-12-09T10:00:00.000Z' },
  after: { head: 'abc', status: statusAfter, fingerprint: after, takenAt: '2026-12-09T10:05:00.000Z' },
});

test('the written list holds the paths of DONE write steps once each, with the outside mark', () => {
  const steps = [
    step({ stepIndex: 2, path: 'src/a.js' }),
    step({ stepIndex: 3, path: 'src/a.js' }),
    step({ stepIndex: 4, path: '/elsewhere/b.txt', outside: true }),
    step({ stepIndex: 5, path: 'src/c.js', lastState: 'error' }),
    step({ stepIndex: 6, path: 'src/d.js', lastState: 'active', open: true }),
    step({ stepIndex: 7, name: 'run_command', path: null }),
    step({ stepIndex: 8, name: 'read_file', toolClass: 'read', path: 'src/e.js' }),
  ];
  assert.deepEqual(writtenPaths(steps), [
    { path: 'src/a.js', outside: false },
    { path: '/elsewhere/b.txt', outside: true },
  ]);
});

test('Attribution: overlaps are the written paths whose digest after containment differs from the newest post-write digest', () => {
  const writes = {
    records: [
      { path: 'a.txt', digest: 'd1', stepIndex: 2, at: 't1' },
      { path: 'a.txt', digest: 'd2', stepIndex: 4, at: 't2' },
      { path: 'b.txt', digest: 'e1', stepIndex: 3, at: 't1' },
      { path: 'c.txt', digest: 'f1', stepIndex: 5, at: 't1' },
      { path: 'gone.txt', digest: 'g1', stepIndex: 6, at: 't1' },
    ],
    final: { 'a.txt': 'd2', 'b.txt': 'changed', 'gone.txt': null },
  };
  assert.deepEqual(overlapPaths(writes), ['b.txt', 'gone.txt']);
  assert.deepEqual(overlapPaths(NO_WRITES), []);
});

test('Attribution: other changes come from the fingerprint and the status, without folder times, and without a cut listing guess', () => {
  const before = fingerprint([entry('a.txt', 1), entry('b.txt', 1), entry('src', 1, 'dir'), entry('gone.txt', 1)]);
  const after = fingerprint([entry('a.txt', 2), entry('b.txt', 1), entry('src', 5, 'dir'), entry('new.txt', 3)]);
  assert.deepEqual(changedPaths(drift(before, after, [{ code: ' M', path: 'x.txt' }], [{ code: 'MM', path: 'x.txt' }])), ['a.txt', 'gone.txt', 'new.txt', 'x.txt']);
  assert.deepEqual(changedPaths(drift(fingerprint([entry('a.txt', 1)], true), fingerprint([entry('a.txt', 2), entry('new.txt', 1)]))), ['a.txt']);
  assert.deepEqual(changedPaths({ before: null, after: null }), []);
  assert.deepEqual(changedPaths(null), []);
});

test('Read-only task: a read-only task lists its drift as other changes; a write task leaves its written paths out of them', () => {
  const changes = drift(fingerprint([entry('a.txt', 1), entry('b.txt', 1)]), fingerprint([entry('a.txt', 2), entry('b.txt', 2)]));
  const readOnly = buildTaskResult(facts(), [], NO_WRITES, changes);
  assert.deepEqual(readOnly.written, []);
  assert.deepEqual(readOnly.otherChanges, ['a.txt', 'b.txt']);
  const write = buildTaskResult(facts({ toolSteps: [step({ path: 'a.txt' })] }), [], NO_WRITES, changes);
  assert.deepEqual(write.written, [{ path: 'a.txt', outside: false }]);
  assert.deepEqual(write.otherChanges, ['b.txt']);
});

test('Write boundary: denials merge step, denied_actions and notice evidence into one entry per denied action', () => {
  const result = buildTaskResult(
    facts({
      response: '',
      toolSteps: [step({ stepIndex: 3, path: '/work/outside/escape.txt', outside: true, lastState: 'error' })],
      denials: [
        { source: 'step', kind: 'approval_unavailable', stepIndex: 3, tool: 'write_file', text: 'user denied permission for write_file' },
        { source: 'notice', kind: 'approval_unavailable', text: 'jetski: ... auto-denied', allowRule: 'write_file(/work/outside/**)' },
        { source: 'denied_actions', kind: 'approval_unavailable', tool: 'write_file', text: '{"tool":"write_file"}' },
        { source: 'denied_actions', kind: 'approval_unavailable', tool: 'run_command', text: '{"tool":"run_command"}' },
      ],
    }),
    [],
  );
  assert.deepEqual(result.denials, [
    { tool: 'write_file', target: '/work/outside/escape.txt', allowRule: 'write_file(/work/outside/**)' },
    { tool: 'run_command', target: null, allowRule: null },
  ]);
  assert.equal(buildTaskResult(facts({ denials: [{ source: 'notice', kind: 'approval_unavailable', text: 'x' }] }), []).denials.length, 1);
});

test('the task result keeps the response, the conversation, the version, the subagents, the digests, the drift and the ledger', () => {
  const ledger = [{ identity: { pid: 7, startTime: 's', command: 'zsh' }, parentPid: 1, pgid: 7, origin: 'tool', firstSeenAt: 't', openStep: null }];
  const writes = { records: [{ path: 'a.txt', digest: 'd', stepIndex: 2, at: 't' }], final: { 'a.txt': 'd' } };
  const changes = { before: null, after: null };
  const result = buildTaskResult(
    facts({
      response: null,
      responseText: 'streamed text',
      subagents: [
        { stepIndex: 4, type: 'browser', role: 'researcher', workspaces: [{ uri: 'file:///work/repo', outside: false }] },
        { stepIndex: 5, type: null, role: null, workspaces: ['file:///tmp/x'] },
      ],
    }),
    ledger,
    writes,
    changes,
  );
  assert.equal(result.response, 'streamed text');
  assert.equal(result.conversationId, 'conv-1');
  assert.equal(result.agyVersion, '1.5.25');
  assert.deepEqual(result.subagents, [
    { type: 'browser', role: 'researcher', workspaces: [{ uri: 'file:///work/repo', outside: false }] },
    { type: null, role: null, workspaces: [{ uri: 'file:///tmp/x', outside: true }] },
  ]);
  assert.deepEqual(result.digests, writes.records);
  assert.equal(result.drift, changes);
  assert.deepEqual(result.ledger, ledger);
  assert.equal(buildTaskResult(facts({ agyVersion: undefined, conversationId: undefined }), null).agyVersion, 'unknown');
});

test('generative: other changes and written paths never share a path, and every overlap is a written digest path', () => {
  const paths = ['a', 'b', 'c', 'd', 'e'];
  forAll(300, 17, (random) => {
    const pick = (values) => values[Math.floor(random() * values.length)];
    const steps = paths.filter(() => random() < 0.4).map((path, index) => step({ stepIndex: index, path, lastState: pick(['done', 'error', 'active']) }));
    const entries = (seed) => paths.filter(() => random() < 0.8).map((path) => entry(path, seed + Math.floor(random() * 2)));
    const changes = drift(fingerprint(entries(0)), fingerprint(entries(0)));
    const records = steps.map((one) => ({ path: one.path, digest: pick(['x', 'y']), stepIndex: one.stepIndex, at: 't' }));
    const final = Object.fromEntries(records.filter(() => random() < 0.7).map((record) => [record.path, pick(['x', 'y', null])]));
    const result = buildTaskResult(facts({ toolSteps: steps }), [], { records, final }, changes);
    const written = new Set(result.written.map((one) => one.path));
    for (const path of result.otherChanges) assert.ok(!written.has(path));
    for (const path of result.overlaps) assert.ok(records.some((record) => record.path === path) && Object.hasOwn(final, path));
  });
});
