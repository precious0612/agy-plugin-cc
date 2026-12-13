// SPDX-License-Identifier: Apache-2.0
/** @file Checks the git facts against temporary repositories: target parity, inline limits, literal pathspecs, streamed patches and drift records. */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createWriteStream, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { collectFacts, driftRecord, parseStatus, streamPatch } from '../plugins/agy/scripts/lib/git.mjs';
import { prepare } from '../plugins/agy/scripts/lib/review-context.mjs';
import { dataBlock } from '../plugins/agy/scripts/lib/review-input.mjs';
import { DEFAULT_LIMITS, estimate, inputMode, resolveReviewTarget } from '../plugins/agy/scripts/lib/review-target.mjs';
import { makeTempDir } from './helpers.mjs';

const envFor = (home) => ({ ...process.env, HOME: home, GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture', GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture' });

const makeRepo = (t) => {
  const base = makeTempDir(t);
  const root = join(base, 'repo');
  const home = join(base, 'home');
  mkdirSync(root);
  mkdirSync(home);
  const env = envFor(home);
  const git = (...args) => {
    const run = spawnSync('git', args, { cwd: root, env, encoding: 'utf8' });
    assert.equal(run.status, 0, `${args.join(' ')}: ${run.stderr}`);
    return run.stdout.trim();
  };
  git('init', '-q', '-b', 'main');
  const write = (path, content) => {
    mkdirSync(join(root, path, '..'), { recursive: true });
    writeFileSync(join(root, path), content);
  };
  const commit = (message) => {
    git('add', '-A');
    git('commit', '-q', '-m', message);
    return git('rev-parse', 'HEAD');
  };
  return { base, root, home, env, git, write, commit };
};

const facts = (repo, flags) => collectFacts(repo.root, flags, DEFAULT_LIMITS, { env: repo.env });
const resolve = async (repo, flags) => resolveReviewTarget(await facts(repo, flags), flags);

test('IT2 check Target parity: auto takes a dirty working tree, and a clean tree takes the branch diff against the default branch', async (t) => {
  const repo = makeRepo(t);
  repo.write('a.txt', 'one\n');
  const base = repo.commit('base');
  repo.git('checkout', '-q', '-b', 'feature');
  repo.write('a.txt', 'two\n');
  const head = repo.commit('change');
  const clean = await resolve(repo, { scope: 'auto' });
  assert.deepEqual([clean.target.kind, clean.target.head, clean.target.mergeBase, clean.target.empty], ['branch', head, base, false]);
  assert.equal(clean.target.label, 'branch diff against the base ref', 'the label holds no ref name');
  repo.write('b.txt', 'untracked\n');
  const dirty = await resolve(repo, { scope: 'auto' });
  assert.deepEqual([dirty.target.kind, dirty.target.mergeBase], ['working-tree', null]);
  const forced = await resolve(repo, { scope: 'branch' });
  assert.equal(forced.target.kind, 'branch', 'scope branch ignores the dirty tree');
  const tree = await resolve(repo, { scope: 'working-tree' });
  assert.equal(tree.target.kind, 'working-tree');
});

test('IT2 check Target parity: --base takes the merge base of HEAD and the ref, and each default-branch source resolves', async (t) => {
  const repo = makeRepo(t);
  repo.write('a.txt', 'one\n');
  const first = repo.commit('first');
  repo.write('a.txt', 'two\n');
  repo.commit('second');
  repo.git('checkout', '-q', '-b', 'topic', first);
  repo.write('c.txt', 'topic\n');
  repo.commit('topic');
  const based = await resolve(repo, { base: 'main' });
  assert.deepEqual([based.target.kind, based.target.mergeBase, based.target.base], ['branch', first, 'main']);
  repo.git('branch', '-m', 'main', 'master');
  assert.equal((await facts(repo, { scope: 'branch' })).defaultBranch, 'master');
  repo.git('branch', '-m', 'master', 'trunk');
  assert.equal((await facts(repo, { scope: 'branch' })).defaultBranch, 'trunk');
  repo.git('update-ref', 'refs/remotes/origin/main', first);
  repo.git('branch', '-D', 'trunk');
  assert.equal((await facts(repo, { scope: 'branch' })).defaultBranch, 'origin/main');
  repo.git('update-ref', 'refs/remotes/origin/develop', first);
  repo.git('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/develop');
  const remoteHead = await facts(repo, { scope: 'branch' });
  assert.deepEqual([remoteHead.defaultBranch, remoteHead.mergeBase], ['origin/develop', first]);
});

