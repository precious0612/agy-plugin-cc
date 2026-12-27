// SPDX-License-Identifier: Apache-2.0
/** @file Runs agy in print mode: start, hand-over of the text, line decoding, census and drain. */

import process from 'node:process';
import { StringDecoder } from 'node:string_decoder';
import { encodeTurn, noticeOf, toEvent, toFacts } from './agy-events.mjs';
import { binaryIdentity, sameIdentity } from './agy-install.mjs';
import { startupFacts } from './agy-signatures.mjs';
import { commandTool } from './agy-tools.mjs';
import { census, groupAlive, identity, killTreeIfSame, signalGroup, signalGroupIfSame } from './process.mjs';
import { redact } from './redact.mjs';
import { stop } from './refusal.mjs';
import { containmentPlan, ledgerAdditions, liveToolCount } from './supervision.mjs';

/**
 * One run of agy, as it is ordered.
 *
 * @typedef {object} RunSpec
 * @property {import('./grant.mjs').AgentProgram} program - The program that was chosen, with its file identity.
 * @property {string} version - The version that it gave.
 * @property {string[]} args - The arguments. They hold no word of the text.
 * @property {string} cwd - The working folder of agy.
 * @property {Record<string, string>} env - The complete environment of agy.
 * @property {string} text - The text that agy gets.
 * @property {string | null} homePrefix - The home folder of the user, which a masked line shows as `~`, or null.
 * @property {import('./supervision.mjs').Bounds} limits - The bounds of the run.
 */

/**
 * A started run.
 *
 * @typedef {object} RunHandle
 * @property {number} pid - The agy pid, which is also its process group on POSIX.
 * @property {string} startedAt - The time of the start, in ISO 8601.
 * @property {Promise<{code: number | null, signal: string | null}>} exit - Settles when agy exits.
 * @property {Promise<import('./agy-events.mjs').RunFacts>} facts - Settles after the drain.
 * @property {() => RunActivity} activity - The supervision view of the live run.
 * @property {(step: import('./supervision.mjs').StopStep) => Promise<{sent: boolean, at: string}>} deliver - Sends the signal of one step of a stop plan, and tells whether it went out, and when.
 */

/**
 * One signal of a stop sequence or of containment.
 *
 * @typedef {object} SignalRecord
 * @property {string} signal - The signal name, or `taskkill` for a tree kill.
 * @property {string} at - When the signal went out, in ISO 8601.
 * @property {'leader' | 'group' | 'tree'} target - What the signal reached.
 * @property {number} [pid] - The process that the identity check matched.
 * @property {number | null} [pgid] - The signalled group on POSIX.
 * @property {boolean} sent - Whether the signal went out.
 * @property {string | null} [reason] - Why the signal did not go out, such as a changed identity.
 */

/**
 * The drain report that `start` places in the RunFacts of a run.
 *
 * @typedef {object} PrintDrain
 * @property {boolean} groupChecked - Whether agy's process group was checked; false on Windows.
 * @property {boolean | null} groupAliveAfterExit - Whether a member of agy's group lived after the exit; null without a check.
 * @property {SignalRecord[]} signals - The containment signals of the drain with their times.
 * @property {boolean | null} groupAliveAtEnd - Whether a member of agy's group lived after the drain; null without a check.
 * @property {boolean} pipesClosed - Whether both pipes closed within the pipe bound.
 * @property {'natural' | 'stop'} end - A natural end, which waits for the recorded groups first, or a stop, which contains at once.
 * @property {import('./supervision.mjs').LedgerEntry[]} survivors - The recorded processes still alive after the final census.
 * @property {{at: string, liveMembers: number, isRead: boolean}} finalCensus - The final census of the recorded processes; without a read list it proves nothing.
 * @property {object[]} failures - The failed signals and census reads with their reasons.
 * @property {string} completedAt - When containment ended, in ISO 8601.
 */

/**
 * The supervision view of a live run, read at each tick, times in milliseconds since the epoch.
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
 * @property {boolean} promptSent - Whether the whole text was written to agy.
 * @property {'stdout' | 'stderr' | null} floodedBy - The stream that was closed because it gave more than its limit.
 * @property {boolean} exited - Whether agy exited.
 */

