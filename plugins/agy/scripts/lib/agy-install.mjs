// SPDX-License-Identifier: Apache-2.0
/** @file Resolves the agy installation, probes its version and reads the file identity of its binary. */

import { createHash } from 'node:crypto';
import { accessSync, constants, lstatSync, mkdirSync, realpathSync, statSync } from 'node:fs';
import { join, posix, win32 } from 'node:path';
import process from 'node:process';
import { agyProbeEnv } from './agy-env.mjs';
import { proxyRefusal, startupFacts } from './agy-signatures.mjs';
import { window as versionWindow } from './agy-versions.mjs';
import { runCapture, signalGroup, spawnDetached } from './process.mjs';
import { SCHEMA_VERSION, readRecord, writeAtomic } from './state.mjs';

/** The variable that names an agy binary or a Node script that stands in for agy. */
export const OVERRIDE_VARIABLE = 'AGYCC_AGY_PATH';

const VERSION_LINE = /^\d+\.\d+\.\d+$/;
const PROBE_TIMEOUT_MS = 10_000;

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
 * @property {'selected' | 'passed' | 'skipped'} verdict - The first passing candidate is selected; later passing ones only add notices.
 * @property {string | null} reason - The skip rule: relative_entry, wrong_name, windows_script, broken_link, not_executable, ide_folder or version_form; null for a passing candidate.
 * @property {string | null} version - The bare version that the candidate printed, or null when no probe ran.
 * @property {AgyCandidate | null} candidate - The way to start the candidate, or null for a candidate that fails the name or file rules.
 */

/**
 * The cached probe result of one agy binary, `state/installations/<key>.json`.
 *
 * The key derives from the path and the binary identity, so a replaced binary misses the cache.
 * Only calls outside the sandbox write the file, and the last writer wins.
 *
 * @typedef {object} InstallationRecord
 * @property {number} schemaVersion - The record schema version.
 * @property {string} key - The cache key of the path and the binary identity.
 * @property {AgyCandidate} candidate - The selected candidate.
 * @property {string} realPath - The real path of the binary.
 * @property {BinaryIdentity} identity - The binary identity at the probe.
 * @property {string} version - The bare version that `agy --version` printed.
 * @property {'native' | 'homebrew' | 'override'} channel - The install channel, which names the update command.
 * @property {{inputFormat: boolean, outputFormat: boolean}} helpFlags - Whether `agy --help` lists the print-mode flags.
 * @property {number | null} acpProtocolVersion - The protocol version of ACP initialize, or null without an answer.
 * @property {import('./agy-versions.mjs').VersionWindow} window - The window state of the version.
 * @property {CandidateVerdict[]} candidates - Every candidate of the resolution with its verdict, in resolution order.
 * @property {string} probedAt - The probe time as an ISO 8601 string.
 */

/**
 * The sign-in state of the Google sign-in route, or the configured state of another route.
 *
 * @typedef {object} SignInState
 * @property {'configured' | 'signed_in' | 'signed_out' | 'unknown'} state - The state.
 * @property {'route' | 'probe' | 'last_job' | 'none'} source - Where the state came from.
 * @property {string | null} at - The time of the observation as an ISO 8601 string, or null without one.
 * @property {boolean} unverified - Whether the probe forms of this agy version lack a recording, so setup marks the result unverified.
 */

/**
 * The quota view of `agy usage --json`, which setup shows inside the delegate block without parsing a field.
 *
 * @typedef {object} UsageView
 * @property {string} text - The output text as the probe captured it; the setup handler masks it whole and then cuts it before it renders.
 * @property {number | null} exitCode - The exit code, or null when the startup bound stopped the probe.
 * @property {boolean} stopped - Whether the startup bound stopped the probe.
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

/**
 * Runs `agy --version` for a candidate with the update hold and a 10 s bound.
 *
 * @param {AgyCandidate} candidate - The candidate.
 * @param {Record<string, string | undefined>} env - The environment of the caller.
 * @returns {{ok: true, version: string} | {ok: false, reason: string}} The version, or why the candidate fails the version-form rule.
 */
export const probeVersion = (candidate, env) => {
  const run = runCapture(candidate.command, [...candidate.prefix, '--version'], {
    env: agyProbeEnv(env),
    timeoutMs: PROBE_TIMEOUT_MS,
  });
  const lines = run.stdout.split(/\r?\n/).filter((line) => line.trim());
  if (run.error) return { ok: false, reason: run.error };
  if (run.status !== 0) return { ok: false, reason: `agy --version exited with ${run.status ?? run.signal}` };
  if (lines.length !== 1 || !VERSION_LINE.test(lines[0].trim())) return { ok: false, reason: 'agy --version printed no bare version' };
  return { ok: true, version: lines[0].trim() };
};

