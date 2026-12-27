// SPDX-License-Identifier: Apache-2.0
/** @file Uses the right to start one attempt: takes it once, checks that it still holds, lets agy run, and notes in the journal how far it got and how it ended. */

import { writeFileSync } from 'node:fs';
import process from 'node:process';
import { runAgent } from './agent-run.mjs';
import { classify } from './outcome.mjs';
import { isStale, presentProblem } from './grant.mjs';
import { openJournal } from './journal.mjs';
import { ofDisk } from './private-folder.mjs';
import { refuse } from './refusal.mjs';
import { rememberedLimits } from './remembered-limits.mjs';
import { openState } from './state-root.mjs';
import { bounds } from './supervision.mjs';
import { addObject, sealObject } from './task-objects.mjs';
import { RUN } from './task-records.mjs';

const MIB = 1024 * 1024;
const SECOND = 1000;

// What agy may write, and what is kept of its answer. Both are upper sizes that count against the limits of the installation until the real ones are known.
const RUN_FOLDER = Object.freeze({ area: 'work', class: 'run', shape: 'tree', bytes: 32 * MIB, entries: 1000 });
const ANSWER = Object.freeze({ area: 'state', class: 'exchange', shape: 'file', bytes: 64 * MIB, entries: 1 });

/**
 * The isolation in which agy runs.
 *
 * @typedef {object} Isolation
 * @property {() => Promise<{ok: true} | import('./refusal.mjs').Refusal>} check - Proves right before the start that the isolation holds.
 * @property {import('./agent-run.mjs').RunPort['launch']} launch - Starts a program in it.
 */

/** The isolation of the product. It proves nothing yet, so nothing starts. */
export const NO_ISOLATION = Object.freeze({
  check: async () => refuse('confinement_unavailable', 'This version cannot confine the agent yet, so it does not start.'),
  launch: () => {
    throw new Error('Nothing starts without an isolation.');
  },
});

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
  const { stop, facts } = report;
  if (stop && stop.phase !== 'after_result') return stop.trigger === 'cancel' ? { outcome: 'cancelled', code: 'cancelled' } : { outcome: 'stopped', code: STOP_CODES[stop.trigger] ?? stop.trigger };
  if (facts.pluginStop) return { outcome: facts.pluginStop.reason === 'cancelled' ? 'cancelled' : 'refused', code: facts.pluginStop.reason };
  // How a stopped agy exits is the work of the stop and says nothing about its result.
  const { state, failureClass } = classify(stop ? { ...facts, exit: { code: 0, signal: null } } : facts, { schema: null });
  return state === 'completed' ? { outcome: 'completed', code: 'ok' } : { outcome: 'failed', code: failureClass };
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
 * @param {Isolation} port.isolation - The isolation.
 * @param {Record<string, string | undefined>} port.env - The environment from which the one of agy is built.
 * @param {(form: import('./submission.mjs').SealedForm) => import('./supervision.mjs').Bounds} [port.boundsFor] - The bounds of a run.
 * @param {() => number} [port.now] - The clock in milliseconds.
 * @returns {Promise<{isUsed: boolean, outcome?: string, code: string}>} The end that was noted; or, for a grant that was not used, why not.
 */
export const supervise = async ({ form, text, program, memory }, { situation, isolation, env, boundsFor = boundsOf, now = Date.now }) => {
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
    const proof = await isolation.check();
    if (!proof.ok) return ended('refused', proof.code);

    const folder = addObject(state, journal, { ...RUN_FOLDER, path: `run-${attempt}` }, { now });
    if (!folder.ok) return ended('refused', folder.code);
    const report = await runAgent({ program, text, folder: folder.path, limits: boundsFor(form) }, {
      launch: isolation.launch,
      env,
      ask,
      whenSpawned: ({ pid, version }) => note('spawned', { pid, version }).ok,
      whenReceived: () => note('received', { bytes: form.input.text.bytes, digest: form.input.text.sha256 }),
    });
    const end = endOf(report);
    const kept = keepAnswer(state, journal, { attempt, report, end, now });
    // WHY: a folder in which something may still write has no final content, so it stays open.
    if (report.state !== 'ran' || report.writers === 'stopped') sealObject(state, journal, folder.object, { now });
    return kept.ok ? ended(end.outcome, end.code) : ended('failed', 'answer_not_kept');
  } catch (error) {
    ended('failed', 'supervisor_error');
    throw error;
  }
};

const keepAnswer = (state, journal, { attempt, report, end, now }) => {
  if (report.state !== 'ran') return { ok: true };
  const answer = addObject(state, journal, { ...ANSWER, path: `answer-${attempt}.json` }, { now });
  if (!answer.ok) return answer;
  try {
    writeFileSync(answer.path, `${JSON.stringify({ version: 1, end, report })}\n`);
  } catch (error) {
    return ofDisk(error);
  }
  return sealObject(state, journal, answer.object, { now });
};
