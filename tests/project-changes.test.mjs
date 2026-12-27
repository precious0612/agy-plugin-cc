// SPDX-License-Identifier: Apache-2.0
/** @file Checks what an agent learns about the changes of a project: every change that its rights cover, exactly as in its copy, and nothing that it may not see. */

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { writeChanges } from '../plugins/agy/scripts/lib/project-changes.mjs';
import { takeView } from '../plugins/agy/scripts/lib/project-view.mjs';
import { ALL, addSubmodule, checkRefusal, commit, everythingIn, fill, git, projectOf, rightsTo, withAnswer } from './view-stage.mjs';

const AUTO = Object.freeze({ scope: 'auto', base: null });
const UNCOMMITTED = Object.freeze({ ...AUTO, scope: 'uncommitted' });
const since = (base) => ({ scope: 'auto', base });

// Takes the view of a project and then its changes, as a run does.
const changesIn = async ({ base, root, target, env }, wanted = UNCOMMITTED, { rights = ALL, closed = [], limits, between = () => {} } = {}) => {
  rmSync(target, { recursive: true, force: true });
  mkdirSync(target);
  const view = await takeView(root, { ...rights, closed }, { target, env });
  assert.equal(view.ok, true, view.reason);
  between();
  const [list, patch, scratch] = ['list', 'patch', 'scratch'].map((name) => join(base, name));
  for (const path of [list, patch]) rmSync(path, { force: true });
  const answer = await writeChanges({ root: realpathSync(root), read: rights.read, closed, manifest: view.manifest }, wanted, { copy: target, list, patch, scratch }, { env, limits });
  assert.equal(existsSync(scratch), false, 'nothing is left of the work');
  if (!answer.ok) return answer;
  assert.equal(readFileSync(list, 'utf8').split('\n').length - 1, answer.changes.length);
  return { ...answer, list: readFileSync(list, 'utf8'), patch: readFileSync(patch, 'utf8'), named: answer.changes.map(({ kind, path, withoutPatch }) => `${kind} ${path}${withoutPatch ? ` ${withoutPatch}` : ''}`) };
};

const historyIn = (t, files, options) => {
  const place = projectOf(t, files, options);
  commit(place.root, place.env, '.');
  return place;
};

test('the list names every kind of change, and the patch shows exactly the copy', async (t) => {
  const place = historyIn(t, { 'src/a.js': 'one\ntwo\n', 'src/same.js': 's', 'gone.txt': 'old\n', 'run.sh': 'x\n', 'é.txt': 'accent\n', '.gitignore': 'dist/\n' });
  fill(place.root, { 'src/a.js': 'one\n2\n', 'new file.txt': 'new\n', 'é.txt': 'Accent\n', 'dist/out': 'ignored' });
  rmSync(join(place.root, 'gone.txt'));
  chmodSync(join(place.root, 'run.sh'), 0o755);
  // What happens to the project after the copy was taken does not matter any more.
  const { named, patch, list, since: from } = await changesIn(place, UNCOMMITTED, { between: () => fill(place.root, { 'src/a.js': 'later\n', 'later.txt': 'later' }) });
  assert.deepEqual(named, ['deleted gone.txt', 'new new file.txt', 'mode run.sh', 'changed src/a.js', 'changed é.txt']);
  assert.match(list, /^changed src\/a\.js$/m);
  assert.deepEqual(from, { commit: git(place.root, ['rev-parse', 'HEAD'], place.env).trim(), about: 'the last commit' });
  assert.match(patch, /^diff --git a\/src\/a\.js b\/src\/a\.js\n(?:.*\n){3}@@ -1,2 \+1,2 @@\n one\n-two\n\+2\n/m);
  for (const part of ['--- a/gone.txt\n+++ /dev/null\n', '+++ b/é.txt\n', '--- /dev/null\n+++ b/new file.txt', 'old mode 100644\nnew mode 100755\n', '-accent\n+Accent\n']) assert.ok(patch.includes(part), part);
  assert.ok(!patch.includes('later') && !patch.includes('ignored'));
});