test('IT2 check Target parity: a missing default branch, a dash base and an unknown scope end with usage_error', async (t) => {
  const repo = makeRepo(t);
  repo.write('a.txt', 'one\n');
  repo.commit('first');
  repo.git('branch', '-m', 'main', 'work');
  const missing = await resolve(repo, { scope: 'branch' });
  assert.deepEqual([missing.ok, missing.error.type], [false, 'usage_error']);
  assert.match(missing.error.message, /--base <ref> or use --scope working-tree/);
  assert.equal(resolveReviewTarget(await facts(repo, { scope: 'working-tree' }), { base: '--output=x' }).error.type, 'usage_error');
  assert.equal(resolveReviewTarget(await facts(repo, { scope: 'working-tree' }), { scope: 'staged' }).error.type, 'usage_error');
});

test('IT2 check Inline limits: 2 files stay inline, 3 files or one byte above 256 KiB switch to context files', async (t) => {
  const repo = makeRepo(t);
  repo.write('a.txt', 'a\n');
  repo.write('b.txt', 'b\n');
  repo.write('c.txt', 'c\n');
  repo.commit('base');
  repo.write('a.txt', 'a2\n');
  repo.write('b.txt', 'b2\n');
  const two = await facts(repo, { scope: 'auto' });
  assert.equal(inputMode(two, DEFAULT_LIMITS).mode, 'inline');
  assert.equal(estimate(two, null).recommendation, 'wait');
  repo.write('c.txt', 'c2\n');
  const three = await facts(repo, { scope: 'auto' });
  assert.equal(inputMode(three, DEFAULT_LIMITS).mode, 'context');
  assert.equal(estimate(three, null).recommendation, 'background');
  const limit = { ...DEFAULT_LIMITS, inlineDiffBytes: two.diffBytes };
  assert.equal(inputMode(two, limit).mode, 'inline', 'the diff exactly at the limit stays inline');
  assert.equal(inputMode(two, { ...limit, inlineDiffBytes: two.diffBytes - 1 }).mode, 'context', 'one byte above the limit switches');
  const plan = inputMode(three, DEFAULT_LIMITS);
  assert.deepEqual(plan.patches.map((entry) => [entry.path, entry.source]), [['a.txt', 'unstaged'], ['b.txt', 'unstaged'], ['c.txt', 'unstaged']]);
});

test('IT2 check Large change: 40 files stream one patch per path that together hold every hunk, and a 10 MiB diff becomes a stub', async (t) => {
  const repo = makeRepo(t);
  for (let at = 0; at < 40; at += 1) repo.write(`src/f${at}.txt`, `${Array.from({ length: 75 }, (_, line) => `line ${line}`).join('\n')}\n`);
  repo.commit('base');
  for (let at = 0; at < 40; at += 1) repo.write(`src/f${at}.txt`, `${Array.from({ length: 75 }, (_, line) => `changed ${line}`).join('\n')}\n`);
  const large = await facts(repo, { scope: 'auto' });
  const plan = inputMode(large, DEFAULT_LIMITS);
  assert.equal(plan.mode, 'context');
  assert.equal(plan.patches.length, 40);
  assert.equal(estimate(large, null).lines.added, 3000);
  const out = join(repo.base, 'patches');
  mkdirSync(out);
  const hunks = [];
  for (const [at, entry] of plan.patches.entries()) {
    const file = join(out, `${at}.patch`);
    const sink = createWriteStream(file);
    const streamed = await streamPatch(repo.root, { from: null, to: null, source: entry.source }, entry.path, sink, DEFAULT_LIMITS.perPatchBytes, { env: repo.env });
    await new Promise((done) => sink.end(done));
    assert.equal(streamed.truncated, false);
    assert.deepEqual([streamed.added, streamed.removed], [75, 75]);
    hunks.push(...readFileSync(file, 'utf8').split('\n').filter((line) => line.startsWith('@@')));
  }
  const full = repo.git('diff', '--no-ext-diff').split('\n').filter((line) => line.startsWith('@@'));
  assert.deepEqual(hunks, full);
  repo.write('huge.txt', 'seed\n');
  repo.commit('huge base');
  repo.write('huge.txt', `${'x'.repeat(1023)}\n`.repeat(10 * 1024));
  const sink = createWriteStream(join(out, 'huge.patch'));
  const huge = await streamPatch(repo.root, { from: null, to: null, source: 'unstaged' }, 'huge.txt', sink, DEFAULT_LIMITS.perPatchBytes, { env: repo.env });
  await new Promise((done) => sink.end(done));
  assert.equal(huge.truncated, true);
  assert.ok(readFileSync(join(out, 'huge.patch')).length <= DEFAULT_LIMITS.perPatchBytes, 'no byte beyond the cap reaches the sink');
});

