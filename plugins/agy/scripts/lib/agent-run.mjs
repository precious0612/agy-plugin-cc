// SPDX-License-Identifier: Apache-2.0
/** @file Runs agy once: asks for its version and its rules, starts it, hands it the text, stops it by the rules and cleans up after it. No other module starts agy. */

import { mkdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { askAgent, versionIn } from './agent-questions.mjs';
import { agyEnv } from './agy-env.mjs';
import { binaryIdentity, sameIdentity } from './agy-install.mjs';
import { billingFacts, startupFacts } from './agy-signatures.mjs';
import { toolPath } from './agy-tools.mjs';
import { start } from './backend-print.mjs';
import { takeLog } from './redact-logs.mjs';
import { Refused } from './refusal.mjs';
import { isAsOrdered, isForeign, isSupported, rulesArgs, rulesFault, runArgs, settingsFor, versionArgs } from './run-rules.mjs';
import { createExclusive } from './state.mjs';
import { livenessVerdict, stopPlan } from './supervision.mjs';

const VERSION_MS = 10_000;
const NOTICE_BYTES = 1024 * 1024;
const MOST_PROCESSES = 1000;

/**
 * The folders of a run. agy can read `files` and `settings`, write only `out`, and not even see `check`. A task that may write can also change the copy of the project in `files`.
 *
 * @typedef {object} RunFolders
 * @property {string} folder - The folder that holds the others.
 * @property {string} files - The working folder of agy.
 * @property {string} settings - The settings of the run.
 * @property {string} out - What agy may write, apart from its own folder.
 * @property {string} temp - The folder for temporary files, inside `out`.
 * @property {string} log - The place for the raw log of agy, inside `out`.
 * @property {string} check - An empty folder for the self-check of the isolation.
 */

/**
 * Creates the folders of a run.
 *
 * @param {string} folder - The private folder of the run, empty before.
 * @returns {RunFolders} The folders.
 */
export const layOut = (folder) => {
  const at = Object.fromEntries(['files', 'settings', 'out', 'check'].map((name) => [name, join(folder, name)]));
  const temp = join(at.out, 'tmp');
  for (const path of [...Object.values(at), temp]) mkdirSync(path, { mode: 0o700 });
  return { folder, ...at, temp, log: join(at.out, 'agy.log') };
};

/**
 * What surrounds a run.
 *
 * @typedef {object} RunPort
 * @property {{setup: import('./agent-isolation.mjs').Launcher, run: import('./agent-isolation.mjs').Launcher}} isolation - The launchers of the isolation that was proven for this run.
 * @property {Record<string, string | undefined>} env - The surrounding environment, from which agy gets a few named values.
 * @property {() => 'go' | 'cancel' | 'lost'} ask - Asked before each step and during the run: whether it may go on, was cancelled, or lost its records or folders.
 * @property {(run: {pid: number, version: string}) => boolean} whenSpawned - Told once agy runs and before it gets the text. Any other answer than true ends the run without the text.
 * @property {() => void} whenReceived - Told once agy confirmed the text with its first step.
 * @property {(step: {index: number | null, tool: string, path: string | null}) => void} [whenStep] - Told of each message about a step with a tool of the run: its number, the tool and the path that it names.
 */

/**
 * What became of a run. `refused` and `cancelled` say that agy never got the text.
 *
 * `reached` tells how far agy came before that, in the words of `REACHED`. After a run, `foreign`
 * names the first tool with which it went beyond its rights, or is null; `writers` tells whether
 * every program of it is known to have ended, and `processes` names the ones that were met. `log` is
 * the masked log of agy, or null when it wrote none; the raw one is gone.
 *
 * @typedef {{state: 'refused' | 'cancelled' | 'lost', code: string, reached: import('./diagnosis.mjs').Reached, log: string | null} | {state: 'ran', log: string | null, reached: 'task', version: string, facts: object, stop: object | null, foreign: string | null, writers: 'stopped' | 'unproven', processes: object[], startup: object, billing: object}} RunReport
 */

/**
 * Tells whether every program of a run is known to have ended.
 *
 * WHY: a program is met only in a list in which agy stands as well. So after a list that could not be
 * read, or without any list that names agy, one that nobody met can still be writing.
 *
 * @param {import('./backend-print.mjs').PrintDrain} drain - What was found after the end of agy.
 * @returns {'stopped' | 'unproven'} The answer.
 */
export const writersAfter = ({ groupAliveAtEnd, survivors, wasListed, failures }) =>
  (groupAliveAtEnd === false && survivors.length === 0 && wasListed && failures.every(({ check }) => check !== 'census') ? 'stopped' : 'unproven');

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

const stepsFor = (trigger, { steps, startupSteps }) => {
  if (trigger === 'startup') return startupSteps;
  // WHY: a tool that a run must not use can send something at any moment, so nobody is asked to end first.
  return trigger === 'foreign_step' ? steps.slice(-1) : steps;
};

/**
 * Watches a run and stops it at the first rule that it breaks.
 *
 * @param {import('./backend-print.mjs').RunHandle} handle - The live run.
 * @param {import('./supervision.mjs').Bounds} limits - The bounds.
 * @param {{ask: RunPort['ask'], cwd: string, foreign: () => string | null}} port - Whether the run may go on, its working folder, and the first step that goes beyond its rights.
 * @returns {{look: () => void, end: () => Promise<import('./supervision.mjs').StopFact | null>}} Looks at once instead of at the next tick; and ends the watch and gives the stop, if there was one.
 */
const watched = (handle, limits, { ask, cwd, foreign }) => {
  const plan = stopPlan(limits);
  const spawnedAtMs = Date.parse(handle.startedAt);
  let [stop, stopping, last] = [null, null, null];

  const runStop = async (trigger, source, activity) => {
    stop = { trigger, source, phase: phaseOf(activity), promptSent: activity.promptSent, at: new Date().toISOString(), signals: [] };
    for (const step of stepsFor(trigger, plan)) {
      if (handle.activity().exited) break;
      const { sent, at } = await handle.deliver(step);
      stop.signals.push({ signal: step.signal, target: step.target, at, sent });
      await endOrGrace(handle.exit, step.graceMs);
    }
  };

  const triggerNow = (activity) => {
    if (foreign() !== null) return ['foreign_step', foreign()];
    if (activity.floodedBy !== null && !last.stop) return ['output_limit', activity.floodedBy];
    return [last.stop, last.stopSource];
  };

  const look = () => {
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
    const [trigger, source] = triggerNow(activity);
    if (!trigger || activity.exited) return;
    stopping = runStop(trigger, source, activity);
    // WHY: the end of the watch waits for the stop and reports its failure; without this handler a failed stop would end the program before agy has ended.
    stopping.catch(() => {});
  };

  const timer = setInterval(look, limits.cancelWatchMs);
  return {
    look,
    end: async () => {
      clearInterval(timer);
      await stopping;
      return stop;
    },
  };
};

const NOT_GOING_ON = Object.freeze({ cancel: { state: 'cancelled', code: 'cancelled' }, lost: { state: 'lost', code: 'records_lost' } });

const refused = (code) => ({ state: 'refused', code });

/**
 * Asks agy for its version and for the rules that hold for this run. No model is asked, and no word of the task leaves.
 *
 * @returns {Promise<{version: string} | {refusal: Omit<RunReport, 'log'>}>} The version, or why the run must not start and how far agy came.
 */
const questioned = async ({ program, folders, home, settings, limits }, { isolation, env, ask }) => {
  const endedAt = (reached, report) => ({ refusal: { ...report, reached } });
  const isUnchanged = () => sameIdentity(program.identity, binaryIdentity(program.path));
  const put = (launch, args, limitMs) => askAgent(program.path, args, { launch, env, cwd: folders.files, limitMs });
  const obstacle = () => (isUnchanged() ? NOT_GOING_ON[ask()] : refused('binary_changed'));

  const before = obstacle();
  if (before) return endedAt('nothing', before);
  const version = versionIn(await put(isolation.run, versionArgs(home.folder), VERSION_MS));
  if (version === null || !isSupported(version)) return endedAt('question', refused(version === null ? 'version_unknown' : 'version_too_old'));
  const between = obstacle();
  if (between) return endedAt('version', between);
  const path = join(folders.settings, 'rules.json');
  // The command that lists the rules is a slash command, which every run switches off.
  createExclusive(path, { ...settings, disableSlashCommands: false });
  const answer = await put(isolation.setup, rulesArgs({ home: home.folder, settings: path, log: folders.log }), limits.startup.boundMs);
  if (!answer.ok || rulesFault(answer.text, settings) !== null) return endedAt('version', refused(startupFacts(version, linesOf(answer.errors, 'stderr')).matches[0]?.failureClass ?? 'rights_unconfirmed'));
  const after = obstacle();
  return after ? endedAt('rules', after) : { version };
};

/**
 * Runs agy once with one text.
 *
 * Nothing is tried a second time. The program is compared with the one that was chosen before each
 * of its starts and before it gets the text, so a program that was exchanged gets nothing. The text
 * goes out only after agy itself has shown that it runs with exactly the rights of the task.
 *
 * @param {object} order - What to run.
 * @param {import('./grant.mjs').AgentProgram} order.program - The program, as it was chosen.
 * @param {string} order.text - The text; agy gets exactly this and nothing else in its message.
 * @param {RunFolders} order.folders - The folders of the run.
 * @param {import('./agy-home.mjs').AgyHome} order.home - The folder of agy.
 * @param {string} order.agent - The name of the agent file in it.
 * @param {readonly string[]} order.tools - The tools that the agent file names. A step with another one ends the run.
 * @param {readonly string[]} [order.writable] - The places in the copy of the project that the task may change.
 * @param {readonly string[]} [order.earlier] - The working folders of the earlier attempts of the same conversation.
 * @param {{model?: string, effort?: string, schema?: string | null, conversation?: string | null}} [order.chosen] - What the caller chose for agy, as `runArgs` takes it.
 * @param {import('./supervision.mjs').Bounds} order.limits - The bounds.
 * @param {RunPort} port - What surrounds the run.
 * @returns {Promise<RunReport>} What became of it. No program of the run is left, except the ones that the report names.
 */
export const runAgent = async ({ program, text, folders, home, agent, tools, writable = [], earlier = [], chosen = {}, limits }, { isolation, env: surrounding, ask, whenSpawned, whenReceived, whenStep = () => {} }) => {
  const env = agyEnv(surrounding, folders.temp);
  const settings = settingsFor([home.folder, home.signIn], writable);
  const homePrefix = surrounding.HOME ?? null;
  const paths = { settings: join(folders.settings, 'run.json'), log: folders.log };
  const withLog = (report) => ({ ...report, log: takeLog(folders.log, homePrefix) });
  const { version, refusal } = await questioned({ program, folders, home, settings, limits }, { isolation, env, ask });
  if (refusal) return withLog(refusal);

  const heard = { notices: '', processes: [], foreign: null, look: () => {} };
  const listen = (event) => {
    if (event.kind === 'notice' && heard.notices.length < NOTICE_BYTES) heard.notices += `${event.text}\n`;
    if (event.kind === 'ledger' && heard.processes.length < MOST_PROCESSES) heard.processes.push(event.entry);
    if (heard.foreign === null && isForeign(event, { version, files: folders.files, earlier, tools })) {
      heard.foreign = event.toolName ?? 'unknown';
      heard.look();
    }
    if (event.kind === 'step' && tools.includes(event.toolName)) whenStep({ index: event.index, tool: event.toolName, path: toolPath(version, event.toolName, event.parameters) });
  };
  createExclusive(paths.settings, settings);
  const order = { program, version, args: runArgs({ home: home.folder, ...paths, agent, printTimeout: limits.printTimeout, chosen }), cwd: folders.files, env, text, homePrefix, limits };
  // A cancel can come while agy starts, so the question is asked again when nothing but the text is left to do.
  const heldBack = (first) => (isAsOrdered(first, { agent, cwd: folders.files }) ? NOT_GOING_ON[ask()]?.code ?? null : 'rights_unconfirmed');
  const started = await start(order, listen, { launch: isolation.run, whenSpawned, heldBack, whenReceived }).catch((error) => {
    if (error instanceof Refused) return { problem: error.refusal.code };
    throw error;
  });
  if (started.problem) return withLog({ ...refused(started.problem), reached: 'rules' });

  const watch = watched(started, limits, { ask, cwd: folders.files, foreign: () => heard.foreign });
  heard.look = watch.look;
  const facts = await started.facts.finally(() => watch.end());
  const stop = await watch.end();
  const log = takeLog(folders.log, homePrefix);
  return {
    state: 'ran',
    reached: 'task',
    log,
    version: facts.agyVersion,
    facts,
    stop,
    foreign: heard.foreign,
    writers: writersAfter(facts.drain),
    processes: heard.processes,
    startup: startupFacts(facts.agyVersion, [...linesOf(heard.notices, 'stderr'), ...linesOf(log, 'log')]),
    billing: billingFacts(facts.agyVersion, linesOf(heard.notices, 'stderr'), facts.agyError),
  };
};