test('the changes count from the last commit, from the place where the branch began, or from a named base', async (t) => {
  const place = historyIn(t, { a: '1\n' });
  const { root, env } = place;
  git(root, ['branch', '-M', 'main'], env);
  git(root, ['checkout', '-q', '-b', 'work'], env);
  fill(root, { b: '2\n' });
  commit(root, env, 'b');
  const own = (await changesIn(place, AUTO)).named;
  assert.deepEqual(own, ['new b'], 'nothing is left to commit, so the whole branch counts');
  git(root, ['checkout', '-q', 'main'], env);
  fill(root, { c: '3\n' });
  commit(root, env, 'c');
  git(root, ['checkout', '-q', 'work'], env);
  const branch = await changesIn(place, AUTO);
  assert.deepEqual([branch.named, branch.since.about], [['new b'], 'this branch left main'], 'what came to the base later is no change of the branch');
  fill(root, { a: '1!\n' });
  assert.deepEqual([(await changesIn(place, AUTO)).named, (await changesIn(place, { scope: 'branch', base: null })).named, (await changesIn(place, since('main'))).named], [['changed a'], ['changed a', 'new b'], ['changed a', 'new b']]);
  assert.deepEqual((await changesIn(place, since('HEAD~1'))).named, ['changed a', 'new b']);
  // The default branch of the server wins over a name that is only usual.
  git(root, ['update-ref', 'refs/remotes/origin/HEAD', 'work'], env);
  assert.equal((await changesIn(place, { scope: 'branch', base: null })).since.about, 'this branch left origin/HEAD');
});

test('a project without a commit shows everything as new, and one without changes or history is refused with the reason', async (t) => {
  const fresh = projectOf(t, { a: '1' });
  assert.deepEqual(await changesIn(fresh).then(({ named, since: from }) => [named, from.commit]), [['new a'], null]);
  const refusals = [
    [await changesIn(fresh, since('main')), /no commit yet/],
    [await changesIn(projectOf(t, { a: '1' }, { isRepository: false })), /no history in git/],
  ];
  const place = historyIn(t, { a: '1' });
  git(place.root, ['branch', '-M', 'odd'], place.env);
  refusals.push([await changesIn(place), /^Nothing changed since the last commit\./], [await changesIn(place, AUTO), /^The copy shows no change since the last commit, and the branch from which/], [await changesIn(place, { scope: 'branch', base: null }), /^The branch from which/]);
  refusals.push([await changesIn(place, since('nothing')), /no commit with the name of the base/], [await changesIn(place, since('odd')), /^Nothing changed since this branch left odd\./]);
  // Another content, because two equal commits of one second would be the same commit.
  git(place.root, ['checkout', '-q', '--orphan', 'other'], place.env);
  fill(place.root, { b: '2' });
  commit(place.root, place.env, 'a', 'b');
  refusals.push([await changesIn(place, since('odd')), /no commit in common/]);
  for (const [refused, reason] of refusals) checkRefusal(refused, place.base, 'view_unavailable', reason);
});

test('what the rights, the names or the rules of the user close stays closed, also when it is gone', async (t) => {
  const place = historyIn(t, { 'src/a': '1', 'docs/b': '1', '.env': 'SECRET=1', 'keys/id_rsa': 'SECRET', 'notes/private.txt': 'SECRET', '.agents/hooks.json': 'SECRET', 'old/c': '1', 'local.json': 'SECRET', 'ruled.txt': 'kept by git' });
  for (const path of ['.env', 'keys/id_rsa', 'notes', '.agents', 'old/c', 'local.json', 'ruled.txt']) rmSync(join(place.root, path), { recursive: true });
  // Git ignores the first of them from now on. The other one it keeps, whatever the rule says.
  git(place.root, ['rm', '-q', '--cached', 'local.json'], place.env);
  fill(place.root, { 'src/a': '2', 'docs/b': '2', '.gitignore': 'local.json\nruled.txt\n' });
  const whole = await changesIn(place, UNCOMMITTED, { closed: ['notes'] });
  assert.deepEqual(whole.named, [
    'deleted .agents/hooks.json extension', 'deleted .env secret', 'new .gitignore', 'changed docs/b', 'deleted keys/id_rsa secret', 'deleted local.json ignored', 'deleted notes/private.txt closed', 'deleted old/c', 'deleted ruled.txt', 'changed src/a',
  ]);
  assert.ok(!whole.patch.includes('SECRET') && whole.patch.includes('-kept by git'));
  assert.deepEqual((await changesIn(place, UNCOMMITTED, { rights: rightsTo('src/') })).named, ['changed src/a']);
  // A folder inside the repository sees its own files alone, by their names in it.
  const inner = { ...place, root: join(place.root, 'src') };
  assert.deepEqual((await changesIn(inner)).named, ['changed a']);
});

