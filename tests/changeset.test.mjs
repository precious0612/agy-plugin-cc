// SPDX-License-Identifier: Apache-2.0
/** @file Checks which changes of a run are found, what keeps them out of the project, and that the sealed set names all of it. */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFileSync, chmodSync, lstatSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import process from 'node:process';
import { test } from 'node:test';
import { hasTwins, isSameState, problemsWith, reversed, standingOf } from '../plugins/agy/scripts/lib/changeset.mjs';
import { withChangeset, writeChangeset } from '../plugins/agy/scripts/lib/changeset-file.mjs';
import { digestOf, textDigest } from '../plugins/agy/scripts/lib/canonical.mjs';
import { importChanges } from '../plugins/agy/scripts/lib/import-changes.mjs';
import { takeView } from '../plugins/agy/scripts/lib/project-view.mjs';
import { COPY_LIMITS, takeChanges } from '../plugins/agy/scripts/lib/take-changes.mjs';
import { emptyFile, opening, runIn } from './import-stage.mjs';
import { atFirst, failing } from './records-stage.mjs';
import { ALL, everythingIn, fill, git, projectOf, turnsOf, whileDisk } from './view-stage.mjs';

const TREE = Object.freeze({ one: '1', two: '2', 'src/three': '3', 'src/deep/four': { run: '4' } });
const NO_VIEW = Object.freeze({ files: [], leftOut: [], digest: 'x' });
const state = (text, executable = false) => ({ bytes: Buffer.byteLength(text), sha256: textDigest(text), executable });

test('every added, changed, marked and deleted file is named with its state before and after, and nothing else', async (t) => {
  const { copy, sealed } = await runIn(t, TREE, (place) => {
    writeFileSync(join(place, 'one'), 'eins');
    renameSync(join(place, 'two'), join(place, 'src/zwei'));
    chmodSync(join(place, 'src/deep/four'), 0o600);
    fill(place, { 'new/a': 'a', 'new/empty': '' });
    writeFileSync(join(place, 'src/three'), '3');
  });
  assert.deepEqual(sealed.changes, [
    { path: 'new/a', before: null, after: state('a') }, { path: 'new/empty', before: null, after: state('') }, { path: 'one', before: state('1'), after: state('eins') },
    { path: 'src/deep/four', before: state('4', true), after: state('4') }, { path: 'src/zwei', before: null, after: state('2') }, { path: 'two', before: state('2'), after: null },
  ]);
  assert.deepEqual([sealed.ok, sealed.problems, everythingIn(copy).some((line) => line.startsWith('one '))], [true, [], true]);
  assert.deepEqual(reversed(sealed.changes)[0], { path: 'new/a', before: state('a'), after: null });
});

test('a change outside of the right, of a barred or guarded name, or of another kind makes the whole set unimportable', async (t) => {
  const { base, root, bring, sealed, set } = await runIn(t, { ...TREE, 'CLAUDE.md': 'c' }, (place) => {
    fill(place, {
      'src/fine': 'f', outside: 'o', 'src/.env': 'TOKEN', 'src/.git/config': 'x', 'src/id_rsa': 'k', '.claude/settings.json': '{}', 'src/.GEMINI/config.toml': 'x', 'src/AGENTS.md': 'a', '.mcp.json': '{}', '.agents/hooks.json': '{}', '.gitmodules': 'm',
      'src/leads-out': { link: '../../secret' }, 'src/a\nb': 'n',
      // Outside of the right it is a breach, whatever name it has and whatever it is.
      '.env': 'TOKEN', 'GEMINI.md': 'g', '.git/config': 'x', 'leads-out': { link: '../secret' },
    });
    unlinkSync(join(place, 'two'));
    writeFileSync(join(place, 'CLAUDE.md'), 'do more');
    execFileSync('mkfifo', [join(place, 'src/pipe')]);
  }, { write: ['src/', '.claude/', '.agents/', '.mcp.json', '.gitmodules', 'CLAUDE.md'] });
  const problems = Object.fromEntries(sealed.problems.map(({ path, problem }) => [path, problem]));
  assert.deepEqual(problems, {
    'src/leads-out': 'kind', 'src/pipe': 'kind', '.agents/hooks.json': 'guarded', '.claude/settings.json': 'guarded', '.gitmodules': 'guarded', '.mcp.json': 'guarded', 'CLAUDE.md': 'guarded', 'src/.GEMINI/config.toml': 'guarded', 'src/AGENTS.md': 'guarded',
    outside: 'outside_right', two: 'outside_right', '.env': 'outside_right', 'GEMINI.md': 'outside_right', '.git/config': 'outside_right', 'leads-out': 'outside_right', 'src/.env': 'barred', 'src/.git/config': 'barred', 'src/id_rsa': 'barred', 'src/a\nb': 'barred',
  });
  fill(base, { secret: 'never read' });
  const before = everythingIn(root);
  const refused = await bring();
  assert.deepEqual([refused.code, refused.reason, everythingIn(root)], ['changes_unimportable', '19 changes may not go into the project.', before]);
  // The set can still be looked at.
  const found = await withChangeset(set.place, set.digest, async ({ changes, partsOf }) => Buffer.concat(Array.from(partsOf(changes.find(({ path }) => path === 'src/fine').after.sha256), (part) => Buffer.from(part))).toString());
  assert.deepEqual([found, readFileSync(set.place, 'utf8').includes('never read')], ['f', false]);
});

