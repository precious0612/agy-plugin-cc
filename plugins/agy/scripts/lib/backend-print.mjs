// SPDX-License-Identifier: Apache-2.0
/** @file Realizes the backend port with agy print mode: flags, settings overlay, spawn, line decoding, census and drain. */

import process from 'node:process';
import { createInterface } from 'node:readline';
import { agyEnv } from './agy-env.mjs';
import { encodeTurn as encodeUserEvent, noticeOf, toEvent, toFacts } from './agy-events.mjs';
import { binaryIdentity, candidates, probeVersion, sameIdentity } from './agy-install.mjs';
import { readUserLists } from './agy-inventory.mjs';
import { confirm, hasOverlay, hasProfile, overlay, profileArgv } from './agy-profiles.mjs';
import { startupFacts } from './agy-signatures.mjs';
import { commandTool } from './agy-tools.mjs';
import { AdapterError } from './backend-error.mjs';
import { census, groupAlive, identity, killTreeIfSame, signalGroup, signalGroupIfSame, spawnDetached } from './process.mjs';
import { redact } from './redact.mjs';
import { createExclusive } from './state.mjs';
import { bounds, containmentPlan, ledgerAdditions, liveToolCount } from './supervision.mjs';

export { AdapterError };

/** What print mode offers to the job classes. */
export const CAPABILITIES = Object.freeze({
  transport: 'print',
  settingsOverlay: true,
  outputSchema: true,
  resume: 'conversation-flag',
  protocolCancel: false,
  permissionRequests: false,
  slashExpansionFlag: true,
});

/**
 * The drain report that `start` places in the RunFacts of a run, which the worker keeps in `state.json` and `drain.json`.
 *
 * The containment fields follow `import('./state-containment.mjs').DrainRecord`.
 *
 * @typedef {object} PrintDrain
 * @property {boolean} groupChecked - Whether the adapter checked agy's process group; false on Windows.
 * @property {boolean | null} groupAliveAfterExit - Whether a member of agy's group lived after the exit; null without a check.
 * @property {import('./backend-print-stop.mjs').SignalRecord[]} signals - The containment signals of the drain with their times.
 * @property {boolean | null} groupAliveAtEnd - Whether a member of agy's group lived after the drain; null without a check.
 * @property {boolean} pipesClosed - Whether both pipes closed within the pipe bound.
 * @property {'natural' | 'stop'} end - A natural end, which waits for the recorded groups first, or a stop, which contains at once.
 * @property {import('./state-containment.mjs').LedgerEntry[]} survivors - The recorded processes still alive after the final census.
 * @property {{at: string, liveMembers: number}} finalCensus - The final census of the recorded processes.
 * @property {object[]} failures - The failed signals and census reads with their reasons.
 * @property {string} completedAt - When containment ended, in ISO 8601.
 */

/**
 * The supervision view of a live run that the worker reads at each tick, times in milliseconds since the epoch.
 *
 * @typedef {object} RunActivity
 * @property {import('./supervision.mjs').OpenStep[]} openSteps - The steps whose last state is neither DONE nor ERROR.
 * @property {number} liveToolProcesses - The live tool processes of the open command steps at the newest census.
 * @property {number | null} lastEventAtMs - The receive time of the newest stdout event.
 * @property {number} eventCount - The count of stdout events.
 * @property {number | null} initAtMs - The receive time of the init event.
 * @property {number | null} userInputAtMs - The receive time of the `user_input` step.
 * @property {number | null} resultAtMs - The receive time of the result event.
 * @property {boolean} signInPrompt - Whether stderr showed a sign-in prompt before the `user_input` step.
 * @property {boolean} promptSent - Whether the adapter wrote the user event.
 * @property {boolean} exited - Whether agy exited.
 */

/**
 * The options of `start` that tests and other adapters set.
 *
 * @typedef {object} StartOptions
 * @property {(version: string, line: string) => boolean} [signInPrompt] - Judges whether a stderr line before the turn is a sign-in prompt; the signature table of the agy version when absent.
 */