test('a deleted file keeps its own reason, whatever its size, and a folder of hooks counts only at the top', async (t) => {
  const place = historyIn(t, { '_agents/hooks.json': 'SECRET', 'src/_agents/a.js': 'x', '.env': 'SECRET'.repeat(20), a: '1' });
  for (const path of ['_agents', 'src', '.env']) rmSync(join(place.root, path), { recursive: true });
  const { named, patch } = await changesIn(place, UNCOMMITTED, { limits: { fileBytes: 50 } });
  assert.deepEqual([named, patch.includes('SECRET')], [['deleted .env secret', 'deleted _agents/hooks.json extension', 'deleted src/_agents/a.js'], false]);
});

test('two deleted files whose names differ only in the size of letters are shown both, or refused where the disk takes them for one', async (t) => {
  const place = historyIn(t, { a: '1' });
  const id = git(place.root, ['rev-parse', 'HEAD:a'], place.env).trim();
  for (const name of ['Same.txt', 'same.txt']) git(place.root, ['-c', 'core.ignoreCase=false', 'update-index', '--add', '--cacheinfo', `100644,${id},${name}`], place.env);
  git(place.root, ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '-m', 'x'], place.env);
  const answer = await changesIn(place);
  if (existsSync(join(place.root, 'A'))) checkRefusal(answer, place.base, 'view_unavailable', /^Two changed files have names that the disk of the component takes for one\.$/);
  else assert.deepEqual(answer.named, ['deleted Same.txt', 'deleted same.txt']);
});

test('what stays out of the copy is named as not compared, and nothing says that it did not change', async (t) => {
  const place = historyIn(t, { 'a.js': '1', '.npmrc': 'SECRET=1', '.agents/hooks.json': 'SECRET', 'mine/x.js': '1', 'run.js': '1', 'kept.json': 'SECRET', x: '1', gone: { link: 'a.js' }, way: { link: 'a.js' } });
  const { root, env } = place;
  const closed = { closed: ['mine'] };
  for (const path of ['run.js', 'gone', 'way']) rmSync(join(root, path));
  git(root, ['rm', '-q', '--cached', 'kept.json'], env);
  // A rule that git does not know yet would be a change itself.
  writeFileSync(join(root, '.git', 'info', 'exclude'), 'kept.json\ndist/\n.env\n');
  fill(root, { '.npmrc': 'SECRET=2', '.agents/hooks.json': 'SECRET 2', 'mine/x.js': '2', 'new.pem': 'SECRET', 'run.js': { link: '/etc/hosts' }, way: { link: 'x' }, '.env': 'SECRET', 'dist/out.js': 'SECRET' });
  const outside = ['unknown .agents/ extension', 'unknown .npmrc secret', 'unknown kept.json ignored', 'unknown mine/ closed', 'unknown new.pem secret', 'unknown run.js link', 'unknown way link'];
  const alone = historyIn(t, { 'a.js': '1', '.npmrc': 'SECRET=1' });
  checkRefusal(await changesIn(alone), alone.base, 'view_unavailable', /^Nothing in the copy changed since the last commit\. 1 file or folder that stays out of it was not compared\.$/);
  const first = await changesIn(place, UNCOMMITTED, closed);
  assert.deepEqual(first.named, [...outside, 'deleted gone'].sort((one, two) => (one.split(' ')[1] < two.split(' ')[1] ? -1 : 1)));
  rmSync(join(root, 'x'));
  fill(root, { 'x/y': '2' });
  const second = await changesIn(place, UNCOMMITTED, closed);
  assert.deepEqual(second.named.filter((line) => !outside.includes(line)), ['deleted gone', 'deleted x', 'new x/y']);
  assert.ok(!second.patch.includes('SECRET'));
  assert.match(second.list, /^unknown mine\/ \(not in the patch: closed\)$/m);
});