test('IT2 check Git hardening: names with *, ?, [ and a leading :( each get a patch with only their own hunks', async (t) => {
  const repo = makeRepo(t);
  const names = ['a*', 'a1', 'b?', 'bx', 'c[1]', 'c1', ':(top)d'];
  for (const name of names) repo.write(name, 'base\n');
  repo.commit('base');
  for (const name of names) repo.write(name, `changed ${name}\n`);
  const all = await facts(repo, { scope: 'working-tree' });
  assert.deepEqual(all.changes.map((change) => change.path).sort(), [...names].sort());
  for (const name of names) {
    const file = join(repo.base, `p-${names.indexOf(name)}`);
    const sink = createWriteStream(file);
    await streamPatch(repo.root, { from: null, to: null, source: 'unstaged' }, name, sink, 4096, { env: repo.env });
    await new Promise((done) => sink.end(done));
    const headers = readFileSync(file, 'utf8').split('\n').filter((line) => line.startsWith('diff --git'));
    assert.equal(headers.length, 1, `${name}: ${headers.join(' | ')}`);
    assert.ok(headers[0].endsWith(`b/${name}`), headers[0]);
  }
});

test('IT2 check Branch input: a branch review reads the pinned commits, and a dirty tree shows in the drift record', async (t) => {
  const repo = makeRepo(t);
  repo.write('a.txt', 'one\n');
  const base = repo.commit('base');
  repo.git('checkout', '-q', '-b', 'feature');
  repo.write('a.txt', 'two\n');
  const head = repo.commit('change');
  repo.write('a.txt', 'dirty but not reviewed\n');
  const pinned = await collectFacts(repo.root, { kind: 'branch', scope: 'branch', base: 'main', head, mergeBase: base }, DEFAULT_LIMITS, { env: repo.env });
  assert.deepEqual(pinned.changes.map((change) => [change.path, change.added, change.removed]), [['a.txt', 1, 1]]);
  assert.match(pinned.branchInfo.log, /change/);
  const record = await driftRecord(repo.root, { env: repo.env });
  assert.deepEqual(record.status, [{ code: ' M', path: 'a.txt' }]);
  assert.equal(record.head, head);
  await assert.rejects(collectFacts(repo.root, { kind: 'branch', head: 'f'.repeat(40), mergeBase: base }, DEFAULT_LIMITS, { env: repo.env }), (error) => error.reason === 'pinned_commit_missing');
});

test('the status parser keeps rename origins and untracked entries', () => {
  assert.deepEqual(parseStatus('R  new.txt\0old.txt\0?? x y.txt\0 M a\0'), [
    { code: 'R ', path: 'new.txt', origPath: 'old.txt' },
    { code: '??', path: 'x y.txt' },
    { code: ' M', path: 'a' },
  ]);
});

test('the status parser reads a work-tree rename or copy with its origin, so the next entry keeps its own place', () => {
  assert.deepEqual(parseStatus(' R docs/README.md\0README.md\0?? src/new-feature.js\0'), [
    { code: ' R', path: 'docs/README.md', origPath: 'README.md' },
    { code: '??', path: 'src/new-feature.js' },
  ]);
  assert.deepEqual(parseStatus(' C copy.txt\0Cargo.toml\0 M a\0'), [
    { code: ' C', path: 'copy.txt', origPath: 'Cargo.toml' },
    { code: ' M', path: 'a' },
  ]);
});

