// SPDX-License-Identifier: Apache-2.0
/** @file Runs the opt-in cleanup of plugin-created agy conversations and classifies its end. */

import process from 'node:process';
import { agyProbeEnv } from './agy-env.mjs';
import { candidates } from './agy-install.mjs';
import { signalGroup, spawnDetached } from './process.mjs';
import { redact } from './redact.mjs';
import { readDefaults } from './state-defaults.mjs';

/** Whether the worker runs the opt-in cleanup after containment; the owning package sets it once the cleanup is implemented. */
export const ACTIVE = true;

/**
 * The end of one `agy conversations clean <id> --yes` call.
 *
 * @typedef {object} CleanupEntry
 * @property {string} conversationId - The conversation that the call named.
 * @property {'cleaned' | 'skipped' | 'failed'} result - How the call ended; agy skips a conversation that another process holds open.
 * @property {string | null} reason - The plugin text of a skip or a failure, such as the network bound.
 * @property {{code: number | null, signal: string | null}} exit - The exit of the call.
 * @property {string} output - The output of the call, masked and bounded.
 * @property {string} at - The end time.
 */

/**
 * The outcome of the cleanup of one job, `workspaces/<key>/jobs/<job id>/cleanup.json`. A failure never changes the job state.
 *
 * @typedef {object} CleanupRecord
 * @property {'conversation' | 'empty-sessions'} target - The conversation of a review or gate job, or the recorded empty ACP sessions of a write task.
 * @property {CleanupEntry[]} entries - One entry per cleaned id.
 */

/**
 * The bounds and the environment of one clean call.
 *
 * @typedef {object} CleanOptions
 * @property {number} [boundMs] - The bound of the call, 35 s: the network bound, because whether clean contacts the service is undocumented.
 * @property {number} [killGraceMs] - The wait from SIGTERM to SIGKILL after the bound.
 * @property {Record<string, string | undefined>} [env] - The environment of the caller.
 */

/**
 * The functions of other modules that the cleanup uses; each defaults to its owner.
 *
 * @typedef {object} CleanupPorts
 * @property {typeof import('./state-defaults.mjs').readDefaults} readDefaults - Reads the plugin defaults of the state root.
 * @property {typeof import('./agy-install.mjs').candidates} candidates - Lists the agy candidates of the environment.
 * @property {typeof clean} clean - Runs one clean call.
 */

const NETWORK_BOUND_MS = 35_000;
const KILL_GRACE_MS = 2000;
const OUTPUT_CHARS = 4000;
// WHY: an agy conversation id enters an argv, so only ids of these characters are passed.
const CONVERSATION_ID = /^[A-Za-z0-9][A-Za-z0-9-]{0,127}$/;
// WHY: the text of a skip is unrecorded until the live suite records it; these words name a conversation that another instance holds.
const SKIP_TEXT = /\bskip(?:ped|ping)?\b|\bin use\b|\bopen in another\b|\bcurrently open\b/i;
// INVARIANT: review, adversarial-review and gate conversations are the only ones that users never resume, so only they are cleaned.
const CLEANED_KINDS = new Set(['review', 'gate']);

const now = () => new Date().toISOString();

const boundedOutput = (text, homePrefix) => {
  const masked = redact(text, homePrefix).text;
  return masked.length > OUTPUT_CHARS ? `${masked.slice(0, OUTPUT_CHARS)} [${masked.length - OUTPUT_CHARS} more characters not kept]` : masked;
};

const classifyEnd = (exit, output, timedOut) => {
  if (timedOut) return { result: 'failed', reason: 'The call passed the network bound of 35 s and was stopped.' };
  if (exit.spawnError) return { result: 'failed', reason: `agy did not start (${exit.spawnError}).` };
  if (SKIP_TEXT.test(output)) return { result: 'skipped', reason: 'agy skipped the conversation, which another agy CLI or App instance holds open.' };
  if (exit.code === 0) return { result: 'cleaned', reason: null };
  return { result: 'failed', reason: exit.signal ? `agy ended with the signal ${exit.signal}.` : `agy ended with exit code ${exit.code}.` };
};

const failedEntry = (conversationId, reason) => ({ conversationId, result: 'failed', reason, exit: { code: null, signal: null }, output: '', at: now() });

/**
 * Runs `agy conversations clean <id> --yes` from the conversation's folder and classifies its end.
 *
 * The call runs detached in its own process group, under the network bound, with the update hold.
 * It is a subcommand without a model turn, so it counts no agy run. A call past the bound gets
 * SIGTERM and then SIGKILL for its group and ends failed.
 *
 * @param {import('./agy-install.mjs').AgyCandidate} installation - The resolved agy installation.
 * @param {string} cwd - The folder that scopes the conversation: the repository root where the job ran.
 * @param {string} conversationId - The conversation id.
 * @param {CleanOptions} [options] - The bounds and the environment; the network bound and the process environment by default.
 * @returns {Promise<CleanupEntry>} The end of the call.
 */
