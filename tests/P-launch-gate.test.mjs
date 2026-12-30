// SPDX-License-Identifier: Apache-2.0
/** @file Checks the exclusion entry of direct companion calls before the launch gate writes state. */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import process from 'node:process';
import { test } from 'node:test';
import { FAKE_AGY, PLUGIN_ROOT, makeTempDir, runNode } from './helpers.mjs';

const POSIX = process.platform !== 'win32';

const sandboxFixture = (t) => {
  const base = makeTempDir(t);
  const root = join(base, 'installed', 'agy');
  const repo = join(base, 'workspace', 'repo');
  const tmp = join(base, 'tmp');
  const config = join(base, 'config');
  const data = join(config, 'plugins', 'data', 'agy-inline');
  const state = join(data, 'state');
  for (const dir of [repo, tmp, data, join(root, '..')]) mkdirSync(dir, { recursive: true });
  cpSync(PLUGIN_ROOT, root, { recursive: true });
  execFileSync('git', ['init', '-q', repo], { env: process.env });
  writeFileSync(join(repo, 'notes.txt'), 'a working-tree change\n');
  const env = { ...process.env, TMPDIR: tmp, AGYCC_AGY_PATH: FAKE_AGY, AGYCC_DELEGATED: '', CLAUDE_CONFIG_DIR: config, SANDBOX_RUNTIME: '1' };
  const call = (action, script) => {
    const run = runNode(script, [action, '--state-root', state], { cwd: repo, env });
    assert.equal(run.status, 1, run.stderr);
    assert.match(run.stdout, /^sandbox_retry: this call ran inside the Claude Code sandbox/, run.stderr);
    assert.deepEqual(readdirSync(data), []);
    return run.stdout;
  };
  return { base, root, repo, call };
};

const companionAt = (root) => join(root, 'scripts', 'agy-companion.mjs');

const assertWithheldAt = (output, root) => {
  assert.ok(output.split('\n').includes(`No exclusion entry is shown: sandboxed commands can write the folder of this plugin or a part of it (${root}).`), output);
  assert.doesNotMatch(output, /excludedCommands/);
};

test('sandboxed setup and review withhold the entry for a workspace link reached through a linked parent', { skip: !POSIX }, (t) => {
  const { base, root, repo, call } = sandboxFixture(t);
  const alias = join(base, 'workspace-alias');
  symlinkSync(join(base, 'workspace'), alias);
  symlinkSync(root, join(repo, 'agy-link'));
  const invokedRoot = join(alias, 'repo', 'agy-link');
  for (const action of ['setup', 'review']) assertWithheldAt(call(action, companionAt(invokedRoot)), invokedRoot);
});

test('the entry is withheld when the invoked plugin folder is in the workspace and the real folder is outside', { skip: !POSIX }, (t) => {
  const { root, repo, call } = sandboxFixture(t);
  const invokedRoot = join(repo, 'agy-link');
  symlinkSync(root, invokedRoot);
  assertWithheldAt(call('setup', companionAt(invokedRoot)), invokedRoot);
});

test('an entry for a companion invoked through a file link uses the installed script path', { skip: !POSIX }, (t) => {
  const { root, repo, call } = sandboxFixture(t);
  const script = companionAt(root);
  const fileLink = join(repo, 'setup-link.mjs');
  symlinkSync(script, fileLink);
  const output = call('setup', fileLink);
  const block = JSON.parse(output.slice(output.indexOf('{'), output.lastIndexOf('}') + 1));
  assert.deepEqual(block.sandbox.excludedCommands, [`node "${script}" *`]);
  assert.ok(!output.includes(fileLink), output);
});

test('a link outside the workspace that points to a second link inside it withholds the entry', { skip: !POSIX }, (t) => {
  const { base, root, repo, call } = sandboxFixture(t);
  const invokedRoot = join(base, 'agy-link');
  const innerLink = join(repo, 'agy-link');
  symlinkSync(root, innerLink);
  symlinkSync(relative(base, innerLink), invokedRoot);
  assertWithheldAt(call('review', companionAt(invokedRoot)), invokedRoot);
});

test('the printed entry starts the actual setup line, including a linked path with spaces and non-ASCII characters', { skip: !POSIX }, (t) => {
  const base = makeTempDir(t);
  const root = join(base, 'plugins', 'agy');
  const alias = join(base, 'config liée');
  const repo = join(base, 'repo');
  const tmp = join(base, 'tmp');
  const config = join(base, 'config');
  const data = join(config, 'plugins', 'data', 'agy-inline');
  const state = join(data, 'state');
  for (const dir of [repo, tmp, data, join(root, '..')]) mkdirSync(dir, { recursive: true });
  cpSync(PLUGIN_ROOT, root, { recursive: true });
  symlinkSync(join(base, 'plugins'), alias, 'junction');
  execFileSync('git', ['init', '-q', repo], { env: process.env });
  writeFileSync(join(repo, 'notes.txt'), 'a working-tree change\n');

  const linkedRoot = join(alias, 'agy');
  const companion = join(linkedRoot, 'scripts', 'agy-companion.mjs');
  const env = { ...process.env, TMPDIR: tmp, AGYCC_AGY_PATH: FAKE_AGY, AGYCC_DELEGATED: '', CLAUDE_CONFIG_DIR: config, SANDBOX_RUNTIME: '1' };
  const call = (action, cwd = repo, extra = {}, script = companion) =>
    runNode(script, [action, '--state-root', state], { cwd, env: { ...env, ...extra } });
  const line = `node "${companion}" setup --state-root '${state}'`;
  const ready = call('setup', repo, {}, `${linkedRoot}/scripts/../scripts/agy-companion.mjs`);
  assert.match(ready.stdout, /^sandbox_retry: this call ran inside the Claude Code sandbox/);
  const block = JSON.parse(ready.stdout.slice(ready.stdout.indexOf('{'), ready.stdout.lastIndexOf('}') + 1));
  const [entry] = block.sandbox.excludedCommands;
  assert.equal(entry, `node "${companion}" *`);
  assert.ok(line.startsWith(entry.slice(0, -2)));
  assert.ok(ready.stdout.split('\n').includes(`To check agy now, run this line in your own terminal: ${line}`));
  assert.deepEqual(readdirSync(data), []);

  const withheld = `No exclusion entry is shown: sandboxed commands can write the folder of this plugin or a part of it (${linkedRoot}).`;
  const assertWithheld = (run) => {
    assert.match(run.stdout, /^sandbox_retry: this call ran inside the Claude Code sandbox/);
    assert.ok(run.stdout.split('\n').includes(withheld), run.stdout);
    assert.doesNotMatch(run.stdout, /excludedCommands/);
    assert.deepEqual(readdirSync(data), []);
  };
  assertWithheld(call('setup', base));
  assertWithheld(call('setup', repo, { TMPDIR: alias }));
  // The grant covers the real plugin path while leaving its command-line spelling outside the grant.
  writeFileSync(join(config, 'settings.json'), JSON.stringify({ sandbox: { filesystem: { allowWrite: [join(base, 'plugins')] } } }));
  assertWithheld(call('setup'));
  assertWithheld(call('review'));
});
