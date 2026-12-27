// SPDX-License-Identifier: Apache-2.0
/** @file Finds the installed agy, reads the file identity of its binary and asks it for its version. */

import { accessSync, constants, lstatSync, realpathSync, statSync } from 'node:fs';
import { posix, win32 } from 'node:path';
import process from 'node:process';
import { agyProbeEnv } from './agy-env.mjs';
import { signalGroup } from './process.mjs';

const OVERRIDE_VARIABLE = 'AGYCC_AGY_PATH';
const VERSION_LINE = /^\d+\.\d+\.\d+$/;
const VERSION_BYTES = 4096;
const PROBE_TIMEOUT_MS = 10_000;
const SCRIPT_EXTENSIONS = Object.freeze(['.cmd', '.bat', '.ps1']);

/**
 * One way to start agy.
 *
 * @typedef {object} AgyCandidate
 * @property {string} path - The path of the binary or the override script.
 * @property {string} command - The executable to spawn.
 * @property {string[]} prefix - The arguments that precede the agy arguments.
 * @property {string} source - override, path or default.
 */

/**
 * The file identity of a binary, which changes when an update replaces the file.
 *
 * @typedef {{size: number, mtimeMs: number, dev: number, ino: number}} BinaryIdentity
 */

/**
 * One candidate of the resolution with its verdict.
 *
 * @typedef {object} CandidateVerdict
 * @property {string} path - The candidate path as the source names it.
 * @property {string | null} realPath - The real path, or null for a broken link.
 * @property {'override' | 'path' | 'default'} source - Where the candidate came from.
 * @property {string | null} reason - The skip rule: relative_entry, wrong_name, windows_script, broken_link, not_executable or ide_folder; null for a passing candidate.
 * @property {AgyCandidate | null} candidate - The way to start the candidate, or null for one that fails a rule.
 */

/**
 * Reads the file identity of a binary.
 *
 * @param {string} path - The binary path.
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

const versionIn = ({ code, signal, stdout }) => {
  const lines = stdout.split(/\r?\n/).filter((line) => line.trim());
  if (code !== 0) return { ok: false, reason: `agy --version exited with ${code ?? signal}` };
  if (lines.length !== 1 || !VERSION_LINE.test(lines[0].trim())) return { ok: false, reason: 'agy --version printed no bare version' };
  return { ok: true, version: lines[0].trim() };
};

/**
 * Asks a program for its version, with the update hold and a time limit. It is a start of agy like any other.
 *
 * @param {Pick<AgyCandidate, 'command' | 'prefix'>} candidate - The program.
 * @param {object} port - How to start it.
 * @param {(command: string, args: string[], options: object) => import('node:child_process').ChildProcess} port.launch - Starts a program as the leader of its own process group.
 * @param {Record<string, string | undefined>} port.env - The environment from which the one of agy is built.
 * @param {string} port.cwd - The working folder.
 * @param {number} [port.timeoutMs] - The time limit.
 * @returns {Promise<{ok: true, version: string} | {ok: false, reason: string}>} The version, or why there is none. The process group has got a kill by then.
 */
export const probeVersion = ({ command, prefix }, { launch, env, cwd, timeoutMs = PROBE_TIMEOUT_MS }) => new Promise((done) => {
  const child = launch(command, [...prefix, '--version'], { cwd, env: agyProbeEnv(env), stdio: ['ignore', 'pipe', 'ignore'] });
  let stdout = '';
  const finish = (answer) => {
    clearTimeout(timer);
    // WHY: a program that the probe left behind would otherwise run on.
    if (child.pid) signalGroup(child.pid, 'SIGKILL');
    child.stdout?.destroy();
    done(answer);
  };
  const timer = setTimeout(() => finish({ ok: false, reason: 'agy --version took too long' }), timeoutMs);
  child.stdout?.on('data', (chunk) => {
    if (stdout.length < VERSION_BYTES) stdout += chunk;
  });
  child.once('error', (error) => finish({ ok: false, reason: `agy did not start: ${error.code ?? 'unknown'}` }));
  child.once('close', (code, signal) => finish(versionIn({ code, signal, stdout })));
});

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

const startOf = (path, source) =>
  // WHY: Node.js cannot start a script without a shell, so a `.mjs` stand-in runs under the current Node.js binary.
  source === 'override' && path.endsWith('.mjs') ? { path, command: process.execPath, prefix: [path], source } : { path, command: path, prefix: [], source };

const listed = (env, platform, home) => {
  const api = pathApi(platform);
  const names = binaryNames(platform);
  const override = env[OVERRIDE_VARIABLE];
  if (override) return [{ path: override, source: 'override', relative: !api.isAbsolute(override), script: false }];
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

const fileVerdict = (item, platform, home) => {
  const names = binaryNames(platform);
  const standIn = item.source === 'override' && item.path.endsWith('.mjs');
  if (item.relative) return { reason: 'relative_entry', realPath: null };
  if (item.script) return { reason: 'windows_script', realPath: null };
  if (!standIn && !names.includes(pathApi(platform).basename(item.path))) return { reason: 'wrong_name', realPath: null };
  const realPath = (() => {
    try {
      return realpathSync(item.path);
    } catch {
      return null;
    }
  })();
  if (!realPath) return { reason: 'broken_link', realPath: null };
  if (ideFolder(realPath, home, platform)) return { reason: 'ide_folder', realPath };
  const executable = (() => {
    try {
      if (!statSync(realPath).isFile()) return false;
      if (platform !== 'win32' && !standIn) accessSync(realPath, constants.X_OK);
      return true;
    } catch {
      return false;
    }
  })();
  return executable ? { reason: null, realPath } : { reason: 'not_executable', realPath };
};

/**
 * Builds the candidate list for a platform and applies the skip rules, with a verdict for every candidate. It starts nothing.
 *
 * The order is the override, then the absolute PATH entries, then the documented default folder.
 * A relative or empty PATH entry, a wrong name, a Windows script, a broken link, a file that is not
 * executable and a real path inside an IDE folder are skipped with their reason. The copy under
 * `~/.gemini/bin` is ignored.
 *
 * @param {Record<string, string | undefined>} env - The environment to resolve from.
 * @param {string} platform - The operating system platform, which names the binary and the default folder.
 * @returns {CandidateVerdict[]} The verdicts in resolution order.
 */
export const resolve = (env, platform) => {
  const home = platform === 'win32' ? env.USERPROFILE : env.HOME;
  return listed(env, platform, home).map((item) => {
    const { reason, realPath } = fileVerdict(item, platform, home);
    return { path: item.path, realPath, source: item.source, reason, candidate: reason === null ? startOf(item.path, item.source) : null };
  });
};

/**
 * Lists the ways to start agy in resolution order: the candidates of `resolve` that pass its rules.
 *
 * @param {Record<string, string | undefined>} env - The environment to resolve from.
 * @param {string} [platform] - The operating system platform; the running platform by default.
 * @returns {AgyCandidate[]} The candidates; empty when none passes.
 */
export const candidates = (env, platform = process.platform) =>
  resolve(env, platform)
    .filter((verdict) => verdict.candidate !== null)
    .map((verdict) => verdict.candidate);
