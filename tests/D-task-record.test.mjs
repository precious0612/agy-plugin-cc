// SPDX-License-Identifier: Apache-2.0
/** @file Checks that rescue drift comparison and storage preserve attribution with bounded results. */

import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { readPromptTemplate } from '../plugins/agy/scripts/lib/assets.mjs';
import { DRIFT_BEFORE_FILE, makeTaskKind } from '../plugins/agy/scripts/lib/kind-task.mjs';
import { notices } from '../plugins/agy/scripts/lib/outcome-task.mjs';
import { renderTask } from '../plugins/agy/scripts/lib/render-task.mjs';
import { NO_WRITES, OTHER_CHANGES_LIMIT, buildTaskResult, changedPaths, driftNote } from '../plugins/agy/scripts/lib/task-result.mjs';
import { forAll } from './generators.mjs';
import { makeTempDir } from './helpers.mjs';

const OUTCOME = { state: 'completed', failureClass: null };
const NONCE = '1234567890abcdef';
const FACTS = { response: 'Rescue answer.', toolSteps: [], subagents: [] };
const TYPES = ['file', 'dir', 'link', 'other'];
const STATUS_CODES = [' M', 'MM', '??', ' D'];
const PATH_POOL = ['src/a.txt', 'src/A.txt', 'src/é.txt', ...Array.from({ length: 20 }, (_, index) => `p${index}`)].toSorted();
const entry = (path, mtimeMs = 1, type = 'file', size = 10) => ({ path, type, size, mtimeMs });
const pathAt = (index) => `file-${String(index).padStart(5, '0')}.txt`;
const doneWrite = (path) => ({ path, toolClass: 'effect', lastState: 'done' });

const record = (entries, { partial = false, status = [] } = {}) => ({
  head: null,
  takenAt: '2026-12-23T00:00:00.000Z',
  status,
  fingerprint: { entries, count: entries.length + Number(partial), budget: partial ? entries.length : 100_000, partial },
});

const draw = (random, values) => values[Math.floor(random() * values.length)];

const generatedRecord = (random) => {
  if (random() < 0.1) return null;
  const inclusion = random();
  const entries = PATH_POOL.filter(() => random() < inclusion).map((path) => entry(path, Math.floor(random() * 3), draw(random, TYPES), Math.floor(random() * 3)));
  const status = [...PATH_POOL, 'status-only.txt'].filter(() => random() < 0.3).map((path) => ({ path, code: draw(random, STATUS_CODES) }));
  return record(entries, { partial: random() < 0.5, status });
};

const referenceChanges = ({ before, after }) => {
  if (!before || !after) return [];
  const { entries: first, partial: firstPartial } = before.fingerprint;
  const { entries: second, partial: secondPartial } = after.fingerprint;
  const paths = [...first, ...second, ...before.status, ...after.status].map(({ path }) => path);
  return [...new Set(paths)].filter((path) => {
    const leftStatus = before.status.find((item) => item.path === path)?.code;
    const rightStatus = after.status.find((item) => item.path === path)?.code;
    if (leftStatus !== rightStatus) return true;
    const left = first.find((item) => item.path === path);
    const right = second.find((item) => item.path === path);
    if (!left || !right) return Boolean(left || right) && !(firstPartial || secondPartial);
    if (left.type !== right.type) return true;
    return left.type !== 'dir' && (left.size !== right.size || left.mtimeMs !== right.mtimeMs);
  }).sort();
};

const render = (result) => renderTask({ jobId: 'task-a-000001', profile: 'task-write', outcome: OUTCOME, result, workspaceRoot: '/work/repo' }, NONCE);

const otherChangeLines = (rendered) => {
  const section = rendered.match(/^Other changes during the job:\n((?:- .*\n)*)/m);
  return section ? section[1].trimEnd().split('\n') : [];
};