const SCRIPT_EXTENSIONS = Object.freeze(['.cmd', '.bat', '.ps1']);
// WHY: only the agy 1.5.20 forms of `agy models` are recorded, so results of other versions stay unverified.
const MODELS_FORMS_RECORDED = Object.freeze(['1.5.20']);
const SIGNED_OUT_TEXT = /please sign in|authentication required|not signed in|not authenticated/i;
const CAPTURE_BYTES = 64 * 1024;

/** The bounds of the setup probes: the network startup bound and the graces of the startup stop. */
export const PROBE_BOUNDS = Object.freeze({ startupMs: 35_000, helperGraceMs: 5_000, startupGraceMs: 5_000, drainMs: 2_000, localMs: PROBE_TIMEOUT_MS });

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
 * Builds the candidate list for a platform and applies the skip rules, with a verdict for every candidate.
 *
 * The order is the override, then the absolute PATH entries, then the documented default folder.
 * A relative or empty PATH entry, a wrong name, a Windows script, a broken link, a file that is not
 * executable and a real path inside an IDE folder are skipped with their reason. With the version
 * option every remaining candidate runs `agy --version`, and one that prints no bare version is
 * skipped too. The first passing candidate is selected; the copy under `~/.gemini/bin` is ignored.
 *
 * @param {Record<string, string | undefined>} env - The environment to resolve from.
 * @param {string} platform - The operating system platform, which names the binary and the default folder.
 * @param {{versions?: boolean}} [options] - Whether each candidate that passes the file rules runs the version probe.
 * @returns {CandidateVerdict[]} The verdicts in resolution order.
 */
export const resolve = (env, platform, options = {}) => {
  const home = platform === 'win32' ? env.USERPROFILE : env.HOME;
  const judged = listed(env, platform, home).map((item) => {
    const { reason, realPath } = fileVerdict(item, platform, home);
    const candidate = reason === null ? startOf(item.path, item.source) : null;
    const probed = candidate && options.versions ? probeVersion(candidate, env) : null;
    const versionReason = probed && !probed.ok ? 'version_form' : null;
    return {
      path: item.path,
      realPath,
      source: item.source,
      verdict: reason || versionReason ? 'skipped' : 'passed',
      reason: reason ?? versionReason,
      version: probed?.ok ? probed.version : null,
      candidate,
    };
  });
  const first = judged.findIndex((verdict) => verdict.verdict === 'passed');
  return judged.map((verdict, index) => (index === first ? { ...verdict, verdict: 'selected' } : verdict));
};

/**
 * Lists the ways to start agy in resolution order: the candidates of `resolve` that pass its name and file rules.
 *
 * The worker and the conversation cleanup start agy from this list, so they follow the rules that
 * setup and the launch gate apply: the copy under `~/.gemini/bin` is ignored, and an override
 * that fails the name or file rules is skipped. No version probe runs.
 *
 * @param {Record<string, string | undefined>} env - The environment to resolve from.
 * @param {string} [platform] - The operating system platform; the running platform by default.
 * @returns {AgyCandidate[]} The candidates; empty when none passes.
 */
export const candidates = (env, platform = process.platform) =>
  resolve(env, platform)
    .filter((verdict) => verdict.verdict !== 'skipped')
    .map((verdict) => verdict.candidate);

const cacheKey = (realPath, identity) =>
  createHash('sha256').update(`${realPath}\0${identity.size}\0${identity.mtimeMs}\0${identity.dev}\0${identity.ino}`).digest('hex').slice(0, 16);

const channelOf = (candidate, realPath) => {
  if (candidate.source === 'override') return 'override';
  return /[\\/]Caskroom[\\/]antigravity-cli[\\/]/.test(realPath) ? 'homebrew' : 'native';
};

const helpFlagsOf = (candidate, env) => {
  const run = runCapture(candidate.command, [...candidate.prefix, '--help'], { env: agyProbeEnv(env), timeoutMs: PROBE_TIMEOUT_MS });
  const text = `${run.stdout}\n${run.stderr}`;
  return { inputFormat: text.includes('--input-format'), outputFormat: text.includes('--output-format') };
};

const INITIALIZE = { jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false } } };

/**
 * Sends ACP initialize without a session and reads the protocol version of the reply.
 *
 * @param {AgyCandidate} candidate - The candidate.
 * @param {Record<string, string | undefined>} env - The environment of the caller.
 * @param {string} cwd - The working folder of the probe.
 * @param {number} boundMs - The local probe bound.
 * @returns {Promise<number | null>} The protocol version, or null without an answer within the bound.
 */
