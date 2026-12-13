// SPDX-License-Identifier: Apache-2.0
/** @file Checks the workspace key: the nearest `.git` entry, the real path, and the slug-and-hash shape. */

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { keyOf, workspaceKey } from '../plugins/agy/scripts/lib/workspace.mjs';
import { makeTempDir } from './helpers.mjs';

test('the key is the folder-name slug plus 16 hex characters of the SHA-256 of the canonical root', () => {
  const root = '/work/My Project!';
  const hash = createHash('sha256').update(root).digest('hex').slice(0, 16);
  assert.equal(keyOf(root), `My-Project-${hash}`);
  assert.match(keyOf('/'), /^workspace-[0-9a-f]{16}$/);
});

test('a nested folder resolves to the folder that holds the nearest .git entry', (t) => {
  const base = makeTempDir(t);
  const repo = join(base, 'repo');
  mkdirSync(join(repo, '.git'), { recursive: true });
  mkdirSync(join(repo, 'a', 'b'), { recursive: true });
  assert.deepEqual(workspaceKey(join(repo, 'a', 'b')), { root: repo, key: keyOf(repo) });
});

test('a linked worktree with a .git file is its own workspace', (t) => {
  const base = makeTempDir(t);
  const worktree = join(base, 'outer', 'worktree');
  mkdirSync(join(base, 'outer', '.git'), { recursive: true });
  mkdirSync(worktree, { recursive: true });
  writeFileSync(join(worktree, '.git'), 'gitdir: ../.git/worktrees/w\n');
  assert.equal(workspaceKey(worktree).root, worktree);
});

test('a symlinked path and its target share one key', { skip: process.platform === 'win32' }, (t) => {
  const base = makeTempDir(t);
  mkdirSync(join(base, 'repo', '.git'), { recursive: true });
  symlinkSync(join(base, 'repo'), join(base, 'link'));
  assert.equal(workspaceKey(join(base, 'link')).key, workspaceKey(join(base, 'repo')).key);
});

test('a folder outside any repository is its own workspace', (t) => {
  const base = makeTempDir(t);
  const result = workspaceKey(base);
  assert.equal(result.key, keyOf(result.root));
});