test('changed paths match a per-path reference for fingerprints and Git status', () => {
  forAll(600, 91231, (random) => {
    const drift = { before: generatedRecord(random), after: generatedRecord(random) };
    assert.deepEqual(changedPaths(drift), referenceChanges(drift));
  });
});

test('the result keeps the sorted first 1,000 other paths and renders the full remaining count', () => {
  const boundaries = [0, 1, 200, 201, 1000, 1001, 3000];
  assert.equal(OTHER_CHANGES_LIMIT, 1000);
  forAll(100, 812621, (random, index) => {
    const count = boundaries[index] ?? Math.floor(random() * 3001);
    const other = Array.from({ length: count }, (_, i) => pathAt(i * 2));
    const written = Array.from({ length: 1 + Math.floor(random() * 12) }, (_, i) => pathAt(i * 2 + 1));
    const paths = [...other, ...written].sort();
    const drift = { before: record([]), after: record(paths.map((path) => entry(path))) };
    const result = buildTaskResult({ ...FACTS, toolSteps: written.map(doneWrite) }, [], NO_WRITES, drift);

    assert.deepEqual(result.otherChanges, other.slice(0, 1000));
    assert.equal(result.otherChangesCount, count);
    const further = count - 200;
    assert.deepEqual(otherChangeLines(render(result)), [
      ...other.slice(0, 200).map((path) => `- ${path}`),
      ...(further > 0 ? [`- [${further} more ${further === 1 ? 'entry' : 'entries'} not shown]`] : []),
    ]);
  });
});

test('precomputed paths with drift notes build the same attribution as a comparison of full records', () => {
  forAll(250, 67991, (random) => {
    const full = { before: generatedRecord(random), after: generatedRecord(random) };
    const notes = { before: driftNote(full.before), after: driftNote(full.after) };
    const facts = { ...FACTS, toolSteps: PATH_POOL.filter(() => random() < 0.25).map(doneWrite) };
    const { drift: fullDrift, ...compared } = buildTaskResult(facts, [], NO_WRITES, full);
    const { drift: noteDrift, ...precomputed } = buildTaskResult(facts, [], NO_WRITES, notes, changedPaths(full));
    assert.equal(fullDrift, full);
    assert.equal(noteDrift, notes);
    assert.deepEqual(precomputed, compared);
  });
});

test('a drift note preserves present metadata and omits fields without a fingerprint', () => {
  assert.equal(driftNote(null), null);
  assert.equal(driftNote(undefined), null);
  assert.deepEqual(driftNote({ head: 'a' }), { head: 'a' });
  assert.deepEqual(driftNote(record([], { partial: true })), { head: null, takenAt: '2026-12-23T00:00:00.000Z', count: 1, partial: true });
});

const taskFixture = (t, before, takeAfter) => {
  const root = makeTempDir(t, 'agy-task-record-');
  const dir = join(root, 'job');
  const workspaceRoot = join(root, 'workspace');
  mkdirSync(workspaceRoot);
  mkdirSync(join(dir, 'assets'), { recursive: true });
  writeFileSync(join(dir, 'assets', 'write-task.md'), readPromptTemplate('write-task'));
  const request = { kind: 'task', profile: 'task-write', cwd: workspaceRoot, workspaceRoot, taskText: 'Fix it.' };
  const driftRecord = t.mock.fn(takeAfter);
  driftRecord.mock.mockImplementationOnce(async () => before);
  const kind = makeTaskKind({ bounds: () => ({ printTimeout: '57m' }), driftRecord, readLedger: () => [] });
  return { kind, job: { id: 'task-a-000001', dir, stateRoot: root, request } };
};

const build = (kind, job, jobFacts) => {
  const listed = notices('task', { request: job.request, runFacts: FACTS, jobFacts }, OUTCOME);
  return kind.buildResult({ jobId: job.id, request: job.request, jobFacts, facts: FACTS, outcome: OUTCOME, notices: listed, nonce: NONCE });
};

