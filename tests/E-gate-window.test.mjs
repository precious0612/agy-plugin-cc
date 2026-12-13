// SPDX-License-Identifier: Apache-2.0
/** @file Checks the turn marks, the gate window, its hash and the edit attribution on fixture git repositories. */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { buildWindow, inheritMark, markOf, parseStatus, takeMark, windowHash } from '../plugins/agy/scripts/lib/gate-window.mjs';
import { createMark, readNewestMark } from '../plugins/agy/scripts/lib/state-gate.mjs';
import { makeTempDir } from './helpers.mjs';

const POSIX = process.platform !== 'win32';
const sha256 = (text) => createHash('sha256').update(text).digest('hex');

const makeRepo = (t, files = { 'a.txt': 'a\n', 'b.txt': 'b\n', 'd.txt': 'd\n', 'keep.txt': 'keep\n' }) => {
  const base = makeTempDir(t);
  const repo = join(base, 'repo');
  mkdirSync(repo);
  const env = { ...process.env, HOME: base, GIT_CONFIG_NOSYSTEM: '1' };
  const git = (...args) => {
    const run = spawnSync('git', ['-c', 'user.email=gate@example.invalid', '-c', 'user.name=gate', ...args], { cwd: repo, env, encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr);
    return run.stdout.trim();
  };
  git('init', '-q');
  Object.entries(files).forEach(([name, content]) => writeFileSync(join(repo, name), content));
  if (Object.keys(files).length > 0) {
    git('add', '-A');
    git('commit', '-qm', 'base');
  }
  return { base, repo, git, write: (name, content) => writeFileSync(join(repo, name), content) };
};

const mark = async (repo) => {
  const taken = await takeMark(repo, 30_000);
  assert.ok(taken.ok, taken.problem);
  return markOf(taken.snapshot, new Date().toISOString(), 'Stop');
};

const window = async (repo, turnMark, jobs = []) => {
  const built = await buildWindow(repo, turnMark, jobs);
  assert.ok(built.ok, built.problem);
  return built.build.window;
};

const pathsOf = (gateWindow) => gateWindow.paths.map((entry) => entry.path);

test('the status parser keeps both paths of a rename and every listed path', () => {
  const entries = parseStatus(Buffer.from('R  new.txt\u0000old.txt\u0000?? u.txt\u0000 M a b.txt\u0000'));
  assert.deepEqual(entries, [
    { code: 'R ', path: 'new.txt' },
    { code: 'R ', path: 'old.txt' },
    { code: '??', path: 'u.txt' },
    { code: ' M', path: 'a b.txt' },
  ]);
});

test('IT6 Turn marks: fixture edits yield the expected window and base commit; fallback window', async (t) => {
  const { repo, git, write } = makeRepo(t);
  const head = git('rev-parse', 'HEAD');
  write('a.txt', 'dirty before the mark\n');
  write('keep.txt', 'dirty and unchanged\n');
  const turnMark = await mark(repo);
  assert.equal(turnMark.head, head);
  assert.deepEqual(turnMark.paths.map((entry) => entry.path), ['a.txt', 'keep.txt']);
  write('a.txt', 'changed again after the mark\n');
  write('b.txt', 'edited after the mark\n');
  write('c.txt', 'untracked after the mark\n');
  rmSync(join(repo, 'd.txt'));
  const after = await window(repo, turnMark);
  assert.equal(after.baseCommit, head);
  assert.equal(after.note, 'mark');
  assert.deepEqual(pathsOf(after), ['a.txt', 'b.txt', 'c.txt', 'd.txt']);
  assert.deepEqual(Object.fromEntries(after.paths.map((entry) => [entry.path, entry.status])), { 'a.txt': 'M', 'b.txt': 'M', 'c.txt': '??', 'd.txt': 'D' });
  assert.equal(after.paths.find((entry) => entry.path === 'd.txt').digest, null);
  const fallback = await window(repo, null);
  assert.equal(fallback.note, 'no_mark');
  assert.deepEqual(pathsOf(fallback), ['a.txt', 'b.txt', 'c.txt', 'd.txt', 'keep.txt']);
  const partial = await window(repo, { ...turnMark, partial: true });
  assert.equal(partial.note, 'partial_mark');
  assert.deepEqual(pathsOf(partial), pathsOf(fallback));
});

test('IT6 Turn marks: a commit since the mark joins the window; a commit without a content change keeps the hash', async (t) => {
  const { repo, git, write } = makeRepo(t);
  const turnMark = await mark(repo);
  write('b.txt', 'committed after the mark\n');
  git('commit', '-qam', 'edit b');
  const committed = await window(repo, turnMark);
  assert.deepEqual(pathsOf(committed), ['b.txt']);
  assert.equal(committed.baseCommit, turnMark.head);
  assert.notEqual(committed.head, turnMark.head);
  git('commit', '-q', '--amend', '-m', 'reworded');
  const amended = await window(repo, turnMark);
  assert.notEqual(amended.head, committed.head);
  assert.equal(amended.hash, committed.hash);
  write('b.txt', 'committed after the mark\nand more\n');
  assert.notEqual((await window(repo, turnMark)).hash, committed.hash);
});

test('an unborn branch marks the empty tree, and a clean repository yields an empty window', async (t) => {
  const unborn = makeRepo(t, {});
  const turnMark = await mark(unborn.repo);
  assert.equal(turnMark.head, '4b825dc642cb6eb9a060e54bf8d69288fbee4904');
  unborn.write('new.txt', 'n\n');
  assert.deepEqual(pathsOf(await window(unborn.repo, turnMark)), ['new.txt']);
  const clean = makeRepo(t);
  assert.deepEqual(pathsOf(await window(clean.repo, await mark(clean.repo))), []);
});

test('a rename counts as a change of both of its paths', async (t) => {
  const { repo, git } = makeRepo(t);
  const turnMark = await mark(repo);
  git('mv', 'b.txt', 'renamed.txt');
  assert.deepEqual(pathsOf(await window(repo, turnMark)), ['b.txt', 'renamed.txt']);
});

test('IT6 Job attribution: job path out with its id; also-written and changed-while-running flags', async (t) => {
  const { repo, write } = makeRepo(t);
  const turnMark = await mark(repo);
  write('a.txt', 'written by the job\n');
  write('c.txt', 'written by a job command\n');
  write('b.txt', 'written by the user after the job\n');
  const job = { jobId: 'task-1', running: false, startedAt: turnMark.at, endedAt: new Date().toISOString(), writes: [{ path: join(repo, 'a.txt'), digest: sha256('written by the job\n') }], drift: null, changedPaths: ['c.txt'] };
  const attributed = await window(repo, turnMark, [job]);
  assert.deepEqual(attributed.jobPaths, [{ path: 'a.txt', jobId: 'task-1' }]);
  assert.deepEqual(
    attributed.paths.map((entry) => [entry.path, entry.flag]),
    [
      ['b.txt', null],
      ['c.txt', { kind: 'changed_while_running', jobId: 'task-1' }],
    ],
  );
  write('a.txt', 'edited again by Claude\n');
  const later = await window(repo, turnMark, [job]);
  assert.deepEqual(later.jobPaths, []);
  assert.deepEqual(later.paths.find((entry) => entry.path === 'a.txt').flag, { kind: 'also_written', jobId: 'task-1' });
  const review = { jobId: 'review-1', running: true, startedAt: turnMark.at, endedAt: null, writes: [], drift: null, changedPaths: [join(repo, 'b.txt')] };
  assert.deepEqual((await window(repo, turnMark, [review])).paths.find((entry) => entry.path === 'b.txt').flag, { kind: 'changed_while_running', jobId: 'review-1' });
});

test('IT6 Gate input: the window reads no file outside the root and follows no link', { skip: !POSIX }, async (t) => {
  const { base, repo } = makeRepo(t);
  writeFileSync(join(base, 'outside-secret.txt'), 'outside\n');
  const turnMark = await mark(repo);
  symlinkSync(join(base, 'outside-secret.txt'), join(repo, 'link.txt'));
  const built = await window(repo, turnMark);
  const entry = built.paths.find((candidate) => candidate.path === 'link.txt');
  assert.equal(entry.digest, sha256(join(base, 'outside-secret.txt')));
  assert.notEqual(entry.digest, sha256('outside\n'));
});

test('the window hash covers the base commit and the sorted pairs of path and digest', () => {
  const paths = [
    { path: 'b', digest: '2' },
    { path: 'a', digest: '1' },
  ];
  assert.equal(windowHash('base', paths), windowHash('base', [...paths].reverse()));
  assert.notEqual(windowHash('base', paths), windowHash('other', paths));
  assert.notEqual(windowHash('base', paths), windowHash('base', [{ path: 'a', digest: '1' }]));
});

test('a window beyond its bound fails with the bound label, and a folder outside git fails', async (t) => {
  const { repo } = makeRepo(t);
  assert.deepEqual(await buildWindow(repo, null, [], { budgetMs: 0 }), { ok: false, problem: 'bound' });
  const plain = makeTempDir(t);
  const outside = await takeMark(plain, 30_000);
  assert.equal(outside.ok, false);
});

test('IT7 Gate across /clear: the new session copies the newest predecessor mark once', (t) => {
  const stateRoot = join(makeTempDir(t), 'state');
  const key = 'repo-0123456789abcdef';
  const workspaceDir = join(stateRoot, 'workspaces', key);
  mkdirSync(workspaceDir, { recursive: true });
  const before = '11111111-1111-4111-8111-111111111111';
  const after = '22222222-2222-4222-8222-222222222222';
  const turnMark = { schemaVersion: 1, head: 'a'.repeat(40), paths: [], partial: false, at: '2026-12-01T00:00:00.000Z', writer: 'Stop' };
  assert.equal(inheritMark(workspaceDir, after, before), null);
  createMark(stateRoot, key, before, turnMark);
  createMark(stateRoot, key, before, { ...turnMark, head: 'b'.repeat(40) });
  const copied = inheritMark(workspaceDir, after, before);
  assert.equal(copied.head, 'b'.repeat(40));
  assert.equal(copied.writer, `inherited from ${before} mark 2`);
  assert.deepEqual(readNewestMark(stateRoot, key, after), { number: 1, mark: copied });
  assert.equal(inheritMark(workspaceDir, after, before), null);
});