const POSIX = process.platform !== 'win32';
const POLL_MS = 50;

/**
 * Builds the agy argv of a print-mode run from its RunSpec.
 *
 * The argv carries no prompt text, never `--mode auto`, `--dangerously-skip-permissions` or
 * `--continue`, and always `--disable-slash-commands`. The permission profile adds the flags that
 * it pins, such as the mode of a write task. Only a profile with an overlay passes `--settings`.
 *
 * @param {import('./backend.mjs').RunSpec} runSpec - The RunSpec.
 * @returns {string[]} The agy arguments.
 */
export const buildArgv = (runSpec) => [
  '--input-format',
  'stream-json',
  '--output-format',
  'stream-json',
  ...(hasOverlay(runSpec.permissionProfile) ? ['--settings', runSpec.settingsPath] : []),
  ...(runSpec.schemaPath ? ['--json-schema', runSpec.schemaPath] : []),
  '--disable-slash-commands',
  ...profileArgv(runSpec.permissionProfile, runSpec),
  '--print-timeout',
  runSpec.printTimeout,
  '--log-file',
  runSpec.logPath,
  ...runSpec.addDirs.flatMap((dir) => ['--add-dir', dir]),
  ...(runSpec.model ? ['--model', runSpec.model] : []),
  ...(runSpec.resume ? ['--conversation', runSpec.resume] : []),
];

/**
 * Encodes the stdin text of a run, so the worker can record it before the spawn.
 *
 * @param {import('./backend.mjs').RunSpec} runSpec - The RunSpec.
 * @returns {string} The one stream-json user event with its line break.
 */
export const encodeTurn = (runSpec) => encodeUserEvent(runSpec.turnText);

/**
 * Builds the settings overlay of a run from its permission profile and the user's lists.
 *
 * The preflight hands over the user's lists of the read that yields the inheritance record; a run
 * without them reads the user's lists here.
 *
 * @param {import('./backend.mjs').RunSpec} runSpec - The RunSpec.
 * @param {Record<string, string | undefined>} env - The environment of the worker.
 * @returns {object | null} The overlay that `--settings` applies to the session only, or null for a write task.
 * @throws {AdapterError} When the profile is unknown or the user's settings file cannot be read.
 */
export const settingsOverlay = (runSpec, env) => {
  if (!hasProfile(runSpec.permissionProfile)) {
    throw new AdapterError('capability_missing', `The permission profile ${runSpec.permissionProfile} is not available.`);
  }
  return overlay(runSpec.permissionProfile, runSpec.userLists ?? readUserLists(env), runSpec);
};

/**
 * Tells whether a tool is the command tool of an agy version.
 *
 * @param {string} version - The agy version of the run.
 * @param {string | null} toolName - The canonical tool name of a step.
 * @returns {boolean} True for the command tool.
 */
export const isCommandTool = (version, toolName) => Boolean(toolName) && toolName === commandTool(version);

const signatureSignInPrompt = (version, text) => startupFacts(version, [{ source: 'stderr', text }]).stopNow;

const unavailable = (message) => Object.assign(new AdapterError('preparation_failed', message), { reason: 'agy_unavailable' });

/**
 * Picks the first agy installation whose version probe answers, with the identity of its binary before the probe.
 *
 * The first candidate that prints a bare version is the installation, as in setup's resolution. A
 * version below the supported minimum still runs; setup names it in a warning.
 *
 * @param {Record<string, string | undefined>} env - The environment of the caller.
 * @returns {{candidate: object, identity: import('./agy-install.mjs').BinaryIdentity | null, version: string}} The installation.
 * @throws {AdapterError} With `preparation_failed` and the reason `agy_unavailable` when no candidate answers.
 */
export const pickInstallation = (env) => {
  const found = candidates(env);
  const reasons = [];
  for (const candidate of found) {
    const binary = binaryIdentity(candidate.path);
    const probe = probeVersion(candidate, env);
    if (probe.ok) {
      return Object.freeze({
        candidate: Object.freeze({ ...candidate, prefix: Object.freeze(candidate.prefix) }),
        identity: Object.freeze(binary),
        version: probe.version,
      });
    }
    reasons.push(probe.reason);
  }
  const detail = reasons.length > 0 ? ` ${reasons.join('; ')}.` : '';
  throw unavailable(`No usable agy installation was found.${detail}`);
};