test('the task kind shares changed paths and notes while the job folder keeps the full first record', async (t) => {
  const before = record([entry('changed.txt')], { status: [{ path: 'changed.txt', code: ' M' }] });
  const after = record([entry('changed.txt', 2)], { partial: true, status: [{ path: 'changed.txt', code: 'MM' }] });
  const { kind, job } = taskFixture(t, before, async () => after);
  const settings = await kind.prepare(job);
  const verified = await kind.verify(job, FACTS);
  const note = { head: before.head, takenAt: before.takenAt, count: 1, partial: false };
  assert.deepEqual(settings.jobFacts.drift, { before: note, after: null });
  assert.deepEqual(verified.drift, { before: note, after: { ...note, count: 2, partial: true } });
  assert.deepEqual(verified.changedPaths, ['changed.txt']);
  assert.deepEqual(JSON.parse(readFileSync(join(job.dir, DRIFT_BEFORE_FILE), 'utf8')), before);

  const built = build(kind, job, { ...settings.jobFacts, ...verified });
  assert.deepEqual(built.payload.task.drift, verified.drift);
  assert.deepEqual(built.renderInput.result.drift, verified.drift);
  assert.deepEqual(built.payload.task.otherChanges, ['changed.txt']);
  assert.deepEqual(built.renderInput.notices.find(({ id }) => id === 'other_changes'), { id: 'other_changes', params: { count: 1 } });
  assert.match(built.rendered, /^Rescue answer\.$/m);
});

test('verification reports no changed paths when either drift record is missing', async (t) => {
  const before = record([entry('file.txt')]);
  const after = record([entry('file.txt', 2)]);
  const missingBefore = taskFixture(t, before, async () => after);
  await missingBefore.kind.prepare(missingBefore.job);
  rmSync(join(missingBefore.job.dir, DRIFT_BEFORE_FILE));
  const left = await missingBefore.kind.verify(missingBefore.job, FACTS);
  assert.deepEqual(left.drift, { before: null, after: driftNote(after) });
  assert.deepEqual(left.changedPaths, []);

  const missingAfter = taskFixture(t, before, async () => { throw new Error('No second record'); });
  await missingAfter.kind.prepare(missingAfter.job);
  const right = await missingAfter.kind.verify(missingAfter.job, FACTS);
  assert.deepEqual(right.drift, { before: driftNote(before), after: null });
  assert.deepEqual(right.changedPaths, []);
});

test('the result with both serialized copies grows by at most 100 bytes from 5,000 to 20,000 changes', async (t) => {
  const size = async (count) => {
    const entries = (mtimeMs) => Array.from({ length: count }, (_, index) => entry(pathAt(index), mtimeMs));
    const { kind, job } = taskFixture(t, record(entries(1)), async () => record(entries(2)));
    const settings = await kind.prepare(job);
    const verified = await kind.verify(job, FACTS);
    const { payload, renderInput, rendered } = build(kind, job, { ...settings.jobFacts, ...verified });
    assert.equal(payload.task.otherChangesCount, count);
    assert.equal(payload.task.otherChanges.length, 1000);
    assert.equal(renderInput.notices.find(({ id }) => id === 'other_changes').params.count, count);
    assert.match(rendered, /^Rescue answer\.$/m);
    return Buffer.byteLength(JSON.stringify({ ...payload, renderInput, rendered }));
  };
  const small = await size(5000);
  const large = await size(20_000);
  assert.ok(Math.abs(large - small) <= 100, `serialized sizes: ${small} and ${large} bytes`);
});

test('a stored result without the full count renders the remaining count from its list', () => {
  const paths = Array.from({ length: 203 }, (_, index) => pathAt(index));
  const { otherChangesCount, ...result } = buildTaskResult(FACTS, []);
  const stored = JSON.parse(JSON.stringify({ ...result, otherChanges: paths }));
  assert.deepEqual(otherChangeLines(render(stored)), [...paths.slice(0, 200).map((path) => `- ${path}`), '- [3 more entries not shown]']);
});
