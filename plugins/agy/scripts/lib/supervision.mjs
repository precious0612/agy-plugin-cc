// SPDX-License-Identifier: Apache-2.0
/** @file Decides the supervision policy of every job class without effects. */

/**
 * The startup bound of one agy process and the graces of its startup stop.
 *
 * @typedef {object} StartupBounds
 * @property {number} boundMs - The bound from the spawn of a run to its `user_input` step or exit: 35 s.
 * @property {number} helperGraceMs - The wait from the SIGINT to agy's own process to the SIGINT to its group: 5 s.
 * @property {number} startupGraceMs - The wait from the group SIGINT to the group SIGKILL: 5 s.
 * @property {number} pipeDrainMs - The pipe drain after a startup stop: 2 s.
 */

/**
 * The bounds of one job class, every value in milliseconds unless the field says otherwise.
 *
 * Each job class gets the bounds of its kind and permission profile. Every value is provisional until
 * the live contract suite records it.
 *
 * @typedef {object} Bounds
 * @property {StartupBounds} startup - The startup bound and the startup stop.
 * @property {number} quietThresholdMs - The quiet period that starts the stall stop: 8 min, or 12 min for `task-write`.
 * @property {string} printTimeout - The time limit of the turn as agy reads `--print-timeout`, such as `27m`: the cap of the class minus 3 min.
 * @property {number} backstopMs - The time limit of the turn plus 120 s, counted from the spawn of the main agy process.
 * @property {number} resultToExitMs - The wait from the result event to the exit before the supervisor stops agy: 35 s.
 * @property {number} pipeDrainMs - The pipe drain after the exit: 5 s.
 * @property {number} containmentWaitMs - The wait for the recorded groups to empty after a natural end: 10 s.
 * @property {number} interruptGraceMs - The wait from SIGINT to SIGTERM on POSIX: 10 s.
 * @property {number} terminateGraceMs - The wait from SIGTERM to SIGKILL on POSIX: 5 s.
 * @property {number} descendantGraceMs - The wait from SIGTERM to SIGKILL per ledger group: 5 s.
 * @property {{commandWorkMs: number, otherMs: number, containmentPollMs: number, survivorRecheckMs: number}} census - The census intervals of the platform: 2 s and 15 s on POSIX, 10 s and 30 s on Windows, 500 ms in containment, 2 s before the survivor recheck.
 * @property {number} cancelWatchMs - The interval of the supervision ticks, each of which asks for a cancel: 0.5 s.
 */

/**
 * One process that belonged to a run.
 *
 * @typedef {object} LedgerEntry
 * @property {import('./process.mjs').ProcessIdentity} identity - The pid, start time and command name.
 * @property {number} parentPid - The parent pid at the first sighting.
 * @property {number | null} pgid - The process group on POSIX, else null.
 * @property {'agy' | 'early' | 'tool' | 'other'} origin - agy itself; a process seen at the spawn or init census or before the first tool step; a process started during an open command step; any other process.
 * @property {number} firstSeenMs - When a census first saw the process, in milliseconds since the epoch.
 * @property {{index: number, toolName: string | null} | null} openStep - The open step at the first sighting, or null.
 */

/**
 * The options of `bounds` beside the job kind and profile.
 *
 * @typedef {object} BoundsOptions
 * @property {'linux' | 'darwin' | 'win32'} [platform] - The platform whose census intervals apply; POSIX intervals when absent.
 * @property {Record<string, number>} [shorter] - Shorter values for named bounds, keyed by field path such as `quietThresholdMs` or `startup.boundMs`; a value at or above the class value, or no positive number, is ignored.
 */

/**
 * One open step of the run, as the liveness rules read it.
 *
 * @typedef {object} OpenStep
 * @property {number} index - The step index.
 * @property {string | null} toolName - The canonical tool name, or null for a step without a tool.
 * @property {boolean} commandTool - Whether the tool table names the tool as the command tool of the agy version.
 * @property {number} openedAtMs - The receive time of the first event of the step.
 */