const acpInitialize = (candidate, env, cwd, boundMs) =>
  new Promise((done) => {
    const child = spawnDetached(candidate.command, [...candidate.prefix, 'acp'], { cwd, env: agyProbeEnv(env), stdio: ['pipe', 'pipe', 'ignore'] });
    let buffer = '';
    let settled = false;
    const finish = (version) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.stdin?.destroy();
      if (child.exitCode === null && child.signalCode === null) signalGroup(child.pid, 'SIGTERM');
      done(version);
    };
    const timer = setTimeout(() => finish(null), boundMs);
    child.once('error', () => finish(null));
    child.once('exit', () => finish(null));
    child.stdin.on('error', () => finish(null));
    child.stdout.on('data', (chunk) => {
      buffer += chunk;
      const reply = buffer.split('\n').map((line) => {
        try {
          return JSON.parse(line);
        } catch {
          return null;
        }
      }).find((message) => message?.id === 0);
      if (reply) finish(Number.isInteger(reply.result?.protocolVersion) ? reply.result.protocolVersion : null);
    });
    child.stdin.write(`${JSON.stringify(INITIALIZE)}\n`);
  });

const asCandidate = (target) => (typeof target === 'string' ? startOf(target, target.endsWith('.mjs') ? 'override' : 'path') : target);

/**
 * Probes one binary: the version form, the help flags, ACP initialize and the install channel.
 *
 * Every probe process runs with the update hold under the local probe bound of 10 s. With a state
 * root the record goes into the installation cache, keyed by the real path and the binary identity.
 *
 * @param {string | AgyCandidate} target - The path of the binary or of the override script, or the candidate.
 * @param {{env?: Record<string, string | undefined>, cwd?: string, stateRoot?: string | null, candidates?: CandidateVerdict[], now?: string, localMs?: number}} [options] - The environment, the probe folder, the cache root, the verdicts of the resolution, the probe time and the local bound.
 * @returns {Promise<{ok: true, record: InstallationRecord} | {ok: false, reason: string}>} The record, or the rule that the binary fails.
 */
export const probe = async (target, options = {}) => {
  const env = options.env ?? process.env;
  const candidate = asCandidate(target);
  const probed = probeVersion(candidate, env);
  if (!probed.ok) return { ok: false, reason: probed.reason };
  const realPath = realpathSync(candidate.path);
  const identity = binaryIdentity(realPath);
  const record = {
    schemaVersion: SCHEMA_VERSION,
    key: cacheKey(realPath, identity),
    candidate,
    realPath,
    identity,
    version: probed.version,
    channel: channelOf(candidate, realPath),
    helpFlags: helpFlagsOf(candidate, env),
    acpProtocolVersion: await acpInitialize(candidate, env, options.cwd ?? process.cwd(), options.localMs ?? PROBE_TIMEOUT_MS),
    window: versionWindow(probed.version),
    candidates: options.candidates ?? [],
    probedAt: options.now ?? new Date().toISOString(),
  };
  if (options.stateRoot) {
    mkdirSync(join(options.stateRoot, 'installations'), { recursive: true, mode: 0o700 });
    writeAtomic(join(options.stateRoot, 'installations', `${record.key}.json`), record);
  }
  return { ok: true, record };
};

/**
 * Reads the cached installation record of a candidate, which the launch gate uses without starting agy.
 *
 * @param {string} stateRoot - The opened state root.
 * @param {AgyCandidate} candidate - The candidate that the resolution selected.
 * @returns {InstallationRecord | null} The record when its real path and binary identity still match, else null.
 */
export const cachedInstallation = (stateRoot, candidate) => {
  try {
    const realPath = realpathSync(candidate.path);
    const identity = binaryIdentity(realPath);
    const record = readRecord(join(stateRoot, 'installations', `${cacheKey(realPath, identity)}.json`));
    return record && record.realPath === realPath && sameIdentity(record.identity, identity) ? record : null;
  } catch {
    return null;
  }
};

const capped = (text) => (text.length > CAPTURE_BYTES ? text.slice(-CAPTURE_BYTES) : text);

