// SPDX-License-Identifier: Apache-2.0
// Adapted from a reference plugin under the Apache License 2.0; see NOTICE. Changed for the agy plugin.
/** @file Provides the process mechanism under the portability rules, with no knowledge of agy. */

import { execFile, spawn, spawnSync } from 'node:child_process';
import { readFileSync, readlinkSync } from 'node:fs';
import { readFile, readdir, readlink, stat } from 'node:fs/promises';
import { basename } from 'node:path';
import process from 'node:process';
import { promisify } from 'node:util';
import { sameIdentity } from './supervision.mjs';

const POSIX = process.platform !== 'win32';

/**
 * Starts a detached process without a shell.
 *
 * On POSIX the child leads its own session and process group, so its group id equals its pid.
 *
 * @param {string} command - The absolute path of the executable.
 * @param {string[]} args - The arguments; they never pass through a shell.
 * @param {object} options - The spawn options.
 * @param {string} options.cwd - The working folder.
 * @param {Record<string, string | undefined>} options.env - The environment.
 * @param {Array<'pipe' | 'ignore' | number>} options.stdio - The three stdio entries.
 * @returns {import('node:child_process').ChildProcess} The child process.
 */
export const spawnDetached = (command, args, { cwd, env, stdio }) =>
  spawn(command, args, { cwd, env, stdio, detached: true, shell: false, windowsHide: true });

/**
 * Runs a short command to completion without a shell and captures its output.
 *
 * @param {string} command - The absolute path of the executable.
 * @param {string[]} args - The arguments.
 * @param {object} options - The run options.
 * @param {Record<string, string | undefined>} options.env - The environment.
 * @param {number} options.timeoutMs - The bound after which the command is killed.
 * @param {string} [options.cwd] - The working folder.
 * @returns {{status: number | null, signal: string | null, stdout: string, stderr: string, error: string | null}} The run result.
 */
