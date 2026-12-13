// SPDX-License-Identifier: Apache-2.0
/** @file Detects the execution context of a companion call, its sandbox signals and confinement probes included. */

import { randomBytes } from 'node:crypto';
import { closeSync, openSync, readSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import process from 'node:process';
import { DELEGATION_MARKER } from './agy-env.mjs';
import { readStartRecords } from './state-sessions.mjs';

/**
 * The sandbox name signals of one call. The detector reads only the host and the username of a proxy URL and never records a password.
 *
 * @typedef {object} SandboxSignals
 * @property {boolean} sandboxRuntime - Whether SANDBOX_RUNTIME is 1.
 * @property {boolean} srtSshProxyCommand - Whether SRT_SSH_PROXY_COMMAND is set.
 * @property {boolean} sandboxProxyLogin - Whether HTTP_PROXY, HTTPS_PROXY or ALL_PROXY, in either case, names 127.0.0.1 or localhost with the username `srt` or `srt.*`.
 */

/**
 * The result of one confinement probe.
 *
 * @typedef {object} ProbeResult
 * @property {boolean} ok - Whether the operation succeeded.
 * @property {string | null} code - The error code of a denial, such as EPERM, EACCES or EROFS, or null on success.
 */

/**
 * The advisory host version from the newest record of the session's transcript. It never gates anything.
 *
 * @typedef {object} HostVersion
 * @property {string | null} version - The version field of the newest transcript record, or null when absent.
 * @property {string | null} reason - Why the version is absent, such as no start record of the session; null when present.
 */

/**
 * The execution context of one call.
 *
 * The optional fields belong to calls that would start an agy process or write the state root.
 * Readers carry only the four base fields.
 *
 * @typedef {object} ExecutionContext
 * @property {string} platform - The operating system platform.
 * @property {string | null} shell - The shell that started the call, when the environment names one.
 * @property {string} nodeVersion - The Node.js version.
 * @property {'delegated' | 'claude-code' | 'unknown'} hostKind - Who started the call.
 * @property {SandboxSignals} [signals] - The sandbox name signals.
 * @property {ProbeResult | null} [rootProbe] - The root-write probe of the state root, or null when the call writes no state.
 * @property {ProbeResult | null} [bindProbe] - The loopback bind probe, or null when the call starts no agy process.
 * @property {boolean} [hookLaunch] - Whether a hook entry module started the call in process.
 * @property {{subprocessEnvScrub: boolean, disableBackgroundTasks: boolean}} [envPolicies] - The host policies that the environment shows.
 * @property {HostVersion} [hostVersion] - The advisory host version.
 */

const PROXY_VARIABLES = Object.freeze(['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy']);
const LOOPBACK_HOSTS = Object.freeze(['127.0.0.1', 'localhost']);
// WHY: the transcript tail holds the newest records, and a whole transcript can be large.
const TRANSCRIPT_TAIL_BYTES = 256 * 1024;

const hostKindOf = (env) => {
  if (env[DELEGATION_MARKER]) return 'delegated';
  if (env.CLAUDECODE || env.CLAUDE_CODE_SESSION_ID) return 'claude-code';
  return 'unknown';
};

// INVARIANT: only the host and the username of the URL are read, so a password never leaves this function.
const sandboxLogin = (value) => {
  try {
    const url = new URL(value);
    const user = decodeURIComponent(url.username);
    return LOOPBACK_HOSTS.includes(url.hostname) && (user === 'srt' || user.startsWith('srt.'));
  } catch {
    return false;
  }
};

/**
 * Reads the sandbox name signals from an environment.
 *
 * A loopback proxy without the sandbox login is no signal, because the user's own proxy can be loopback.
 *
 * @param {Record<string, string | undefined>} env - The environment of the call.
 * @returns {SandboxSignals} The signals.
 */
export const sandboxSignals = (env) => ({
  sandboxRuntime: env.SANDBOX_RUNTIME === '1',
  srtSshProxyCommand: Boolean(env.SRT_SSH_PROXY_COMMAND),
  sandboxProxyLogin: PROXY_VARIABLES.some((name) => Boolean(env[name]) && sandboxLogin(env[name])),
});

/**
 * Reads the host policies that the companion environment shows.
 *
 * @param {Record<string, string | undefined>} env - The environment of the call.
 * @returns {{subprocessEnvScrub: boolean, disableBackgroundTasks: boolean}} The policies.
 */
export const envPolicies = (env) => ({
  subprocessEnvScrub: env.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB === '1',
  disableBackgroundTasks: env.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS === '1',
});

/**
 * Probes the state root with a create, a rename and a delete.
 *
 * @param {string} root - The opened state root.
 * @returns {ProbeResult} The probe result; a denial carries EPERM, EACCES or EROFS.
 */
export const probeRoot = (root) => {
  const first = join(root, `.probe-${process.pid}-${randomBytes(4).toString('hex')}`);
  const second = `${first}-renamed`;
  try {
    writeFileSync(first, '', { flag: 'wx', mode: 0o600 });
    renameSync(first, second);
    unlinkSync(second);
    return { ok: true, code: null };
  } catch (error) {
    rmSync(first, { force: true });
    return { ok: false, code: error.code ?? 'UNKNOWN' };
  }
};

/**
 * Probes a loopback listen on 127.0.0.1 with port 0 and closes the listener.
 *
 * Only calls that would start an agy process run it, because agy needs that listen at startup.
 *
 * @returns {Promise<ProbeResult>} The probe result; a denial carries EPERM or EACCES.
 */
export const probeBind = () =>
  new Promise((resolve) => {
    const server = createServer();
    server.once('error', (error) => resolve({ ok: false, code: error.code ?? 'UNKNOWN' }));
    server.listen(0, '127.0.0.1', () => server.close(() => resolve({ ok: true, code: null })));
  });

const versionOfLine = (line) => {
  try {
    const record = JSON.parse(line);
    return typeof record?.version === 'string' && record.version ? record.version : null;
  } catch {
    return null;
  }
};

const transcriptTail = (path) => {
  const size = statSync(path).size;
  const start = Math.max(0, size - TRANSCRIPT_TAIL_BYTES);
  const fd = openSync(path, 'r');
  try {
    const buffer = Buffer.alloc(size - start);
    readSync(fd, buffer, 0, buffer.length, start);
    return buffer.toString('utf8');
  } finally {
    closeSync(fd);
  }
};

/**
 * Reads the advisory host version through transcript_path of the newest start record of the session that holds one.
 *
 * The version field of the newest transcript record that carries one is the host version. The
 * format is undocumented, so the value never gates anything.
 *
 * @param {string} stateRoot - The opened state root.
 * @param {string | null} sessionId - The owning session id, or null when unknown.
 * @param {{readStarts?: (stateRoot: string, sessionId: string) => import('./state-sessions.mjs').StartRecord[]}} [options] - The start-record reader, replaceable in tests.
 * @returns {HostVersion} The version, or its absence with the reason.
 */
export const hostVersion = (stateRoot, sessionId, { readStarts = readStartRecords } = {}) => {
  if (!sessionId) return { version: null, reason: 'no session id' };
  const start = readStarts(stateRoot, sessionId).find((record) => typeof record.transcriptPath === 'string' && record.transcriptPath);
  if (!start) return { version: null, reason: 'no start record of this session holds a transcript path, so the hooks did not run' };
  try {
    const version = transcriptTail(start.transcriptPath).split('\n').reverse().map(versionOfLine).find(Boolean);
    return version ? { version, reason: null } : { version: null, reason: 'the transcript holds no version field' };
  } catch (error) {
    return { version: null, reason: `the transcript cannot be read (${error.code ?? 'error'})` };
  }
};

/**
 * Detects the execution context from an environment.
 *
 * A call inside a delegated agy run has the host kind delegated, so the companion refuses to
 * launch from it and no delegation starts a chain. With a state root, the context adds the sandbox
 * signals, the root probe, the policies of the environment, the hook fact and the probes and host
 * version that the caller awaited; readers pass no root and get the four base fields.
 *
 * @param {Record<string, string | undefined>} env - The environment of the call.
 * @param {string} [root] - The opened state root of a call that writes it.
 * @param {{bindProbe?: ProbeResult | null, hookLaunch?: boolean, hostVersion?: HostVersion}} [options] - The awaited bind probe, the in-process hook fact and the host version.
 * @returns {ExecutionContext} The context.
 */
export const detect = (env, root, options = {}) => {
  const base = { platform: process.platform, shell: env.SHELL ?? env.ComSpec ?? null, nodeVersion: process.versions.node, hostKind: hostKindOf(env) };
  if (root === undefined) return base;
  return {
    ...base,
    signals: sandboxSignals(env),
    rootProbe: root === null ? null : probeRoot(root),
    bindProbe: options.bindProbe ?? null,
    hookLaunch: options.hookLaunch === true,
    envPolicies: envPolicies(env),
    ...(options.hostVersion ? { hostVersion: options.hostVersion } : {}),
  };
};

