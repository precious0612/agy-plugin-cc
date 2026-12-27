// SPDX-License-Identifier: Apache-2.0
/** @file Uses the right to start one attempt: takes it once, checks that it still holds, lets agy run, and notes in the journal how far it got and how it ended. */

import { mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import process from 'node:process';
import { layOut, runAgent } from './agent-run.mjs';
import { openHome } from './agy-home.mjs';
import { classify } from './outcome.mjs';
import { isStale, presentProblem } from './grant.mjs';
import { openJournal } from './journal.mjs';
import { storedOrNull } from './path-trust.mjs';
import { ofDisk } from './private-folder.mjs';
import { VIEW_LIMITS, takeView } from './project-view.mjs';
import { rememberedLimits } from './remembered-limits.mjs';
import { LIST, PROJECT, TOOLS, agentOf } from './run-rules.mjs';
import { openState } from './state-root.mjs';
import { bounds } from './supervision.mjs';
import { addObject, sealObject } from './task-objects.mjs';
import { RUN } from './task-records.mjs';
import { closedToAgents } from './user-rules.mjs';

const MIB = 1024 * 1024;
const SECOND = 1000;

// What agy may write, and what is kept of its answer. Both are upper sizes that count against the limits of the installation until the real ones are known.
const RUN_FOLDER = Object.freeze({ area: 'work', class: 'run', shape: 'tree', bytes: 32 * MIB, entries: 1000 });
const ANSWER = Object.freeze({ area: 'state', class: 'exchange', shape: 'file', bytes: 64 * MIB, entries: 1 });

const readsFiles = ({ effective }) => effective.read.length > 0;

const roomFor = (form) => (readsFiles(form) ? { ...RUN_FOLDER, bytes: RUN_FOLDER.bytes + VIEW_LIMITS.bytes, entries: RUN_FOLDER.entries + VIEW_LIMITS.files } : RUN_FOLDER);

/**
 * Finds the bounds of a run. The caller of a task can make its time shorter, never longer.
 *
 * @param {import('./submission.mjs').SealedForm} form - The sealed form.
 * @returns {import('./supervision.mjs').Bounds} The bounds.
 */
export const boundsOf = ({ limits }) => bounds('task', 'task-read-only', { platform: process.platform, shorter: limits.seconds === undefined ? {} : { classCapMs: limits.seconds * SECOND } });

// The time of the claim stands in the journal, below the head that the server handed over. Without a readable journal there is no claim.
const claimIn = (look, { task }) => (look.ok ? look.records.find(({ kind, action, attempt }) => kind === 'release' && action === RUN && attempt === task.attempt)?.at : undefined) ?? Infinity;

const STOP_CODES = Object.freeze({ startup: 'startup_timeout', root_vanished: 'records_lost', workspace_removed: 'folder_lost' });

/**
 * Names how a run ended, for its last record.
 *
 * A stop after the result does not take the result back, so such a run ends as its result says.
 *
 * @param {import('./agent-run.mjs').RunReport} report - What became of the run.
 * @returns {{outcome: 'completed' | 'failed' | 'cancelled' | 'stopped' | 'refused', code: string}} The end.
 */
export const endOf = (report) => {
  if (report.state !== 'ran') return { outcome: report.state === 'cancelled' ? 'cancelled' : 'refused', code: report.code };
  const { stop, facts, foreign } = report;
  // WHY: such a step can be read after agy gave its result or ended, when no stop is noted for it any more.
  if (foreign !== null) return { outcome: 'stopped', code: 'foreign_step' };
  if (stop && stop.phase !== 'after_result') return stop.trigger === 'cancel' ? { outcome: 'cancelled', code: 'cancelled' } : { outcome: 'stopped', code: STOP_CODES[stop.trigger] ?? stop.trigger };
  if (facts.pluginStop) return { outcome: facts.pluginStop.reason === 'cancelled' ? 'cancelled' : 'refused', code: facts.pluginStop.reason };
  // How a stopped agy exits is the work of the stop and says nothing about its result.
  const { state, failureClass } = classify(stop ? { ...facts, exit: { code: 0, signal: null } } : facts, { schema: null });
  return state === 'completed' ? { outcome: 'completed', code: 'ok' } : { outcome: 'failed', code: failureClass };
};

/**
 * Puts the copy of the project and the list of its files into the working folder of agy.
 *
 * @param {import('./submission.mjs').SealedForm} form - The sealed form.
 * @param {string} files - The working folder.
 * @param {Record<string, string | undefined>} env - The surrounding environment.
 * @returns {ReturnType<typeof takeView>} What the copy holds and what stayed out, or the refusal.
 */
const copyProject = async ({ workspace, effective, named }, files, env) => {
  const rules = closedToAgents(env.HOME ?? homedir(), workspace);
  if (!rules.ok) return rules;
  const target = join(files, PROJECT);
  mkdirSync(target, { mode: 0o700 });
  const view = await takeView(workspace, { read: effective.read, named, extensions: false, closed: rules.closed }, { target, env });
  if (view.ok) writeFileSync(join(files, LIST), view.manifest.files.map(({ path }) => `${path}\n`).join(''), { mode: 0o600 });
  return view;
};

/**
 * Puts everything in place that agy finds at its start, and proves the isolation for exactly these places.
 *
 * @returns {Promise<{ok: true, order: object, isolation: import('./agent-isolation.mjs').Isolation, given: object} | import('./refusal.mjs').Refusal>} The parts of the run, and what the model service can get to see; or the refusal, after which nothing starts.
 */
const prepareRun = async ({ form, program }, folder, { state, isolate, env }) => {
  const folders = layOut(folder);
  const { key, attempt } = form.task;
  const hasProject = readsFiles(form);
  const view = hasProject ? await copyProject(form, folders.files, env) : { ok: true, manifest: null };
  if (!view.ok) return view;
  const agent = agentOf({ attempt, files: folders.files, hasProject });
  const opened = openHome(state, key, agent);
  if (!opened.ok) return opened;
  const { home } = opened;
  const reserved = [storedOrNull(env.HOME ?? homedir()), dirname(state.folder)];
  const isolation = await isolate({ program: program.path, folders, home, stateFolder: state.folder, reserved });
  if (!isolation.ok) return isolation;
  return {
    ok: true,
    order: { program, folders, home, agent: agent.name, tools: TOOLS },
    isolation,
    given: { text: form.input.text, instructions: agent.text, tools: TOOLS, project: view.manifest, isolation: { provider: isolation.provider, limits: isolation.limits } },
  };
};

/**
 * Uses a grant.
 *
 * The first record takes the right for this program alone, so whoever comes second with the same
 * grant does nothing. Whatever ends the attempt after that is noted, and nothing is tried again.
 *
 * @param {Readonly<import('./grant.mjs').Grant>} grant - The grant.
 * @param {object} port - What this program found out by itself.
 * @param {import('./discovery.mjs').ServerSituation} port.situation - The installation, found again from the start arguments.
 * @param {(places: import('./agent-isolation.mjs').RunPlaces) => Promise<import('./agent-isolation.mjs').Isolation>} port.isolate - Proves the isolation for one run and gives its launchers.
 * @param {Record<string, string | undefined>} port.env - The surrounding environment.
 * @param {(form: import('./submission.mjs').SealedForm) => import('./supervision.mjs').Bounds} [port.boundsFor] - The bounds of a run.
 * @param {() => number} [port.now] - The clock in milliseconds.
 * @returns {Promise<{isUsed: boolean, outcome?: string, code: string}>} The end that was noted; or, for a grant that was not used, why not.
 */
export const supervise = async ({ form, text, program, memory }, { situation, isolate, env, boundsFor = boundsOf, now = Date.now }) => {
  const unused = ({ code }) => ({ isUsed: false, code });
  if (!situation.binding.ok) return unused(situation.binding);
  const { instance } = situation.binding;
  const { workspaces } = situation;
  const opened = openState(instance, { workspaces, create: false });
  if (!opened.ok) return unused(opened);
  const { state } = opened;
  const journal = openJournal(state, form.task.key, { memory });
  const { key: task, attempt } = form.task;
  const note = (kind, fields = {}) => journal.append(() => ({ record: { kind, form: form.digest, task, attempt, at: now(), ...fields } }));

  const begun = note('begun', { pid: process.pid });
  if (!begun.ok) return unused(begun);

  const ended = (outcome, code) => {
    const noted = note('ended', { outcome, code });
    return { isUsed: true, outcome, code: noted.ok ? code : 'end_not_recorded' };
  };
  const ask = () => {
    const look = journal.look();
    if (!look.ok) return 'lost';
    return look.view.cancelled.includes(attempt) ? 'cancel' : 'go';
  };

  try {
    if (isStale(claimIn(journal.look(), form), now())) return ended('refused', 'start_expired');
    const remembered = rememberedLimits(state, instance);
    if (!remembered.ok) return ended('refused', remembered.code);
    const changed = presentProblem(form, { instance, binding: state.instance, workspaces, remembered: remembered.limits });
    if (changed) return ended('refused', changed.code);

    // WHY: room for the answer is taken first. A shortage then refuses the start, instead of losing what the model has already said.
    const answer = addObject(state, journal, { ...ANSWER, path: `answer-${attempt}.json` }, { now });
    if (!answer.ok) return ended('refused', answer.code);
    const folder = addObject(state, journal, { ...roomFor(form), path: `run-${attempt}` }, { now });
    const ready = folder.ok ? await prepareRun({ form, program }, folder.path, { state, isolate, env }) : folder;
    const report = ready.ok ? await runAgent({ ...ready.order, text, limits: boundsFor(form) }, {
      isolation: ready.isolation,
      env,
      ask,
      whenSpawned: ({ pid, version }) => note('spawned', { pid, version }).ok,
      whenReceived: () => note('received', { bytes: form.input.text.bytes, digest: form.input.text.sha256 }),
    }) : { state: 'refused', code: ready.code, reason: ready.reason, remedy: ready.remedy };
    const end = endOf(report);
    // WHY: a folder in which something may still write has no final content, so it stays open.
    if (folder.ok && (report.state !== 'ran' || report.writers === 'stopped')) sealObject(state, journal, folder.object, { now });
    const kept = keepAnswer(state, journal, answer, { version: 1, end, given: ready.given ?? null, report }, now);
    return kept.ok ? ended(end.outcome, end.code) : ended('failed', 'answer_not_kept');
  } catch (error) {
    ended('failed', 'supervisor_error');
    throw error;
  }
};

const keepAnswer = (state, journal, { object, path }, content, now) => {
  try {
    writeFileSync(path, `${JSON.stringify(content)}\n`);
  } catch (error) {
    return ofDisk(error);
  }
  return sealObject(state, journal, object, { now });
};