test('every name of a file that steers an agent is guarded, in any spelling and at any depth', () => {
  const folders = ['.claude', '.gemini', '.agents', '.agent', '_agents', '_agent', '.CLAUDE', '.agent\u017F'].flatMap((name) => [`${name}/x`, `deep/${name}/y/z`]);
  const files = ['CLAUDE.md', 'claude.local.md', 'AGENTS.md', 'AGENTS.override.md', 'GEMINI.md', '.mcp.json', '.gitmodules', 'Agents.MD'].flatMap((name) => [name, `deep/${name}`]);
  const problemsOf = (paths) => problemsWith(paths.map((path) => ({ path })), { strange: [], leftOut: [], write: ['./'] });
  assert.deepEqual(problemsOf([...folders, ...files]).map(({ path }) => path), [...folders, ...files]);
  assert.deepEqual(problemsOf(['claude.txt', 'docs/claude/x', 'my-agents.md', 'src/mcp.json', '.github/x']), []);
});

test('a new file that meets something in the project that the task never saw is named, and one beside it is not', () => {
  const leftOut = [['local.json', 'ignored'], ['alias', 'link'], ['closed/', 'closed'], ['dist/', 'ignored'], ['deep/er/x', 'unreadable'], ['wanted.md', 'missing']].map(([path, reason]) => ({ path, reason }));
  const problemsOf = (paths, before = null) => problemsWith(paths.map((path) => ({ path, before })), { strange: [], leftOut, write: ['./'] });
  const unseen = ['local.json', 'Local.JSON', 'local.json/x', 'alias', 'alias/x', 'closed', 'closed/x/y', 'dist', 'deep', 'deep/er', 'deep/er/x'];
  assert.deepEqual(problemsOf(unseen), unseen.map((path) => ({ path, problem: 'unseen' })));
  assert.deepEqual(problemsOf(['local.jso', 'x/local.json', 'aliases', 'dist/new', 'dist/new/er', 'deep/x', 'deep/er/y', 'wanted.md']), []);
  assert.deepEqual(problemsOf(['Local.JSON'], state('x')), [], 'a file that the task saw is itself, also when another name looks like it');
});

test('what the project keeps from the view, such as another repository or an ignored file, takes no file of the run', async (t) => {
  const { base, root, target: copy, env } = projectOf(t, { a: 'a', 'nested/n': 'n', 'module/old': 'o', '.gitignore': 'local.json\n', 'local.json': 'mine', alias: { link: 'a' } });
  git(root, ['init', '-q', '--bare', 'remote.git'], env);
  git(join(root, 'nested'), ['init', '-q'], env);
  git(root, ['update-index', '--add', '--cacheinfo', `160000,${'1'.repeat(40)},module`], env);
  const { manifest } = await takeView(root, ALL, { target: copy, env });
  fill(copy, { 'remote.git/hooks/post-receive': { run: 'x' }, 'nested/new': 'n', 'module/new': 'm', new: 'fine', 'local.json': 'x', alias: 'x' });
  const { problems } = await takeChanges(copy, manifest, { write: ['./'], open: opening(emptyFile(base, 'changes')) });
  assert.deepEqual(problems, ['alias', 'local.json', 'module/new', 'nested/new', 'remote.git/hooks/post-receive'].map((path) => ({ path, problem: 'unseen' })));
});