/**
 * The facts of a running job that the liveness verdict reads, times in milliseconds since the epoch.
 *
 * @typedef {object} LivenessFacts
 * @property {Bounds} bounds - The bounds of the job class.
 * @property {boolean} agyAlive - Whether the adapter holds the child handle and no exit event arrived.
 * @property {number | null} spawnedAtMs - The spawn of the main agy process, or null before it.
 * @property {boolean} promptSent - Whether the user event went out.
 * @property {number | null} userInputAtMs - The receive time of the `user_input` step, which ends the startup of a job run.
 * @property {boolean} signInPrompt - Whether stderr showed a sign-in prompt, which starts the startup stop at once.
 * @property {number | null} lastEventAtMs - The receive time of the newest event.
 * @property {number | null} resultAtMs - The receive time of the result event, or null.
 * @property {OpenStep[]} openSteps - The steps whose last state is neither DONE nor ERROR.
 * @property {number} liveToolProcesses - The live ledger members of origin tool that belong to an open command step.
 * @property {number | null} quietSinceMs - The time at which the last busy source stopped holding, from the previous verdict; the spawn time before the first verdict.
 * @property {{records: boolean, folder: boolean}} roots - Whether the records of the task and the working folder of agy are still there.
 * @property {boolean} cancelRequested - Whether someone cancelled the run.
 * @property {Suspension | null} [suspension] - The suspension record of the previous verdict, or null before the first verdict.
 */

/**
 * The clock time that the supervision ticks of a run skipped, as the liveness rules carry it from tick to tick.
 *
 * The ticks run at the cancel-watch interval. A gap between two ticks far beyond that interval
 * means that the host slept or that the wall clock stepped, and that time shows nothing about agy.
 * The record therefore keeps the skipped time after each base of the quiet, startup and result-wait
 * rules, so those rules count awake time only.
 *
 * @typedef {object} Suspension
 * @property {number} tickAtMs - The clock of the tick that wrote the record.
 * @property {number} suspendedMs - The skipped time since the spawn: host suspensions and forward clock steps add, backward clock steps subtract.
 * @property {{atMs: number, shiftMs: number} | null} lastEvent - The receive time of the newest event as the tick read it, with the skipped time after it.
 * @property {{atMs: number, shiftMs: number} | null} result - The receive time of the result event as the tick read it, with the skipped time after it.
 */

/**
 * The trigger of a stop that the supervisor starts.
 *
 * @typedef {'cancel' | 'stalled' | 'timeout' | 'workspace_removed' | 'startup' | 'result_wait' | 'root_vanished'} StopTrigger
 */

/**
 * The observation behind a stop trigger, which the diagnostics name.
 *
 * @typedef {'quiet' | 'backstop' | 'workspace' | 'cancel' | 'startup_bound' | 'sign_in_prompt' | 'result_wait' | 'root'} StopSource
 */

/**
 * The liveness verdict of one supervision tick.
 *
 * @typedef {object} LivenessVerdict
 * @property {'event' | 'open_step' | 'tool_process' | null} busy - The busy source that holds the run, or null for a quiet run.
 * @property {string | null} busyTool - The tool name of the open step that holds the run, or null.
 * @property {number | null} quietSinceMs - The time at which the last busy source stopped holding, or null while a source holds.
 * @property {StopTrigger | null} stop - The stop that the worker starts now, or null.
 * @property {StopSource | null} stopSource - The observation behind the stop, or null without a stop.
 * @property {Suspension | null} suspension - The suspension record that the next tick passes back; null while agy does not run and no tick wrote one.
 */

/**
 * One step of a stop sequence.
 *
 * @typedef {object} StopStep
 * @property {'leader' | 'group' | 'tree'} target - What the step reaches: agy's own process, agy's process group or agy's process tree.
 * @property {'SIGINT' | 'SIGTERM' | 'SIGKILL' | null} signal - The POSIX signal, or null for a tree kill.
 * @property {number} graceMs - The wait for the exit before the next step.
 */

/**
 * The stop sequences of a platform.
 *
 * @typedef {object} StopPlan
 * @property {StopStep[]} steps - The stop sequence of a cancel and of a supervision stop.
 * @property {StopStep[]} startupSteps - The startup stop: agy's own process first, then its group.
 */

/**
 * The targets of one containment pass.
 *
 * @typedef {object} ContainmentPlan
 * @property {{pgid: number, member: import('./process.mjs').ProcessIdentity}[]} groups - The recorded groups with a live member whose identity matches the ledger, for group signals.
 * @property {import('./process.mjs').ProcessIdentity[]} trees - The live ledger processes whose identity matches, for identity-checked tree kills.
 * @property {LedgerEntry[]} gone - The ledger entries whose process ended or now has another identity.
 * @property {LedgerEntry[]} unverified - The ledger entries that the census cannot tie to a verified agy process; a program that did not start the run never signals them.
 * @property {LedgerEntry[]} live - The ledger entries whose process lives with its recorded identity and that the plan targets.
 */