/**
 * Checks that the selected executable still matches its identity at version selection.
 *
 * @param {ReturnType<typeof pickInstallation>} installation - The selected installation.
 * @throws {AdapterError} When the binary changed before spawn.
 */
export const checkInstallation = ({ candidate, identity }) => {
  if (!sameIdentity(identity, binaryIdentity(candidate.path))) {
    throw Object.assign(new AdapterError('profile_unconfirmed', 'The agy binary changed after installation selection.'), { reason: 'binary_changed' });
  }
};

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const deferred = () => {
  const handlers = {};
  const promise = new Promise((resolve) => {
    handlers.resolve = resolve;
  });
  return { promise, resolve: (value) => handlers.resolve(value) };
};

const settlesWithin = (promise, boundMs) =>
  new Promise((resolve) => {
    // PERF: the bound timer is cleared once the promise settles, so it never holds the worker open.
    const timer = setTimeout(() => resolve(false), boundMs);
    promise.then(() => {
      clearTimeout(timer);
      resolve(true);
    });
  });

const iso = (ms = Date.now()) => new Date(ms).toISOString();

const IDENTITY_READS = 3;

const identityWithRetry = async (pid, left = IDENTITY_READS) => {
  const found = await identity(pid);
  if (found || left <= 1) return found;
  await delay(POLL_MS);
  return identityWithRetry(pid, left - 1);
};

const isoOrNull = (ms) => (ms === null ? null : iso(ms));

/**
 * Names the class of an agy process for its environment: the job kind, or the task profile.
 *
 * @param {import('./backend.mjs').RunSpec} runSpec - The RunSpec.
 * @returns {'review' | 'gate' | 'seed' | 'task-write' | 'task-read-only'} The class.
 */
const jobClassOf = (runSpec) => runSpec.kind === 'task' ? runSpec.permissionProfile : runSpec.kind;

const yieldToReads = async () => {
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
};

/**
 * Sends the prompt, or holds it until the init event passes the profile check of the RunSpec.
 *
 * A RunSpec without `initCheck` gets its prompt at once. With `initCheck`, the adapter keeps stdin
 * open and writes nothing until the first init event or the exit, confirms the profile with the
 * identity of this spawn, and sends the prompt only on a pass. A pass still sends nothing once a
 * stop of the run has started or when the init event came at or after the startup bound; the
 * startup stop of the worker then ends the run before the prompt. On a failed check it sends
 * SIGINT to the process group and writes no user event, so the run ends before the prompt with a
 * plugin stop. A run that exits before any init event gets no prompt and no stop record.
 *
 * @param {import('node:child_process').ChildProcess} child - The agy process.
 * @param {import('./backend.mjs').RunSpec} runSpec - The RunSpec, with the facts of this spawn under `spawn`.
 * @param {Promise<object | null>} initSeen - Settles with the first init event, or null when agy exits first.
 * @param {() => void} markStop - Records that the plugin stopped the run, so containment starts at once.
 * @param {() => boolean} promptHeld - Tells whether a started stop or a late init holds back the prompt.
 * @returns {Promise<{promptSent: boolean, pluginStop: object | null, confirmation: object | null}>} The prompt facts of the run.
 */
