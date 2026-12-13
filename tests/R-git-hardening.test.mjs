// SPDX-License-Identifier: Apache-2.0
/** @file Checks the hardened read-only git: no repository-selected driver or fsmonitor runs, the index stays unchanged, and old git versions name their missing protections. */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, createWriteStream, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';
import { collectFacts, driftRecord, gitVersion, inlineDiffs, protectionsFor, streamPatch } from '../plugins/agy/scripts/lib/git.mjs';
import { DEFAULT_LIMITS } from '../plugins/agy/scripts/lib/review-target.mjs';
import { makeTempDir } from './helpers.mjs';

const POSIX = process.platform !== 'win32';
const envFor = (home, extra = {}) => ({ ...process.env, HOME: home, GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture', GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture', ...extra });
const realGit = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();
const installed = gitVersion();
const atLeast241 = installed !== null && protectionsFor(installed).applied.includes('attr-source');

const makeRepo = (t) => {
  const base = makeTempDir(t);
  const root = join(base, 'repo');
  const home = join(base, 'home');
  const markers = join(base, 'markers');
  [root, home, markers].forEach((dir) => mkdirSync(dir));
  const env = envFor(home);
  const git = (...args) => {
    const run = spawnSync('git', args, { cwd: root, env, encoding: 'utf8' });
    assert.equal(run.status, 0, `${args.join(' ')}: ${run.stderr}`);
    return run.stdout;
  };
  git('init', '-q', '-b', 'main');
  return { base, root, home, markers, env, git };
};

const script = (path, body) => {
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
  return path;
};

test('IT2 check Git hardening: no textconv, external diff, attribute filter or fsmonitor runs, and the index stays byte-identical', { skip: !POSIX || !atLeast241 }, async (t) => {
  const repo = makeRepo(t);
  writeFileSync(join(repo.root, '.gitattributes'), '*.txt diff=marker filter=marker\n');
  writeFileSync(join(repo.root, 'a.txt'), 'one\n');
  repo.git('add', '-A');
  repo.git('commit', '-q', '-m', 'base');
  const textconv = script(join(repo.base, 'textconv.sh'), `touch "${repo.markers}/textconv"; cat "$1"`);
  const extdiff = script(join(repo.base, 'extdiff.sh'), `touch "${repo.markers}/extdiff"; exit 0`);
  const clean = script(join(repo.base, 'clean.sh'), `touch "${repo.markers}/clean"; cat`);
  const fsmonitor = script(join(repo.base, 'fsmonitor.sh'), `touch "${repo.markers}/fsmonitor"; exit 1`);
  repo.git('config', 'diff.marker.textconv', textconv);
  repo.git('config', 'diff.marker.command', extdiff);
  repo.git('config', 'filter.marker.clean', clean);
  repo.git('config', 'core.fsmonitor', fsmonitor);
  writeFileSync(join(repo.root, 'a.txt'), 'two\n');
  writeFileSync(join(repo.root, 'b.txt'), 'untracked\n');
  const control = spawnSync('git', ['diff'], { cwd: repo.root, env: repo.env, encoding: 'utf8' });
  assert.equal(control.status, 0);
  assert.ok(readdirSync(repo.markers).length > 0, 'without the protections a configured driver runs');
  for (const marker of readdirSync(repo.markers)) spawnSync('rm', [join(repo.markers, marker)]);
  const indexBefore = readFileSync(join(repo.root, '.git', 'index'));
  const env = envFor(repo.home, { GIT_EXTERNAL_DIFF: extdiff });
  const facts = await collectFacts(repo.root, { scope: 'auto' }, DEFAULT_LIMITS, { env });
  assert.deepEqual(facts.protections.missing, []);
  inlineDiffs(repo.root, facts, { env });
  const sink = createWriteStream(join(repo.base, 'a.patch'));
  await streamPatch(repo.root, { from: null, to: null, source: 'unstaged' }, 'a.txt', sink, 4096, { env });
  await new Promise((done) => sink.end(done));
  await driftRecord(repo.root, { env });
  assert.deepEqual(readdirSync(repo.markers), [], 'no repository-selected program ran');
  assert.deepEqual(readFileSync(join(repo.root, '.git', 'index')), indexBefore, 'the index is byte-identical');
  assert.match(readFileSync(join(repo.base, 'a.patch'), 'utf8'), /^-one$/m, 'the patch shows the raw content, not a converted text');
});

const fakeGit = (dir, version) => {
  const log = join(dir, 'calls.log');
  script(
    join(dir, 'git'),
    [`echo "ARGV $*" >> "${log}"`, `echo "ENV locks=\${GIT_OPTIONAL_LOCKS:-unset} literal=\${GIT_LITERAL_PATHSPECS:-unset}" >> "${log}"`, `if [ "$1" = "--version" ]; then echo "git version ${version}"; exit 0; fi`, `exec "${realGit}" "$@"`].join('\n'),
  );
  return log;
};

const EXPECTED_MISSING = {
  '1.8.4': ['literal-pathspecs', 'optional-locks', 'fsmonitor-off', 'attr-source'],
  '2.14.6': ['optional-locks', 'fsmonitor-off', 'attr-source'],
  '2.35.5': ['fsmonitor-off', 'attr-source'],
  '2.40.2': ['attr-source'],
};

test('IT2 check Git hardening: fake git versions omit and name each protection that they lack', { skip: !POSIX || !realGit }, async (t) => {
  const repo = makeRepo(t);
  writeFileSync(join(repo.root, 'a.txt'), 'one\n');
  repo.git('add', '-A');
  repo.git('commit', '-q', '-m', 'base');
  writeFileSync(join(repo.root, 'a.txt'), 'two\n');
  for (const [version, missing] of Object.entries(EXPECTED_MISSING)) {
    const bin = join(repo.base, `git-${version}`);
    mkdirSync(bin);
    const log = fakeGit(bin, version);
    const env = envFor(repo.home, { PATH: `${bin}${delimiter}${process.env.PATH}` });
    const facts = await collectFacts(repo.root, { scope: 'auto' }, DEFAULT_LIMITS, { env });
    assert.equal(facts.gitVersion, version);
    assert.deepEqual(facts.protections.missing, missing, version);
    const lines = readFileSync(log, 'utf8').trim().split('\n');
    // WHY: the version call touches no repository, so only the repository calls must carry the protections.
    const calls = lines.filter((line, at) => !(line === 'ARGV --version' || lines[at - 1] === 'ARGV --version')).join('\n');
    assert.equal(calls.includes('--attr-source'), false, `${version} passes no --attr-source`);
    assert.equal(calls.includes('core.fsmonitor=false'), !missing.includes('fsmonitor-off'), `${version} fsmonitor override`);
    assert.equal(calls.includes('locks=0'), !missing.includes('optional-locks'), `${version} optional locks`);
    assert.ok(!calls.includes('literal=unset'), `${version} sets literal pathspecs on every version`);
    assert.ok(calls.includes('core.quotePath=false'));
    assert.equal(facts.changes.length, 1, `${version} still reads the facts`);
  }
});

test('the protection table follows the version thresholds, and an unknown version lacks every protection', () => {
  assert.deepEqual(protectionsFor('2.41.0').missing, []);
  assert.deepEqual(protectionsFor('2.36.0').missing, ['attr-source']);
  assert.deepEqual(protectionsFor('1.8.5').missing, ['optional-locks', 'fsmonitor-off', 'attr-source']);
  assert.deepEqual(protectionsFor(null).missing, ['literal-pathspecs', 'optional-locks', 'fsmonitor-off', 'attr-source']);
});
