// SPDX-License-Identifier: Apache-2.0
/** @file Runs agy once: asks for its version, starts it, hands it the text, stops it by the rules and cleans up after it. No other module starts agy. */

import { mkdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { toLogFacts } from './agy-events.mjs';
import { binaryIdentity, probeVersion, sameIdentity } from './agy-install.mjs';
import { billingFacts, startupFacts } from './agy-signatures.mjs';
import { AdapterError } from './backend-error.mjs';
import { start } from './backend-print.mjs';
import { maskLog } from './redact-logs.mjs';
import { livenessVerdict, stopPlan } from './supervision.mjs';

const PROFILE = 'task-read-only';
const FILES = 'files';
const NOTICE_BYTES = 1024 * 1024;
const MOST_PROCESSES = 1000;

/**
 * What surrounds a run.
 *
 * @typedef {object} RunPort
 * @property {(command: string, args: string[], options: object) => import('node:child_process').ChildProcess} launch - Starts a program inside the isolation, as the leader of its own process group.
 * @property {Record<string, string | undefined>} env - The environment from which the one of agy is built.
 * @property {() => 'go' | 'cancel' | 'lost'} ask - Asked before each step and during the run: whether it may go on, was cancelled, or lost its records or folders.
 * @property {(run: {pid: number, version: string}) => boolean} whenSpawned - Told once agy runs and before it gets the text. Any other answer than true ends the run without the text.
 * @property {() => void} whenReceived - Told once agy confirmed the text with its first step.
 */

/**
 * What became of a run. `refused` and `cancelled` say that agy never got the text.
 *
 * After a run, `writers` tells whether every program of it is known to have ended, and `processes`
 * names the ones that were met.
 *
 * @typedef {{state: 'refused' | 'cancelled' | 'lost', code: string} | {state: 'ran', version: string, facts: object, stop: object | null, writers: 'stopped' | 'unproven', processes: object[], startup: object, billing: object}} RunReport
 */

const writersAfter = ({ groupAliveAtEnd, survivors, finalCensus }) => (groupAliveAtEnd === false && survivors.length === 0 && finalCensus.isRead ? 'stopped' : 'unproven');

const linesOf = (text, source) => (text ?? '').split('\n').filter((line) => line.trim() !== '').map((line) => ({ source, text: line }));

const isFolder = (path) => statSync(path, { throwIfNoEntry: false })?.isDirectory() === true;

// Waits for the end of agy or for a grace, whichever comes first. A left timer would hold the program open.
const endOrGrace = (exit, graceMs) => new Promise((done) => {
  const timer = setTimeout(done, graceMs);
  exit.then(() => {
    clearTimeout(timer);
    done();
  });
});

const phaseOf = ({ resultAtMs, promptSent }) => {
  if (resultAtMs !== null) return 'after_result';
  return promptSent ? 'after_prompt' : 'before_prompt';
};

/**
 * Watches a run and stops it at the first rule that it breaks.
 *
 * @param {import('./backend-print.mjs').RunHandle} handle - The live run.
 * @param {import('./supervision.mjs').Bounds} limits - The bounds.
 * @param {{ask: RunPort['ask'], cwd: string}} port - Whether the run may go on, and its working folder.
 * @returns {{end: () => Promise<import('./supervision.mjs').StopFact | null>}} Ends the watch and gives the stop, if there was one.
 */
const watched = (handle, limits, { ask, cwd }) => {
  const plan = stopPlan(process.platform, limits);
  const spawnedAtMs = Date.parse(handle.startedAt);
  let [stop, stopping, last] = [null, null, null];

  const runStop = async (trigger, source, activity) => {
    stop = { trigger, source, phase: phaseOf(activity), promptSent: activity.promptSent, at: new Date().toISOString(), signals: [] };
    for (const step of trigger === 'startup' ? plan.startupSteps : plan.steps) {
      if (handle.activity().exited) break;
      const { sent, at } = await handle.deliver(step);
      stop.signals.push({ signal: step.signal ?? 'taskkill', target: step.target, at, sent });
      await endOrGrace(handle.exit, step.graceMs);
    }
  };

  const tick = () => {
    if (stopping) return;
    const activity = handle.activity();
    const answer = ask();
    last = livenessVerdict({
      ...activity,
      bounds: limits,
      agyAlive: !activity.exited,
      spawnedAtMs,
      quietSinceMs: last ? last.quietSinceMs : spawnedAtMs,
      roots: { records: answer !== 'lost', folder: isFolder(cwd) },
      cancelRequested: answer === 'cancel',
      suspension: last?.suspension ?? null,
    }, Date.now());
    const [trigger, source] = activity.floodedBy !== null && !last.stop ? ['output_limit', activity.floodedBy] : [last.stop, last.stopSource];
    if (!trigger || activity.exited) return;
    stopping = runStop(trigger, source, activity);
    // WHY: the end of the watch waits for the stop and reports its failure; without this handler a failed stop would end the program before agy has ended.
    stopping.catch(() => {});
  };

  const timer = setInterval(tick, limits.cancelWatchMs);
  return {
    end: async () => {
      clearInterval(timer);
      await stopping;
      return stop;
    },
  };
};

const NOT_GOING_ON = Object.freeze({ cancel: { state: 'cancelled', code: 'cancelled' }, lost: { state: 'lost', code: 'records_lost' } });

/**
 * Runs agy once with one text.
 *
 * Nothing is tried a second time. The program is compared with the one that was chosen before each
 * of its two starts and before it gets the text, so a program that was exchanged gets nothing.
 *
 * @param {object} order - What to run.
 * @param {import('./grant.mjs').AgentProgram} order.program - The program, as it was chosen.
 * @param {string} order.text - The text; agy gets exactly this and nothing else.
 * @param {string} order.folder - The private folder of the run, empty before.
 * @param {import('./supervision.mjs').Bounds} order.limits - The bounds.
 * @param {RunPort} port - What surrounds the run.
 * @returns {Promise<RunReport>} What became of it. No program of the run is left, except the ones that the report names.
 */
export const runAgent = async ({ program, text, folder, limits }, { launch, env, ask, whenSpawned, whenReceived }) => {
  const cwd = join(folder, FILES);
  mkdirSync(cwd, { mode: 0o700 });
  const refused = (code) => ({ state: 'refused', code });
  if (!sameIdentity(program.identity, binaryIdentity(program.path))) return refused('binary_changed');
  const before = NOT_GOING_ON[ask()];
  if (before) return before;
  const probe = await probeVersion(program, { env, cwd, launch });
  if (!probe.ok) return refused('version_unknown');
  const between = NOT_GOING_ON[ask()];
  if (between) return between;

  const heard = { notices: '', processes: [] };
  const listen = (event) => {
    if (event.kind === 'notice' && heard.notices.length < NOTICE_BYTES) heard.notices += `${event.text}\n`;
    if (event.kind === 'ledger' && heard.processes.length < MOST_PROCESSES) heard.processes.push(event.entry);
  };
  const order = {
    permissionProfile: PROFILE, cwd, addDirs: [], schemaPath: null, resume: null, model: null, effort: null,
    settingsPath: join(folder, 'settings.json'), logPath: join(folder, 'agy.log'), printTimeout: limits.printTimeout, supervision: limits, turnText: text,
    installation: { candidate: program, identity: program.identity, version: probe.version },
  };
  // A cancel can come while agy starts, so the question is asked again when nothing but the text is left to do.
  const heldBack = (run) => (whenSpawned(run) ? NOT_GOING_ON[ask()]?.code ?? null : 'not_recorded');
  const started = await start(order, listen, { env, launch, heldBack, whenReceived }).catch((error) => {
    if (error instanceof AdapterError) return { problem: error.reason ?? 'start_failed' };
    throw error;
  });
  if (started.problem) return refused(started.problem);

  const watch = watched(started, limits, { ask, cwd });
  const facts = await started.facts.finally(() => watch.end());
  const stop = await watch.end();
  const log = maskLog(folder, env.HOME ?? null);
  return {
    state: 'ran',
    version: facts.agyVersion,
    facts: { ...facts, logFacts: log === null ? null : toLogFacts(log, facts.agyVersion) },
    stop,
    writers: writersAfter(facts.drain),
    processes: heard.processes,
    startup: startupFacts(facts.agyVersion, [...linesOf(heard.notices, 'stderr'), ...linesOf(log, 'log')]),
    billing: billingFacts(facts.agyVersion, linesOf(heard.notices, 'stderr'), facts.agyError),
  };
};
