// SPDX-License-Identifier: Apache-2.0
/** @file Checks the review context folder: confined inline reads, the context files with their markers, the manifest, the removal and the launch prune. */

import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { resolveReadPath } from '../plugins/agy/scripts/lib/review-read-paths.mjs';
import { prepare, pruneFolders, readInline, remove } from '../plugins/agy/scripts/lib/review-context.mjs';
import { BEGIN_DATA, END_DATA } from '../plugins/agy/scripts/lib/review-input.mjs';
import { DEFAULT_LIMITS, inputMode } from '../plugins/agy/scripts/lib/review-target.mjs';
import { collectFacts } from '../plugins/agy/scripts/lib/git.mjs';
import { makeTempDir } from './helpers.mjs';

const POSIX = process.platform !== 'win32';
const SENTINEL = 'OUTSIDE-SENTINEL-7f3a';

const layout = (t) => {
  const base = makeTempDir(t);
  const root = join(base, 'repo');
  mkdirSync(join(root, 'sub'), { recursive: true });
  writeFileSync(join(base, 'secret.txt'), `${SENTINEL}\n`);
  writeFileSync(join(root, 'plain.txt'), 'plain text\n');
  return { base, root };
};

test('IT2 check Link and file confinement: the inline read takes a regular text file and refuses links, folders, binaries and oversized files', { skip: !POSIX }, async (t) => {
  const { base, root } = layout(t);
  assert.deepEqual(await readInline(root, 'plain.txt', 100), { ok: true, text: 'plain text\n', bytes: 11 });
  symlinkSync(join(base, 'secret.txt'), join(root, 'abs-link'));
  symlinkSync('../secret.txt', join(root, 'rel-link'));
  symlinkSync('..', join(root, 'sub', 'd'));
  symlinkSync('d/..', join(root, 'sub', 'c'));
  assert.deepEqual(await readInline(root, 'abs-link', 100), { ok: false, reason: 'link' });
  assert.deepEqual(await readInline(root, 'rel-link', 100), { ok: false, reason: 'link' });
  assert.deepEqual(await readInline(root, 'sub/d/plain.txt', 100), { ok: false, reason: 'link' }, 'a link in a parent folder');
  assert.deepEqual(await readInline(root, 'sub/c/secret.txt', 100), { ok: false, reason: 'link' });
  assert.deepEqual(await readInline(root, '../secret.txt', 100), { ok: false, reason: 'outside' });
  assert.deepEqual(await readInline(root, 'sub', 100), { ok: false, reason: 'folder' });
  writeFileSync(join(root, 'bin.dat'), Buffer.from([1, 0, 2]));
  assert.deepEqual(await readInline(root, 'bin.dat', 100), { ok: false, reason: 'binary' });
  writeFileSync(join(root, 'exact.txt'), 'x'.repeat(DEFAULT_LIMITS.untrackedFileBytes));
  writeFileSync(join(root, 'over.txt'), 'x'.repeat(DEFAULT_LIMITS.untrackedFileBytes + 1));
  assert.equal((await readInline(root, 'exact.txt', DEFAULT_LIMITS.untrackedFileBytes)).ok, true, 'a file of 24 KiB goes inline');
  assert.deepEqual(await readInline(root, 'over.txt', DEFAULT_LIMITS.untrackedFileBytes), { ok: false, reason: 'oversized' });
});

test('IT2 check Link and file confinement: a FIFO never blocks the inline read', { skip: !POSIX }, async (t) => {
  const { root } = layout(t);
  assert.equal(spawnSync('mkfifo', [join(root, 'pipe')]).status, 0);
  const started = Date.now();
  assert.deepEqual(await readInline(root, 'pipe', 100), { ok: false, reason: 'special' });
  assert.ok(Date.now() - started < 2000);
});

test('IT2 check Link and file confinement: read paths resolve as the operating system resolves them, links included', { skip: !POSIX }, (t) => {
  const { base, root } = layout(t);
  symlinkSync('..', join(root, 'sub', 'd'));
  symlinkSync('d/..', join(root, 'sub', 'c'));
  const outsideParent = join(base, 'secret.txt');
  assert.equal(resolveReadPath(join(root, 'sub', 'c', 'secret.txt'), root), outsideParent, 'sub/c -> d/.. leads to the parent of the root');
  assert.equal(resolveReadPath(`${root}/sub/d/../secret.txt`, root), outsideParent, 'a .. after a link counts from the link target');
  assert.equal(resolveReadPath(`${root}/../secret.txt`, root), outsideParent);
  assert.equal(resolveReadPath('plain.txt', root), join(root, 'plain.txt'));
  assert.equal(resolveReadPath(join(root, 'missing', 'file.txt'), root), join(root, 'missing', 'file.txt'), 'a missing file inside the root stays inside');
  assert.equal(resolveReadPath(`${root}/missing/../../secret.txt`, root), null, 'a climb past a missing folder does not resolve');
  symlinkSync(join(base, 'gone'), join(root, 'dangling'));
  assert.equal(resolveReadPath(join(root, 'dangling', 'x'), root), null);
});