const sendPrompt = async (child, runSpec, initSeen, markStop, promptHeld) => {
  const init = runSpec.initCheck ? await initSeen : null;
  if (runSpec.initCheck && !init) return { promptSent: false, pluginStop: null, confirmation: null };
  const verdict = runSpec.initCheck ? confirm(runSpec.initCheck, runSpec.probeFacts ?? null, init, runSpec) : null;
  if (verdict?.ok && promptHeld()) return { promptSent: false, pluginStop: null, confirmation: verdict };
  const unchanged = sameIdentity(runSpec.spawn.identity, binaryIdentity(runSpec.spawn.agyPath));
  if (unchanged && (!verdict || verdict.ok)) {
    child.stdin.end(encodeTurn(runSpec));
    return { promptSent: true, pluginStop: null, confirmation: verdict };
  }
  const confirmation = unchanged || verdict?.problems.some(({ fact }) => fact === 'identity') ? verdict : {
    ok: false,
    savedPermission: verdict?.savedPermission ?? null,
    problems: [...(verdict?.problems ?? []), { fact: 'identity', expected: 'the selected binary', found: 'a changed binary' }],
  };
  const signal = 'SIGINT';
  markStop();
  signalGroup(child.pid, signal);
  return { promptSent: false, pluginStop: { phase: 'before_prompt', reason: 'init_check', signal, at: iso() }, confirmation };
};

/**
 * Reads a stream line by line and keeps reading when the handler of a line fails.
 *
 * @param {import('node:stream').Readable} stream - The stream.
 * @param {(line: string) => void} onLine - The handler of one line.
 * @param {(error: Error) => void} onFailure - Records a failed handler call.
 * @returns {Promise<void>} Settles when the stream closes.
 */
const lineReader = (stream, onLine, onFailure) => {
  const reader = createInterface({ input: stream, crlfDelay: Infinity });
  reader.on('line', (line) => {
    try {
      onLine(line);
    } catch (error) {
      // WHY: a throw in a stream callback would end the worker, and with it the supervision and containment of agy.
      onFailure(error);
    }
  });
  return new Promise((resolve) => reader.once('close', resolve));
};

