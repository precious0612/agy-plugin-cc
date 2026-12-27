// SPDX-License-Identifier: Apache-2.0
/** @file Gives the one right to start an attempt, and hands it to a new supervisor through a pipe that only the two of them hold. No other module does that. */

import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { DELEGATION_MARKER, proxiesOutOfReach, proxiesWithPassword } from './agy-env.mjs';
import { isSignedIn, notSignedIn } from './agy-home.mjs';
import { binaryIdentity, resolve } from './agy-install.mjs';
import { isSealedText, presentProblem, writeGrant } from './grant.mjs';
import { channelsOf } from './notice-channels.mjs';
import { onDisk } from './private-folder.mjs';
import { spawnDetached } from './process.mjs';
import { refuse } from './refusal.mjs';
import { mayRelease } from './release-rule.mjs';
import { rememberLimits } from './remembered-limits.mjs';
import { NO_RIGHTS, exceeding } from './rights.mjs';
import { RUN } from './task-records.mjs';
import { closedToAgents } from './user-rules.mjs';

const SUPERVISOR = join(dirname(dirname(fileURLToPath(import.meta.url))), 'agy-supervisor.mjs');
const GRANT_DESCRIPTOR = 3;

/**
 * Finds the program of agy by the files alone. Nothing is started for it.
 *
 * @param {Record<string, string | undefined>} env - The environment to search.
 * @param {string | null} configured - The path that the installation names, or null.
 * @returns {import('./grant.mjs').AgentProgram | null} The first program that fits, or null.
 */
const programIn = (env, configured) => {
  const path = resolve(env, { configured }).find(({ reason }) => reason === null)?.realPath;
  const identity = path === undefined ? null : binaryIdentity(path);
  return identity === null ? null : { path, identity };
};

/**
 * Starts the supervisor and gives it the grant.
 *
 * WHY: a signal could otherwise open a debugger in the supervisor, and a variable could load foreign
 * code into it. Both would give another program of the user what only the pipe may give.
 *
 * @param {string} grant - The grant as a text.
 * @param {{env: Record<string, string | undefined>, entry?: string}} options - The environment of this program, and the program of the supervisor.
 * @returns {Promise<{pid: number} | {error: string}>} The supervisor once it holds the whole grant; it goes on when this program ends. Or the code of the error, after which there is no supervisor.
 */
export const spawnSupervisor = (grant, { env, entry = SUPERVISOR }) => new Promise((done) => {
  const { NODE_OPTIONS, ...clean } = env;
  const child = spawnDetached(process.execPath, ['--disable-sigusr1', entry], { cwd: '/', env: clean, stdio: ['ignore', 'ignore', 'ignore', 'pipe'] });
  child.once('error', (error) => done({ error: error.code ?? 'unknown' }));
  if (child.pid === undefined) return;
  const pipe = child.stdio[GRANT_DESCRIPTOR];
  // WHY: a supervisor that ends early breaks the pipe. It took no right then, which its records show.
  pipe.on('error', () => done({ pid: child.pid }));
  pipe.end(grant, () => {
    // WHY: an open pipe would keep this program from ending as long as the supervisor has not read it.
    pipe.destroy();
    done({ pid: child.pid });
  });
  child.unref();
});

const BUILT = Object.freeze({ ...NO_RIGHTS, read: Object.freeze(['./']) });

// What a run can do until the later parts are built. Everything else is refused before the right to start is given.
const unbuilt = ({ effective, workspace, resume, options, input }) => {
  const [right] = exceeding(effective, BUILT);
  if (right !== undefined) return refuse('capability_unavailable', `This version cannot give a task the right ${right} yet.`);
  if (effective.read.length > 0 && workspace === '') return refuse('view_unavailable', 'The request names files but no project folder.');
  if (resume !== null) return refuse('capability_unavailable', 'This version cannot go on with a conversation yet.');
  if (input.context !== null) return refuse('capability_unavailable', 'This version cannot hand over a context yet.');
  return Object.keys(options).length > 0 ? refuse('capability_unavailable', 'This version cannot pass options to agy yet.') : null;
};