/**
 * Runs one network probe detached under the startup bound and stops it with the startup stop.
 *
 * At the bound the stop sends SIGINT to agy, after the helper grace SIGINT to its group, and after
 * the startup grace SIGKILL to the group; a sign-in prompt on stderr starts the stop at once.
 *
 * @param {InstallationRecord} installation - The selected installation.
 * @param {string[]} args - The agy arguments.
 * @param {{env: Record<string, string | undefined>, cwd: string, bounds?: Partial<typeof PROBE_BOUNDS>}} options - The environment, the probe folder and the bounds.
 * @returns {Promise<{code: number | null, signal: string | null, stdout: string, stderr: string, stopped: boolean, stopReason: string | null}>} The run result.
 */
export const runNetworkProbe = (installation, args, { env, cwd, bounds = {} }) =>
  new Promise((done) => {
    const limits = { ...PROBE_BOUNDS, ...bounds };
    const { candidate } = installation;
    const child = spawnDetached(candidate.command, [...candidate.prefix, ...args], { cwd, env: agyProbeEnv(env), stdio: ['ignore', 'pipe', 'pipe'] });
    const state = { stdout: '', stderr: '', stopped: false, stopReason: null, timers: [] };
    const stop = (reason) => {
      if (state.stopped) return;
      state.stopped = true;
      state.stopReason = reason;
      if (process.platform === 'win32') {
        child.kill('SIGKILL');
        return;
      }
      child.kill('SIGINT');
      state.timers.push(setTimeout(() => signalGroup(child.pid, 'SIGINT'), limits.helperGraceMs));
      state.timers.push(setTimeout(() => signalGroup(child.pid, 'SIGKILL'), limits.helperGraceMs + limits.startupGraceMs));
    };
    state.timers.push(setTimeout(() => stop('startup_bound'), limits.startupMs));
    child.stdout.on('data', (chunk) => {
      state.stdout = capped(state.stdout + chunk);
    });
    child.stderr.on('data', (chunk) => {
      state.stderr = capped(state.stderr + chunk);
      const lines = state.stderr.split('\n').map((text) => ({ source: 'stderr', text }));
      if (startupFacts(installation.version, lines).stopNow) stop('sign_in_prompt');
    });
    const finish = (code, signal) => {
      state.timers.forEach(clearTimeout);
      done({ code, signal, stdout: state.stdout, stderr: state.stderr, stopped: state.stopped, stopReason: state.stopReason });
    };
    child.once('error', (error) => finish(null, error.code ?? 'spawn_error'));
    child.once('close', finish);
  });

/**
 * Runs the sign-in probe `agy models` for the Google sign-in route and reads only its exit code, its signed-out text and its line count.
 *
 * The probe runs detached in its own session with the update hold, under the startup bound of a
 * network probe, in the empty setup probe folder. It reads no model name. A proxy refusal or a
 * captive-portal answer in the output is no sign-in evidence, so such an output never reads as
 * signed out.
 *
 * @param {InstallationRecord} installation - The selected installation.
 * @param {{env: Record<string, string | undefined>, cwd: string, now?: string, bounds?: Partial<typeof PROBE_BOUNDS>}} options - The environment, the probe folder, the observation time and the bounds.
 * @returns {Promise<SignInState>} The probed state; an output that matches no recorded form leaves it unknown.
 */
export const signIn = async (installation, options) => {
  const run = await runNetworkProbe(installation, ['models'], options);
  const lines = run.stdout.split(/\r?\n/).filter((line) => line.trim());
  const output = `${run.stdout}\n${run.stderr}`;
  const signedOut = run.stopReason === 'sign_in_prompt' || (!proxyRefusal(installation.version, output) && SIGNED_OUT_TEXT.test(output));
  const state = (() => {
    if (signedOut) return 'signed_out';
    if (!run.stopped && run.code === 0 && lines.length > 0) return 'signed_in';
    return 'unknown';
  })();
  return { state, source: 'probe', at: options.now ?? new Date().toISOString(), unverified: !MODELS_FORMS_RECORDED.includes(installation.version) };
};

/**
 * Runs the quota view `agy usage --json` for the Google sign-in route.
 *
 * The probe runs detached in its own session with the update hold, under the startup bound of a
 * network probe, in the empty setup probe folder. The view keeps the output text only, uncut,
 * because the setup handler masks the whole text before it cuts the view.
 *
 * @param {InstallationRecord} installation - The selected installation.
 * @param {{env: Record<string, string | undefined>, cwd: string, bounds?: Partial<typeof PROBE_BOUNDS>}} options - The environment, the probe folder and the bounds.
 * @returns {Promise<UsageView>} The quota view.
 */
export const usage = async (installation, options) => {
  const run = await runNetworkProbe(installation, ['usage', '--json'], options);
  const text = run.stdout.trim() ? run.stdout : run.stderr;
  return { text, exitCode: run.stopped ? null : run.code, stopped: run.stopped };
};