test('a new file in a folder that git ignores belongs to the project', async (t) => {
  const { base, root, target: copy, env } = projectOf(t, { '.gitignore': 'dist/\n', a: 'a', 'dist/old': 'o' });
  const { manifest } = await takeView(root, ALL, { target: copy, env });
  assert.deepEqual(manifest.leftOut.map(({ path }) => path), ['.git/', 'dist/']);
  fill(copy, { 'dist/new': 'n' });
  const place = emptyFile(base, 'changes');
  const asked = [];
  const { digest, problems } = await takeChanges(copy, manifest, { write: ['./'], open: opening(place, asked) });
  assert.deepEqual(asked, [lstatSync(place).size], 'the room is known before, and it is exactly what the set takes');
  const report = await importChanges(root, { place, digest }, { recovery: emptyFile(base, 'recovery') });
  assert.deepEqual([problems, report.ok, readFileSync(join(root, 'dist/new'), 'utf8'), readFileSync(join(root, 'dist/old'), 'utf8')], [[], true, 'n', 'o']);
});

test('a set with very many changes can be opened again', async (t) => {
  const { base } = projectOf(t, {}, { isRepository: false });
  const changes = Array.from({ length: 20_000 }, (_, index) => ({ path: `folder/file-${index}`, before: state('x'), after: null }));
  const place = emptyFile(base, 'changes');
  const digest = await writeChangeset(place, { base: 'x', changes, problems: [] }, () => '', { breathe: async () => {} });
  assert.ok(lstatSync(place).size > 3 * 1024 * 1024);
  assert.equal(await withChangeset(place, digest, async (set) => digestOf(set.changes)), digestOf(changes));
});

test('what nobody can read is named, and never called deleted', { skip: process.getuid() === 0 }, async (t) => {
  let shut;
  const { sealed } = await runIn(t, { ...TREE, 'shut/x': 'x', 'names/inner/x': 'x' }, (place) => {
    shut = [join(place, 'src/three'), join(place, 'shut'), join(place, 'names')];
    // The last folder still tells its names, but not what lies under them.
    for (const [index, one] of shut.entries()) chmodSync(one, [0o000, 0o000, 0o400][index]);
    writeFileSync(join(place, 'src/deep/four'), 'vier');
    unlinkSync(join(place, 'two'));
  });
  for (const one of shut) chmodSync(one, 0o700);
  assert.deepEqual(sealed.problems, ['names/inner', 'shut/', 'src/three'].map((path) => ({ path, problem: 'kind' })));
  assert.deepEqual(sealed.changes.map(({ path, after }) => [path, after === null]), [['src/deep/four', false], ['two', true]]);
});

test('names that are no text are named and stop the import', async (t) => {
  // WHY: macOS stores no such name, so the answer of the system is replaced.
  const strange = async (act) => whileDisk('opendirSync', atFirst((path) => /view\/?$/.test(String(path)), (call) => {
    const folder = call();
    const names = [{ name: Buffer.from([0x62, 0xff]) }];
    return { readSync: () => names.pop() ?? folder.readSync(), closeSync: () => folder.closeSync() };
  }), act);
  const { copy, sealed } = await runIn(t, TREE, () => {});
  assert.deepEqual(sealed.problems, []);
  const present = (call, path) => (Buffer.isBuffer(path) && path.at(-1) === 0xff ? lstatSync(join(copy, 'one'), { bigint: true }) : call());
  const place = join(dirname(copy), 'strange');
  writeFileSync(place, '');
  const odd = await strange(() => whileDisk('lstatSync', present, () => takeChanges(copy, NO_VIEW, { write: ['./'], open: opening(place) })));
  assert.ok(odd.problems.some(({ path, problem }) => path === 'b\uFFFD' && problem === 'kind'), JSON.stringify(odd.problems));
});

