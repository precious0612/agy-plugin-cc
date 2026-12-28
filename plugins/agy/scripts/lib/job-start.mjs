// SPDX-License-Identifier: Apache-2.0
/** @file Gives the one right to start an attempt, and hands it to a new supervisor through a pipe that only the two of them hold. No other module does that. */

import { lstatSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { DELEGATION_MARKER, proxiesOutOfReach, proxiesWithPassword } from './agy-env.mjs';
import { isSignedIn, notSignedIn } from './agy-home.mjs';
import { binaryIdentity, resolve } from './agy-install.mjs';
import { presentProblem, writeGrant } from './grant.mjs';
import { objectsOf } from './job-supervisor.mjs';
import { channelsOf } from './notice-channels.mjs';
import { verdictProblem } from './precondition.mjs';
import { onDisk } from './private-folder.mjs';
import { spawnDetached } from './process.mjs';
import { refuse } from './refusal.mjs';
import { mayRelease } from './release-rule.mjs';
import { rememberLimits } from './remembered-limits.mjs';
import { NO_RIGHTS, exceeding, pathCovers } from './rights.mjs';
import { wouldFit } from './space.mjs';
import { areSealed } from './submission.mjs';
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

const BUILT = Object.freeze({ ...NO_RIGHTS, read: Object.freeze(['./']), write: Object.freeze(['./']), commands: true });

// What this program itself must be before it may give a right to start.
const unfitServer = ({ binding, confinement, isGuarded }, env) => {
  if (env[DELEGATION_MARKER]) return refuse('right_not_granted', 'A task of the agent cannot start another one.', 'Start it from outside of the running task.');
  if (!binding.ok) return binding;
  if (!isGuarded) return refuse('instance_unbound', 'The server was started in a way in which another program could load code into it.', 'Start it with node --disable-sigusr1 and without the variable NODE_OPTIONS.');
  return confinement.ok ? null : confinement;
};

// What a run can do until the later parts are built. Everything else is refused before the right to start is given.
const unbuilt = ({ effective, workspace, changes, commands }) => {
  const [right] = exceeding(effective, BUILT);
  if (right !== undefined) return refuse('capability_unavailable', `This version cannot give a task the right ${right} yet.`);
  if (effective.commands && commands.length === 0) return refuse('capability_unavailable', 'This version runs only commands that the request lists, and it lists none.', 'List them in the field commands, or set the right commands to false.');
  // WHY: a file that the task does not see would come back as a new one, whatever stands in its place in the project.
  if (!effective.write.every((entry) => effective.read.some((outer) => pathCovers(outer, entry)))) return refuse('invalid_request', 'A task can only change what it may also read.', 'Name the same files and folders in the right to read.');
  if (effective.read.length === 0 && (changes !== null || commands.length > 0)) return refuse('invalid_request', 'Changes are shown and commands run only in files that the task may read.', 'Name the right to read as well.');
  return effective.read.length > 0 && workspace === '' ? refuse('view_unavailable', 'The request names files but no project folder.') : null;
};

// WHY: agy takes a rule for a folder and one for a file alike. A folder that is named like a file would be open to it, and what it changed there would then count as outside of the right.
const misnamedIn = ({ workspace, effective }) => onDisk(() => {
  const entry = effective.write.find((one) => {
    const found = lstatSync(join(workspace, one).replace(/\/$/, ''), { throwIfNoEntry: false });
    return found !== undefined && found.isDirectory() !== one.endsWith('/');
  });
  if (entry === undefined) return null;
  return refuse('invalid_request', `The right to write names ${entry}, which is ${entry.endsWith('/') ? 'no' : 'a'} folder.`, 'Name a folder with a slash at the end, like src/, and a file without one.');
}, 'view_unavailable', 'A place that the task may change');

// What would stop the supervisor later, as far as the files and the environment show it. The supervisor looks at the rules of the user again.
const obstacleFor = (form, state, env) => {
  const { effective, workspace, task } = form;
  const [proxy] = proxiesWithPassword(env);
  if (proxy !== undefined) return refuse('proxy_unusable', `The variable ${proxy} holds a password or a user name, and agy would get it.`, 'Use a proxy address without them, for example a proxy on this machine.');
  const [far] = process.platform === 'darwin' ? proxiesOutOfReach(env) : [];
  if (far !== undefined) return refuse('proxy_unusable', `The variable ${far} names a proxy that agy cannot reach in its isolation on macOS.`, 'Use a proxy on this machine or one on port 443.');
  if (!isSignedIn(state)) return notSignedIn();
  const rules = effective.read.length > 0 ? closedToAgents(env.HOME ?? homedir(), workspace) : { ok: true };
  if (!rules.ok) return rules;
  const misnamed = misnamedIn(form);
  if (misnamed) return misnamed;
  const room = wouldFit(state, task.key, Object.values(objectsOf(form)));
  return room.ok ? null : room;
};

/**
 * Finds out whether a sealed request could start now. It writes nothing and starts nothing.
 *
 * @param {import('./submission.mjs').SealedForm} form - The sealed form.
 * @param {object} around - What surrounds the start.
 * @param {import('./discovery.mjs').ServerSituation} around.situation - The installation.
 * @param {import('./state-root.mjs').OpenState} around.state - The state.
 * @param {import('./precondition.mjs').Verdict | null} around.verdict - The independent verdict, where the installation demands one.
 * @param {Record<string, string | undefined>} around.env - The environment.
 * @param {number} around.moment - The time in milliseconds.
 * @returns {{ok: true, program: import('./grant.mjs').AgentProgram} | import('./refusal.mjs').Refusal} The program that would run, or the refusal.
 */
export const readyFor = (form, { situation, state, verdict, env, moment }) => {
  const unfit = unfitServer(situation, env) ?? unbuilt(form);
  if (unfit) return unfit;
  const { agyPath, verdictKeys } = situation.binding.instance;
  const program = programIn(env, agyPath);
  if (program === null) return refuse('agy_missing', 'No program of agy was found.');
  return obstacleFor(form, state, env) ?? verdictProblem(form, verdict, verdictKeys, moment) ?? { ok: true, program };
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
 * @param {import('./grant.mjs').Grant['texts']} job.texts - The texts of the task.
 * @param {import('./precondition.mjs').Verdict | null} [job.verdict] - The independent verdict, where the installation demands one.
 * @param {object} [port] - The connections to the outside.
 * @param {Record<string, string | undefined>} [port.env] - The environment.
 * @param {() => number} [port.now] - The clock in milliseconds.
 * @param {(grant: string, options: object) => ReturnType<typeof spawnSupervisor>} [port.spawn] - Starts the supervisor.
 * @param {Readonly<Record<string, import('./notice-channels.mjs').NoticeChannel>>} [port.channels] - The channels through which a notice counts.
 * @returns {Promise<{ok: true, pid: number} | import('./refusal.mjs').Refusal>} The number of the supervisor, or the refusal, after which nothing runs.
 */
export const startJob = async ({ situation, state, journal, form, texts, verdict = null }, { env = process.env, now = Date.now, spawn = spawnSupervisor, channels = channelsOf(situation.host) } = {}) => {
  const ready = readyFor(form, { situation, state, verdict, env, moment: now() });
  if (!ready.ok) return ready;
  if (!areSealed(form, texts)) return refuse('request_changed', 'The text is not the one that was prepared.');
  const { instance } = situation.binding;
  const remembered = rememberLimits(state, instance);
  if (!remembered.ok) return remembered;
  const changed = presentProblem(form, { instance, binding: state.instance, workspaces: situation.workspaces, remembered: remembered.limits });
  if (changed) return changed;

  const claimedAt = now();
  const noted = (kind, fields) => ({ record: { kind, form: form.digest, task: form.task.key, attempt: form.task.attempt, at: claimedAt, ...fields } });
  const claimed = onDisk(() => journal.append((look) => {
    if (!look.view.forms.some(({ digest }) => digest === form.digest)) return refuse('request_changed', 'The request was not prepared here.');
    // WHY: two attempts of one task can use the same conversation, and agy lets nobody else write there.
    if (look.view.runs.some(({ attempt, stage }) => attempt !== form.task.attempt && stage !== 'ended')) return refuse('task_busy', 'Another attempt of this task is still at work, or nobody knows how it ended.');
    const answer = mayRelease(form, RUN, look, { now: claimedAt, channels, approvalMs: instance.policy.approvalMs, verdict, verdictKeys: instance.verdictKeys });
    return answer.ok ? noted('release', { action: RUN }) : answer;
  }));
  if (!claimed.ok) return claimed;

  const { args } = situation;
  const started = await spawn(writeGrant({ args, form, texts, program: ready.program, memory: journal.memory() }), { env });
  if (started.error === undefined) return { ok: true, pid: started.pid };
  // Nobody else holds this right, so this program takes it and closes it.
  journal.append(() => noted('begun', { pid: process.pid, started: null }));
  journal.append(() => noted('ended', { outcome: 'refused', code: 'start_failed' }));
  return refuse('start_failed', `The supervisor could not start (${started.error}).`);
};
