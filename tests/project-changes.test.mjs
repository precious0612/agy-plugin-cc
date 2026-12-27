// SPDX-License-Identifier: Apache-2.0
/** @file Checks what an agent learns about the changes of a project: every change that its rights cover, exactly as in its copy, and nothing that it may not see. */

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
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
  for (const part of ['--- a/gone.txt\n+++ /dev/null\n', '--- /dev/null\n+++ b/new file.txt', 'old mode 100644\nnew mode 100755\n', '-accent\n+Accent\n']) assert.ok(patch.includes(part), part);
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
  refusals.push([await changesIn(place), /^Nothing changed since the last commit\./], [await changesIn(place, AUTO), /^Nothing changed since the last commit, and the branch from which/], [await changesIn(place, { scope: 'branch', base: null }), /^the branch from which/]);
  refusals.push([await changesIn(place, since('nothing')), /no commit with the name of the base/], [await changesIn(place, since('odd')), /^Nothing changed since this branch left odd\./]);
  // Another content, because two equal commits of one second would be the same commit.
  git(place.root, ['checkout', '-q', '--orphan', 'other'], place.env);
  fill(place.root, { b: '2' });
  commit(place.root, place.env, 'a', 'b');
  refusals.push([await changesIn(place, since('odd')), /no commit in common/]);
  for (const [refused, reason] of refusals) checkRefusal(refused, place.base, 'view_unavailable', reason);
});

test('what the rights, the names or the rules of the user close stays closed, also when it is gone', async (t) => {
  const place = historyIn(t, { 'src/a': '1', 'docs/b': '1', '.env': 'SECRET=1', 'keys/id_rsa': 'SECRET', 'notes/private.txt': 'SECRET', '.agents/hooks.json': 'SECRET', 'old/c': '1' });
  for (const path of ['.env', 'keys/id_rsa', 'notes/private.txt', '.agents/hooks.json', 'old/c']) rmSync(join(place.root, path));
  fill(place.root, { 'src/a': '2', 'docs/b': '2', '.env.local': 'SECRET=2' });
  const whole = await changesIn(place, UNCOMMITTED, { closed: ['notes'] });
  assert.deepEqual(whole.named, ['deleted .agents/hooks.json extension', 'deleted .env secret', 'changed docs/b', 'deleted keys/id_rsa secret', 'deleted notes/private.txt closed', 'deleted old/c', 'changed src/a']);
  assert.ok(!whole.patch.includes('SECRET'));
  assert.deepEqual((await changesIn(place, UNCOMMITTED, { rights: rightsTo('src/') })).named, ['changed src/a']);
  // A folder inside the repository sees its own files alone, by their names in it.
  const inner = { ...place, root: join(place.root, 'src') };
  assert.deepEqual((await changesIn(inner)).named, ['changed a']);
});

test('a file that only git writes in another way is no change', async (t) => {
  const large = 'the content that lies elsewhere';
  const note = `version https://git-lfs.github.com/spec/v1\noid sha256:${createHash('sha256').update(large).digest('hex')}\nsize ${large.length}\n`;
  const place = historyIn(t, { 'ends.txt': 'one\ntwo\n', 'large.bin': note, 'other.bin': note, 'mod/x': 'x', 'n\u00e9.txt': '1' });
  fill(place.root, { 'ends.txt': 'one\r\ntwo\r\n', 'large.bin': large, 'other.bin': `${large}!` });
  renameSync(join(place.root, 'n\u00e9.txt'), join(place.root, 'ne\u0301.txt'));
  git(place.root, ['rm', '-q', '-r', '--cached', 'mod'], place.env);
  addSubmodule(place.root, place.env, 'mod');
  commit(place.root, place.env, 'mod');
  writeFileSync(join(place.root, 'mod', 'x'), 'a change in another history');
  assert.deepEqual((await changesIn(place)).named, ['changed other.bin']);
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
  const place = historyIn(t, { a: '1', b: '1' });
  fill(place.root, { a: '2' });
  const answers = [['*ls-tree*', 'exit 1'], ['*ls-tree*', 'printf "100644 blob 12"'], ['*cat-file*', 'exit 1'], ['*cat-file*', 'printf "x missing\\n"'], ['*rev-parse*HEAD*', 'exit 0'], ['*rev-parse*HEAD*', 'exit 128'], ['*no-index*', 'exit 2'], ['*ls-tree*', 'exec sleep 30']];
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