test('a copy in which something is still at work, or that is too large, gives no set', async (t) => {
  const working = (step, act) => runIn(t, TREE, (place) => {
    const original = join(place, 'one');
    working.at = (call, path) => (String(path) === original || String(path).endsWith('/one') ? act(place, call) : call());
  }).then(async ({ copy }) => {
    const place = emptyFile(dirname(copy), `late-${step}`);
    return whileDisk(step, working.at, () => takeChanges(copy, NO_VIEW, { write: ['./'], open: opening(place) }));
  });
  const grows = await working('openSync', (place, call) => { appendFileSync(join(place, 'one'), 'more'); return call(); });
  const vanishes = await working('openSync', (place, call) => { rmSync(join(place, 'one'), { force: true }); return call(); });
  assert.deepEqual([grows.code, vanishes.code], ['source_unsettled', 'source_unsettled']);
  // A content that is exchanged between the look and the sealing, with the same size.
  let opened = 0;
  const late = await working('openSync', (place, call) => { if ((opened += 1) === 2) writeFileSync(join(place, 'one'), 'X'); return call(); });
  assert.deepEqual([late.code, opened], ['source_unsettled', 2]);
  const large = await runIn(t, TREE, () => {}, { limits: { entries: 5 } });
  const wide = await runIn(t, TREE, (place) => fill(place, { big: 'x'.repeat(100) }), { limits: { bytes: 50 } });
  assert.deepEqual([large.sealed.code, wide.sealed.code, (await runIn(t, TREE, () => {}, { limits: { entries: 6, bytes: 4 } })).sealed.ok], ['changes_too_large', 'changes_too_large', true]);
  assert.deepEqual(COPY_LIMITS, { entries: 200_000, bytes: 1_073_741_824 });
  const deep = await runIn(t, TREE, (place) => fill(place, { [`${'d/'.repeat(101)}x`]: 'x' }));
  assert.deepEqual(deep.sealed.problems.map(({ problem }) => problem), ['kind']);
});

test('a set tells for each change whether it is done, due or meets something else', () => {
  const [old, now, other] = [state('old'), state('now'), state('other')];
  const changes = { change: { path: 'p', before: old, after: now }, add: { path: 'p', before: null, after: now }, remove: { path: 'p', before: old, after: null } };
  const answers = {
    change: [[old, 'due'], [now, 'done'], [other, 'moved'], [null, 'moved'], [undefined, 'moved'], [state('old', true), 'moved']],
    add: [[null, 'due'], [now, 'done'], [other, 'moved'], [undefined, 'moved']],
    remove: [[old, 'due'], [null, 'done'], [other, 'moved'], [undefined, 'moved']],
  };
  for (const [name, cases] of Object.entries(answers)) for (const [found, answer] of cases) assert.equal(standingOf(changes[name], found), answer, `${name} ${JSON.stringify(found)}`);
  assert.deepEqual([isSameState(null, null), isSameState(old, null), isSameState({ ...old, bytes: 4 }, old), isSameState({ ...old }, old)], [true, false, false, true]);
  const named = (...paths) => paths.map((path) => ({ path }));
  assert.deepEqual([hasTwins(named('a', 'b/a')), hasTwins(named('Src/a', 'src/a')), hasTwins(named('\u00E9', 'e\u0301')), hasTwins([])], [false, true, true, false]);
});

test('equal contents are kept once, and the component goes on while a large copy is sealed', async (t) => {
  const counter = turnsOf(t);
  const large = 'x'.repeat(5_000_000);
  const { set, sealed, bring, root } = await runIn(t, TREE, (place) => fill(place, { a: large, b: large, 'c/d': large }));
  assert.ok(lstatSync(set.place).size < 5_010_000, 'one content');
  assert.equal(sealed.changes.length, 3);
  assert.equal((await bring()).ok, true);
  assert.deepEqual(['a', 'b', 'c/d'].map((path) => lstatSync(join(root, path)).size), [5_000_000, 5_000_000, 5_000_000]);
  assert.ok(counter.turns > 1);
});

test('a mistake in the program itself is no refusal', async (t) => {
  const { bring } = await runIn(t, TREE, (place) => writeFileSync(join(place, 'one'), 'x'));
  await assert.rejects(whileDisk('lstatSync', () => { throw new TypeError('x'); }, () => bring()), TypeError);
  await assert.rejects(runIn(t, TREE, (place) => writeFileSync(join(place, 'one'), 'x'), { write: null }), TypeError);
  await assert.rejects(whileDisk('fsyncSync', failing('ERR_INVALID_ARG_TYPE'), () => bring()), { code: 'ERR_INVALID_ARG_TYPE' });
});