export const clean = async (installation, cwd, conversationId, options = {}) => {
  if (!CONVERSATION_ID.test(conversationId)) return failedEntry(String(conversationId).slice(0, 128), 'The conversation id has characters that an argv must not carry.');
  const { boundMs = NETWORK_BOUND_MS, killGraceMs = KILL_GRACE_MS, env = process.env } = options;
  const homePrefix = env.HOME ?? env.USERPROFILE ?? null;
  return new Promise((resolve) => {
    const chunks = [];
    let timedOut = false;
    let kill = null;
    let spawnError = null;
    let child;
    try {
      child = spawnDetached(installation.command, [...installation.prefix, 'conversations', 'clean', conversationId, '--yes'], {
        cwd,
        env: agyProbeEnv(env),
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      resolve(failedEntry(conversationId, `agy did not start (${error.code ?? error.message}).`));
      return;
    }
    const collect = (chunk) => chunks.push(chunk);
    child.stdout.on('data', collect);
    child.stderr.on('data', collect);
    // PERF: both timers are cleared at the exit, so a quick call never holds the worker open.
    const bound = setTimeout(() => {
      timedOut = true;
      signalGroup(child.pid, 'SIGTERM');
      kill = setTimeout(() => signalGroup(child.pid, 'SIGKILL'), killGraceMs);
    }, boundMs);
    child.once('error', (error) => {
      spawnError = error.code ?? error.message;
    });
    child.once('close', (code, signal) => {
      clearTimeout(bound);
      if (kill) clearTimeout(kill);
      const output = boundedOutput(Buffer.concat(chunks).toString('utf8'), homePrefix);
      const end = classifyEnd({ code, signal, spawnError }, output, timedOut);
      resolve({ conversationId, ...end, exit: { code: spawnError ? null : code, signal }, output, at: now() });
    });
  });
};

const DEFAULT_PORTS = Object.freeze({ readDefaults, candidates, clean });

/**
 * Names what the cleanup of one job removes: the conversation of a review or gate job, or the recorded empty ACP sessions of a write task.
 *
 * @param {import('./kinds.mjs').JobContext} job - The job folder and request.
 * @param {import('./agy-events.mjs').RunFacts | null} facts - The facts of the run.
 * @returns {{target: CleanupRecord['target'], ids: string[]} | null} The target and its ids, or null when the job leaves every conversation.
 */
const cleanupTarget = (job, facts) => {
  const { kind, write } = job.request;
  if (CLEANED_KINDS.has(kind)) return facts?.conversationId ? { target: 'conversation', ids: [facts.conversationId] } : null;
  if (kind === 'task' && write && facts?.transport === 'acp' && (facts.emptySessionIds ?? []).length > 0) {
    return { target: 'empty-sessions', ids: [...facts.emptySessionIds] };
  }
  return null;
};

const cleanupEnabled = (job, ports) => {
  if (typeof job.cleanup === 'boolean') return job.cleanup;
  return ports.readDefaults(job.stateRoot).values['conversation-cleanup']?.value === true;
};

/**
 * Runs the opt-in cleanup of one finished job after containment, when the cleanup default is on and the job kind qualifies.
 *
 * Review and gate conversations are removed, and so are the recorded empty ACP sessions of a
 * write task. Rescue and seed conversations stay, because users resume them. The cleanup never
 * changes `result.json`, so a review or gate result still prints its resume lines. The value of
 * the default is `job.cleanup` when the worker read it before its first spawn, else the defaults
 * file of the state root.
 *
 * @param {import('./kinds.mjs').JobContext & {cleanup?: boolean}} job - The job folder and request, with the cleanup value that the worker read.
 * @param {import('./agy-events.mjs').RunFacts | null} facts - The facts of the run.
 * @param {Record<string, string | undefined>} env - The environment of the worker.
 * @param {Partial<CleanupPorts>} [ports] - Replacements of the default ports.
 * @returns {Promise<CleanupRecord | null>} The record that `cleanup.json` holds, or null when no cleanup runs.
 */
export const cleanupAfterRun = async (job, facts, env, ports = {}) => {
  const used = { ...DEFAULT_PORTS, ...ports };
  const target = cleanupTarget(job, facts);
  if (!target || !cleanupEnabled(job, used)) return null;
  const [installation] = used.candidates(env);
  if (!installation) return { target: target.target, entries: target.ids.map((id) => failedEntry(id, 'No agy installation was found for the cleanup.')) };
  const entries = [];
  for (const id of target.ids) entries.push(await used.clean(installation, job.request.workspaceRoot, id, { env }));
  return { target: target.target, entries };
};