const KEY_BLOCK_START = /-----BEGIN ([A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?)-----/g;

const openKeyBlock = (text) => {
  const last = [...text.matchAll(KEY_BLOCK_START)].at(-1);
  return last && !text.includes(`-----END ${last[1]}-----`, last.index) ? last[0] : null;
};

/**
 * Builds the masker of one stderr stream, which applies the masking table to each line as it arrives.
 *
 * The table masks a private key block from its begin line to its end line within one text. The
 * masker remembers a block that a line opens, so every later line of the block is masked too.
 *
 * @param {string | null} homePrefix - The home folder whose prefix the mask shows as `~`, or null.
 * @returns {(line: string) => string} The masker of the next line.
 */
export const stderrMasker = (homePrefix) => {
  const block = { begin: null };
  return (line) => {
    const text = block.begin === null ? line : `${block.begin}\n${line}`;
    block.begin = openKeyBlock(text);
    return redact(text, homePrefix).text;
  };
};

const isOpen = (step) => step.state !== 'done' && step.state !== 'error';

/**
 * Tracks the steps, marks and ledger of one run, and takes its censuses one at a time.
 *
 * The tracker is the imperative shell of the run: the census schedule, the ledger and the activity
 * that the worker reads. Every decision comes from the pure supervision rules.
 *
 * @param {{platform: string, limits: import('./supervision.mjs').Bounds, version: string, emit: (event: object) => void}} context - The platform, the bounds, the agy version and the event sink.
 * @returns {object} The tracker.
 */
const runTracker = ({ platform, limits, version, emit, agyPid }) => {
  // INVARIANT: only this tracker mutates these fields, and only from the event loop of the worker.
  const state = {
    agy: null,
    steps: new Map(),
    ledger: [],
    liveToolProcesses: 0,
    lastEventAtMs: null,
    eventCount: 0,
    initAtMs: null,
    userInputAtMs: null,
    firstToolStepAtMs: null,
    resultAtMs: null,
    firstStepAtMs: null,
    promptSentAtMs: null,
    signInPrompt: false,
    promptSent: false,
    exited: false,
    stopping: false,
    stopSent: false,
    startupStop: false,
    timer: null,
    queue: Promise.resolve(null),
    failures: [],
  };
  const openSteps = () => [...state.steps.values()].filter(isOpen).map(({ index, toolName, commandTool, openedAtMs }) => ({ index, toolName, commandTool, openedAtMs }));
  const commandWork = () => openSteps().some((step) => step.commandTool);
  const safeCensus = async () => {
    try {
      return await census(platform);
    } catch (error) {
      return { platform, source: 'ps', takenAtMs: Date.now(), entries: [], error: error.message };
    }
  };
  const takeCensus = async () => {
    const snapshot = await safeCensus();
    // WHY: a failed identity read at the spawn leaves agy unrecorded; the census child of this worker with agy's pid records it instead.
    state.agy ??= snapshot.entries.find((entry) => entry.identity.pid === agyPid && entry.parentPid === process.pid)?.identity ?? null;
    // WHY: agy writes a step event before it starts the step's processes, so the lines that arrived during the census are read first.
    await yieldToReads();
    if (snapshot.error) state.failures.push({ check: 'census', at: iso(snapshot.takenAtMs), reason: snapshot.error });
    const additions = ledgerAdditions(state.ledger, snapshot, {
      agy: state.agy,
      firstToolStepAtMs: state.firstToolStepAtMs,
      openSteps: openSteps(),
      at: iso(snapshot.takenAtMs),
    });
    state.ledger.push(...additions);
    try {
      additions.forEach((entry) => emit({ kind: 'ledger', entry }));
    } catch (error) {
      // WHY: the ledger stays in memory for containment even when the sink cannot record it, such as after a removed job folder.
      state.failures.push({ check: 'ledger', at: iso(), reason: error.message });
    }
    state.liveToolProcesses = liveToolCount(state.ledger, snapshot, openSteps());
    return snapshot;
  };
  const censusNow = () => {
    // INVARIANT: censuses run one at a time, so the ledger never takes one process twice.
    state.queue = state.queue.then(takeCensus);
    return state.queue;
  };
  const schedule = () => {
    if (state.exited) return;
    const interval = commandWork() ? limits.census.commandWorkMs : limits.census.otherMs;
    state.timer = setTimeout(() => censusNow().then(schedule), interval);
  };
  const onStdout = (event) => {
    const at = Date.now();
    state.lastEventAtMs = at;
    state.eventCount += 1;
    if (event.kind === 'init' && state.initAtMs === null) {
      state.initAtMs = at;
      void censusNow();
    }
    if (event.kind === 'result') state.resultAtMs = at;
    if (event.kind !== 'step' || event.index === null) return;
    state.firstStepAtMs ??= at;
    if (event.stepType === 'user_input' && state.userInputAtMs === null) state.userInputAtMs = at;
    const prior = state.steps.get(event.index);
    const toolName = event.toolName ?? prior?.toolName ?? null;
    state.steps.set(event.index, {
      index: event.index,
      toolName,
      commandTool: isCommandTool(version, toolName),
      openedAtMs: prior?.openedAtMs ?? at,
      state: event.state,
    });
    if (!prior && event.stepType === 'tool') {
      state.firstToolStepAtMs ??= at;
      void censusNow();
    }
  };
  const onStderr = (line, signInPrompt) => {
    if (state.userInputAtMs === null && !state.signInPrompt) state.signInPrompt = signInPrompt(version, line);
  };
  const activity = () => ({
    openSteps: openSteps(),
    liveToolProcesses: state.liveToolProcesses,
    lastEventAtMs: state.lastEventAtMs,
    eventCount: state.eventCount,
    initAtMs: state.initAtMs,
    userInputAtMs: state.userInputAtMs,
    resultAtMs: state.resultAtMs,
    signInPrompt: state.signInPrompt,
    promptSent: state.promptSent,
    exited: state.exited,
  });
  const stopTimer = () => clearTimeout(state.timer);
  return { state, censusNow, schedule, onStdout, onStderr, activity, stopTimer };
};

const signalRecord = (signal, target, member, sent) => ({
  signal,
  at: iso(),
  target,
  pid: member.pid,
  pgid: sent.pgid ?? null,
  sent: sent.sent,
  reason: sent.reason,
});

const endGroups = async (plan, signal) =>
  Promise.all(plan.groups.map(async ({ member }) => signalRecord(signal, 'group', member, await signalGroupIfSame(member, signal))));

const endTrees = async (plan) => Promise.all(plan.trees.map(async (member) => signalRecord('taskkill', 'tree', member, await killTreeIfSame(member))));

const endPlan = (plan, signal) => (POSIX ? endGroups(plan, signal) : endTrees(plan));

const waitForEmpty = async (tracker, planOf, boundMs, pollMs) => {
  const deadline = Date.now() + boundMs;
  let plan = planOf(await tracker.censusNow());
  while (plan.live.length > 0 && Date.now() < deadline) {
    await delay(pollMs);
    plan = planOf(await tracker.censusNow());
  }
  return plan;
};

/**
 * Contains the recorded descendants of a run after agy exited and the pipes drained.
 *
 * A natural end first waits for the recorded processes to end. A stop contains at once. POSIX sends
 * SIGTERM to each recorded group with a live matching member and SIGKILL after the descendant
 * grace; Windows kills each live matching process tree. A final census follows; a survivor gets one
 * more kill and a census after the recheck wait.
 *
 * @param {object} tracker - The run tracker.
 * @param {'natural' | 'stop'} end - How the run ended.
 * @param {import('./supervision.mjs').Bounds} limits - The bounds of the run.
 * @returns {Promise<{signals: object[], survivors: object[], finalCensus: {at: string, liveMembers: number}}>} The containment report.
 */
const contain = async (tracker, end, limits) => {
  // WHY: containment runs after the exit event, so agy itself is reaped, also when a failed census cannot show it gone.
  const planOf = (snapshot) => containmentPlan(tracker.state.ledger.filter((entry) => entry.origin !== 'agy'), snapshot);
  const poll = limits.census.containmentPollMs;
  const waited = await waitForEmpty(tracker, planOf, end === 'natural' ? limits.containmentWaitMs : 0, poll);
  const terms = waited.live.length > 0 ? await endPlan(waited, 'SIGTERM') : [];
  const afterTerm = terms.length > 0 ? await waitForEmpty(tracker, planOf, limits.descendantGraceMs, poll) : waited;
  const kills = afterTerm.live.length > 0 ? await endPlan(afterTerm, 'SIGKILL') : [];
  const final = planOf(await tracker.censusNow());
  const retries = final.live.length > 0 ? await endPlan(final, 'SIGKILL') : [];
  const settled = retries.length > 0 ? await delay(limits.census.survivorRecheckMs).then(async () => planOf(await tracker.censusNow())) : final;
  return { signals: [...terms, ...kills, ...retries], survivors: settled.live, finalCensus: { at: iso(), liveMembers: settled.live.length } };
};

/**
 * Delivers one stop method to the live agy process, after a census that records its descendants.
 *
 * @param {import('node:child_process').ChildProcess} child - The agy process.
 * @param {object} tracker - The run tracker.
 * @param {import('./backend-print-stop.mjs').Delivery} delivery - The target and signal.
 * @returns {Promise<{sent: boolean, at: string}>} Whether the signal went out, and when.
 */
const deliver = async (child, tracker, { target, signal }) => {
  if (tracker.state.exited) return { sent: false, at: iso() };
  // WHY: an init event that arrives during the census of a stop must not get the prompt, so the stop counts from before the census.
  tracker.state.stopping = true;
  await tracker.censusNow();
  const at = iso();
  // SAFETY: no exit event has arrived, so the child is unreaped and its pid and group cannot name another process.
  if (tracker.state.exited) return { sent: false, at };
  tracker.state.stopSent = true;
  if (target === 'leader') tracker.state.startupStop = true;
  if (target === 'tree') {
    const killed = tracker.state.agy ? await killTreeIfSame(tracker.state.agy) : { sent: false };
    return { sent: killed.sent, at };
  }
  try {
    process.kill(target === 'leader' ? child.pid : -child.pid, signal);
    return { sent: true, at };
  } catch {
    return { sent: false, at };
  }
};

/**
 * Starts one print-mode run and reports its events and, after the drain, its RunFacts.
 *
 * The adapter resolves agy, reads the binary identity, runs `agy --version`, writes the settings
 * overlay, spawns agy detached with three pipes, writes one user event and closes stdin. A RunSpec
 * with `initCheck` holds that event until the init event passes the profile check. It compares the
 * binary identity after the spawn event and records the version as unknown when the file changed.
 * It records the process identity of agy and runs the census schedule: at the spawn, at init, at
 * each tool step start, before each signal and after the exit, and on the interval of the bounds.
 * Each new descendant reaches `onEvent` as a `ledger` event. After agy exits it waits for both
 * pipes within a bound and then runs containment as the last part of its drain.
 *
 * @param {import('./backend.mjs').RunSpec} runSpec - The RunSpec; `supervision` carries the bounds of the job class.
 * @param {(event: import('./agy-events.mjs').AgentEvent | {kind: 'decode_failure', raw: string} | {kind: 'ledger', entry: object}) => void} onEvent - Receives every event in arrival order.
 * @param {StartOptions} [options] - The sign-in prompt judge.
 * @returns {Promise<import('./backend.mjs').RunHandle & {processIdentity: object | null, activity: () => RunActivity, deliver: Function}>} The handle, once agy runs.
 * @throws {AdapterError} When no usable agy exists, the overlay cannot be built or the spawn fails.
 */
export const start = async (runSpec, onEvent, options = {}) => {
  const env = process.env;
  const platform = process.platform;
  const limits = runSpec.supervision ?? bounds(runSpec.kind, runSpec.permissionProfile, { platform });
  const signInPrompt = options.signInPrompt ?? signatureSignInPrompt;
  const installation = runSpec.installation ?? pickInstallation(env);
  const { candidate, identity: binary, version } = installation;
  const argv = buildArgv(runSpec);
  const childEnv = agyEnv(env, platform, jobClassOf(runSpec), runSpec.defaults ?? null, { sandbox: argv.includes('--sandbox') || runSpec.ownSandbox === true });
  const restrictions = settingsOverlay(runSpec, env);
  if (restrictions) createExclusive(runSpec.settingsPath, restrictions);
  checkInstallation(installation);
  const child = spawnDetached(candidate.command, [...candidate.prefix, ...argv], {
    cwd: runSpec.cwd,
    env: childEnv,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const exited = new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })));
  await new Promise((resolve, reject) => {
    child.once('spawn', resolve);
    child.once('error', (error) => reject(new AdapterError('capability_missing', `agy did not start: ${error.message}`)));
  });
  const spawnedAtMs = Date.now();
  const spawnedAt = iso(spawnedAtMs);
  const agyVersion = sameIdentity(binary, binaryIdentity(candidate.path)) ? version : 'unknown';
  const tracker = runTracker({ platform, limits, version: agyVersion, emit: onEvent, agyPid: child.pid });
  void exited.then(() => {
    tracker.state.exited = true;
    tracker.stopTimer();
  });
  const events = [];
  const stderrLines = [];
  const counters = { decodeFailures: 0 };
  const initSeen = deferred();
  void exited.then(() => initSeen.resolve(null));
  const lineFailure = (stream) => (error) => tracker.state.failures.push({ check: `${stream}_line`, at: iso(), reason: error.message });
  const stdoutDone = lineReader(
    child.stdout,
    (line) => {
      if (!line.trim()) return;
      const event = toEvent(line);
      if (event) events.push(event);
      else counters.decodeFailures += 1;
      if (event?.kind === 'init') initSeen.resolve(event);
      if (event) tracker.onStdout(event);
      onEvent(event ?? { kind: 'decode_failure', raw: line });
    },
    lineFailure('stdout'),
  );
  const maskStderr = stderrMasker(env.HOME ?? env.USERPROFILE ?? null);
  const stderrDone = lineReader(
    child.stderr,
    (line) => {
      tracker.onStderr(line, signInPrompt);
      // WHY: the class comes from the raw line; only the masked text reaches the records, the facts and every rendering.
      const notice = { ...noticeOf(line), text: maskStderr(line) };
      stderrLines.push(notice.text);
      events.push(notice);
      onEvent(notice);
    },
    lineFailure('stderr'),
  );
  // WHY: agy exits with EPIPE noise when it closes stdin early; the exit and the result carry the real outcome.
  child.stdin.on('error', () => {});
  const markStop = () => {
    tracker.state.stopSent = true;
  };
  const promptHeld = () => tracker.state.stopping || (tracker.state.initAtMs !== null && tracker.state.initAtMs - spawnedAtMs >= limits.startup.boundMs);
  const prompt = sendPrompt(child, { ...runSpec, spawn: { agyPath: candidate.path, version: agyVersion, identity: binary } }, initSeen.promise, markStop, promptHeld);
  void prompt.then((facts) => {
    tracker.state.promptSent = facts.promptSent;
    if (facts.promptSent) tracker.state.promptSentAtMs = Date.now();
  });
  const processIdentity = await identityWithRetry(child.pid);
  // WHY: the census at init can fill the identity during the failed reads, and a failed read must not erase it.
  tracker.state.agy = processIdentity ? { pid: processIdentity.pid, startedAt: processIdentity.startedAt, command: processIdentity.command } : tracker.state.agy;
  void tracker.censusNow().then(tracker.schedule);
  const facts = (async () => {
    const exit = await exited;
    const promptFacts = await prompt;
    const pipeBound = tracker.state.startupStop ? limits.startup.pipeDrainMs : limits.pipeDrainMs;
    const pipesClosed = await settlesWithin(Promise.all([stdoutDone, stderrDone]), pipeBound);
    if (!pipesClosed) {
      child.stdout.destroy();
      child.stderr.destroy();
    }
    const groupAliveAfterExit = POSIX ? groupAlive(child.pid) : null;
    const end = tracker.state.stopSent ? 'stop' : 'natural';
    const contained = await contain(tracker, end, limits);
    const drain = {
      groupChecked: POSIX,
      groupAliveAfterExit,
      signals: contained.signals,
      groupAliveAtEnd: POSIX ? groupAlive(child.pid) : null,
      pipesClosed,
      end,
      survivors: contained.survivors,
      finalCensus: contained.finalCensus,
      failures: [...tracker.state.failures, ...contained.signals.filter((signal) => !signal.sent).map((signal) => ({ check: 'signal', pid: signal.pid, reason: signal.reason }))],
      completedAt: iso(),
    };
    // WHY: the codec masks the stderr before it cuts the tail, so this text reaches it whole; a cut here would come before the mask.
    const stderrTail = stderrLines.join('\n');
    const reduced = toFacts({ events, exit, decodeFailures: counters.decodeFailures, stderrTail, agyVersion, drain });
    const marks = {
      spawn: spawnedAt,
      init: isoOrNull(tracker.state.initAtMs),
      userEvent: isoOrNull(tracker.state.promptSentAtMs),
      firstStep: isoOrNull(tracker.state.firstStepAtMs),
    };
    if (!runSpec.initCheck && promptFacts.promptSent) return { ...reduced, marks };
    // WHY: a startup stop before the prompt is a plugin stop of the init wait, so the run ends at rule 3 and not as a crash before the prompt.
    const boundStop = !promptFacts.promptSent && !promptFacts.pluginStop && tracker.state.startupStop;
    const pluginStop = boundStop ? { phase: 'before_prompt', reason: 'startup_bound', signal: 'SIGINT', at: iso() } : promptFacts.pluginStop;
    return { ...reduced, marks, ...promptFacts, pluginStop };
  })();
  return {
    transport: 'print',
    pid: child.pid,
    pgid: POSIX ? child.pid : null,
    startedAt: spawnedAt,
    agyPath: candidate.path,
    version: agyVersion,
    identity: binary,
    // WHY: a failed identity read at the spawn leaves the field empty until a census fills it, so the handle reads the live value.
    get processIdentity() {
      return tracker.state.agy;
    },
    exit: exited,
    facts,
    activity: tracker.activity,
    deliver: (delivery) => deliver(child, tracker, delivery),
  };
};
