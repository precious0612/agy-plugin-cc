// SPDX-License-Identifier: Apache-2.0
/** @file Checks what the answer of git means for a view: a file gets in only when git clearly counts it to the project, every repository has its own say, and a view says how much it covers. */

import assert from 'node:assert/strict';
import { chmodSync, existsSync, lstatSync, mkdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { test } from 'node:test';
import { takeView } from '../plugins/agy/scripts/lib/project-view.mjs';
import { GAPS } from '../plugins/agy/scripts/lib/view-rule.mjs';
import { atFirst, failing } from './records-stage.mjs';
import { ALL, addSubmodule, checkRefusal, commit, fill, git, pathsOf, projectOf, reasonsOf, rightsTo, whileDisk, withAnswer } from './view-stage.mjs';

const NO_ANSWER = /^Git does not say for sure/;
const MISSING_ID = '1'.repeat(40);

const submoduleEntry = (root, env, path) => git(root, ['update-index', '--add', '--cacheinfo', `160000,${MISSING_ID},${path}`], env);

// Takes a view without a copy and gives its files with their standing, and what was left out.
const seen = async (project, rights, env) => {
  const view = await takeView(project, rights, { target: null, env });
  assert.ok(view.ok, view.reason);
  return [Object.fromEntries(view.manifest.files.map(({ path, git: standing }) => [path, standing])), reasonsOf(view)];
};

test('each file carries its standing in git, and naming an ignored one is the only exception', async (t) => {
  const { root, env } = projectOf(t, { '.gitignore': '*.log\n', kept: 'k', new: 'n', 'a.log': 'a', 'b.log': 'b' });
  git(root, ['add', 'kept'], env);
  assert.deepEqual(await seen(root, { ...ALL, named: ['a.log'] }, env), [{ '.gitignore': 'untracked', 'a.log': 'ignored', kept: 'tracked', new: 'untracked' }, { '.git/': 'git', 'b.log': 'ignored' }]);
  const plain = projectOf(t, { a: 'a' }, { isRepository: false });
  assert.deepEqual(await seen(plain.root, ALL, plain.env), [{ a: null }, {}]);
});

test('a file that git does not mention stays out, also when the request names it', async (t) => {
  const { root, env } = projectOf(t, { '.gitignore': '*.log\n', a: 'a', 'module/private.log': 'p', 'module/deep/code.js': 'c' });
  // The entry of a submodule whose repository is not there: git says nothing about these files.
  submoduleEntry(root, env, 'module');
  assert.deepEqual(await seen(root, ALL, env), [{ '.gitignore': 'untracked', a: 'untracked' }, { '.git/': 'git', 'module/': 'unknown' }]);
  for (const entry of ['module/', 'module/private.log', 'module/deep/']) assert.deepEqual(await seen(root, rightsTo(entry), env), [{}, { 'module/': 'unknown' }], entry);
  // A project that lies in there itself holds no known file at all.
  assert.deepEqual(await seen(join(root, 'module/deep'), ALL, env), [{}, { 'code.js': 'unknown' }]);
  // A silence of any other kind is the same: here git leaves one file out of its lists.
  const { base, root: other, env: usual } = projectOf(t, { a: 'a', b: 'b' });
  const silent = withAnswer(base, usual, '*--others\\ --exclude*', "printf 'a\\000'");
  assert.deepEqual(await seen(other, { ...ALL, named: ['b'] }, silent), [{ a: 'untracked' }, { '.git/': 'git', b: 'unknown' }]);
});

test('a project whose git works on another folder is not shown', async (t) => {
  const { base, root, env } = projectOf(t, { '.gitignore': 'private.txt\n', 'a.js': 'a', 'private.txt': 'p' });
  fill(join(base, 'original'), { 'a.js': 'a', 'private.txt': 'p' });
  git(root, ['config', 'core.worktree', join(base, 'original')], env);
  checkRefusal(await takeView(root, ALL, { target: null, env }), base, 'view_unavailable', NO_ANSWER);
});

test('a listed name in another spelling counts only when it leads to the same file', async (t) => {
  const { root, env } = projectOf(t, { 'Src/code.js': 'c' });
  git(root, ['config', 'core.ignorecase', 'true'], env);
  git(root, ['add', 'Src/code.js'], env);
  renameSync(join(root, 'Src'), join(root, 'src'));
  const isLoose = existsSync(join(root, 'SRC'));
  // WHY: on a disk that keeps both spellings apart, git still takes them for one here and says nothing about the file.
  const standing = isLoose ? [{ 'src/code.js': 'tracked' }, { '.git/': 'git' }] : [{}, { '.git/': 'git', 'src/code.js': 'unknown' }];
  assert.deepEqual(await seen(root, ALL, env), standing);
  // Two files whose names differ only in letter case: the private one is not the one that git keeps. Neither the disk nor the number alone makes them one.
  const { dev, ino } = lstatSync(join(root, 'src/code.js'), { bigint: true });
  for (const other of [undefined, { dev, ino: ino + 1n }, { dev: dev + 1n, ino }]) {
    const apart = (call, path, options) => (String(path) === join(realpathSync(root), 'Src/code.js') && options?.throwIfNoEntry === false ? other : call());
    assert.deepEqual(await whileDisk('lstatSync', apart, () => seen(root, ALL, env)), [{}, { '.git/': 'git', 'src/code.js': 'unknown' }]);
  }
});

test('a separate repository inside the project stays out as a whole, whatever is named, and is a project of its own', async (t) => {
  const { root, env } = projectOf(t, {
    '.gitignore': 'config.local\nvendor/\n', a: 'a', 'app/index.js': 'i', 'app/config.local': 'c', 'app/.gitignore': '!config.local\n*.inner\n', 'app/y.inner': 'y', 'vendor/lib/code.js': 'v', 'vendor/plain.js': 'p', 'kept/k.js': 'k',
  });
  commit(root, env, 'kept/k.js');
  for (const inner of ['app', 'vendor/lib', 'kept']) git(join(root, inner), ['init', '-q'], env);
  git(join(root, 'app'), ['add', 'index.js'], env);
  const view = await takeView(root, ALL, { target: null, env });
  assert.deepEqual([pathsOf(view), reasonsOf(view)], [['.gitignore', 'a'], { '.git/': 'git', 'app/': 'repository', 'kept/': 'repository', 'vendor/': 'ignored' }]);
  assert.equal(view.manifest.coverage, 'excluded', 'never complete');
  for (const [entry, reported] of [['app/', 'app/'], ['app/index.js', 'app/'], ['app/config.local', 'app/'], ['kept/k.js', 'kept/'], ['vendor/lib/', 'vendor/lib/'], ['vendor/lib/code.js', 'vendor/lib/']]) {
    const named = await takeView(root, rightsTo(entry), { target: null, env });
    assert.deepEqual([pathsOf(named), reasonsOf(named), named.manifest.coverage], [[], { [reported]: 'repository' }, 'excluded'], entry);
  }
  assert.deepEqual(await seen(root, rightsTo('vendor/'), env), [{ 'vendor/plain.js': 'ignored' }, { 'vendor/lib/': 'repository' }]);
  // Opened as a project, its own rules count and no others.
  assert.deepEqual(await seen(join(root, 'app'), ALL, env), [{ '.gitignore': 'untracked', 'config.local': 'untracked', 'index.js': 'tracked' }, { '.git/': 'git', 'y.inner': 'ignored' }]);
  // The same in a folder without git, which needs no git to know the border.
  const plain = projectOf(t, { a: 'a', 'one/b': 'b', 'two/c': 'c', 'two/.git': 'gitdir: ../gone\n' }, { isRepository: false });
  git(join(plain.root, 'one'), ['init', '-q'], plain.env);
  assert.deepEqual(await seen(plain.root, ALL, { ...plain.env, PATH: join(plain.base, 'nowhere') }), [{ a: null }, { 'one/': 'repository', 'two/': 'repository' }]);
});

test('a submodule belongs to the project and speaks for its own files alone', async (t) => {
  const { root, env } = projectOf(t, { '.gitignore': '*.log\n', a: 'a', 'module/kept.log': 'k', 'module/new.log': 'n', 'module/.gitignore': 'own\n', 'module/own': 'o', 'module/deep/x': 'x', 'module/deep/own': 'o', 'module/other/y': 'y' });
  addSubmodule(root, env, 'module', ['kept.log', '.gitignore']);
  addSubmodule(join(root, 'module'), env, 'deep', ['x']);
  git(join(root, 'module/other'), ['init', '-q'], env);
  assert.deepEqual(await seen(root, ALL, env), [
    { '.gitignore': 'untracked', a: 'untracked', 'module/.gitignore': 'tracked', 'module/deep/own': 'untracked', 'module/deep/x': 'tracked', 'module/kept.log': 'tracked', 'module/new.log': 'untracked' },
    { '.git/': 'git', 'module/.git/': 'git', 'module/deep/.git/': 'git', 'module/other/': 'repository', 'module/own': 'ignored' },
  ]);
  assert.deepEqual(await seen(root, rightsTo('module/own', 'module/new.log'), env), [{ 'module/new.log': 'untracked', 'module/own': 'ignored' }, {}]);
});

test('a repository above the project has no say when the project has its own', async (t) => {
  const { root, env } = projectOf(t, { '.gitignore': '.worktrees/\n*.private\n', 'src/a.js': 'a' });
  commit(root, env, 'src/a.js', '.gitignore');
  // A second worktree in an ignored folder, as tools for parallel work make it.
  git(root, ['worktree', 'add', '-q', '.worktrees/second'], env);
  const second = join(root, '.worktrees/second');
  fill(second, { 'src/new.js': 'n', 'src/b.private': 'b' });
  assert.deepEqual(await seen(second, ALL, env), [{ '.gitignore': 'tracked', 'src/a.js': 'tracked', 'src/new.js': 'untracked' }, { '.git': 'git', 'src/b.private': 'ignored' }]);
  // A home folder under git that ignores everything: a project with its own repository is shown, one without is not.
  const home = projectOf(t, { '.gitignore': '*\n', 'work/own/a.js': 'a', 'work/none/b.js': 'b' });
  git(join(home.root, 'work/own'), ['init', '-q'], home.env);
  assert.deepEqual(await seen(join(home.root, 'work/own'), ALL, home.env), [{ 'a.js': 'untracked' }, { '.git/': 'git' }]);
  assert.deepEqual(await seen(join(home.root, 'work/none'), ALL, home.env), [{}, { 'b.js': 'ignored' }]);
});

test('a folder with a .git that is no repository belongs to the outer one, and a broken one stops the view', async (t) => {
  const { base, root, env } = projectOf(t, { '.gitignore': '*.log\n', 'copied/.git/config': 'x', 'copied/a.js': 'a', 'copied/a.log': 'a' });
  assert.deepEqual(await seen(root, ALL, env), [{ '.gitignore': 'untracked', 'copied/a.js': 'untracked' }, { '.git/': 'git', 'copied/.git/': 'git', 'copied/a.log': 'ignored' }]);
  rmSync(join(root, 'copied/.git'), { recursive: true });
  writeFileSync(join(root, 'copied/.git'), 'gitdir: ../gone\n');
  checkRefusal(await takeView(root, ALL, { target: null, env }), base, 'view_unavailable', NO_ANSWER);
  // Where nobody needs to look into the folder, it plays no part.
  assert.deepEqual(await seen(root, rightsTo('.gitignore'), env), [{ '.gitignore': 'untracked' }, {}]);
});

test('a closed folder is left out alone, and the view says that a part is missing', { skip: process.getuid() === 0 }, async (t) => {
  const { base, root, env } = projectOf(t, { '.gitignore': '*.log\n', a: 'a', 'a.log': 'a', 'src/b': 'b', 'data/x': 'x' });
  chmodSync(join(root, 'data'), 0o000);
  try {
    const view = await takeView(root, ALL, { target: null, env });
    assert.deepEqual([pathsOf(view), reasonsOf(view), view.manifest.coverage], [['.gitignore', 'a', 'src/b'], { '.git/': 'git', 'a.log': 'ignored', 'data/': 'unreadable' }, 'partial']);
    // Where no right covers the folder, nothing of what was approved is missing.
    const part = await takeView(root, rightsTo('src/'), { target: null, withoutGaps: true, env });
    assert.deepEqual([pathsOf(part), part.manifest.coverage], [['src/b'], 'complete']);
    checkRefusal(await takeView(root, ALL, { target: null, withoutGaps: true, env }), base, 'view_incomplete', /cannot be shown: 1 unreadable, 0 unknown, 0 missing\.$/);
    // Rules that nobody can read are another matter.
    chmodSync(join(root, '.gitignore'), 0o000);
    checkRefusal(await takeView(root, ALL, { target: null, env }), base, 'view_unavailable', NO_ANSWER);
  } finally {
    chmodSync(join(root, 'data'), 0o700);
  }
});

test('a view says how much of the approved material it covers, and can be refused when a part is missing', async (t) => {
  const { base, root, env } = projectOf(t, { a: 'a', 'b/c': 'c', '.env': 'secret' }, { isRepository: false });
  const take = (rights, withoutGaps) => takeView(root, rights, { target: null, withoutGaps, env });
  assert.deepEqual([(await take(rightsTo('a', 'b/'), true)).manifest.coverage, (await take(ALL, true)).manifest.coverage, (await take(rightsTo('a', 'gone'), false)).manifest.coverage], ['complete', 'excluded', 'partial']);
  checkRefusal(await take(rightsTo('a', 'gone', 'gone/too'), true), base, 'view_incomplete', /0 unreadable, 0 unknown, 2 missing\.$/);
  const denied = (call, path) => (String(path) === join(root, 'a') ? failing('EACCES')() : call());
  checkRefusal(await whileDisk('openSync', denied, () => take(ALL, true)), base, 'view_incomplete', /1 unreadable/);
  assert.deepEqual(GAPS, ['unreadable', 'unknown', 'missing']);
});

test('a project at rest is looked at once before and once after the reading, and once more while something is unknown', async (t) => {
  const looksAt = async (root, env) => {
    let looks = 0;
    const count = (call, path) => { looks += String(path) === realpathSync(root) ? 1 : 0; return call(); };
    await whileDisk('opendirSync', count, () => seen(root, ALL, env));
    return looks;
  };
  const { root, env } = projectOf(t, { '.gitignore': '*.log\n', a: 'a', 'a.log': 'a' });
  assert.equal(await looksAt(root, env), 2);
  const doubtful = projectOf(t, { 'module/x': 'x' });
  submoduleEntry(doubtful.root, doubtful.env, 'module');
  assert.equal(await looksAt(doubtful.root, doubtful.env), 2, 'also without any file to read');
});

test('a file that appears between the answer of git and the look into its folder is classified again', async (t) => {
  const { root, env } = projectOf(t, { '.gitignore': '*.log\n', a: 'a', 'src/b': 'b' });
  const real = realpathSync(root);
  const appear = atFirst((path) => String(path).replace(/\/$/, '') === join(real, 'src'), (call) => { fill(real, { 'src/new': 'n', 'src/new.log': 'l' }); return call(); });
  const [files, leftOut] = await whileDisk('opendirSync', appear, () => seen(root, ALL, env));
  assert.deepEqual([files, leftOut], [{ '.gitignore': 'untracked', a: 'untracked', 'src/b': 'untracked', 'src/new': 'untracked' }, { '.git/': 'git', 'src/new.log': 'ignored' }]);
  // Also when nothing else has to be read.
  const empty = projectOf(t, {});
  mkdirSync(join(empty.root, 'src'));
  const later = atFirst((path) => String(path).replace(/\/$/, '') === join(realpathSync(empty.root), 'src'), (call) => { fill(empty.root, { 'src/new': 'n' }); return call(); });
  assert.deepEqual(await whileDisk('opendirSync', later, () => seen(empty.root, ALL, empty.env)), [{ 'src/new': 'untracked' }, { '.git/': 'git' }]);
});