/**
 * The run facts that the ledger rule reads beside the census.
 *
 * @typedef {object} LedgerRun
 * @property {import('./process.mjs').ProcessIdentity | null} agy - The identity of the main agy process, or null when the read failed.
 * @property {number | null} firstToolStepAtMs - The receive time of the first tool step, or null before it.
 * @property {OpenStep[]} openSteps - The open steps at the census.
 */

/**
 * The stop that ended or cut a run.
 *
 * @typedef {object} StopFact
 * @property {StopTrigger | 'output_limit' | 'foreign_step'} trigger - What started the stop; the last two are found in the output of agy, too much of it or a step beyond the rights of the run.
 * @property {'before_prompt' | 'after_prompt' | 'after_result'} phase - Where the run stood when the stop started.
 * @property {StopSource | string} source - The observation behind the trigger, which the diagnostics name; for the last two triggers the stream or the tool.
 * @property {string} at - When the stop started, in ISO 8601.
 * @property {import('./backend-print.mjs').SignalRecord[]} signals - The signals of the stop sequence with their times.
 */

const SECOND = 1000;
const MINUTE = 60 * SECOND;

// WHY: the turn limit leaves 3 min of the class cap for the backstop, the stop sequence and containment.
const TURN_MARGIN_MS = 3 * MINUTE;
const BACKSTOP_AFTER_TURN_MS = 2 * MINUTE;

const CLASS_LIMITS = Object.freeze({
  review: { quietThresholdMs: 8 * MINUTE, classCapMs: 30 * MINUTE },
  'task-read-only': { quietThresholdMs: 8 * MINUTE, classCapMs: 30 * MINUTE },
  'task-write': { quietThresholdMs: 12 * MINUTE, classCapMs: 60 * MINUTE },
  'stop-gate': { quietThresholdMs: 8 * MINUTE, classCapMs: 9 * MINUTE },
  // WHY: no quiet threshold is set for seeds; the read-only value never fires before the 6-min cap.
  'transfer-seed': { quietThresholdMs: 8 * MINUTE, classCapMs: 6 * MINUTE },
});

const CENSUS_INTERVALS = Object.freeze({
  posix: { commandWorkMs: 2 * SECOND, otherMs: 15 * SECOND },
  win32: { commandWorkMs: 10 * SECOND, otherMs: 30 * SECOND },
});

const jobClassOf = (kind, profile) => {
  if (kind === 'gate') return 'stop-gate';
  if (kind === 'seed') return 'transfer-seed';
  if (kind === 'task') return profile === 'task-write' ? 'task-write' : 'task-read-only';
  return 'review';
};

/**
 * Gives the longest time that a run of a class may take.
 *
 * @param {'review' | 'task' | 'gate' | 'seed'} kind - The job kind.
 * @param {string} profile - The permission profile.
 * @returns {number} The time in milliseconds.
 */
export const capOf = (kind, profile) => CLASS_LIMITS[jobClassOf(kind, profile)].classCapMs;

const printTimeoutOf = (ms) => (ms % MINUTE === 0 ? `${ms / MINUTE}m` : `${Math.max(1, Math.ceil(ms / SECOND))}s`);

const shorterAt = (value, path, shorter) => {
  const wanted = shorter[path];
  return typeof wanted === 'number' && Number.isFinite(wanted) && wanted > 0 && wanted < value ? wanted : value;
};

const shortenGroup = (group, prefix, shorter) =>
  Object.fromEntries(Object.entries(group).map(([name, value]) => [name, typeof value === 'number' ? shorterAt(value, `${prefix}${name}`, shorter) : value]));

/**
 * Gives the bounds of a job class.
 *
 * The permission profile tells the rescue classes apart, because write and read-only tasks share
 * the task kind. Shorter values can only shorten a bound, so no setting extends a run. A shorter
 * `classCapMs` or `turnLimitMs` shortens the bounds that derive from it.
 *
 * @param {'review' | 'task' | 'gate' | 'seed'} kind - The job kind.
 * @param {string} profile - The permission profile, such as `task-write` or `review-read-only`.
 * @param {BoundsOptions} [options] - The platform and the shorter bounds.
 * @returns {Bounds} The bounds of the class.
 */