export const runCapture = (command, args, { env, timeoutMs, cwd }) => {
  const result = spawnSync(command, args, {
    cwd,
    env,
    encoding: 'utf8',
    timeout: timeoutMs,
    shell: false,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return {
    status: result.status,
    signal: result.signal,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
    error: result.error ? result.error.message : null,
  };
};

const probe = (target) => {
  try {
    process.kill(target, 0);
    return 'permitted';
  } catch (error) {
    // WHY: kill(2) reports EPERM for a live process of another user, so only ESRCH proves it gone.
    return error?.code === 'ESRCH' ? null : 'unknown';
  }
};

/**
 * Tells whether a process is alive.
 *
 * On Linux, an exit state counts only with at most one thread and when /proc/self names this process.
 *
 * @param {number} pid - The process id.
 * @returns {boolean} False for an invalid pid, ESRCH from signal 0, or a confirmed Linux exit.
 */
export const pidAlive = (pid) => {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  const result = probe(pid);
  if (result !== 'permitted' || process.platform !== 'linux') return Boolean(result);
  const status = linuxExitStatus(pid);
  if (status !== 'missing') return status !== 'exited';
  // WHY: /proc can be missing even when the process is still alive.
  return Boolean(probe(pid));
};

/**
 * Tells whether any process of a process group is alive.
 *
 * On Windows, where no process groups exist, the function probes the leader pid.
 *
 * @param {number} pgid - The process group id.
 * @returns {boolean} True when a member of the group exists.
 */
export const groupAlive = (pgid) => Number.isInteger(pgid) && pgid > 0 && Boolean(probe(POSIX ? -pgid : pgid));

/**
 * Sends a signal to every process of a process group.
 *
 * On Windows the signal reaches only the leader pid.
 *
 * @param {number} pgid - The process group id.
 * @param {NodeJS.Signals} signal - The signal name.
 * @returns {boolean} True when the signal reached at least one process.
 */
export const signalGroup = (pgid, signal) => {
  if (!Number.isInteger(pgid) || pgid <= 0) return false;
  try {
    process.kill(POSIX ? -pgid : pgid, signal);
    return true;
  } catch {
    return false;
  }
};

/**
 * The identity of a process: its pid, its start time and its command name.
 *
 * Two reads name the same process only when all three fields are equal. A pid whose start time or
 * command name differs counts as gone.
 *
 * @typedef {object} ProcessIdentity
 * @property {number} pid - The process id.
 * @property {string} startedAt - The start time as the platform source states it: `/proc` start ticks with the boot id on Linux, the `ps` lstart text in the C locale on macOS, the CIM creation date on Windows.
 * @property {string} command - The command name.
 */

/**
 * One process of a census.
 *
 * @typedef {object} CensusEntry
 * @property {ProcessIdentity} identity - The identity of the process.
 * @property {number} parentPid - The parent pid.
 * @property {number | null} pgid - The process group on POSIX; null on Windows, where the source has none.
 * @property {number} startedAtMs - The start time in milliseconds since the epoch, for comparisons with step times.
 * @property {number} startPrecisionMs - The precision of the start time: 1000 on macOS, where `ps` reports whole seconds.
 */

/**
 * A list of the processes of the user, taken at one moment.
 *
 * @typedef {object} Census
 * @property {'linux' | 'darwin' | 'win32'} platform - The platform of the census.
 * @property {'proc' | 'ps' | 'cim'} source - The source: `/proc`, `ps` or a CIM query of `Win32_Process`.
 * @property {number} takenAtMs - When the census was taken, in milliseconds since the epoch.
 * @property {CensusEntry[]} entries - The processes.
 * @property {string | null} error - Why the census failed, or null.
 */


const execFileAsync = promisify(execFile);
const CAPTURE_LIMIT_BYTES = 32 * 1024 * 1024;
const TOOL_TIMEOUT_MS = 15_000;
const PS = '/bin/ps';
// WHY: the kernel reports /proc start times in clock ticks of USER_HZ, which is 100 on every mainstream Linux architecture.
const LINUX_TICKS_PER_SECOND = 100;
const MAC_START_PRECISION_MS = 1000;
// WHY: a start time carries the 10 ms tick of the start ticks plus the 10 ms resolution of /proc/uptime in the boot epoch.
const LINUX_START_PRECISION_MS = 20;
// These states can describe an exited main thread while other threads still run.
const LINUX_EXITED_STATES = Object.freeze(new Set(['Z', 'X']));
const LSTART = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+([A-Z][a-z]{2}\s+[A-Z][a-z]{2}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s+(.*?)\s*$/;
// WHY: the C locale pins the English month and weekday names of lstart, which the identity text and the date parse rely on.
const C_LOCALE = Object.freeze({ LC_ALL: 'C', LANG: 'C', PATH: '/usr/bin:/bin' });

const windowsTool = (relative) => `${process.env.SystemRoot ?? 'C:\\Windows'}\\System32\\${relative}`;

const run = async (command, args, env) => {
  try {
    const { stdout } = await execFileAsync(command, args, { env, encoding: 'utf8', maxBuffer: CAPTURE_LIMIT_BYTES, timeout: TOOL_TIMEOUT_MS, windowsHide: true, shell: false });
    return { ok: true, stdout };
  } catch (error) {
    return { ok: false, stdout: typeof error.stdout === 'string' ? error.stdout : '', error: error.code ?? error.message };
  }
};

const singleSpaced = (text) => text.trim().split(/\s+/).join(' ');

const macEntry = (line) => {
  const match = line.match(LSTART);
  if (!match) return null;
  const startedAt = singleSpaced(match[4]);
  return {
    identity: { pid: Number(match[1]), startedAt, command: match[5] },
    parentPid: Number(match[2]),
    pgid: Number(match[3]),
    startedAtMs: Date.parse(startedAt),
    startPrecisionMs: MAC_START_PRECISION_MS,
  };
};

const MAC_COLUMNS = 'pid=,ppid=,pgid=,lstart=,ucomm=';

const macCensus = async () => {
  const uid = String(process.getuid());
  const listed = await run(PS, ['-x', '-U', uid, '-o', MAC_COLUMNS], C_LOCALE);
  const entries = listed.stdout.split('\n').map(macEntry).filter(Boolean);
  return { source: 'ps', entries, error: listed.ok ? null : `ps failed: ${listed.error}` };
};

const readText = async (path) => {
  try {
    return await readFile(path, 'utf8');
  } catch {
    return null;
  }
};

// WHY: the btime of /proc/stat holds whole seconds, so a boot epoch from it puts every start time up to 1 s early; /proc/uptime has 10 ms resolution and, like the start ticks, counts time spent in suspend.
const bootEpochMs = () => {
  try {
    const uptime = Number(readFileSync('/proc/uptime', 'utf8').split(' ')[0]);
    return Number.isFinite(uptime) ? Date.now() - uptime * 1000 : 0;
  } catch {
    return 0;
  }
};

const linuxBoot = async () => {
  const bootId = await readText('/proc/sys/kernel/random/boot_id');
  return { bootId: bootId?.trim() ?? 'unknown', btimeMs: bootEpochMs() };
};

const linuxEntry = (pid, text, boot, exe = null) => {
  if (!text) return null;
  const open = text.indexOf('(');
  const close = text.lastIndexOf(')');
  if (open === -1 || close < open) return null;
  // WHY: the command name sits in parentheses and may hold spaces or parentheses itself, so the fields count from the last one.
  const fields = text.slice(close + 2).trim().split(' ');
  const ticks = fields[19];
  if (ticks === undefined || LINUX_EXITED_STATES.has(fields[0])) return null;
  return {
    // WHY: the comm in parentheses is the main thread's name, which a process can rename at any time (Node 24 renames it to MainThread); the exe link names the executable for the life of the process.
    identity: { pid, startedAt: `${ticks}@${boot.bootId}`, command: exe ?? text.slice(open + 1, close) },
    parentPid: Number(fields[1]),
    pgid: Number(fields[2]),
    startedAtMs: boot.btimeMs + (Number(ticks) * 1000) / LINUX_TICKS_PER_SECOND,
    startPrecisionMs: LINUX_START_PRECISION_MS,
  };
};

const ownedByUser = async (pid) => {
  try {
    return (await stat(`/proc/${pid}`)).uid === process.getuid();
  } catch {
    return false;
  }
};

const exeName = async (pid) => {
  try {
    return basename((await readlink(`/proc/${pid}/exe`)).replace(/ \(deleted\)$/, ''));
  } catch {
    return null;
  }
};

const linuxExitStatus = (pid) => {
  let text;
  try {
    text = readFileSync(`/proc/${pid}/stat`, 'utf8');
  } catch (error) {
    return error.code === 'ENOENT' || error.code === 'ESRCH' ? 'missing' : null;
  }

  const open = text.indexOf('(');
  const close = text.lastIndexOf(')');
  if (open === -1 || close <= open || text.charAt(close + 1) !== ' ') return null;
  const fields = text.slice(close + 2);
  const state = fields.match(/^[A-Za-z](?=\s)/)?.[0];
  if (!LINUX_EXITED_STATES.has(state)) return null;
  const threads = fields.split(/\s+/, 18)[17]; // Field 20, counting from state at field 3.
  if (threads !== '0' && threads !== '1') return null;

  try {
    // WHY: /proc can belong to another PID namespace.
    return readlinkSync('/proc/self') === String(process.pid) ? 'exited' : null;
  } catch {
    return null;
  }
};

const linuxRead = async (pid, boot) => {
  if (!(await ownedByUser(pid))) return null;
  const [text, exe] = await Promise.all([readText(`/proc/${pid}/stat`), exeName(pid)]);
  return linuxEntry(pid, text, boot, exe);
};

const linuxCensus = async () => {
  const boot = await linuxBoot();
  const pids = (await readdir('/proc').catch(() => [])).filter((name) => /^\d+$/.test(name)).map(Number);
  const entries = (await Promise.all(pids.map((pid) => linuxRead(pid, boot)))).filter(Boolean);
  return { source: 'proc', entries, error: entries.length === 0 ? 'no /proc entries' : null };
};

const CIM_FIELDS = "'{0}|{1}|{2}|{3}' -f $_.ProcessId, $_.ParentProcessId, $_.CreationDate.ToUniversalTime().ToString('o'), $_.Name";

const cimScript = (filter) =>
  `Get-CimInstance -ClassName Win32_Process${filter ? ` -Filter "${filter}"` : ''} | ForEach-Object { ${CIM_FIELDS} }`;

const powershell = (script) => run(windowsTool('WindowsPowerShell\\v1.0\\powershell.exe'), ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script], process.env);

const windowsEntry = (line) => {
  const [pid, parentPid, startedAt, ...name] = line.trim().split('|');
  if (!/^\d+$/.test(pid ?? '') || !startedAt) return null;
  return {
    identity: { pid: Number(pid), startedAt, command: name.join('|') },
    parentPid: Number(parentPid),
    pgid: null,
    startedAtMs: Date.parse(startedAt),
    startPrecisionMs: 1,
  };
};

const windowsCensus = async (filter) => {
  const listed = await powershell(cimScript(filter));
  return { source: 'cim', entries: listed.stdout.split('\n').map(windowsEntry).filter(Boolean), error: listed.ok ? null : `CIM query failed: ${listed.error}` };
};

const CENSUS_SOURCES = Object.freeze({ linux: linuxCensus, darwin: macCensus, win32: () => windowsCensus(null) });

/**
 * Takes a census of the processes of the user without a shell.
 *
 * Linux reads `/proc`. macOS runs `ps` with the `lstart` keyword in the C locale. Windows runs a CIM
 * query through `powershell.exe` from its absolute path. A failed source yields an empty census
 * with the reason, never a partial guess.
 *
 * @param {'linux' | 'darwin' | 'win32'} platform - The platform to read.
 * @returns {Promise<Census>} The census.
 */
export const census = async (platform) => {
  const takenAtMs = Date.now();
  const read = CENSUS_SOURCES[platform];
  if (!read) return { platform, source: 'ps', takenAtMs, entries: [], error: `unsupported platform ${platform}` };
  const { source, entries, error } = await read();
  return { platform, source, takenAtMs, entries, error };
};

const ONE_PROCESS = Object.freeze({
  linux: async (pid) => linuxRead(pid, await linuxBoot()),
  darwin: async (pid) => macEntry((await run(PS, ['-o', MAC_COLUMNS, '-p', String(pid)], C_LOCALE)).stdout.split('\n')[0] ?? ''),
  win32: async (pid) => (await windowsCensus(`ProcessId=${pid}`)).entries[0] ?? null,
});

/**
 * Reads the census entry of one pid.
 *
 * @param {number} pid - The process id.
 * @returns {Promise<CensusEntry | null>} The entry, or null when no such process of the user exists.
 */
export const censusEntry = async (pid) => {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  const read = ONE_PROCESS[process.platform];
  return read ? read(pid) : null;
};

/**
 * Reads the current identity of a pid.
 *
 * @param {number} pid - The process id.
 * @returns {Promise<(ProcessIdentity & {pgid: number | null}) | null>} The identity with the current group, or null when no such process exists.
 */
export const identity = async (pid) => {
  const entry = await censusEntry(pid);
  return entry ? { ...entry.identity, pgid: entry.pgid } : null;
};

/**
 * A fresh identity read of one pid: the identity of a live process, a gone pid, or a read that failed.
 *
 * A failed read, such as a `ps` run that the system refused or a CIM query past its timeout, tells
 * nothing about the process, so no caller may count it as gone.
 *
 * @typedef {{status: 'live', identity: ProcessIdentity & {pgid: number | null}} | {status: 'gone'} | {status: 'unreadable'}} IdentityRead
 */

const GONE = Object.freeze({ status: 'gone' });
const UNREADABLE = Object.freeze({ status: 'unreadable' });

const readIdentityOnce = async (pid) => {
  const found = await identity(pid);
  if (found) return { status: 'live', identity: found };
  // WHY: the identity readers return nothing both for a gone pid and for a failed tool run, so a signal-0 probe tells the two apart.
  if (!probe(pid)) return GONE;
  // WHY: the /proc reader skips the processes of other users, which the plugin never records, so such a pid names another process.
  if (process.platform === 'linux' && (!(await ownedByUser(pid)) || linuxExitStatus(pid) === 'exited')) return GONE;
  return UNREADABLE;
};

/**
 * Reads the current identity of a pid and tells a gone pid apart from a failed read.
 *
 * A failed read is read again up to the given count, with a short wait between the reads.
 *
 * @param {number} pid - The process id.
 * @param {{reads?: number, gapMs?: number}} [options] - The count of reads while they fail, 1 by default, and the wait between them.
 * @returns {Promise<IdentityRead>} The read; unreadable only when every read failed.
 */
export const readIdentity = async (pid, { reads = 1, gapMs = 100 } = {}) => {
  if (!Number.isInteger(pid) || pid <= 0) return GONE;
  const read = await readIdentityOnce(pid);
  if (read.status !== 'unreadable' || reads <= 1) return read;
  await new Promise((resolve) => setTimeout(resolve, gapMs));
  return readIdentity(pid, { reads: reads - 1, gapMs });
};

const COMMAND_LINE = Object.freeze({
  linux: async (pid) => {
    const raw = await readText(`/proc/${pid}/cmdline`);
    return raw ? raw.replace(/\0+$/, '').split('\0').join(' ') : null;
  },
  darwin: async (pid) => {
    const read = await run(PS, ['-ww', '-o', 'command=', '-p', String(pid)], C_LOCALE);
    return read.ok ? read.stdout.trim() || null : null;
  },
  win32: async (pid) => {
    const read = await powershell(`(Get-CimInstance -ClassName Win32_Process -Filter "ProcessId=${pid}").CommandLine`);
    return read.ok ? read.stdout.trim() || null : null;
  },
});

/**
 * Reads the command line of a pid for a provenance check.
 *
 * @param {number} pid - The process id.
 * @returns {Promise<string | null>} The command line, or null when it cannot be read.
 */
export const commandLine = async (pid) => {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  const read = COMMAND_LINE[process.platform];
  return read ? read(pid) : null;
};

const ownGroup = (() => {
  const state = { pgid: undefined };
  return async () => {
    if (state.pgid === undefined) state.pgid = (await identity(process.pid))?.pgid ?? null;
    return state.pgid;
  };
})();

/**
 * Signals the process group of a recorded process after a fresh identity read.
 *
 * The signal goes out only while the process with that identity lives and belongs to the group that
 * the read reports. The caller's own group never receives a signal, so a forged record cannot turn
 * the signal against the caller.
 *
 * @param {ProcessIdentity} recorded - The recorded identity of a group member.
 * @param {NodeJS.Signals} signal - The signal name.
 * @returns {Promise<{sent: boolean, pgid: number | null, reason: string | null}>} Whether the signal went out, to which group, and why not.
 */
export const signalGroupIfSame = async (recorded, signal) => {
  if (!POSIX) return { sent: false, pgid: null, reason: 'no_process_groups' };
  const current = await identity(recorded.pid);
  if (!current) return { sent: false, pgid: null, reason: 'gone' };
  if (!sameIdentity(current, recorded)) return { sent: false, pgid: null, reason: 'identity_changed' };
  if (!Number.isInteger(current.pgid) || current.pgid <= 1) return { sent: false, pgid: null, reason: 'no_group' };
  if (current.pgid === (await ownGroup())) return { sent: false, pgid: current.pgid, reason: 'own_group' };
  try {
    process.kill(-current.pgid, signal);
    return { sent: true, pgid: current.pgid, reason: null };
  } catch (error) {
    return { sent: false, pgid: current.pgid, reason: error.code ?? error.message };
  }
};

/**
 * Kills the process tree of a recorded process after a fresh identity read, with `taskkill` from its absolute path and without a shell.
 *
 * Only the exit status of `taskkill` counts.
 *
 * @param {ProcessIdentity} recorded - The recorded identity of the tree root.
 * @returns {Promise<{sent: boolean, reason: string | null}>} Whether the kill went out, and why not.
 */
export const killTreeIfSame = async (recorded) => {
  if (POSIX) return { sent: false, reason: 'not_windows' };
  const current = await identity(recorded.pid);
  if (!current) return { sent: false, reason: 'gone' };
  if (!sameIdentity(current, recorded)) return { sent: false, reason: 'identity_changed' };
  const killed = await run(windowsTool('taskkill.exe'), ['/PID', String(recorded.pid), '/T', '/F'], process.env);
  return killed.ok ? { sent: true, reason: null } : { sent: false, reason: `taskkill failed: ${killed.error}` };
};
