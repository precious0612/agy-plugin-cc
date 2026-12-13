// SPDX-License-Identifier: Apache-2.0
// Adapted from a reference plugin under the Apache License 2.0; see NOTICE. Changed for the agy plugin.
/** @file Derives the workspace key of a folder from its nearest `.git` entry, without a git process. */

import { createHash } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

const HASH_CHARS = 16;
// WHY: the key names a folder of the state root, which accepts keys of at most 160 characters; the slug leaves room for the dash and the hash.
const SLUG_MAX_CHARS = 160 - HASH_CHARS - 1;

/**
 * Derives the workspace key of a canonical root.
 *
 * The key is the folder-name slug plus 16 hex characters of the SHA-256 of the canonical root. The
 * slug keeps letters, digits, dots, underscores and dashes, and it starts with no dot or dash,
 * because the state-root readers skip names that start with a dot. It holds at most 143
 * characters, so the key fits the folder names of the state root. An empty slug becomes
 * `workspace`.
 *
 * @param {string} canonicalRoot - The real path of the workspace root.
 * @returns {string} The workspace key.
 */
export const keyOf = (canonicalRoot) => {
  const slug =
    basename(canonicalRoot)
      .replace(/[^a-zA-Z0-9._-]+/g, '-')
      .replace(/^[.-]+/, '')
      .slice(0, SLUG_MAX_CHARS)
      .replace(/-+$/, '') || 'workspace';
  return `${slug}-${createHash('sha256').update(canonicalRoot).digest('hex').slice(0, HASH_CHARS)}`;
};

const hasGitEntry = (dir) => {
  try {
    lstatSync(join(dir, '.git'));
    return true;
  } catch {
    return false;
  }
};

const nearestGitRoot = (dir) => {
  if (hasGitEntry(dir)) return dir;
  const parent = dirname(dir);
  return parent === dir ? undefined : nearestGitRoot(parent);
};

/**
 * Finds the workspace of a folder and derives its key.
 *
 * The canonical root is the real path of the folder that holds the nearest `.git` entry, a file
 * in a linked worktree or a folder otherwise. A folder outside any repository is its own root.
 *
 * @param {string} cwd - The folder the command runs in.
 * @returns {{root: string, key: string}} The canonical root and the workspace key.
 * @throws {Error} When the folder does not exist.
 */
export const workspaceKey = (cwd) => {
  const real = realpathSync(cwd);
  const root = nearestGitRoot(real) ?? real;
  return { root, key: keyOf(root) };
};