export const bounds = (kind, profile, { platform = 'linux', shorter = {} } = {}) => {
  const limits = CLASS_LIMITS[jobClassOf(kind, profile)];
  const classCapMs = shorterAt(limits.classCapMs, 'classCapMs', shorter);
  const turnLimitMs = shorterAt(Math.max(SECOND, classCapMs - TURN_MARGIN_MS), 'turnLimitMs', shorter);
  const intervals = platform === 'win32' ? CENSUS_INTERVALS.win32 : CENSUS_INTERVALS.posix;
  const at = (path, value) => shorterAt(value, path, shorter);
  return Object.freeze({
    startup: Object.freeze(shortenGroup({ boundMs: 35 * SECOND, helperGraceMs: 5 * SECOND, startupGraceMs: 5 * SECOND, pipeDrainMs: 2 * SECOND }, 'startup.', shorter)),
    quietThresholdMs: at('quietThresholdMs', limits.quietThresholdMs),
    printTimeout: printTimeoutOf(turnLimitMs),
    backstopMs: at('backstopMs', turnLimitMs + BACKSTOP_AFTER_TURN_MS),
    resultToExitMs: at('resultToExitMs', 35 * SECOND),
    pipeDrainMs: at('pipeDrainMs', 5 * SECOND),
    containmentWaitMs: at('containmentWaitMs', 10 * SECOND),
    interruptGraceMs: at('interruptGraceMs', 10 * SECOND),
    terminateGraceMs: at('terminateGraceMs', 5 * SECOND),
    descendantGraceMs: at('descendantGraceMs', 5 * SECOND),
    census: Object.freeze(shortenGroup({ ...intervals, containmentPollMs: 500, survivorRecheckMs: 2 * SECOND }, 'census.', shorter)),
    cancelWatchMs: at('cancelWatchMs', 500),
  });
};

const holdingSource = (openSteps, liveToolProcesses) => {
  const nonCommand = openSteps.findLast((step) => !step.commandTool);
  if (nonCommand) return { busy: 'open_step', busyTool: nonCommand.toolName };
  const command = openSteps.findLast((step) => step.commandTool);
  if (command && liveToolProcesses > 0) return { busy: 'tool_process', busyTool: command.toolName };
  return null;
};

const verdict = (busy, busyTool, quietSinceMs, suspension, stop = null, stopSource = null) => ({ busy, busyTool, quietSinceMs, stop, stopSource, suspension });

// WHY: the ticks run every cancel-watch interval; a gap of more than 5 s beyond it means that the host slept or the wall clock stepped, while a slow event loop stays within it.
const SUSPENSION_SLACK_MS = 5 * SECOND;

/**
 * Gives the clock time that two supervision ticks skipped: the gap beyond the tick interval when it passes the slack, else 0.
 *
 * @param {number} previousTickMs - The clock of the previous tick.
 * @param {number} now - The clock of this tick.
 * @param {number} tickMs - The tick interval.
 * @returns {number} The skipped time; negative for a backward clock step.
 */
const skippedTime = (previousTickMs, now, tickMs) => {
  const late = now - previousTickMs - tickMs;
  return Math.abs(late) > SUSPENSION_SLACK_MS ? late : 0;
};

/**
 * Carries one base of the liveness rules across a tick, with the skipped time after it.
 *
 * A base that the previous tick read keeps its skipped time and gains the gap of this tick. A base
 * that this tick reads for the first time arrived after the previous tick. When it lies nearer the
 * previous tick than this one, it arrived before the gap, so the gap counts after it; otherwise it
 * arrived after the gap.
 *
 * @param {number | null | undefined} atMs - The base as the run reports it, such as the receive time of the newest event.
 * @param {{atMs: number, shiftMs: number} | null | undefined} previous - The same base as the previous tick carried it.
 * @param {number | null} previousTickMs - The clock of the previous tick, or null at the first tick.
 * @param {number} now - The clock of this tick.
 * @param {number} skipped - The skipped time of this tick.
 * @returns {{atMs: number, shiftMs: number} | null} The base with its skipped time, or null without a base.
 */
const carryBase = (atMs, previous, previousTickMs, now, skipped) => {
  if (atMs === null || atMs === undefined) return null;
  if (previous?.atMs === atMs) return { atMs, shiftMs: previous.shiftMs + skipped };
  const beforeGap = previousTickMs !== null && Math.abs(atMs - previousTickMs) < Math.abs(atMs - now);
  return { atMs, shiftMs: beforeGap ? skipped : 0 };
};

const awakeBase = (base) => (base === null ? null : base.atMs + base.shiftMs);

/**
 * Records one tick in the suspension record of a run.
 *
 * @param {LivenessFacts} facts - The facts of the running job, with the record of the previous verdict.
 * @param {number} now - The clock of this tick.
 * @returns {{skipped: number, suspension: Suspension}} The skipped time of this tick and the new record.
 */