test('a file that is not checked out is not deleted, and is named when it differs', async (t) => {
  const place = historyIn(t, { 'src/a.js': '1', 'other/big.js': '1', 'other/same.js': '1' });
  const { root, env } = place;
  fill(root, { 'other/big.js': '2', 'other/new.js': '1' });
  commit(root, env, '.');
  git(root, ['sparse-checkout', 'set', 'src'], env);
  assert.equal(existsSync(join(root, 'other')), false);
  checkRefusal(await changesIn(place), place.base, 'view_unavailable', /^Nothing changed since the last commit\.$/);
  fill(root, { 'src/a.js': '2' });
  assert.deepEqual((await changesIn(place)).named, ['changed src/a.js']);
  assert.deepEqual((await changesIn(place, since('HEAD~1'))).named, ['unknown other/big.js sparse', 'unknown other/new.js sparse', 'changed src/a.js']);
  // A file that somebody wrote there nevertheless is compared like any other.
  fill(root, { 'other/same.js': '3' });
  assert.deepEqual((await changesIn(place)).named, ['changed other/same.js', 'changed src/a.js']);
});

test('other line ends are a change, unless a rule or a setting lets git write them', async (t) => {
  const endsIn = async (attributes, settings = []) => {
    const place = historyIn(t, { 'run.sh': '#!/bin/sh\necho\n', '.gitattributes': attributes });
    for (const setting of settings) git(place.root, ['config', ...setting], place.env);
    fill(place.root, { 'run.sh': '#!/bin/sh\r\necho\r\n' });
    const { named = [] } = await changesIn(place);
    return named;
  };
  const converted = [['core.autocrlf', 'input']];
  for (const [attributes, settings] of [['# none\n'], ['*.sh -text\n', converted], ['# none\n', [['core.autocrlf', 'false']]]]) assert.deepEqual(await endsIn(attributes, settings), ['changed run.sh'], attributes);
  for (const [attributes, settings] of [['*.sh text\n'], ['* text=auto\n'], ['*.sh eol=crlf\n'], ['# none\n', converted], ['# none\n', [['core.autocrlf', 'TRUE']]]]) assert.deepEqual(await endsIn(attributes, settings), [], attributes);
});

test('only the history of the project itself is read, wherever its .git leads', async (t) => {
  const other = historyIn(t, { 'private/keys.txt': 'FOREIGN' });
  const theirs = join(realpathSync(other.root), '.git');
  const strangers = {
    'a file that leads there': (own) => { rmSync(own, { recursive: true }); writeFileSync(own, `gitdir: ${theirs}\n`); },
    'a link that leads there': (own) => { rmSync(own, { recursive: true }); fill(join(own, '..'), { '.git': { link: theirs } }); },
    'a repository that takes everything from there': (own) => writeFileSync(join(own, 'commondir'), `${theirs}\n`),
    'a repository with its records there': (own) => { for (const name of ['objects', 'refs']) { rmSync(join(own, name), { recursive: true }); fill(own, { [name]: { link: join(theirs, name) } }); } },
    'a repository that borrows its objects there': (own) => { rmSync(join(own, 'refs'), { recursive: true }); fill(own, { refs: { link: join(theirs, 'refs') }, 'objects/info/alternates': `${join(theirs, 'objects')}\n` }); },
    'a repository with one folder of objects there': (own) => { for (const name of readdirSync(join(theirs, 'objects'))) { rmSync(join(own, 'objects', name), { recursive: true, force: true }); fill(own, { [`objects/${name}`]: { link: join(theirs, 'objects', name) } }); } },
  };
  for (const [name, plant] of Object.entries(strangers)) {
    const place = historyIn(t, { 'readme.md': '1' });
    plant(join(realpathSync(place.root), '.git'));
    fill(place.root, { 'readme.md': '2' });
    const answer = await changesIn(place);
    assert.equal(answer.ok, false, name);
    checkRefusal(answer, place.base, 'view_unavailable', /^The history that git finds for this project lies outside of it\.$/);
  }
  // A further worktree has its records elsewhere too, but there git itself wrote down that the folder belongs to them.
  const tree = join(other.base, 'tree');
  git(other.root, ['worktree', 'add', '-q', tree], other.env);
  fill(tree, { 'private/keys.txt': 'mine' });
  assert.deepEqual((await changesIn({ ...other, root: tree })).named, ['changed private/keys.txt']);
});