// What would stop the supervisor later, as far as the files and the environment show it. The supervisor looks at the rules of the user again.
const obstacleFor = ({ effective, workspace }, state, env) => {
  const [proxy] = proxiesWithPassword(env);
  if (proxy !== undefined) return refuse('capability_unavailable', `The variable ${proxy} holds a password or a user name, and agy would get it.`, 'Use a proxy address without them, for example a proxy on this machine.');
  const [far] = process.platform === 'darwin' ? proxiesOutOfReach(env) : [];
  if (far !== undefined) return refuse('capability_unavailable', `The variable ${far} names a proxy that agy cannot reach in its isolation on macOS.`, 'Use a proxy on this machine or one on port 443.');
  if (!isSignedIn(state)) return notSignedIn();
  const rules = effective.read.length > 0 ? closedToAgents(env.HOME ?? homedir(), workspace) : { ok: true };
  return rules.ok ? null : rules;
};

/**
 * Starts one attempt of a prepared request.
 *
 * Everything that can be checked is checked first. Then the right to start is given by one record,
 * and only this program knows that the record is its own. A second call, at the same time or later,
 * finds the record and starts nothing, also after somebody took it away from the disk.
 *
 * @param {object} job - What to start.
 * @param {import('./discovery.mjs').ServerSituation} job.situation - The installation.
 * @param {import('./state-root.mjs').OpenState} job.state - The open state.
 * @param {import('./journal.mjs').Journal} job.journal - The journal that this program keeps open for the task.
 * @param {import('./submission.mjs').SealedForm} job.form - The prepared form.
 * @param {string} job.text - The task text.
 * @param {import('./precondition.mjs').Verdict | null} [job.verdict] - The independent verdict, where the installation demands one.
 * @param {object} [port] - The connections to the outside.
 * @param {Record<string, string | undefined>} [port.env] - The environment.
 * @param {() => number} [port.now] - The clock in milliseconds.
 * @param {(grant: string, options: object) => ReturnType<typeof spawnSupervisor>} [port.spawn] - Starts the supervisor.
 * @param {Readonly<Record<string, import('./notice-channels.mjs').NoticeChannel>>} [port.channels] - The channels through which a notice counts.
 * @returns {Promise<{ok: true, pid: number} | import('./refusal.mjs').Refusal>} The number of the supervisor, or the refusal, after which nothing runs.
 */
export const startJob = async ({ situation, state, journal, form, text, verdict = null }, { env = process.env, now = Date.now, spawn = spawnSupervisor, channels = channelsOf(situation.host) } = {}) => {
  if (env[DELEGATION_MARKER]) return refuse('right_not_granted', 'A task of the agent cannot start another one.', 'Start it from outside of the running task.');
  if (!situation.binding.ok) return situation.binding;
  const { instance } = situation.binding;
  const missing = unbuilt(form);
  if (missing) return missing;
  if (!isSealedText(form, text)) return refuse('request_changed', 'The text is not the one that was prepared.');
  const program = programIn(env, instance.agyPath);
  if (program === null) return refuse('capability_unavailable', 'No program of agy was found.', 'Install the Antigravity CLI, or name its file in the installation.');
  const obstacle = obstacleFor(form, state, env);
  if (obstacle) return obstacle;
  const remembered = rememberLimits(state, instance);
  if (!remembered.ok) return remembered;
  const changed = presentProblem(form, { instance, binding: state.instance, workspaces: situation.workspaces, remembered: remembered.limits });
  if (changed) return changed;

  const claimedAt = now();
  const noted = (kind, fields) => ({ record: { kind, form: form.digest, task: form.task.key, attempt: form.task.attempt, at: claimedAt, ...fields } });
  const claimed = onDisk(() => journal.append((look) => {
    if (!look.view.forms.some(({ digest }) => digest === form.digest)) return refuse('request_changed', 'The request was not prepared here.');
    const answer = mayRelease(form, RUN, look, { now: claimedAt, channels, approvalMs: instance.policy.approvalMs, verdict, verdictKeys: instance.verdictKeys });
    return answer.ok ? noted('release', { action: RUN }) : answer;
  }));
  if (!claimed.ok) return claimed;

  const { args } = situation;
  const started = await spawn(writeGrant({ args, form, text, program, memory: journal.memory() }), { env });
  if (started.error === undefined) return { ok: true, pid: started.pid };
  // Nobody else holds this right, so this program takes it and closes it.
  journal.append(() => noted('begun', { pid: process.pid }));
  journal.append(() => noted('ended', { outcome: 'refused', code: 'start_failed' }));
  return refuse('start_failed', `The supervisor could not start (${started.error}).`);
};
