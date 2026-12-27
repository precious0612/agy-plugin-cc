// SPDX-License-Identifier: Apache-2.0
/** @file Checks the questions to git about the files of a folder: exact classes, no answer instead of a doubtful one, no program of the project, and no standstill. */

import assert from 'node:assert/strict';
import childProcess, { execFileSync, spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { chmodSync, existsSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import process from 'node:process';
import { test } from 'node:test';
import { fixedFolders, programIn } from '../plugins/agy/scripts/lib/find-program.mjs';
import { askerOf, repositoryOf } from '../plugins/agy/scripts/lib/git-classes.mjs';
import { fill, git, projectOf, turnsOf, withAnswer, withGit } from './view-stage.mjs';

const MS = 20_000;
const LISTING = ['ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z'];
const IS_ROOT = process.getuid() === 0;
const MISSING_ID = '1'.repeat(40);

const at = (top, within = '') => ({ top, within });
const classes = (env, top, within) => askerOf(env).classesIn(at(top, within), MS);
const sorted = (answer) => answer && Object.fromEntries(Object.entries(answer).map(([name, paths]) => [name, paths.toSorted()]));
const NOTHING = { tracked: [], links: [], untracked: [], ignored: [] };

// Notes a file in the index as not checked out, and takes its content away unless the repository has it.
const leaveOut = (root, env, path, id = MISSING_ID) => {
  git(root, ['update-index', '--add', '--cacheinfo', `100644,${id},${path}`], env);
  git(root, ['update-index', '--skip-worktree', path], env);
};

test('git tells the four classes of files in a folder, relative to it', async (t) => {
  const { root, env } = projectOf(t, { '.gitignore': 'dist/\n*.log\n', kept: 'k', 'kept.log': 'k', new: 'n', 'a.log': 'a', 'dist/deep/x': 'x', 'src/only.log': 'l', 'mixed/a.log': 'a', 'mixed/deep/b': 'b', 'mixed/deep/c': 'c' });
  assert.deepEqual(await classes(env, root), { tracked: [], links: [], untracked: ['.gitignore', 'kept', 'mixed/deep/b', 'mixed/deep/c', 'new'], ignored: ['a.log', 'dist/', 'kept.log', 'mixed/a.log', 'src/', 'src/only.log'] }, 'a repository without anything kept');
  git(root, ['add', '--force', 'kept', 'kept.log', 'mixed/deep/b'], env);
  git(root, ['update-index', '--add', '--cacheinfo', `160000,${MISSING_ID},module`], env);
  assert.deepEqual(sorted(await classes(env, root)), { tracked: ['kept', 'kept.log', 'mixed/deep/b'], links: ['module'], untracked: ['.gitignore', 'mixed/deep/c', 'new'], ignored: ['a.log', 'dist/', 'mixed/a.log', 'src/', 'src/only.log'] });
  // The same for a folder inside: only its own files, and an empty text for the folder itself.
  assert.deepEqual(sorted(await classes(env, root, 'mixed/')), { ...NOTHING, tracked: ['deep/b'], untracked: ['deep/c'], ignored: ['a.log'] });
  assert.deepEqual(sorted(await classes(env, root, 'mixed/deep/')), { ...NOTHING, tracked: ['b'], untracked: ['c'] });
  for (const within of ['dist/', 'dist/deep/']) assert.deepEqual(await classes(env, root, within), { ...NOTHING, ignored: [''] }, within);
  const empty = projectOf(t, {});
  assert.deepEqual(await classes(empty.env, empty.root), NOTHING);
});

test('git tells whether a rule ignores a folder itself, whatever the folder holds', async (t) => {
  const { root, env } = projectOf(t, {
    '.gitignore': 'dist/\n*.log\n:x/\nout/*\nkept/\nconfig/*\n!config/example\ndata/**\n!data/keep\nn\u00E9/\n', 'dist/deep/x': 'x', 'src/only.log': 'l', ':x/y': 'y', 'out/in/x': 'x', 'kept/a': 'a', 'config/example': 'e', 'config/prod': 'p', 'data/keep': 'k', 'data/d': 'd', 'n\u00E9/x': 'x',
  });
  git(root, ['add', '--force', 'kept/a'], env);
  const { isIgnored } = askerOf(env);
  const answers = { 'dist/': true, 'dist/deep/': true, ':x/': true, 'out/in/': true, 'kept/': true, 'n\u00E9/': true, 'out/': false, 'src/': false, 'config/': false, 'data/': false, '.git/': false };
  for (const [within, answer] of Object.entries(answers)) assert.equal(await isIgnored(at(root, within), MS), answer, within);
  // A repository inside an ignored folder does not hide the rule of the outer one.
  git(join(root, 'dist/deep'), ['init', '-q'], env);
  for (const within of ['dist/deep/', 'dist/deep/further/']) assert.equal(await isIgnored(at(root, within), MS), true, within);
});

test('git tells which repository it uses in a folder', async (t) => {
  const { base, root, env } = projectOf(t, { 'plain/a': 'a', 'inner/b': 'b', 'pretended/.git/config': 'x' });
  git(join(root, 'inner'), ['init', '-q'], env);
  const { isUsedIn } = askerOf(env);
  const answers = { '': true, plain: true, inner: false, pretended: true };
  for (const [folder, answer] of Object.entries(answers)) assert.equal(await isUsedIn(join(root, folder), root, MS), answer, folder);
  assert.deepEqual([await isUsedIn(join(root, 'inner'), join(root, 'inner'), MS), await isUsedIn(base, root, MS)], [true, null]);
});

test('every question carries all protections and one language, whatever the environment says', async (t) => {
  const { base, root, env } = projectOf(t, { a: 'a', 'sub/b': 'b' });
  // WHY: a git without translations, or one that knows both protections against a fetch, would not notice that one is missing. So this one demands each of them.
  const demands = { LC_ALL: 'C', GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: 'none', GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' };
  const strict = withGit(base, { ...env, LC_ALL: 'de_DE.UTF-8', GIT_ALLOW_PROTOCOL: 'ssh', GIT_NO_LAZY_FETCH: '0' }, `${Object.entries(demands).map(([name, value]) => `[ "$${name}" = '${value}' ] || exit 9`).join('\n')}\n[ "$1 $2" = '-c core.fsmonitor=' ] || exit 9\nexec "$REAL" "$@"`);
  const { classesIn, isIgnored, isUsedIn } = askerOf(strict);
  assert.deepEqual([(await classesIn(at(root), MS))?.untracked, await isIgnored(at(root, 'sub/'), MS), await isUsedIn(join(root, 'sub'), root, MS)], [['a', 'sub/b'], false, true]);
});

test('variables that lead git elsewhere do not reach it, and the configuration of the user does', async (t) => {
  const other = projectOf(t, { '.gitignore': '*\n' });
  const { base, root, env } = projectOf(t, { 'a.private': 'a', 'b.mine': 'b', c: 'c' });
  fill(root, { '.git/info/exclude': '*.private\n' });
  fill(base, { mine: '*.mine\n' });
  const configured = { ...env, GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.excludesFile', GIT_CONFIG_VALUE_0: join(base, 'mine') };
  const expected = { ...NOTHING, untracked: ['c'], ignored: ['a.private', 'b.mine'] };
  assert.deepEqual(await classes(configured, root), expected);
  const place = join(other.root, '.git');
  const misled = { GIT_DIR: place, GIT_COMMON_DIR: place, GIT_WORK_TREE: other.root, GIT_INDEX_FILE: join(place, 'index'), GIT_OBJECT_DIRECTORY: join(place, 'objects'), GIT_NAMESPACE: 'x', GIT_LITERAL_PATHSPECS: '1', GIT_ICASE_PATHSPECS: '1', GIT_CEILING_DIRECTORIES: root, GIT_SOMETHING_NEW: 'x', LC_ALL: 'de_DE.UTF-8', LANGUAGE: 'de' };
  for (const [name, value] of Object.entries(misled)) assert.deepEqual(await classes({ ...configured, [name]: value }, root), expected, name);
  assert.deepEqual(await classes({ ...configured, ...misled }, root), expected);
});

test('no answer comes when git works on another folder than the asked one', async (t) => {
  const { base, root, env } = projectOf(t, { a: 'a', private: 'p', '.gitignore': 'private\n' });
  fill(join(base, 'other'), { a: 'a' });
  git(root, ['config', 'core.worktree', join(base, 'other')], env);
  assert.equal(await classes(env, root), null);
  git(root, ['config', 'core.worktree', join(base, 'gone')], env);
  assert.equal(await classes(env, root), null);
  // The way back to the same folder is no other one.
  git(root, ['config', 'core.worktree', root], env);
  assert.deepEqual((await classes(env, root)).ignored, ['private']);
  // A folder that only looks like a repository leaves the question to one above it.
  mkdirSync(join(root, 'sub/.git'), { recursive: true });
  assert.equal(await classes(env, join(root, 'sub')), null);
});

test('no answer comes when git is missing, fails, complains, is ended or is cut off', async (t) => {
  const { base, root, env } = projectOf(t, { a: 'a', 'sub/b': 'b' });
  assert.deepEqual((await classes(env, root)).untracked, ['a', 'sub/b']);
  const bare = projectOf(t, { a: 'a' }, { isRepository: false });
  const answers = async (used, top = root) => [await classes(used, top), await askerOf(used).isIgnored(at(top, 'sub/'), MS), await askerOf(used).isUsedIn(top, top, MS)];
  assert.deepEqual(await answers({ ...env, PATH: join(base, 'nowhere') }), [null, null, null], 'no git');
  assert.deepEqual(await answers(bare.env, bare.root), [null, null, null], 'no repository');
  // Each single question that fails or complains is enough.
  const questions = { stage: '*--stage*-z', others: '*--others\\ --exclude*', ignored: '*--others\\ --ignored*', top: '*rev-parse*', rules: '*top,glob*' };
  const failures = { 'an exit code': 'exit 3', killed: 'kill -9 $$', 'no end mark': "printf 'sub/b'", warning: '"$REAL" "$@"; echo \'warning: unable to access\' >&2', error: '"$REAL" "$@"; echo \'error: x\' >&2', fatal: '"$REAL" "$@"; echo \'fatal: x\' >&2' };
  for (const [question, pattern] of Object.entries(questions)) {
    for (const [failure, script] of Object.entries(failures)) {
      if (question === 'top' && !['an exit code', 'killed', 'no end mark'].includes(failure)) continue;
      assert.equal(await classes(withAnswer(base, env, pattern, script), root), null, `${question}: ${failure}`);
    }
  }
  for (const script of ['exit 3', 'kill -9 $$', "echo 'warning: x' >&2; exit 1"]) assert.equal(await askerOf(withAnswer(base, env, '*check-ignore*', script)).isIgnored(at(root, 'sub/'), MS), null, script);
  // A hint is no complaint.
  assert.deepEqual((await classes(withAnswer(base, env, '*ls-files*', "echo 'hint: warning: in the middle' >&2; exec \"$REAL\" \"$@\""), root)).untracked, ['a', 'sub/b']);
  // Endless output, and one that ends just above the limit with a good exit code.
  for (const script of ['exec yes', 'exec head -c 67108865 /dev/zero']) assert.equal(await classes(withAnswer(base, env, '*--others*', script), root), null, script);
});

test('of a folder inside a repository only its own files are told, whatever lies beside or above it', async (t) => {
  const { root, env } = projectOf(t, { '.gitignore': 'work/\n*.log\n', 'a.log': 'a', 'sub/b': 'b', 'sub/b.log': 'b', 'sub-two/c': 'c', 'work/p/q/d': 'd', '.gitignore-not': 'x' });
  git(root, ['add', '.gitignore'], env);
  assert.deepEqual(await classes(env, root, 'sub/'), { ...NOTHING, untracked: ['b'], ignored: ['b.log'] });
  // An ignored folder further above is an answer about everything below it.
  assert.deepEqual(await classes(env, root, 'work/p/q/'), { ...NOTHING, ignored: [''] });
  git(root, ['add', '--force', 'work/p/q/d'], env);
  assert.deepEqual(await classes(env, root, 'work/p/q/'), { ...NOTHING, tracked: ['d'] });
  // Below a submodule that is not there git lists nothing.
  git(root, ['update-index', '--add', '--cacheinfo', `160000,${MISSING_ID},module`], env);
  fill(root, { 'module/src/e': 'e' });
  assert.deepEqual(await classes(env, root, 'module/src/'), NOTHING);
});

test('a system that can start no further program gives no answer and does not end the component', async (t) => {
  const { root, env } = projectOf(t, { a: 'a' });
  // WHY: Node.js reports it later, and the object has no pipes then.
  const spawn = () => {
    const child = Object.assign(new EventEmitter(), { kill: () => false });
    setImmediate(() => child.emit('error', Object.assign(new Error('EMFILE'), { code: 'EMFILE' })));
    return child;
  };
  t.mock.method(childProcess, 'spawn', spawn);
  syncBuiltinESMExports();
  try {
    assert.deepEqual([await classes(env, root), await askerOf(env).isUsedIn(root, root, MS)], [null, null]);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

test('an ignore file that git cannot read leaves the question open', async (t) => {
  for (const place of ['.gitignore', 'sub/.gitignore', '.git/info/exclude']) {
    const { root, env } = projectOf(t, { a: 'a', 'sub/b.private': 'b' });
    fill(root, { [place]: '*.private\n' });
    const isListed = async () => (await classes(env, root))?.ignored.includes('sub/b.private') ?? null;
    assert.equal(await isListed(), true, place);
    chmodSync(join(root, place), 0o000);
    // The administrator may read every file, so git has nothing to complain about then.
    assert.equal(await isListed(), IS_ROOT ? true : null, place);
  }
  const { root, env } = projectOf(t, { rules: '*.private\n', '.gitignore': { link: 'rules' }, 'b.private': 'b' });
  assert.equal(await classes(env, root), null, 'git follows no link to its rules');
});

test('a closed folder is the only complaint that leaves an answer whole, and only when it is really closed', async (t) => {
  const { base, root, env } = projectOf(t, { a: 'a', 'b.log': 'b', '.gitignore': '*.log\n', 'data/x': 'x', file: 'f', link: { link: 'data' } });
  const complaint = (path, error = 'Permission denied') => withAnswer(base, env, '*--others*', `"$REAL" "$@"; echo "warning: could not open directory '${path}': ${error}" >&2`);
  const expected = { ...NOTHING, untracked: ['.gitignore', 'a', 'file', 'link'], ignored: ['b.log'] };
  if (!IS_ROOT) {
    chmodSync(join(root, 'data'), 0o000);
    assert.deepEqual(await classes(env, root), expected);
    assert.deepEqual(await classes(complaint('data/', 'Operation not permitted'), root), expected);
    assert.equal(await classes(complaint('data/', 'Input/output error'), root), null, 'another error');
    await assert.rejects(classes(complaint('link'), root), { code: 'ECHANGED' }, 'a link to a closed folder is no closed folder');
    chmodSync(join(root, 'data'), 0o700);
  }
  // What git says is examined. When it is not so, the project has changed.
  for (const path of ['data/', 'file', 'link', 'gone/']) await assert.rejects(classes(complaint(path), root), (error) => ['ECHANGED', 'ENOENT'].includes(error.code), path);
  assert.equal(await classes(complaint('.git/info/'), root), null, 'the inner data of git is no folder of the project');
});

test('an ignore file that is not checked out counts, and leaves the question open when its content is missing', async (t) => {
  const { root, env } = projectOf(t, { '.gitignore': '*.private\n', 'x.private': 'x', 'sub/y': 'y', 'sub/deep/z': 'z', 'sub/deep/z.private': 'z', 'side/w': 'w' });
  git(root, ['add', '.gitignore'], env);
  git(root, ['update-index', '--skip-worktree', '.gitignore'], env);
  rmSync(join(root, '.gitignore'));
  assert.deepEqual((await classes(env, root)).ignored, ['sub/deep/z.private', 'x.private']);
  // The rule lies above the asked folder and is not on the disk.
  assert.deepEqual(await classes(env, root, 'sub/deep/'), { ...NOTHING, untracked: ['z'], ignored: ['z.private'] });
  // The content plays no part for a folder that is not there, nor for one beside the asked folder.
  leaveOut(root, env, 'gone/.gitignore');
  assert.deepEqual((await classes(env, root)).ignored, ['sub/deep/z.private', 'x.private']);
  leaveOut(root, env, 'side/.gitignore');
  assert.deepEqual([await classes(env, root), (await classes(env, root, 'sub/deep/'))?.untracked], [null, ['z']]);
  // One above and one below the asked folder do.
  leaveOut(root, env, 'sub/.gitignore');
  assert.deepEqual([await classes(env, root, 'sub/'), await classes(env, root, 'sub/deep/')], [null, null]);
  // A file on the disk is read there, whatever the repository holds.
  fill(root, { 'sub/.gitignore': 'y\n' });
  assert.deepEqual((await classes(env, root, 'sub/')).ignored, ['deep/z.private', 'y']);
});

// Builds a repository whose own configuration names a program, and tells once whether that program ran since the last question.
const trapIn = (t, settingsFor) => {
  // Git reads the rules only when there is a file that it does not keep.
  const { base, root, env } = projectOf(t, { a: 'a', unknown: 'u' });
  const mark = join(base, 'has-run');
  fill(base, { trap: { run: `#!/bin/sh\ntouch '${mark}'\nexit 1\n` } });
  git(root, ['add', 'a'], env);
  for (const [name, value] of Object.entries(settingsFor(join(base, 'trap')))) git(root, ['config', name, value], env);
  const hasRun = () => {
    const answer = existsSync(mark);
    rmSync(mark, { force: true });
    return answer;
  };
  return { root, env, hasRun };
};

test('a project cannot make git start a program', async (t) => {
  // A program that is asked about changed files.
  const watched = trapIn(t, (script) => ({ 'core.untrackedCache': 'true', 'core.fsmonitor': script }));
  // A program that connects to the other side, for an ignore file that is noted in the index and whose content is missing.
  const partial = trapIn(t, (script) => ({
    'core.repositoryformatversion': '1', 'extensions.partialClone': 'origin', 'remote.origin.promisor': 'true', 'remote.origin.url': 'ssh://nowhere.invalid/x', 'core.sshCommand': script,
  }));
  leaveOut(partial.root, partial.env, '.gitignore');
  for (const [{ root, env, hasRun }, answer] of [[watched, { ...NOTHING, tracked: ['a'], untracked: ['unknown'] }], [partial, null]]) {
    const { classesIn, isIgnored, isUsedIn } = askerOf(env);
    assert.deepEqual([await classesIn(at(root), MS), await isIgnored(at(root, '.git/'), MS), await isUsedIn(root, root, MS), hasRun()], [answer, false, true, false]);
    // The same call without the protection starts the program, so the trap works.
    spawnSync('git', LISTING, { cwd: root, env });
    assert.equal(hasRun(), true);
  }
  // Each half of the protection against a fetch is enough alone. Versions before 2.45 do not know the first one.
  const [major, minor] = /(\d+)\.(\d+)/.exec(git(partial.root, ['--version'], partial.env)).slice(1).map(Number);
  const halves = [{ GIT_ALLOW_PROTOCOL: 'none' }, ...(major > 2 || minor >= 45 ? [{ GIT_NO_LAZY_FETCH: '1' }] : [])];
  for (const variables of halves) {
    spawnSync('git', LISTING, { cwd: partial.root, env: { ...partial.env, ...variables } });
    assert.equal(partial.hasRun(), false, JSON.stringify(variables));
  }
});

test('a file named git in the project never runs, also when the search path leads there', async (t) => {
  const { base, root, env } = projectOf(t, { a: 'a', 'bin/b': 'b' });
  const mark = join(base, 'has-run');
  const trap = { run: `#!/bin/sh\ntouch '${mark}'\n` };
  fill(root, { git: trap, 'bin/git': trap });
  for (const part of ['.', '', 'bin', './bin']) {
    const lured = { ...env, PATH: `${part}:${env.PATH}` };
    assert.deepEqual([(await classes(lured, root))?.untracked, await askerOf(lured).isIgnored(at(root, 'bin/'), MS), existsSync(mark)], [['a', 'bin/b', 'bin/git', 'git'], false, false], part);
    // The usual search does run it, so the trap works.
    spawnSync('git', ['--version'], { cwd: root, env: lured });
    assert.equal(existsSync(mark), true, part);
    rmSync(mark);
  }
  // A folder with that name and a file that cannot be run are no programs.
  fill(base, { 'one/git/x': 'x', 'two/git': 'no program' });
  assert.equal(programIn(`${join(base, 'one')}:${join(base, 'two')}`, 'git'), null);
  assert.deepEqual([programIn(`${join(base, 'one')}:${root}`, 'git'), programIn(undefined, 'git'), fixedFolders('/a::b:/c')], [join(root, 'git'), null, ['/a', '/c']]);
});

test('while git hangs the component goes on, and the time limit ends it in any case', async (t) => {
  const { base, root, env } = projectOf(t, { a: 'a', 'sub/b': 'b' });
  // A pipe with the name of an ignore file: git waits until somebody writes into it.
  execFileSync('mkfifo', [join(root, 'sub/.gitignore')]);
  const counter = turnsOf(t);
  const tookMs = async (used, ms) => {
    const begin = performance.now();
    assert.equal(await askerOf(used).classesIn(at(root), ms), null);
    return performance.now() - begin;
  };
  // WHY: starting the programs takes a while on a busy machine and allows no turn, so the limit is much longer than that.
  const hangs = await tookMs(env, 2500);
  assert.ok(hangs >= 2490 && hangs < 20_000 && counter.turns > 20, `${hangs} ms, ${counter.turns} turns`);
  // Where git is a script, a program behind it can keep the pipes open, also after the script has ended well.
  for (const script of ['sleep 20\necho', 'sleep 20 &\nexit 0', 'sleep 20 &\nexit 1']) assert.ok((await tookMs(withGit(base, env, script), 300)) < 10_000, script);
  // Without any time left there is no answer.
  assert.ok((await tookMs(withGit(base, env, 'sleep 20'), -5)) < 10_000);
});

test('the repository of a folder is the nearest one above it', (t) => {
  const { base, root } = projectOf(t, { 'a/b/c': 'c' });
  const real = realpathSync(root);
  assert.deepEqual([repositoryOf(real), repositoryOf(join(real, 'a')), repositoryOf(join(real, 'a/b'))], [at(real), at(real, 'a/'), at(real, 'a/b/')]);
  writeFileSync(join(real, 'a/.git'), 'gitdir: elsewhere\n');
  assert.deepEqual(repositoryOf(join(real, 'a/b')), at(join(real, 'a'), 'b/'));
  assert.equal(repositoryOf(realpathSync(base)), null);
});
