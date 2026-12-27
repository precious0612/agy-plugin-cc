// SPDX-License-Identifier: Apache-2.0
/** @file Finds the installed agy by the files alone and reads the file identity of its program. It starts nothing. */

import { accessSync, constants, lstatSync, statSync } from 'node:fs';
import { posix, win32 } from 'node:path';
import process from 'node:process';
import { storedOrNull } from './path-trust.mjs';

const SCRIPT_EXTENSIONS = Object.freeze(['.cmd', '.bat', '.ps1']);

/**
 * The file identity of a program, which changes when an update replaces the file.
 *
 * @typedef {{size: number, mtimeMs: number, dev: number, ino: number}} BinaryIdentity
 */

/**
 * One place where agy could be, with its verdict.
 *
 * @typedef {object} CandidateVerdict
 * @property {string} path - The path as the source names it.
 * @property {string | null} realPath - The real path, or null for a broken link.
 * @property {'configured' | 'path' | 'default'} source - Where the path came from.
 * @property {string | null} reason - The skip rule: relative_entry, wrong_name, windows_script, broken_link, not_executable or ide_folder; null for a program that can be used.
 */

/**
 * Reads the file identity of a program.
 *
 * @param {string} path - The path.
 * @returns {BinaryIdentity | null} The identity, or null when the file cannot be read.
 */
export const binaryIdentity = (path) => {
  try {
    const stats = statSync(path);
    return { size: stats.size, mtimeMs: stats.mtimeMs, dev: stats.dev, ino: stats.ino };
  } catch {
    return null;
  }
};

/**
 * Tells whether two identities name the same unchanged file.
 *
 * @param {BinaryIdentity | null} left - The first identity.
 * @param {BinaryIdentity | null} right - The second identity.
 * @returns {boolean} True when both exist and match in every field.
 */
export const sameIdentity = (left, right) =>
  Boolean(left && right) &&
  left.size === right.size &&
  left.mtimeMs === right.mtimeMs &&
  left.dev === right.dev &&
  left.ino === right.ino;

const pathApi = (platform) => (platform === 'win32' ? win32 : posix);
const binaryNames = (platform) => (platform === 'win32' ? ['agy.exe'] : ['agy']);

const ideFolder = (realPath, home, platform) => {
  const parts = realPath.split(/[\\/]+/);
  const antigravity = home ? pathApi(platform).join(home, '.antigravity') : null;
  return (
    parts.some((part) => part.endsWith('.app')) ||
    Boolean(antigravity && (realPath === antigravity || realPath.startsWith(`${antigravity}${pathApi(platform).sep}`))) ||
    /[\\/]Programs[\\/]Antigravity[\\/]/i.test(realPath)
  );
};

const lstatOrNull = (path) => {
  try {
    return lstatSync(path);
  } catch {
    return null;
  }
};

const listed = (env, platform, home) => {
  const api = pathApi(platform);
  const names = binaryNames(platform);
  const ignored = home ? names.map((name) => api.join(home, '.gemini', 'bin', name)) : [];
  const entries = (env.PATH ?? env.Path ?? '').split(platform === 'win32' ? ';' : ':');
  const fromPath = entries.flatMap((entry) => {
    if (!entry || !api.isAbsolute(entry)) {
      return names.map((name) => api.join(entry || '.', name)).filter((path) => lstatOrNull(api.resolve(path))).map((path) => ({ path, source: 'path', relative: true, script: false }));
    }
    const scripts = platform === 'win32' ? SCRIPT_EXTENSIONS.map((extension) => api.join(entry, `agy${extension}`)) : [];
    return [
      ...names.map((name) => ({ path: api.join(entry, name), source: 'path', relative: false, script: false })),
      ...scripts.map((path) => ({ path, source: 'path', relative: false, script: true })),
    ].filter((candidate) => lstatOrNull(candidate.path));
  });
  const defaultFolder = platform === 'win32' ? env.LOCALAPPDATA && api.join(env.LOCALAPPDATA, 'agy', 'bin', 'agy.exe') : home && api.join(home, '.local', 'bin', 'agy');
  const defaults = [defaultFolder]
    .filter((path) => path && lstatOrNull(path))
    .map((path) => ({ path, source: 'default', relative: false, script: false }));
  const seen = new Set();
  return [...fromPath, ...defaults].filter((candidate) => {
    if (ignored.includes(candidate.path) || seen.has(candidate.path)) return false;
    seen.add(candidate.path);
    return true;
  });
};

const isProgram = (path, platform) => {
  try {
    if (!statSync(path).isFile()) return false;
    if (platform !== 'win32') accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
};

const fileVerdict = ({ path, relative, script }, platform, home) => {
  if (relative) return { reason: 'relative_entry', realPath: null };
  if (script) return { reason: 'windows_script', realPath: null };
  if (!binaryNames(platform).includes(pathApi(platform).basename(path))) return { reason: 'wrong_name', realPath: null };
  const realPath = storedOrNull(path);
  if (!realPath) return { reason: 'broken_link', realPath: null };
  if (ideFolder(realPath, home, platform)) return { reason: 'ide_folder', realPath };
  return { reason: isProgram(realPath, platform) ? null : 'not_executable', realPath };
};

/**
 * Lists every place where agy could be and applies the skip rules, with a verdict for each.
 *
 * A path that the installation names is the only one that counts. Otherwise the order is the absolute
 * PATH entries, then the documented default folder. A relative or empty PATH entry, a wrong name, a
 * Windows script, a broken link, a file that is not executable and a real path inside an IDE folder
 * are skipped with their reason. The copy under `~/.gemini/bin` is ignored.
 *
 * @param {Record<string, string | undefined>} env - The environment to resolve from.
 * @param {{platform?: string, configured?: string | null}} [installation] - The operating system platform, the running one by default; and the path that the installation names, or null.
 * @returns {CandidateVerdict[]} The verdicts in resolution order.
 */
export const resolve = (env, { platform = process.platform, configured = null } = {}) => {
  const home = platform === 'win32' ? env.USERPROFILE : env.HOME;
  const places = configured === null ? listed(env, platform, home) : [{ path: configured, source: 'configured', relative: false, script: false }];
  return places.map((place) => ({ path: place.path, source: place.source, ...fileVerdict(place, platform, home) }));
};