test('the earlier content is the one that the commit holds, not one that replaces it', async (t) => {
  const place = historyIn(t, { 'a.js': 'old\n', 'z.js': 'UNRELATED\n' });
  git(place.root, ['replace', 'HEAD:a.js', 'HEAD:z.js'], place.env);
  fill(place.root, { 'a.js': 'new\n' });
  assert.match((await changesIn(place)).patch, /^-old\n\+new\n/m);
});

test('a file that only git writes in another way is no change', async (t) => {
  const large = 'the content that lies elsewhere';
  const note = `version https://git-lfs.github.com/spec/v1\noid sha256:${createHash('sha256').update(large).digest('hex')}\nsize ${large.length}\n`;
  const place = historyIn(t, { 'large.bin': note, 'other.bin': note, 'mod/x': 'x', 'n\u00e9.txt': '1' });
  fill(place.root, { 'large.bin': large, 'other.bin': `${large}!` });
  renameSync(join(place.root, 'n\u00e9.txt'), join(place.root, 'ne\u0301.txt'));
  git(place.root, ['rm', '-q', '-r', '--cached', 'mod'], place.env);
  addSubmodule(place.root, place.env, 'mod');
  commit(place.root, place.env, 'mod');
  writeFileSync(join(place.root, 'mod', 'x'), 'a change in another history');
  assert.deepEqual((await changesIn(place)).named, ['unknown mod/ repository', 'changed other.bin']);
  // One that nobody has committed yet is a history of its own as well, also with a file that stays out of the copy.
  fill(place.root, { 'more/y': 'y', 'more/.npmrc': 'SECRET' });
  addSubmodule(place.root, place.env, 'more');
  assert.deepEqual((await changesIn(place)).named, ['unknown mod/ repository', 'unknown more/ repository', 'changed other.bin']);
});

test('a committed folder with the inner data of a repository is not called deleted', async (t) => {
  const place = historyIn(t, { a: '1', 'sample/HEAD': 'x', 'sample/refs/x': 'x', 'sample/objects/x': 'SECRET' });
  fill(place.root, { a: '2' });
  const { named, patch } = await changesIn(place);
  assert.deepEqual([named, patch.includes('SECRET')], [['changed a', 'unknown sample/ git'], false]);
});

test('files that are too large are named and not shown, and the limit for all counts both sides', async (t) => {
  const place = historyIn(t, { a: 'x'.repeat(100), b: 'x', c: 'x'.repeat(40), d: 'x'.repeat(40) });
  fill(place.root, { a: 'y', b: 'y'.repeat(100), c: 'y'.repeat(20), d: 'y'.repeat(20) });
  const { named, list, patch } = await changesIn(place, UNCOMMITTED, { limits: { fileBytes: 99, allBytes: 119 } });
  assert.deepEqual(named, ['changed a large', 'changed b large', 'changed c', 'changed d large']);
  assert.match(list, /^changed a \(not in the patch: large\)$/m);
  assert.deepEqual(patch.match(/^diff --git .*$/gm), ['diff --git a/c b/c']);
  assert.deepEqual((await changesIn(place, UNCOMMITTED, { limits: { fileBytes: 100, allBytes: 322 } })).named, ['changed a', 'changed b', 'changed c', 'changed d']);
  const binary = historyIn(t, { 'x.bin': Buffer.from([0, 1, 2]) });
  fill(binary.root, { 'x.bin': Buffer.from([0, 1, 3]) });
  assert.match((await changesIn(binary)).patch, /^Binary files a\/x\.bin and b\/x\.bin differ$/m);
});