const repoWithChanges = (t, count) => {
  const base = makeTempDir(t);
  const root = join(base, 'repo');
  const home = join(base, 'home');
  mkdirSync(root);
  mkdirSync(home);
  const env = { ...process.env, HOME: home, GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 'F', GIT_AUTHOR_EMAIL: 'f', GIT_COMMITTER_NAME: 'F', GIT_COMMITTER_EMAIL: 'f' };
  const git = (...args) => assert.equal(spawnSync('git', args, { cwd: root, env }).status, 0, args.join(' '));
  git('init', '-q');
  for (let at = 0; at < count; at += 1) writeFileSync(join(root, `f${at}.txt`), 'base\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'base');
  for (let at = 0; at < count; at += 1) writeFileSync(join(root, `f${at}.txt`), `changed ${at}\n`);
  return { base, root, env };
};

test('the context folder holds one marked patch per path and a marked summary, and the manifest lists them', async (t) => {
  const repo = repoWithChanges(t, 3);
  const facts = await collectFacts(repo.root, { scope: 'auto' }, DEFAULT_LIMITS, { env: repo.env });
  const plan = inputMode(facts, DEFAULT_LIMITS);
  const dir = join(repo.base, 'job');
  mkdirSync(dir);
  const manifest = await prepare({ id: 'review-x', dir, request: {}, stateRoot: repo.base }, facts, plan, 'ctxnonce');
  assert.equal(manifest.inputMode, 'context');
  assert.equal(manifest.contextDir, join(dir, 'context'));
  assert.deepEqual(manifest.patches.map((entry) => entry.path), ['f0.txt', 'f1.txt', 'f2.txt']);
  assert.ok(existsSync(join(dir, 'probe')) && readdirSync(join(dir, 'probe')).length === 0, 'probe/ is an empty folder');
  for (const file of [...manifest.patches.map((entry) => entry.file), join(dir, 'context', 'summary.md')]) {
    const text = readFileSync(file, 'utf8');
    assert.ok(text.startsWith(`${BEGIN_DATA} ctxnonce\n`), file);
    assert.ok(text.endsWith(`${END_DATA} ctxnonce\n`), file);
  }
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'review-manifest.json'), 'utf8')).counts.changed, 3);
  await assert.rejects(prepare({ dir }, facts, plan, 'again'), /EEXIST/, 'the folders are created exclusively');
  await remove({ dir });
  assert.equal(existsSync(join(dir, 'context')) || existsSync(join(dir, 'probe')), false);
});

test('the removal unlinks a link in place of a folder and never follows it', { skip: !POSIX }, async (t) => {
  const base = makeTempDir(t);
  const dir = join(base, 'job');
  const target = join(base, 'keep');
  mkdirSync(dir);
  mkdirSync(target);
  writeFileSync(join(target, 'precious.txt'), 'keep me');
  symlinkSync(target, join(dir, 'context'));
  await remove({ dir });
  assert.equal(existsSync(join(dir, 'context')), false);
  assert.equal(readFileSync(join(target, 'precious.txt'), 'utf8'), 'keep me');
});

test('IT2 check Folder lifecycle: a launch prune removes the folders of terminal jobs and keeps a reaped job while its agy group lives', { skip: !POSIX }, async (t) => {
  const base = makeTempDir(t);
  const jobs = join(base, 'workspace', 'jobs');
  const job = (id, files) => {
    const dir = join(jobs, id);
    mkdirSync(join(dir, 'probe'), { recursive: true });
    mkdirSync(join(dir, 'context'));
    Object.entries(files).forEach(([name, value]) => writeFileSync(join(dir, name), JSON.stringify(value)));
    return dir;
  };
  const done = job('review-done', { 'state.json': { state: 'completed' }, 'result.json': {} });
  const running = job('review-running', { 'state.json': { state: 'running' } });
  const holder = spawn('sleep', ['30'], { detached: true, stdio: 'ignore' });
  t.after(() => {
    try {
      process.kill(-holder.pid, 'SIGKILL');
    } catch {}
  });
  const reaped = job('review-reaped', { 'state.json': { state: 'running', agy: { pgid: holder.pid } }, 'reap.json': { state: 'failed' } });
  assert.equal(pruneFolders(join(base, 'workspace')), 1);
  assert.equal(existsSync(join(done, 'context')), false);
  assert.equal(existsSync(join(running, 'context')), true, 'an active job keeps its folders');
  assert.equal(existsSync(join(reaped, 'probe')), true, 'a reaped job keeps its folders while its agy group lives');
  process.kill(-holder.pid, 'SIGKILL');
  await new Promise((resolve) => holder.once('exit', resolve));
  assert.equal(pruneFolders(join(base, 'workspace')), 1);
  assert.equal(existsSync(join(reaped, 'probe')), false);
});
