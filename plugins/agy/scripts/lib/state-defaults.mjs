// SPDX-License-Identifier: Apache-2.0
/** @file Keeps the root-level plugin defaults files, the setup probe folder and the Windows ACL check of the state root. */

import { randomBytes } from 'node:crypto';
import { lstatSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { runCapture } from './process.mjs';
import { SCHEMA_VERSION, readRecord, writeAtomic } from './state.mjs';

/** The value of each plugin default while setup has written no file for it. */
export const CODE_DEFAULTS = Object.freeze({ 'max-parallel': 3, 'update-hold': false, 'conversation-cleanup': false });

/**
 * One plugin default, `state/defaults/<name>.json`, where `<name>` is max-parallel, update-hold or conversation-cleanup.
 *
 * Setup is the only writer. It writes the whole file through an atomic replace without a prior
 * read, so concurrent setups lose no update and the later write of one default wins.
 *
 * @typedef {object} DefaultRecord
 * @property {number} schemaVersion - The record schema version.
 * @property {number | boolean} value - The run budget from 1 to 3 for max-parallel; a boolean for update-hold and conversation-cleanup.
 */

/**
 * The plugin defaults of one state root as readers see them.
 *
 * @typedef {object} DefaultsView
 * @property {Readonly<Record<string, {value: number | boolean, source: 'code' | 'setup'}>>} values - Each default by name, with its source.
 * @property {string[]} invalid - The names whose file fails validation; each counts as absent and adds a notice.
 */

// WHY: a default file is tiny, so a larger file is no record of this plugin.
const MAX_DEFAULT_BYTES = 4096;
const POSIX = process.platform !== 'win32';
// WHY: these security identifiers name the local system account and the local administrators group on every Windows language.
const SYSTEM_SID = 'S-1-5-18';
const ADMINISTRATORS_SID = 'S-1-5-32-544';
// WHY: the rights that let an account change the folder: write and append data, write attributes, delete, change permissions and take ownership.
// An inheritable entry keeps the generic write and generic all rights unmapped, so those two bits count as write rights too.
const WRITE_RIGHTS = 0x2 | 0x4 | 0x10 | 0x40 | 0x100 | 0x10000 | 0x40000 | 0x80000 | 0x10000000 | 0x40000000;
const ACL_QUERY = [
  '$acl = Get-Acl -LiteralPath $env:AGYCC_ROOT_PATH;',
  '$sid = [System.Security.Principal.SecurityIdentifier];',
  '$rules = @($acl.GetAccessRules($true, $true, $sid) | ForEach-Object { @{ sid = $_.IdentityReference.Value; type = [string]$_.AccessControlType; rights = [int]$_.FileSystemRights } });',
  '@{ owner = $acl.GetOwner($sid).Value; user = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value; rules = $rules } | ConvertTo-Json -Compress -Depth 4',
].join(' ');

const validValue = (name, value) => (name === 'max-parallel' ? Number.isInteger(value) && value >= 1 && value <= 3 : typeof value === 'boolean');

const defaultPath = (stateRoot, name) => join(stateRoot, 'defaults', `${name}.json`);

const readDefault = (stateRoot, name) => {
  const path = defaultPath(stateRoot, name);
  const stats = (() => {
    try {
      return lstatSync(path);
    } catch {
      return null;
    }
  })();
  if (!stats) return { state: 'absent' };
  if (!stats.isFile() || stats.size > MAX_DEFAULT_BYTES) return { state: 'invalid' };
  const record = readRecord(path);
  return record && record.schemaVersion === SCHEMA_VERSION && validValue(name, record.value) ? { state: 'valid', value: record.value } : { state: 'invalid' };
};

/**
 * Reads every defaults file of the state root and falls back to the code value for each absent or invalid file.
 *
 * @param {string} stateRoot - The opened state root.
 * @returns {DefaultsView} The defaults with their sources.
 */
export const readDefaults = (stateRoot) => {
  const reads = Object.keys(CODE_DEFAULTS).map((name) => [name, readDefault(stateRoot, name)]);
  return {
    values: Object.freeze(
      Object.fromEntries(reads.map(([name, read]) => [name, read.state === 'valid' ? { value: read.value, source: 'setup' } : { value: CODE_DEFAULTS[name], source: 'code' }])),
    ),
    invalid: reads.filter(([, read]) => read.state === 'invalid').map(([name]) => name),
  };
};

/**
 * Writes one defaults file whole through an atomic replace, without a prior read.
 *
 * @param {string} stateRoot - The opened, writable state root.
 * @param {string} name - The default name: max-parallel, update-hold or conversation-cleanup.
 * @param {number | boolean} value - The value; an integer from 1 to 3 for max-parallel, a boolean otherwise.
 * @returns {DefaultRecord} The record that the file now holds.
 * @throws {Error} When the name is not a default or the value is out of its range.
 */
export const writeDefault = (stateRoot, name, value) => {
  if (!Object.hasOwn(CODE_DEFAULTS, name)) throw new Error(`unknown plugin default: ${name}`);
  if (!validValue(name, value)) throw new Error(`invalid value for the plugin default ${name}`);
  const record = { schemaVersion: SCHEMA_VERSION, value };
  mkdirSync(join(stateRoot, 'defaults'), { recursive: true, mode: 0o700 });
  writeAtomic(defaultPath(stateRoot, name), record);
  return record;
};

/**
 * Creates the empty setup probe folder `state/setup/<run id>/probe/` for `agy models` and `agy usage`.
 *
 * @param {string} stateRoot - The opened, writable state root.
 * @returns {{path: string, remove: () => void}} The folder path and the function that removes the run folder afterwards.
 */
export const probeFolder = (stateRoot) => {
  const runDir = join(stateRoot, 'setup', `${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`);
  const path = join(runDir, 'probe');
  mkdirSync(path, { recursive: true, mode: 0o700 });
  return { path, remove: () => rmSync(runDir, { recursive: true, force: true }) };
};

/**
 * Judges the parsed ACL query of a state root by security identifiers.
 *
 * @param {{owner: string, user: string, rules: {sid: string, type: string, rights: number}[]}} acl - The owner, the current user and the access rules.
 * @returns {{ok: boolean, entries: string[]}} The verdict and the offending security identifiers.
 */
export const judgeAcl = (acl) => {
  const allowed = new Set([acl.user, SYSTEM_SID, ADMINISTRATORS_SID]);
  const rules = Array.isArray(acl.rules) ? acl.rules : [acl.rules].filter(Boolean);
  const foreign = rules.filter((rule) => rule.type === 'Allow' && (rule.rights & WRITE_RIGHTS) !== 0 && !allowed.has(rule.sid)).map((rule) => rule.sid);
  const entries = [...(acl.owner === acl.user ? [] : [`owner ${acl.owner}`]), ...new Set(foreign)];
  return { ok: entries.length === 0, entries };
};

/**
 * Checks the ACL of the state root on native Windows by security identifiers, through a fixed PowerShell query without a shell.
 *
 * The root passes when the current user owns it and its allow entries with write rights name only
 * that user, the local system account and the local administrators group. On other platforms the
 * check passes without a spawn. The root path travels in AGYCC_ROOT_PATH, never in argv.
 *
 * @param {string} stateRoot - The state root.
 * @returns {{ok: boolean, entries: string[]}} The verdict and the offending entries as security identifiers.
 */
export const checkRootAcl = (stateRoot) => {
  if (POSIX) return { ok: true, entries: [] };
  const shell = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const run = runCapture(shell, ['-NoProfile', '-NonInteractive', '-Command', ACL_QUERY], {
    env: { ...process.env, AGYCC_ROOT_PATH: stateRoot },
    timeoutMs: 10_000,
  });
  try {
    return judgeAcl(JSON.parse(run.stdout));
  } catch {
    return { ok: false, entries: [`the ACL query failed (${run.error ?? run.status ?? run.signal})`] };
  }
};