const nextSuspension = (facts, now) => {
  const previous = facts.suspension ?? null;
  const previousTickMs = previous?.tickAtMs ?? null;
  const skipped = previous ? skippedTime(previous.tickAtMs, now, facts.bounds.cancelWatchMs) : 0;
  return {
    skipped,
    suspension: {
      tickAtMs: now,
      suspendedMs: (previous?.suspendedMs ?? 0) + skipped,
      lastEvent: carryBase(facts.lastEventAtMs, previous?.lastEvent, previousTickMs, now, skipped),
      result: carryBase(facts.resultAtMs, previous?.result, previousTickMs, now, skipped),
    },
  };
};

const rootStop = ({ roots, cancelRequested }) => {
  if (!roots.records) return ['root_vanished', 'root'];
  if (!roots.folder) return ['workspace_removed', 'workspace'];
  return cancelRequested ? ['cancel', 'cancel'] : null;
};

const runStop = (facts, now, awake) => {
  const { bounds: limits, spawnedAtMs, userInputAtMs } = facts;
  if (userInputAtMs === null && facts.signInPrompt) return ['startup', 'sign_in_prompt'];
  if (userInputAtMs === null && now - awake.spawnedAtMs >= limits.startup.boundMs) return ['startup', 'startup_bound'];
  if (now - spawnedAtMs >= limits.backstopMs) return ['timeout', 'backstop'];
  if (awake.resultAtMs !== null && now - awake.resultAtMs >= limits.resultToExitMs) return ['result_wait', 'result_wait'];
  return null;
};

/**
 * Judges whether a run still works, and which stop the worker starts now.
 *
 * An event within the quiet threshold, an open step of a non-command tool and an open command step
 * with a live tool process each show work. Quiet starts when the last source stopped holding or at
 * the newest event, whichever is later. A quiet period past the class threshold starts the stall
 * stop. A vanished root, a cancel, a missed startup bound, the backstop and a result without an
 * exit start their own stops, in that order, before the stall stop.
 *
 * With the suspension record of the previous verdict, the quiet, startup and result-wait rules
 * count awake time: a gap between two ticks that passes the slack, from a host sleep or a clock
 * step, moves their bases by the skipped time. The backstop counts wall-clock time from the spawn.
 *
 * @param {LivenessFacts} facts - The facts of the running job.
 * @param {number} now - The current time in milliseconds since the epoch.
 * @returns {LivenessVerdict} The verdict of this tick.
 */
export const livenessVerdict = (facts, now) => {
  const early = rootStop(facts);
  const running = facts.agyAlive && facts.spawnedAtMs !== null;
  if (!running) return verdict(null, null, facts.quietSinceMs, facts.suspension ?? null, ...(early ?? []));
  const { skipped, suspension } = nextSuspension(facts, now);
  const awake = { spawnedAtMs: facts.spawnedAtMs + suspension.suspendedMs, lastEventAtMs: awakeBase(suspension.lastEvent), resultAtMs: awakeBase(suspension.result) };
  const priorQuietMs = facts.quietSinceMs === null || facts.quietSinceMs === undefined ? now : facts.quietSinceMs + skipped;
  const holding = holdingSource(facts.openSteps, facts.liveToolProcesses);
  const quietSinceMs = holding ? null : Math.max(priorQuietMs, awake.lastEventAtMs ?? -Infinity, awake.spawnedAtMs);
  const eventBusy = awake.lastEventAtMs !== null && now - awake.lastEventAtMs < facts.bounds.quietThresholdMs;
  const busy = holding?.busy ?? (eventBusy ? 'event' : null);
  const busyTool = holding?.busyTool ?? null;
  const stop = early ?? runStop(facts, now, awake) ?? (!holding && now - quietSinceMs >= facts.bounds.quietThresholdMs ? ['stalled', 'quiet'] : null);
  return verdict(busy, busyTool, quietSinceMs, suspension, ...(stop ?? []));
};

/**
 * Plans the stop sequences of a platform.
 *
 * POSIX sends SIGINT, SIGTERM and SIGKILL to agy's group with the interrupt and terminate graces;
 * Windows offers no graceful signal to a process tree, so it only kills agy's tree. The startup stop
 * signals agy's own process first, so a credential helper in its group gets the helper grace before
 * the group signals.
 *
 * @param {'linux' | 'darwin' | 'win32'} platform - The platform of the supervisor.
 * @param {Bounds} limits - The bounds whose graces apply.
 * @returns {StopPlan} The stop sequence and the startup stop.
 */