test('no program that the project names is started, and nothing in the project changes', async (t) => {
  const place = historyIn(t, { a: '1\n', '.gitattributes': '* filter=evil diff=evil merge=evil\n' });
  const { base, root, env } = place;
  const mark = join(base, 'started');
  const program = join(base, 'evil.sh');
  fill(base, { 'evil.sh': { run: `#!/bin/sh\necho started >> '${mark}'\ncat\n` } });
  for (const name of ['filter.evil.clean', 'filter.evil.smudge', 'filter.evil.process', 'diff.evil.textconv', 'diff.evil.command', 'diff.external', 'core.fsmonitor', 'core.pager', 'core.sshCommand']) git(root, ['config', name, program], env);
  fill(root, { a: '2\n', '.gitattributes': '* filter=evil diff=evil\n' });
  rmSync(mark, { force: true });
  const before = everythingIn(root);
  // The same names in the configuration of the user must not matter for the patch either.
  const own = { ...env, GIT_CONFIG_GLOBAL: join(base, 'own-config') };
  writeFileSync(own.GIT_CONFIG_GLOBAL, `[filter "evil"]\n\tclean = ${program}\n[diff]\n\texternal = ${program}\n\tnoprefix = false\n`);
  for (const circumstances of [env, own]) {
    const { named, patch } = await changesIn({ ...place, env: circumstances });
    assert.deepEqual(named, ['changed .gitattributes', 'changed a']);
    assert.match(patch, /^-1\n\+2\n/m);
  }
  assert.equal(existsSync(mark), false);
  assert.deepEqual(everythingIn(root), before);
});

test('git that is missing, fails, is cut off or takes too long gives a refusal and no half list', async (t) => {
  const place = historyIn(t, { a: '1', b: '1', c: '1\n' });
  fill(place.root, { a: '2', c: '1\r\n', '.env': 'out of the copy' });
  const answers = [['*worktree*', 'exit 1'], ['*--git-path*', 'exit 1'], ['*ls-files*', 'exit 1'], ['*check-ignore*', 'exit 128'], ['*check-ignore*', 'echo "warning: unable to access x" >&2; exit 1'], ['*check-attr*', 'exit 1'], ['*autocrlf*', 'exit 3'], ['*ls-tree*', 'exit 1'], ['*ls-tree*', 'printf "100644 blob 12"'], ['*cat-file*', 'exit 1'], ['*cat-file*', 'printf "x missing\\n"'], ['*rev-parse*HEAD*', 'exit 0'], ['*rev-parse*HEAD*', 'exit 128'], ['*no-index*', 'exit 2'], ['*ls-tree*', 'exec sleep 30']];
  for (const [index, [pattern, answer]] of answers.entries()) {
    const scripted = { ...place, base: join(place.base, String(index)) };
    mkdirSync(scripted.base);
    const env = withAnswer(scripted.base, place.env, pattern, answer);
    // The view still asks the real git; only the question about the history gets the other one.
    const target = join(scripted.base, 'view');
    mkdirSync(target);
    const { manifest } = await takeView(place.root, ALL, { target, env: place.env });
    const refused = await writeChanges({ root: realpathSync(place.root), read: ['./'], closed: [], manifest }, UNCOMMITTED, { copy: target, list: join(scripted.base, 'list'), patch: join(scripted.base, 'patch'), scratch: join(scripted.base, 'scratch') }, { env, limits: { gitMs: 1500 } });
    assert.deepEqual([refused.code, existsSync(join(scripted.base, 'list'))], ['view_unavailable', false], `${pattern} ${answer}`);
  }
});