test('a work-tree rename of an intent-to-add file keeps the next untracked file in the review input', async (t) => {
  const repo = makeRepo(t);
  repo.write('README.md', 'readme\n');
  repo.commit('base');
  mkdirSync(join(repo.root, 'docs'));
  renameSync(join(repo.root, 'README.md'), join(repo.root, 'docs', 'README.md'));
  repo.git('add', '-N', 'docs/README.md');
  repo.write('src/new-feature.js', 'export const feature = 1;\n');
  const tree = await facts(repo, { scope: 'working-tree' });
  assert.deepEqual(tree.status.find((entry) => entry.path === 'docs/README.md'), { code: ' R', path: 'docs/README.md', origPath: 'README.md' }, JSON.stringify(tree.status));
  assert.deepEqual(tree.untracked.map((entry) => entry.path), ['src/new-feature.js']);
  assert.ok(inputMode(tree, DEFAULT_LIMITS).inlineUntracked.some((entry) => entry.path === 'src/new-feature.js'), 'the untracked file goes inline');
  const record = await driftRecord(repo.root, { env: repo.env });
  assert.ok(record.status.some((entry) => entry.code === '??' && entry.path === 'src/new-feature.js'), JSON.stringify(record.status));
});

test('the inline limit and the estimate count a staged rename once, as a rename-aware listing does', async (t) => {
  const repo = makeRepo(t);
  repo.write('data/fixtures.json', '{"x":1}\n'.repeat(2000));
  repo.write('b.js', 'b\n');
  repo.commit('base');
  repo.git('mv', 'data/fixtures.json', 'data/fixtures-v2.json');
  repo.write('b.js', 'b changed\n');
  const tree = await facts(repo, { scope: 'working-tree' });
  assert.deepEqual(tree.changes.map((change) => [change.path, change.source]).sort(), [['b.js', 'unstaged'], ['data/fixtures-v2.json', 'staged'], ['data/fixtures.json', 'staged']], 'the per-path patch list keeps both names');
  const sized = estimate(tree, null);
  assert.deepEqual(sized.files, { changed: 2, staged: 1, unstaged: 1, untracked: 0 });
  assert.deepEqual([sized.inputMode, sized.recommendation], ['inline', 'wait']);
  const dir = join(repo.base, 'job');
  mkdirSync(dir);
  const manifest = await prepare({ id: 'review-x', dir, request: {}, stateRoot: repo.base }, tree, inputMode(tree, DEFAULT_LIMITS), 'nonce');
  assert.deepEqual([manifest.counts.changed, manifest.counts.staged, manifest.counts.unstaged], [2, 1, 1], 'the manifest counts files as the estimate does');
});

test('the inline limit counts a committed rename once in a branch target', async (t) => {
  const repo = makeRepo(t);
  repo.write('data/fixtures.json', '{"x":1}\n'.repeat(2000));
  repo.write('b.js', 'b\n');
  repo.commit('base');
  repo.git('checkout', '-q', '-b', 'feature');
  repo.git('mv', 'data/fixtures.json', 'data/fixtures-v2.json');
  repo.write('b.js', 'b changed\n');
  repo.commit('rename and edit');
  const branch = await facts(repo, { scope: 'branch' });
  assert.equal(branch.changes.length, 3, 'the per-path patch list keeps both names');
  assert.deepEqual([estimate(branch, null).files.changed, inputMode(branch, DEFAULT_LIMITS).mode], [2, 'inline']);
});