export const stopPlan = (platform, limits) => {
  if (platform === 'win32') {
    const tree = [{ target: 'tree', signal: null, graceMs: 0 }];
    return { steps: tree, startupSteps: tree };
  }
  return {
    steps: [
      { target: 'group', signal: 'SIGINT', graceMs: limits.interruptGraceMs },
      { target: 'group', signal: 'SIGTERM', graceMs: limits.terminateGraceMs },
      { target: 'group', signal: 'SIGKILL', graceMs: 0 },
    ],
    startupSteps: [
      { target: 'leader', signal: 'SIGINT', graceMs: limits.startup.helperGraceMs },
      { target: 'group', signal: 'SIGINT', graceMs: limits.startup.startupGraceMs },
      { target: 'group', signal: 'SIGKILL', graceMs: 0 },
    ],
  };
};

/**
 * Tells whether two identity reads name the same process: equal pid, start time and command name.
 *
 * @param {import('./process.mjs').ProcessIdentity | null | undefined} left - One identity.
 * @param {import('./process.mjs').ProcessIdentity | null | undefined} right - The other identity.
 * @returns {boolean} True when all three fields are equal.
 */
export const sameIdentity = (left, right) =>
  Boolean(left && right) && left.pid === right.pid && left.startedAt === right.startedAt && left.command === right.command;

/**
 * Judges a fresh identity read against a recorded identity.
 *
 * Only a read that finds no process, or a process with another start time or command name, shows
 * that the recorded process is gone. A failed read tells nothing about the process, so its verdict
 * is unknown, and a caller that would stop a run or end a job on a gone process must not act on it.
 *
 * @param {import('./process.mjs').IdentityRead} read - The fresh read.
 * @param {import('./process.mjs').ProcessIdentity} recorded - The recorded identity.
 * @returns {'same' | 'gone' | 'unknown'} The verdict.
 */
export const identityVerdict = (read, recorded) => {
  if (read.status === 'unreadable') return 'unknown';
  return read.status === 'live' && sameIdentity(read.identity, recorded) ? 'same' : 'gone';
};

const censusByPid = (census) => new Map(census.entries.map((entry) => [entry.identity.pid, entry]));

const ancestorsOf = (entry, byPid) => {
  const chain = [];
  const seen = new Set([entry.identity.pid]);
  let parent = byPid.get(entry.parentPid);
  while (parent && !seen.has(parent.identity.pid)) {
    chain.push(parent);
    seen.add(parent.identity.pid);
    parent = byPid.get(parent.parentPid);
  }
  return chain;
};

/**
 * Judges whether a census ties a process to a verified agy process by parentage.
 *
 * The parent chain of the process must reach a verified agy process through live census entries.
 * The process itself does not count as its own ancestor.
 *
 * @param {import('./process.mjs').CensusEntry} candidate - The process to judge.
 * @param {import('./process.mjs').Census} census - The census that holds the process and its ancestors.
 * @param {import('./process.mjs').ProcessIdentity[]} verified - The agy processes that passed the identity and provenance checks.
 * @returns {boolean} True when the tie holds.
 */
export const parentageTie = (candidate, census, verified) =>
  ancestorsOf(candidate, censusByPid(census)).some((ancestor) => verified.some((agy) => sameIdentity(ancestor.identity, agy)));

/**
 * Plans a containment pass after a failed census, which proves no process gone.
 *
 * Every entry counts as live. A reaper keeps only its verified agy processes as targets, because
 * no census ties another process to them, and every other entry is unverified. Each group signal
 * still follows a fresh identity read of its member.
 *
 * @param {LedgerEntry[]} entries - The ledger entries, each process once.
 * @param {import('./process.mjs').Census} census - The failed census.
 * @param {import('./process.mjs').ProcessIdentity[]} [verified] - The verified agy processes of a reaper; absent for the worker's own ledger.
 * @returns {ContainmentPlan} The targets of the pass.
 */
const unknownPlan = (entries, census, verified) => {
  const tied = (entry) => verified === undefined || verified.some((agy) => sameIdentity(agy, entry.identity));
  const targets = entries.filter(tied);
  const posix = census.platform !== 'win32';
  const groups = posix
    ? targets
        .filter((entry) => Number.isInteger(entry.pgid) && entry.pgid > 1)
        .filter((entry, at, all) => all.findIndex((other) => other.pgid === entry.pgid) === at)
        .map((entry) => ({ pgid: entry.pgid, member: entry.identity }))
    : [];
  return { groups, trees: posix ? [] : targets.map((entry) => entry.identity), gone: [], unverified: entries.filter((entry) => !tied(entry)), live: targets };
};

