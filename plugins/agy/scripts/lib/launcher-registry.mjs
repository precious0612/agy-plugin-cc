// SPDX-License-Identifier: Apache-2.0
/** @file Keeps the stable launcher copy in the plugin data folder and the registry of plugin roots that it may run. */

import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, realpathSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { SCHEMA_VERSION, exists, readRecord, writeAtomic } from './state.mjs';

const pluginVersionOf = (realRoot) => {
  const version = readRecord(join(realRoot, '.claude-plugin', 'plugin.json'))?.version;
  return typeof version === 'string' ? version : 'unknown';
};

// WHY: these characters break the quoting of the command lines into which Claude Code inserts both paths.
const UNSAFE_CHARACTERS = [
  ["'", 'a single quote'],
  ['"', 'a double quote'],
  ['$', 'a dollar sign'],
  ['`', 'a backtick'],
];
const CONTROL = /[\u0000-\u001f\u007f]/;

/**
 * One registered plugin root of the stable launcher, `launcher/roots/<key>.json` in the plugin data folder.
 *
 * The key is 16 hex characters of the SHA-256 of the real root path. The stable launcher reads only
 * `root`, so it accepts an entry that holds the root alone.
 *
 * @typedef {object} LauncherEntry
 * @property {string} root - The real path of the plugin root.
 * @property {string} [pluginVersion] - The plugin version at that root.
 * @property {number} [schemaVersion] - The record schema version.
 */

/**
 * Names the characters of a plugin path that break the quoting of the command lines.
 *
 * @param {string} label - The variable that holds the path.
 * @param {string} path - The path.
 * @returns {string[]} One notice per offending character; empty for a safe path.
 */
export const unsafePathNotices = (label, path) => [
  ...UNSAFE_CHARACTERS.filter(([character]) => path.includes(character)).map(
    ([, name]) => `The agy plugin path ${label} (${path}) holds ${name}, which breaks the /agy command lines.`,
  ),
  ...(CONTROL.test(path) ? [`The agy plugin path ${label} holds a control character, which breaks the /agy command lines.`] : []),
];

/**
 * Lists the SessionStart notices of both substituted plugin paths.
 *
 * @param {{pluginRoot: string, dataDir: string}} context - The hook context.
 * @returns {string[]} The notices; empty when both paths are safe.
 */
export const startNotices = (context) => [
  ...unsafePathNotices('CLAUDE_PLUGIN_ROOT', context.pluginRoot),
  ...unsafePathNotices('CLAUDE_PLUGIN_DATA', context.dataDir),
];

/**
 * Derives the registry key of a plugin root for the stable launcher.
 *
 * @param {string} realRoot - The real path of the plugin root.
 * @returns {string} 16 hex characters of the SHA-256 of the path.
 */
export const launcherKey = (realRoot) => createHash('sha256').update(realRoot).digest('hex').slice(0, 16);

const replaceIfDifferent = (path, content) => {
  const current = (() => {
    try {
      return readFileSync(path, 'utf8');
    } catch {
      return undefined;
    }
  })();
  if (current !== content) writeAtomic(path, content);
};

// WHY: concurrent SessionStart hooks and setups prune the same stale entries, so an entry that another call removed first counts as removed.
const removeIfPresent = (path) => {
  try {
    unlinkSync(path);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
};

/**
 * Keeps the stable launcher copy in the data folder and registers the running plugin root.
 *
 * The writer replaces each file only when its bytes differ, and removes registry entries whose
 * root is gone. An entry that a concurrent call removed first counts as removed.
 *
 * @param {string} pluginRoot - The plugin root of this hook.
 * @param {string} dataDir - The plugin data folder.
 * @returns {void}
 */
export const keepLauncher = (pluginRoot, dataDir) => {
  const dir = join(dataDir, 'launcher');
  mkdirSync(join(dir, 'roots'), { recursive: true, mode: 0o700 });
  replaceIfDifferent(join(dir, 'agy-launcher.mjs'), readFileSync(join(pluginRoot, 'scripts', 'agy-launcher.mjs'), 'utf8'));
  const realRoot = realpathSync(pluginRoot);
  const entry = { root: realRoot, pluginVersion: pluginVersionOf(realRoot), schemaVersion: SCHEMA_VERSION };
  replaceIfDifferent(join(dir, 'roots', `${launcherKey(realRoot)}.json`), `${JSON.stringify(entry)}\n`);
  readdirSync(join(dir, 'roots'))
    .filter((name) => name.endsWith('.json'))
    .filter((name) => {
      const root = readRecord(join(dir, 'roots', name))?.root;
      return typeof root !== 'string' || !exists(root);
    })
    .forEach((name) => removeIfPresent(join(dir, 'roots', name)));
};

/**
 * Lists the registered plugin roots of the stable launcher, for the launcher check and the writable-root check of setup.
 *
 * @param {string} dataDir - The plugin data folder.
 * @returns {LauncherEntry[]} The valid entries, whose file name is the key of their root; an unreadable entry counts as absent.
 */
export const registeredRoots = (dataDir) => {
  const dir = join(dataDir, 'launcher', 'roots');
  const names = (() => {
    try {
      return readdirSync(dir).filter((name) => name.endsWith('.json'));
    } catch {
      return [];
    }
  })();
  return names
    .map((name) => [name, readRecord(join(dir, name))])
    .filter(([name, entry]) => typeof entry?.root === 'string' && name === `${launcherKey(entry.root)}.json`)
    .map(([, entry]) => ({
      root: entry.root,
      ...(typeof entry.pluginVersion === 'string' ? { pluginVersion: entry.pluginVersion } : {}),
      ...(Number.isInteger(entry.schemaVersion) ? { schemaVersion: entry.schemaVersion } : {}),
    }));
};

/**
 * Tells whether the stable launcher registers a plugin root.
 *
 * @param {string} dataDir - The plugin data folder.
 * @param {string} pluginRoot - The plugin root.
 * @returns {boolean} True when an entry names the real path of the root.
 */
export const isRegistered = (dataDir, pluginRoot) => {
  try {
    const real = realpathSync(pluginRoot);
    return registeredRoots(dataDir).some((entry) => entry.root === real);
  } catch {
    return false;
  }
};