test('a branch target keeps its base ref, the --base value or the detected default branch, through the pinned facts into the data block', async (t) => {
  const repo = makeRepo(t);
  repo.write('a.txt', 'one\n');
  const base = repo.commit('base');
  repo.git('checkout', '-q', '-b', 'feature');
  repo.write('a.txt', 'two\n');
  const head = repo.commit('change');
  for (const flags of [{ scope: 'auto' }, { scope: 'branch' }]) {
    const resolved = await resolve(repo, flags);
    assert.deepEqual([resolved.target.kind, resolved.target.base, resolved.target.baseRef], ['branch', null, 'main'], JSON.stringify(flags));
  }
  const based = await resolve(repo, { base: 'main' });
  assert.deepEqual([based.target.base, based.target.baseRef], ['main', 'main']);
  assert.equal((await resolve(repo, { scope: 'working-tree' })).target.baseRef, null);
  const pinned = await collectFacts(repo.root, { kind: 'branch', scope: 'auto', base: null, baseRef: 'main', head, mergeBase: base }, DEFAULT_LIMITS, { env: repo.env });
  assert.equal(pinned.baseRef, 'main');
  assert.match(dataBlock(pinned, 'inline', 'n0nce').text, /^Base ref: main$/m);
});

test('a changed path whose name is no UTF-8 becomes a stub in context-file mode, so the review names its loss', async (t) => {
  const repo = makeRepo(t);
  repo.write('a.js', 'a\n');
  repo.write('b.js', 'b\n');
  repo.commit('base');
  repo.git('checkout', '-q', '-b', 'feature');
  repo.write('a.js', 'a changed\n');
  repo.write('b.js', 'b changed\n');
  repo.git('add', '-A');
  const blob = spawnSync('git', ['hash-object', '-w', '--stdin'], { cwd: repo.root, env: repo.env, input: 'const password = "hunter2";\n', encoding: 'utf8' }).stdout.trim();
  // WHY: the file system may refuse a Latin-1 name, so the entry goes into the index by its raw bytes `caf\xe9.js`.
  const entry = Buffer.concat([Buffer.from(`100644 ${blob}\t`), Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x2e, 0x6a, 0x73]), Buffer.from('\n')]);
  assert.equal(spawnSync('git', ['update-index', '--index-info'], { cwd: repo.root, env: repo.env, input: entry }).status, 0);
  repo.git('commit', '-q', '-m', 'add a file with a Latin-1 name');
  const branch = await facts(repo, { scope: 'branch' });
  const plan = inputMode(branch, DEFAULT_LIMITS);
  assert.equal(plan.mode, 'context');
  const dir = join(repo.base, 'job');
  mkdirSync(dir);
  const manifest = await prepare({ id: 'review-x', dir, request: {}, stateRoot: repo.base }, branch, plan, 'nonce');
  const lossy = 'caf�.js';
  assert.deepEqual(manifest.stubs.map((stub) => [stub.path, stub.bytes, stub.added, stub.removed]), [[lossy, 0, null, null]]);
  assert.deepEqual(manifest.patches.map((patch) => patch.path).sort(), ['a.js', 'b.js']);
});

test('input planning stays linear in the count of untracked entries: 100,000 entries plan within a generous bound', () => {
  const count = 100_000;
  const untracked = Array.from({ length: count }, (_, at) => (at % 7 === 0 ? { path: `gen/d${at}`, type: 'dir', bytes: null } : { path: `gen/f${at}.txt`, type: 'file', bytes: 10 }));
  const started = performance.now();
  const plan = inputMode({ kind: 'working-tree', status: [], changes: [], untracked, diffBytes: 0, fileList: [] }, DEFAULT_LIMITS);
  const elapsedMs = performance.now() - started;
  assert.equal(plan.inlineUntracked.length + plan.skipped.length, count, 'every entry goes inline or is skipped with a reason');
  assert.ok(plan.inlineUntracked.reduce((sum, entry) => sum + entry.bytes, 0) <= DEFAULT_LIMITS.inlineBudgetBytes);
  assert.deepEqual([...new Set(plan.skipped.map((entry) => entry.reason))].sort(), ['budget', 'folder']);
  assert.ok(elapsedMs < 2000, `${elapsedMs.toFixed(0)} ms for ${count} untracked entries`);
});

test('a folder outside any repository is refused with not_a_repository', async (t) => {
  const dir = makeTempDir(t);
  await assert.rejects(collectFacts(dir, { scope: 'auto' }, DEFAULT_LIMITS, { env: envFor(dir) }), (error) => error.reason === 'not_a_repository');
});