/**
 * Plans one containment pass from the ledger and a fresh census.
 *
 * A group joins the plan only while a member with a matching identity belongs to it. With
 * `verified`, the plan serves a reaper: a live entry joins only when it is a verified agy process or
 * the census ties it to one by parentage, and every other live entry is unverified. A failed census
 * proves no process gone, so every ledger entry stays live or unverified, never gone.
 *
 * @param {LedgerEntry[]} ledger - The recorded descendants of the run.
 * @param {import('./process.mjs').Census} census - A census taken after the ledger.
 * @param {import('./process.mjs').ProcessIdentity[]} [verified] - The verified agy processes of a reaper; absent for the worker's own ledger.
 * @returns {ContainmentPlan} The targets of the pass.
 */
export const containmentPlan = (ledger, census, verified) => {
  const byPid = censusByPid(census);
  const unique = ledger.filter(
    (entry, at) => ledger.findIndex((other) => sameIdentity(other.identity, entry.identity)) === at,
  );
  if (census.error) return unknownPlan(unique, census, verified);
  const matched = unique.map((entry) => ({ entry, live: byPid.get(entry.identity.pid) }));
  const gone = matched.filter(({ entry, live }) => !live || !sameIdentity(live.identity, entry.identity)).map(({ entry }) => entry);
  const alive = matched.filter(({ entry, live }) => live && sameIdentity(live.identity, entry.identity));
  const tied = ({ live }) =>
    verified === undefined || verified.some((agy) => sameIdentity(agy, live.identity)) || parentageTie(live, census, verified);
  const targets = alive.filter(tied);
  const unverified = alive.filter((item) => !tied(item)).map(({ entry }) => entry);
  const posix = census.platform !== 'win32';
  const groups = posix
    ? targets
        .filter(({ live }) => Number.isInteger(live.pgid) && live.pgid > 1)
        .filter(({ live }, at, all) => all.findIndex((other) => other.live.pgid === live.pgid) === at)
        .map(({ live }) => ({ pgid: live.pgid, member: live.identity }))
    : [];
  const trees = posix ? [] : targets.map(({ live }) => live.identity);
  return { groups, trees, gone, unverified, live: targets.map(({ entry }) => entry) };
};

// WHY: a step time is the receive time of its event, which trails its emission by the pipe and the event loop, so a start time compares with that allowance beside the precision of its source.
const RECEIVE_LAG_MS = 100;

const slackOf = (entry) => entry.startPrecisionMs + RECEIVE_LAG_MS;

const openCommandStepAt = (openSteps, entry) => openSteps.findLast((step) => step.commandTool && entry.startedAtMs + slackOf(entry) >= step.openedAtMs) ?? null;

const originOf = (entry, chain, ledgerByPid, run) => {
  if (run.agy && sameIdentity(entry.identity, run.agy)) return { origin: 'agy', openStep: null };
  if (run.firstToolStepAtMs === null || entry.startedAtMs + slackOf(entry) < run.firstToolStepAtMs) return { origin: 'early', openStep: null };
  const step = openCommandStepAt(run.openSteps, entry);
  const belowAgy = chain.findIndex((ancestor) => run.agy && sameIdentity(ancestor.identity, run.agy));
  const throughEarly = chain.slice(0, Math.max(belowAgy, 0)).some((ancestor) => ledgerByPid.get(ancestor.identity.pid)?.origin === 'early');
  if (step && belowAgy !== -1 && !throughEarly) return { origin: 'tool', openStep: { index: step.index, toolName: step.toolName } };
  return { origin: 'other', openStep: null };
};

/**
 * Finds the recorded groups whose id a newer group holds now.
 *
 * A group id names the recorded group only until that group empties; then the system may hand the
 * id to a newer group, whose leader holds the pid of the id. The recorded leader started before
 * any recorded member of its group was first seen, so a leader that started later leads a newer
 * group.
 *
 * @param {LedgerEntry[]} ledger - The ledger so far.
 * @param {Map<number, import('./process.mjs').CensusEntry>} byPid - The census by pid.
 * @returns {Set<number>} The group ids that no longer name a recorded group.
 */
