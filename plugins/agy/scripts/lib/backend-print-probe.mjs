// SPDX-License-Identifier: Apache-2.0
/** @file Runs the prompt-free `/permissions` probe of a run and returns its parsed facts. */

import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import process from 'node:process';
import { agyProbeEnv } from './agy-env.mjs';
import { toProbeFacts } from './agy-events.mjs';
import { binaryIdentity, sameIdentity } from './agy-install.mjs';
import { readUserLists } from './agy-inventory.mjs';
import { confirmProbe } from './agy-profiles-confirm.mjs';
import { hasProfile, overlay } from './agy-profiles.mjs';
import { AdapterError } from './backend-error.mjs';
import { checkInstallation, pickInstallation, stderrMasker } from './backend-print.mjs';
import { groupAlive, signalGroup, spawnDetached } from './process.mjs';
import { maskSelectiveProbeLog } from './redact-logs.mjs';
import { SCHEMA_VERSION, createExclusive } from './state.mjs';
import { awakeTime } from './supervision.mjs';

// WHY: the probe bound counts in ticks of this interval, so a host sleep between two ticks adds one tick and never ends the probe at the wake.
const BOUND_TICK_MS = 250;

/**
 * The parsed facts of one permissions probe.
 *
 * @typedef {object} ProbeFacts
 * @property {boolean} readable - Whether the probe output parsed.
 * @property {{scope: string, kind: string, rule: string}[]} rules - The effective rules that the probe lists.
 * @property {string[]} scopes - The scopes the probe reports, including empty entries.
 * @property {number | null} durationMs - The duration of the probe.
 * @property {{code: number | null, signal: string | null}} exit - How the probe ended.
 * @property {string | null} [status] - The status of the envelope, such as SUCCESS.
 * @property {number | null} [numTurns] - The `num_turns` of the envelope; a confirmed probe shows 0.
 * @property {string | null} [conversationId] - The `conversation_id` of the envelope; a confirmed probe shows an empty value.
 * @property {string[]} [globalAllow] - Global grants.
 * @property {string[]} [globalAsk] - Global approval rules.
 * @property {string[]} [expectedAllow] - Exact grants when pinned.
 * @property {string[]} [expectedAsk] - Exact approval rules when pinned.
 * @property {string[]} [globalDeny] - The deny rules of the entry with scope `global`.
 * @property {string | null} [version] - The agy version that the version probe right before the spawn reported.
 * @property {import('./agy-install.mjs').BinaryIdentity | null} [identity] - The binary identity of the probe spawn.
 * @property {boolean} [missedBound] - Whether the probe gave no result within the startup bound.
 * @property {{signal: string, at: string} | null} [pluginStop] - The signal that the plugin sent to the probe, or null.
 * @property {string} [stderrTail] - The bounded stderr tail of the probe.
 * @property {string[]} [expectedDeny] - The deny rules of the probe overlay, which the global deny list must hold.
 * @property {string[]} [ordinaryDeny] - The deny rules confirmed before judging a selective probe's extra command denies.
 * @property {import('./agy-profiles-confirm.mjs').Confirmation} [confirmation] - The verdict of the probe checks.
 */

/** The startup bound of the probe in milliseconds; a probe without a result within it fails the confirmation. */
export const STARTUP_BOUND_MS = 35_000;

const STDOUT_LIMIT = 1024 * 1024;
const STDERR_KEEP = 8192;
// WHY: the raw tail keeps more than the stored tail, so whole lines remain to mask after the cut of the oldest text.
const RAW_STDERR_KEEP = 8 * STDERR_KEEP;
const GROUP_GRACE_MS = 2000;
const POSIX = process.platform !== 'win32';
// WHY: an exit 1 at startup names the rejected setting in its error text; only these three settings are known causes.
const CONFIG_TEXT = /\b(?:schema|model|agent)\b/i;

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const drainGroup = async (pgid) => {
  if (!POSIX || !groupAlive(pgid)) return;
  signalGroup(pgid, 'SIGTERM');
  const deadline = Date.now() + GROUP_GRACE_MS;
  while (groupAlive(pgid) && Date.now() < deadline) await delay(50);
  if (groupAlive(pgid)) signalGroup(pgid, 'SIGKILL');
};

/**
 * Spawns the probe process and collects its output within the startup bound.
 *
 * The bound counts awake time, so a host sleep or a clock step during the probe does not end it.
 *
 * @param {{command: string, prefix: string[]}} candidate - The agy installation.
 * @param {string[]} args - The probe arguments.
 * @param {string} cwd - The probe's working folder.
 * @param {Record<string, string | undefined>} env - The environment of the probe.
 * @param {number} boundMs - The startup bound.
 * @param {string | null} homePrefix - The home folder whose prefix the stderr mask shows as `~`, or null.
 * @returns {Promise<{stdout: string, stderr: string, exit: {code: number | null, signal: string | null}, missedBound: boolean, pluginStop: {signal: string, at: string} | null, spawnedIdentity: boolean}>} The run of the probe, with the masked stderr tail.
 */