/**
 * What surrounds a run.
 *
 * @typedef {object} StartPort
 * @property {import('./agent-isolation.mjs').Launcher} launch - Starts the program in its isolation.
 * @property {(run: {pid: number, version: string}) => boolean} whenSpawned - Told once agy runs. Any other answer than true ends the run without the text.
 * @property {(first: object) => string | null} heldBack - Asked with the first message of agy and right before it gets the text. A reason ends the run without the text.
 * @property {() => void} whenReceived - Told once agy confirmed the text with its first step.
 * @property {{stdout: number, stderr: number}} [mostBytes] - The most output of each stream that is taken. A stream that gives more is closed.
 */

const POSIX = process.platform !== 'win32';
const POLL_MS = 50;
const MIB = 1024 * 1024;

// The most output of one run that is taken, unless a caller sets other limits. Everything that agy says is kept in memory until the run ends.
const MOST_OUTPUT = Object.freeze({ stdout: 64 * MIB, stderr: 16 * MIB });

const isCommandTool = (version, toolName) => Boolean(toolName) && toolName === commandTool(version);

const isSignInPrompt = (version, text) => startupFacts(version, [{ source: 'stderr', text }]).stopNow;

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const settlesWithin = (promise, boundMs) =>
  new Promise((resolve) => {
    // PERF: the bound timer is cleared once the promise settles, so it never holds the program open.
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

const yieldToReads = async () => {
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
};

/**
 * Hands the text over once the decision has come, or interrupts agy when something holds the text back.
 *
 * @param {import('node:child_process').ChildProcess} child - The agy process.
 * @param {string} text - The text.
 * @param {Promise<{isOver: boolean, reason: string | null}>} decision - Whether the run is over already, and why agy must not get the text, or null.
 * @returns {Promise<{promptSent: boolean, pluginStop: object | null}>} Whether the whole text was written, and the stop when it was held back.
 */
const handOver = async (child, text, decision) => {
  const { isOver, reason } = await decision;
  if (isOver) return { promptSent: false, pluginStop: null };
  if (reason !== null) {
    signalGroup(child.pid, 'SIGINT');
    return { promptSent: false, pluginStop: { phase: 'before_prompt', reason, signal: 'SIGINT', at: iso() } };
  }
  // WHY: an agy that ends early breaks the pipe. A write without an error proves only that the system took the text; that agy read it shows in its first step.
  const isWritten = await new Promise((done) => child.stdin.end(encodeTurn(text), (error) => done(!error)));
  return { promptSent: isWritten, pluginStop: null };
};

/**
 * Reads a stream line by line and keeps reading when the handler of a line fails.
 *
 * WHY: only a line break ends a line. The line reader of Node.js also ends one at U+2028 and U+2029, which an event of agy can hold inside a text.
 *
 * @param {import('node:stream').Readable} stream - The stream.
 * @param {(line: string) => void} onLine - The handler of one line.
 * @param {(error: Error) => void} onFailure - Records a failed handler call.
 * @returns {Promise<void>} Settles when all writers have closed the stream.
 */
const lineReader = (stream, onLine, onFailure) => {
  const decoder = new StringDecoder('utf8');
  // PERF: the pieces of a long line are joined once, at its end.
  let pieces = [];
  const tell = () => {
    const line = pieces.join('');
    pieces = [];
    try {
      onLine(line.endsWith('\r') ? line.slice(0, -1) : line);
    } catch (error) {
      // WHY: a throw in a stream callback would end the program, and with it the supervision and containment of agy.
      onFailure(error);
    }
  };
  stream.on('data', (chunk) => {
    const [first, ...others] = decoder.write(chunk).split('\n');
    pieces.push(first);
    for (const next of others) {
      tell();
      pieces.push(next);
    }
  });
  return new Promise((resolve) => stream.once('end', () => {
    pieces.push(decoder.end());
    if (pieces.some((piece) => piece !== '')) tell();
    resolve();
  }));
};

/**
 * Closes a stream that gives more than a limit, also when it never ends a line.
 *
 * @param {import('node:stream').Readable} stream - The stream.
 * @param {number} most - The limit in bytes.
 * @param {() => void} whenFlooded - Told once, before the stream is closed.
 * @returns {void}
 */
const limitOutput = (stream, most, whenFlooded) => {
  let bytes = 0;
  stream.on('data', (chunk) => {
    bytes += chunk.length;
    if (bytes <= most || stream.destroyed) return;
    whenFlooded();
    stream.destroy();
  });
};

const KEY_BLOCK_START =/-----BEGIN ([A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?)-----/g;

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
 * that the watch reads. Every decision comes from the pure supervision rules.
 *
 * @param {{platform: string, limits: import('./supervision.mjs').Bounds, version: string, emit: (event: object) => void, agyPid: number, whenFirst: (first: object) => void, whenReceived: () => void}} context - The platform, the bounds, the agy version, the event sink, the pid of agy, and who is told of its first message and that it confirmed the text.
 * @returns {object} The tracker.
 */
const runTracker = ({ platform, limits, version, emit, agyPid, whenFirst, whenReceived }) => {
  // INVARIANT: only this tracker mutates these fields, and only from the event loop.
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
    isLetOut: false,
    promptSent: false,
    exited: false,
    stopSent: false,
    startupStop: false,
    floodedBy: null,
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
    // WHY: a failed identity read at the spawn leaves agy unrecorded; the census child of this program with agy's pid records it instead.
    state.agy ??= snapshot.entries.find((entry) => entry.identity.pid === agyPid && entry.parentPid === process.pid)?.identity ?? null;
    // WHY: agy writes a step event before it starts the step's processes, so the lines that arrived during the census are read first.
    await yieldToReads();
    if (snapshot.error) state.failures.push({ check: 'census', at: iso(snapshot.takenAtMs), reason: snapshot.error });
    const additions = ledgerAdditions(state.ledger, snapshot, {
      agy: state.agy,
      firstToolStepAtMs: state.firstToolStepAtMs,
      openSteps: openSteps(),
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
      whenFirst(event);
      void censusNow();
    }
    if (event.kind === 'result') state.resultAtMs = at;
    if (event.kind !== 'step' || event.index === null) return;
    state.firstStepAtMs ??= at;
    // A step that confirms a text before there was one confirms nothing.
    if (event.stepType === 'user_input' && state.userInputAtMs === null && state.isLetOut) {
      state.userInputAtMs = at;
      whenReceived();
    }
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
  const onStderr = (line) => {
    if (state.userInputAtMs === null && !state.signInPrompt) state.signInPrompt = isSignInPrompt(version, line);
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
    floodedBy: state.floodedBy,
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
 * @returns {Promise<{signals: object[], survivors: object[], finalCensus: {at: string, liveMembers: number, isRead: boolean}}>} The containment report.
 */
const contain = async (tracker, end, limits) => {
  // WHY: containment runs after the exit event, so agy itself is reaped, also when a failed census cannot show it gone.
  const planOf = (snapshot) => containmentPlan(tracker.state.ledger.filter((entry) => entry.origin !== 'agy'), snapshot);
  const poll = limits.census.containmentPollMs;
  const waited = await waitForEmpty(tracker, planOf, end === 'natural' ? limits.containmentWaitMs : 0, poll);
  const terms = waited.live.length > 0 ? await endPlan(waited, 'SIGTERM') : [];
  const afterTerm = terms.length > 0 ? await waitForEmpty(tracker, planOf, limits.descendantGraceMs, poll) : waited;
  const kills = afterTerm.live.length > 0 ? await endPlan(afterTerm, 'SIGKILL') : [];
  const lookNow = async () => {
    const snapshot = await tracker.censusNow();
    return { ...planOf(snapshot), isRead: !snapshot.error };
  };
  const final = await lookNow();
  const retries = final.live.length > 0 ? await endPlan(final, 'SIGKILL') : [];
  const settled = retries.length > 0 ? await delay(limits.census.survivorRecheckMs).then(lookNow) : final;
  return { signals: [...terms, ...kills, ...retries], survivors: settled.live, finalCensus: { at: iso(), liveMembers: settled.live.length, isRead: settled.isRead } };
};

/**
 * Delivers one step of a stop plan to the live agy process, after a census that records its descendants.
 *
 * @param {import('node:child_process').ChildProcess} child - The agy process.
 * @param {object} tracker - The run tracker.
 * @param {import('./supervision.mjs').StopStep} step - The target and signal.
 * @returns {Promise<{sent: boolean, at: string}>} Whether the signal went out, and when.
 */
const deliver = async (child, tracker, { target, signal }) => {
  if (tracker.state.exited) return { sent: false, at: iso() };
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
 * It starts agy with three pipes and waits for its first message. When nothing holds the text back
 * then, it writes one user event and closes stdin. It compares the program with the chosen one after
 * the start and right before the text.
 * It records the process identity of agy and runs the census schedule: at the spawn, at init, at
 * each tool step start, before each signal and after the exit, and on the interval of the bounds.
 * Each new descendant reaches `onEvent` as a `ledger` event. After agy exits it waits for both
 * pipes within a bound and then runs containment as the last part of its drain.
 *
 * @param {RunSpec} runSpec - The RunSpec.
 * @param {(event: import('./agy-events.mjs').AgentEvent | {kind: 'decode_failure', raw: string} | {kind: 'ledger', entry: object}) => void} onEvent - Receives every event in arrival order.
 * @param {StartPort} port - What surrounds the run.
 * @returns {Promise<RunHandle>} The handle, once agy runs.
 * @throws {import('./refusal.mjs').Refused} When agy does not start.
 */
export const start = async ({ program, version, args, cwd, env, text, homePrefix, limits }, onEvent, { launch, whenSpawned, heldBack, whenReceived, mostBytes = MOST_OUTPUT }) => {
  const platform = process.platform;
  const child = launch(program.path, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
  const exited = new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })));
  await new Promise((resolve, reject) => {
    child.once('spawn', resolve);
    child.once('error', reject);
  }).catch((error) => stop('agy_start_failed', `agy did not start (${error.code ?? 'unknown'}).`));
  const spawnedAt = iso();
  const isUnchanged = () => sameIdentity(program.identity, binaryIdentity(program.path));
  const agyVersion = isUnchanged() ? version : 'unknown';
  const { promise: firstMessage, resolve: whenFirst } = Promise.withResolvers();
  const tracker = runTracker({ platform, limits, version: agyVersion, emit: onEvent, agyPid: child.pid, whenFirst, whenReceived });
  void exited.then(() => {
    tracker.state.exited = true;
    tracker.stopTimer();
  });
  const events = [];
  const stderrLines = [];
  const counters = { decodeFailures: 0 };
  const lineFailure = (stream) => (error) => tracker.state.failures.push({ check: `${stream}_line`, at: iso(), reason: error.message });
  for (const name of ['stdout', 'stderr']) limitOutput(child[name], mostBytes[name], () => {
    tracker.state.floodedBy ??= name;
  });
  const stdoutDone = lineReader(
    child.stdout,
    (line) => {
      if (!line.trim()) return;
      const event = toEvent(line);
      if (event) events.push(event);
      else counters.decodeFailures += 1;
      if (event) tracker.onStdout(event);
      onEvent(event ?? { kind: 'decode_failure', raw: line });
    },
    lineFailure('stdout'),
  );
  const maskStderr = stderrMasker(homePrefix);
  const stderrDone = lineReader(
    child.stderr,
    (line) => {
      tracker.onStderr(line);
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
  const holding = (reason) => {
    tracker.state[reason === null ? 'isLetOut' : 'stopSent'] = true;
    return { isOver: false, reason };
  };
  const decided = (first) => {
    // A run that is being stopped needs neither the text nor one more signal.
    if (tracker.state.stopSent) return { isOver: true };
    const reason = heldBack(first);
    if (reason !== null) return holding(reason);
    return holding(isUnchanged() ? null : 'binary_changed');
  };
  const isNoted = whenSpawned({ pid: child.pid, version });
  const decision = isNoted === true ? Promise.race([firstMessage.then(decided), exited.then(() => ({ isOver: true }))]) : Promise.resolve(holding('not_recorded'));
  const prompt = handOver(child, text, decision);
  void prompt.then(({ promptSent }) => {
    tracker.state.promptSent = promptSent;
    if (promptSent) tracker.state.promptSentAtMs = Date.now();
    // A failure of the hand-over reaches the caller with the facts of the run.
  }).catch(() => {});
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
    return { ...reduced, marks, ...promptFacts };
  })();
  return {
    pid: child.pid,
    startedAt: spawnedAt,
    exit: exited,
    facts,
    activity: tracker.activity,
    deliver: (step) => deliver(child, tracker, step),
  };
};