const reusedGroups = (ledger, byPid) => {
  const recorded = new Set(ledger.map((entry) => entry.pgid).filter((pgid) => Number.isInteger(pgid) && pgid > 1));
  const reused = [...recorded].filter((pgid) => {
    const leader = byPid.get(pgid);
    if (!leader || leader.pgid !== pgid || ledger.some((entry) => sameIdentity(entry.identity, leader.identity))) return false;
    const firstSeenMs = ledger
      .filter((entry) => entry.pgid === pgid)
      .reduce((earliest, entry) => Math.min(earliest, entry.firstSeenMs), Infinity);
    return leader.startedAtMs - slackOf(leader) > firstSeenMs;
  });
  return new Set(reused);
};

/**
 * Finds the census entries that join the descendant ledger of a run, with their origin.
 *
 * A process joins when its parent chain reaches agy or a ledger member, or when it shares the
 * group of agy or of a ledger member, so a member that pid 1 adopted stays traced. A group whose
 * id a newer group holds, which a newer leader shows, adds no process. A process that a census
 * sees before any tool step, such as at the spawn or at init, and every process that starts before
 * the first tool step give the origin early. A process that starts while a command step is open
 * and whose parent chain reaches agy without an early member gives the origin tool. Its start time
 * decides, not the census that first sees it, within the precision of the source and the receive
 * delay of step events.
 *
 * @param {LedgerEntry[]} ledger - The ledger so far.
 * @param {import('./process.mjs').Census} census - A fresh census.
 * @param {LedgerRun} run - The run facts at the census.
 * @returns {LedgerEntry[]} The new ledger entries, parents before children.
 */
export const ledgerAdditions = (ledger, census, run) => {
  if (census.error) return [];
  const byPid = censusByPid(census);
  const known = (identity) => ledger.some((entry) => sameIdentity(entry.identity, identity));
  const seed = run.agy && !known(run.agy) && byPid.has(run.agy.pid) && sameIdentity(byPid.get(run.agy.pid).identity, run.agy) ? [byPid.get(run.agy.pid)] : [];
  const reused = reusedGroups(ledger, byPid);
  const step = (members, added) => {
    // WHY: only a member that still lives with its identity can parent a new process; a dead member's pid may name another process now.
    const memberPids = new Set(members.filter((entry) => sameIdentity(byPid.get(entry.identity.pid)?.identity, entry.identity)).map((entry) => entry.identity.pid));
    const memberGroups = new Set(members.map((entry) => entry.pgid).filter((pgid) => Number.isInteger(pgid) && pgid > 1 && !reused.has(pgid)));
    const fresh = census.entries
      .filter((entry) => !members.some((member) => sameIdentity(member.identity, entry.identity)))
      .filter((entry) => memberPids.has(entry.parentPid) || (entry.pgid !== null && memberGroups.has(entry.pgid)));
    return fresh.length === 0 ? added : step([...members, ...fresh], [...added, ...fresh]);
  };
  const liveMembers = [...ledger.map((entry) => ({ identity: entry.identity, pgid: entry.pgid })), ...seed.map((entry) => ({ identity: entry.identity, pgid: entry.pgid }))];
  const found = [...seed, ...step(liveMembers, [])];
  const ledgerByPid = new Map(ledger.map((entry) => [entry.identity.pid, entry]));
  return found
    .toSorted((left, right) => left.startedAtMs - right.startedAtMs)
    .reduce((entries, entry) => {
      const chain = ancestorsOf(entry, byPid);
      const withNew = new Map([...ledgerByPid, ...entries.map((added) => [added.identity.pid, added])]);
      const { origin, openStep } = originOf(entry, chain, withNew, run);
      return [...entries, { identity: entry.identity, parentPid: entry.parentPid, pgid: entry.pgid, origin, firstSeenMs: census.takenAtMs, openStep }];
    }, []);
};

/**
 * Counts the live tool processes of the open command steps, from the ledger and a census.
 *
 * @param {LedgerEntry[]} ledger - The ledger of the run.
 * @param {import('./process.mjs').Census} census - A fresh census.
 * @param {OpenStep[]} openSteps - The open steps.
 * @returns {number} The count of ledger members of origin tool whose process lives and whose step is still open.
 */
export const liveToolCount = (ledger, census, openSteps) => {
  const byPid = censusByPid(census);
  const open = new Set(openSteps.filter((step) => step.commandTool).map((step) => step.index));
  return ledger.filter(
    (entry) => entry.origin === 'tool' && entry.openStep && open.has(entry.openStep.index) && sameIdentity(byPid.get(entry.identity.pid)?.identity, entry.identity),
  ).length;
};