const runProbe = (candidate, args, cwd, env, boundMs, homePrefix) =>
  new Promise((resolve, reject) => {
    const child = spawnDetached(candidate.command, [...candidate.prefix, ...args], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    const out = [];
    let outBytes = 0;
    const err = { text: '', cut: false };
    let pluginStop = null;
    child.stdout.on('data', (chunk) => {
      if (outBytes < STDOUT_LIMIT) out.push(chunk);
      outBytes += chunk.length;
    });
    child.stderr.on('data', (chunk) => {
      const text = `${err.text}${chunk.toString('utf8')}`;
      err.cut ||= text.length > RAW_STDERR_KEEP;
      err.text = text.slice(-RAW_STDERR_KEEP);
    });
    let bound = awakeTime(null, Date.now(), BOUND_TICK_MS);
    const timer = setInterval(() => {
      bound = awakeTime(bound, Date.now(), BOUND_TICK_MS);
      if (pluginStop !== null || bound.elapsedMs < boundMs) return;
      pluginStop = { signal: 'SIGTERM', at: new Date().toISOString() };
      signalGroup(child.pid, 'SIGTERM');
    }, BOUND_TICK_MS);
    child.once('error', (error) => {
      clearInterval(timer);
      reject(new AdapterError('capability_missing', `agy did not start: ${error.message}`));
    });
    child.once('close', async (code, signal) => {
      clearInterval(timer);
      await drainGroup(child.pid);
      resolve({ stdout: Buffer.concat(out).toString('utf8'), stderr: maskedTail(err, homePrefix), exit: { code, signal }, missedBound: pluginStop !== null, pluginStop });
    });
  });

/**
 * Masks the kept stderr of a probe line by line and keeps its tail.
 *
 * A cut of the oldest text can leave the first line incomplete, so that line goes before the mask.
 *
 * @param {{text: string, cut: boolean}} kept - The kept raw stderr and whether older text was cut.
 * @param {string | null} homePrefix - The home folder whose prefix the mask shows as `~`, or null.
 * @returns {string} The masked tail, at most `STDERR_KEEP` characters.
 */
const maskedTail = ({ text, cut }, homePrefix) => {
  const lines = text.split('\n');
  return (cut ? lines.slice(1) : lines).map(stderrMasker(homePrefix)).join('\n').slice(-STDERR_KEEP);
};

const rule2Class = (run) => {
  if (run.exit.signal) return 'interrupted';
  if (run.exit.code === 2) return 'usage_error';
  if (run.exit.code === 1 && CONFIG_TEXT.test(run.stderr)) return 'config_error';
  return 'agent_error';
};

const failure = (failureClass, message, facts) => Object.assign(new AdapterError(failureClass, message), { reason: 'permissions_probe', probeFacts: facts });

const MISMATCHES = Object.freeze({
  'probe.result': 'no probe result within the bound',
  'probe.output': 'unreadable probe output',
  'probe.exit': 'unsuccessful exit',
  'probe.status': 'unexpected status',
  'probe.num_turns': 'unexpected turn count',
  'probe.conversation_id': 'unexpected conversation id',
  'probe.global_allow': 'unexpected global allow list',
  'probe.global_ask': 'unexpected global ask list',
  'probe.global_deny': 'rules missing from the global deny list',
});

const mismatchText = ({ problems }) => problems.map(({ fact }) => MISMATCHES[fact] ?? 'unexpected permission facts').join('; ');

/**
 * Chooses where a permissions probe runs.
 *
 * @param {{cwd?: string, permissionProfile?: string, commandMode?: string | null, projectPermissions?: boolean}} spec - The working folder and policy of the run.
 * @param {string} emptyFolder - The isolated probe folder of the job.
 * @returns {string} The run's folder when its sandboxed probe needs project permissions, otherwise the empty folder.
 */
export const probeCwd = ({ cwd, permissionProfile, commandMode, projectPermissions }, emptyFolder) =>
  projectPermissions && commandMode === 'sandboxed' && (permissionProfile === 'review-read-only' || permissionProfile === 'task-read-only')
    ? cwd : emptyFolder;

/**
 * Runs the permissions probe of a run before its prompt. This is the `confirmProfile` operation of the backend port.
 *
 * The probe uses the overlay of the run plus `disableSlashCommands` false, writes
 * `profile-probe.json`, `probe.json` and, through agy, `probe.log`. A replacement overlay adds
 * `-selective` or `-denied` to the JSON names. Both replacements use `probe-denied.log`, which
 * the selective probe masks and removes before returning. The probe runs in `probe/` unless it
 * needs to see the project permissions in the run's folder. The bound is `supervision.startup.boundMs` of the
 * RunSpec, so the shipped bounds and their shortened test values reach the probe; a RunSpec
 * without bounds gets `STARTUP_BOUND_MS`. A probe that exits non-zero or by a signal that the
 * plugin did not send fails with its rule-2 class. A probe whose output cannot be read, that misses
 * the bound, or whose facts contradict the profile fails with `profile_unconfirmed`, so no review
 * process starts.
 *
 * @param {Partial<import('./backend.mjs').RunSpec> & {extraCommandDeny?: readonly string[], projectPermissions?: boolean, reconfirm?: boolean}} runSpec - The job settings and the policy to probe.
 * @returns {Promise<ProbeFacts>} The probe facts of a passed check.
 * @throws {AdapterError} With a rule-2 class or `profile_unconfirmed` when the probe check fails, and with `capability_missing` when no agy runs; the error carries the probe facts.
 * @throws {Error} When a probe record or the selective log copy cannot be written.
 */
export const confirmProfile = async (runSpec) => {
  if (!hasProfile(runSpec.permissionProfile)) throw new AdapterError('capability_missing', `The permission profile ${runSpec.permissionProfile} is not available.`);
  const env = process.env;
  const jobDir = dirname(runSpec.settingsPath);
  const selective = runSpec.commandMode === 'sandboxed' && Boolean(runSpec.extraCommandDeny?.length);
  const probeName = selective ? 'probe-selective' : runSpec.reconfirm ? 'probe-denied' : 'probe';
  const probeDir = join(jobDir, 'probe');
  const cwd = probeCwd(runSpec, probeDir);
  if (cwd === probeDir) mkdirSync(probeDir, { recursive: true, mode: 0o700 });
  const userLists = runSpec.userLists ?? readUserLists(env);
  const profileOverlay = overlay(runSpec.permissionProfile, userLists, runSpec);
  const ordinary = selective ? overlay(runSpec.permissionProfile, userLists, { ...runSpec, extraCommandDeny: [] }) : null;
  const profilePath = join(jobDir, `profile-${probeName}.json`);
  createExclusive(profilePath, { ...profileOverlay, disableSlashCommands: false });
  const installation = runSpec.installation ?? pickInstallation(env);
  const { candidate, identity, version } = installation;
  const started = Date.now();
  // WHY: an older reaper masking the same job recognizes only these raw probe names.
  const logName = selective || runSpec.reconfirm ? 'probe-denied.log' : 'probe.log';
  const args = ['-p', '/permissions', '--output-format', 'json', '--settings', profilePath, '--log-file', join(jobDir, logName)];
  checkInstallation(installation);
  const homePrefix = env.HOME ?? env.USERPROFILE ?? null;
  const run = await runProbe(candidate, args, cwd, agyProbeEnv(env), runSpec.supervision?.startup?.boundMs ?? STARTUP_BOUND_MS, homePrefix).finally(() => {
    if (selective) maskSelectiveProbeLog(jobDir, homePrefix);
  });
  const sameBinary = sameIdentity(identity, binaryIdentity(candidate.path));
  const parsed = toProbeFacts(run.stdout);
  const facts = {
    ...parsed,
    durationMs: Date.now() - started,
    exit: run.exit,
    version: sameBinary ? version : 'unknown',
    identity,
    missedBound: run.missedBound,
    pluginStop: run.pluginStop,
    stderrTail: run.stderr,
    expectedDeny: profileOverlay.permissions.deny,
    ...(ordinary ? { ordinaryDeny: ordinary.permissions.deny } : {}),
    ...(profileOverlay.permissions.allow ? { expectedAllow: profileOverlay.permissions.allow } : {}),
    ...(profileOverlay.permissions.ask ? { expectedAsk: profileOverlay.permissions.ask } : {}),
  };
  const ownFailure = !run.pluginStop && (run.exit.code !== 0 || Boolean(run.exit.signal));
  const confirmation = ownFailure ? null : confirmProbe(runSpec.initCheck ?? { profile: runSpec.permissionProfile, commandMode: runSpec.commandMode }, facts, { ...runSpec, probeFacts: facts });
  const recorded = { ...facts, ...(confirmation ? { confirmation } : {}) };
  createExclusive(join(jobDir, `${probeName}.json`), { schemaVersion: SCHEMA_VERSION, envelope: run.stdout.slice(0, STDOUT_LIMIT), facts: recorded });
  if (!sameBinary) throw Object.assign(failure('profile_unconfirmed', 'The agy binary changed during the permissions probe.', recorded), { reason: 'binary_changed' });
  if (ownFailure) throw failure(rule2Class(run), 'The permissions probe ended before it answered.', recorded);
  if (!confirmation.ok) throw failure('profile_unconfirmed', `The permissions probe did not confirm the profile: ${mismatchText(confirmation)}.`, recorded);
  return recorded;
};
