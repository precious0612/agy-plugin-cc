// SPDX-License-Identifier: Apache-2.0
/** @file Builds the status model, the quiet line and the wait slice from job views and the caller's clock, without effects. */

/**
 * The view facts of one job, as the worker writes them into `workspaces/<key>/jobs/<job id>/state.json`.
 *
 * The worker writes them at most once per second, and at once on each phase change and at the
 * terminal state. They sit at the top level of `state.json`, beside the fields of the base state.
 * Every time field holds epoch milliseconds, so the pure core reads it without a date parser. A
 * field that the worker has not learned yet is null.
 *
 * @typedef {object} ViewFacts
 * @property {string | null} phase - The worker phase.
 * @property {'reading' | 'editing' | 'command' | 'subagents' | 'other tool' | 'none'} activity - The activity label from the tool class of the newest open step, else of the last step.
 * @property {number | null} phaseSince - The start time of the phase.
 * @property {number | null} lastEventAt - The receive time of the newest agy event.
 * @property {number | null} eventCount - The count of agy events so far, or null when the worker records none.
 * @property {{index: number, toolName: string | null, state: string, at: number} | null} lastStep - The index, the tool name, the state and the time of the newest step state.
 * @property {{source: 'open-step' | 'command-process', toolName: string | null} | null} busy - The busy source that the worker found last, or null for none.
 * @property {number | null} quietSince - The time at which the last busy source stopped.
 * @property {{active: number, seen: number}} subagents - The active and the seen subagents of the steps.
 * @property {number | null} usageSoFar - The token count that the steps report so far.
 * @property {number | null} runStartedAt - The spawn time of the main agy process.
 * @property {number | null} classCap - The run-time cap of the job class in milliseconds.
 * @property {number | null} quietThreshold - The quiet time without a busy source after which the stall stop acts, in milliseconds.
 */

/**
 * The per-call facts about one job that the status, result and cancel views add to its job view.
 *
 * The shell gathers them, because they need the session lineage, a file listing or other jobs.
 *
 * @typedef {object} ViewContext
 * @property {'this session' | 'linked session' | 'other session' | 'no session'} relation - The relation of the job owner to the calling session.
 * @property {string | null} ownerShortId - The first 8 characters of the owning session id, for another session.
 * @property {{id: string, kind: string, state: string, pruned: boolean}[]} followUps - The follow-up lineage of the job's conversation up to this job, oldest first, cut to the creating job and the newest 9; empty for a job without a conversation.
 * @property {number} followUpsLeftOut - The count of follow-up lineage jobs that the line leaves out.
 * @property {number} followUpTotal - The count of jobs in the whole follow-up lineage of the conversation; 0 without a conversation.
 * @property {string[]} logs - The paths of the log files that exist, with the home-folder prefix shown as `~`.
 * @property {string | null} workspaceRoot - The workspace root for the resume lines, or null when unknown.
 * @property {string | null} leaseHeldBy - The job whose surviving agy process holds the conversation lease, or null.
 * @property {string[]} survivors - The surviving processes that `reap-drain.json` lists for a reaped job.
 * @property {string[]} progress - At most 4 plugin lines from the tail of `events.ndjson`.
 * @property {string[]} notices - The plugin notices of this job, such as the ownership notice or an unreadable record.
 */

/**
 * The facts of one job that its records hold, read once so that the renderers need no record shape.
 *
 * Request text, ref names and the run values are delegate text. Every other field is plugin text,
 * a checked identifier or a number.
 *
 * @typedef {object} JobDetail
 * @property {string} kindLabel - review, adversarial-review, rescue, stop-gate, transfer-seed, or the recorded kind.
 * @property {string} requestLabel - The plugin label of the request: working tree, branch diff, gate window, write task, read-only task or transfer seed.
 * @property {string | null} requestText - The request text of the job, or null without one.
 * @property {string | null} target - The review target with its ref names, or null for other kinds.
 * @property {'sandboxed' | 'denied' | null} commandMode - The recorded mode of a read-only job, or null.
 * @property {boolean} write - Whether the job may write the workspace.
 * @property {string | null} predecessor - The predecessor job of a follow-up, or null.
 * @property {{agyVersion: string | null, model: string | null, effort: string | null, mode: string | null, permissionMode: string | null, fallbackWarning: string | null}} run - The agy version, model, effort, mode, permission mode and fallback warning of the run; null marks an absence.
 * @property {string[]} subagentTypes - The agy subagent types of the run.
 * @property {string | null} placement - The recorded placement of the run, or null.
 * @property {string | null} billingRoute - The recorded billing route label, or null.
 * @property {number | null} tokens - The total tokens of the result envelope, or null when the run reported none.
 * @property {{code: number | null, signal: string | null} | null} exit - How agy ended, or null without an agy run.
 * @property {string | null} statusLabel - The agy status label of the result, or null without a result line.
 * @property {string | null} finishedReason - The `finished_reason` of the result, or null.
 * @property {string | null} agyError - The AGY_ERROR payload, or null.
 * @property {string[]} softDenyNotices - The soft-deny notices of stderr.
 * @property {string | null} stderrTail - The stored stderr tail, or null when it is empty.
 * @property {string | null} inheritance - The summary of the inherited configuration, or null when the job records none.
 */

/**
 * The time values of one view at the caller's clock, in milliseconds, with the quiet texts.
 *
 * @typedef {object} ViewTiming
 * @property {number | null} elapsedMs - The time since creation of an active job, or the duration of a terminal job.
 * @property {number | null} phaseMs - The time in the current phase, or null when unknown.
 * @property {number | null} runMs - The run time since the spawn of the main agy process, or null before it.
 * @property {string | null} quietLine - The quiet line, or null for a terminal job.
 * @property {string} quietCell - The short quiet form of the table cell; empty for a terminal job.
 */

/**
 * A job view with its view facts and the per-call context, as the status and result renderers take it.
 *
 * `createdMs` and `endedMs` come from the job files, so the core compares numbers only. The shell
 * fills `detail` from the records, and `statusModel` or `withTiming` fills `timing`.
 *
 * @typedef {import('./job-control.mjs').JobView & {facts: ViewFacts | null, context: ViewContext, createdMs: number | null, endedMs: number | null, detail: JobDetail, timing?: ViewTiming}} DetailedView
 */

/**
 * The inputs of the status overview that do not come from job views.
 *
 * @typedef {object} StatusOptions
 * @property {boolean} all - Whether `--all` lifts the cap of 8 recent jobs and lists gate jobs among them.
 * @property {string | null} sessionId - The calling session id in lowercase UUID form, or null.
 * @property {'none' | 'unlinked-clear' | 'no-hooks'} linkGap - The named gap of the session line.
 * @property {{enabled: boolean, failurePolicy: string | null, newestStop: {decision: string, at: number, jobId: string | null} | null, breaker: string | null}} gate - The gate state of the workspace and the newest gated Stop of the lineage.
 * @property {{used: number, budget: number} | null} runSlots - The run leases in use and the run budget, or null when the call could not read them.
 * @property {string[]} readNotices - The notices of the bounded scan, such as a folder count cut by the deadline.
 */

/**
 * The status overview of one call, before rendering.
 *
 * @typedef {object} StatusModel
 * @property {boolean} all - Whether the call asked for `--all`; without it the renderer keeps the report bound.
 * @property {{shortId: string | null, linked: number, gap: 'none' | 'unlinked-clear' | 'no-hooks' | 'no-session'}} session - The session line: the short id, the count of linked earlier sessions and the named gap.
 * @property {{enabled: boolean, failurePolicy: string | null, newestStop: {decision: string, ageMs: number, jobId: string | null} | null, breaker: string | null}} gate - The gate line, with the age of the newest gated Stop at the caller's clock.
 * @property {{count: number, tokens: number | null}} gateRuns - The gate jobs of the lineage and their token usage.
 * @property {{used: number, budget: number} | null} runSlots - The run-slot line, or null when unread.
 * @property {DetailedView[]} active - The active jobs and pending tickets of the lineage, newest first, for the table and the live details.
 * @property {DetailedView | null} latestFinished - The newest terminal job of the lineage that is no gate job, or any newest terminal job with `--all`.
 * @property {DetailedView[]} recent - The other terminal jobs among the newest 8 jobs of the lineage, or every other one with `--all`.
 * @property {{active: {id: string, kind: string, phase: string | null}[], finishedCount: number, newestFinished: string[]}} otherSessions - At most 8 active jobs of other sessions, the count of their finished jobs and the 3 newest finished ids.
 * @property {string[]} notices - The notices below the table.
 */

/**
 * The bounds of one wait call, computed from the shell timeout, the total wait and the time this call has waited.
 *
 * The status handler reports `waitTimedOut` as `totalSpent` and `sliceEnded` as itself, each only
 * for a job that stays active.
 *
 * @typedef {object} WaitSlice
 * @property {number} shellTimeoutMs - The shell timeout of the host: the environment value from 1,000 to 600,000 ms, else 120,000 ms.
 * @property {number} sliceMs - The slice: the smaller of 100 s and the shell timeout minus 20 s, at least 1 s.
 * @property {number} timeoutMs - The total wait of this call after coercion.
 * @property {number} callMs - The bound of this call: the smaller of the slice and the total wait.
 * @property {number} waited - The milliseconds that this call has waited.
 * @property {number} remainingMs - The total wait that remains after this call's wait, at least 0.
 * @property {boolean} sliceEnded - Whether the call reached its bound while wait time remains.
 * @property {boolean} totalSpent - Whether the call spent the whole total wait.
 */

const SHELL_TIMEOUT_DEFAULT_MS = 120_000;
const SHELL_TIMEOUT_MIN_MS = 1000;
const SHELL_TIMEOUT_MAX_MS = 600_000;
const SLICE_CAP_MS = 100_000;
const SLICE_MARGIN_MS = 20_000;
const SLICE_FLOOR_MS = 1000;
const RECENT_EVENT_MS = 30_000;
const RECENT_CAP = 8;
const OTHER_ACTIVE_CAP = 8;
const OTHER_FINISHED_IDS = 3;
const FOLLOW_UP_NEWEST = 9;
const PROGRESS_CAP = 4;
const PROGRESS_LINE_BOUND = 160;
const TOOL_NAME = /^[a-z0-9_]{1,64}$/;
const CONVERSATION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CLOCK_TIME = /T(\d{2}:\d{2}:\d{2})/;
const LINEAGE_RELATIONS = new Set(['this session', 'linked session']);
const ACTIVITIES = new Set(['reading', 'editing', 'reading the web', 'command', 'subagents', 'other tool', 'none']);
const VIEW_FACT_KEYS = ['activity', 'phaseSince', 'lastEventAt', 'eventCount', 'lastStep', 'busy', 'quietSince', 'subagents', 'usageSoFar', 'runStartedAt', 'classCap', 'quietThreshold'];
const COMMAND_BUSY = 'command-process';
const BUSY_SOURCES = new Set(['open-step', COMMAND_BUSY]);
const KIND_LABELS = Object.freeze({ task: 'rescue', gate: 'stop-gate', seed: 'transfer-seed' });
const SCOPE_LABELS = Object.freeze({ branch: 'branch diff', 'working-tree': 'working tree' });

const finite = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : null);
const count = (value) => (Number.isInteger(value) && value >= 0 ? value : 0);
const text = (value) => (typeof value === 'string' && value !== '' ? value : null);
const seconds = (ms) => Math.floor(Math.max(0, ms) / 1000);
const minutes = (ms) => Number((ms / 60_000).toFixed(1));

/**
 * Returns a tool name that passes the pattern of status rows, or the label `other tool`.
 *
 * @param {unknown} name - The tool name from agy.
 * @returns {string} The checked name, or `other tool`.
 */
export const toolLabel = (name) => (typeof name === 'string' && TOOL_NAME.test(name) ? name : 'other tool');

/**
 * Returns a conversation id that has the UUID form, so that it may appear outside a delegate block.
 *
 * @param {unknown} id - The conversation id from agy.
 * @returns {string | null} The id in lowercase, or null for any other value.
 */
export const checkedConversationId = (id) => (typeof id === 'string' && CONVERSATION_ID.test(id) ? id.toLowerCase() : null);

/**
 * Tells whether a view belongs to the session lineage of the call, by the relation that the shell found.
 *
 * @param {DetailedView} view - The view with its context.
 * @returns {boolean} True for a job of this session or of a linked earlier session.
 */
export const inCallLineage = (view) => LINEAGE_RELATIONS.has(view.context.relation);

const stepOf = (step) =>
  step && typeof step === 'object' && Number.isInteger(step.index)
    ? { index: step.index, toolName: text(step.toolName), state: text(step.state) ?? 'other', at: finite(step.at) ?? 0 }
    : null;

const busyOf = (busy) => (busy && BUSY_SOURCES.has(busy.source) ? { source: busy.source, toolName: text(busy.toolName) } : null);

/**
 * Picks the view facts out of a `state.json` record, with every field checked against its type.
 *
 * @param {object | undefined} state - The content of `state.json`.
 * @returns {ViewFacts | null} The view facts, or null when the record holds none.
 */
export const viewFactsOf = (state) => {
  if (!state || typeof state !== 'object' || !VIEW_FACT_KEYS.some((key) => key in state)) return null;
  return {
    phase: text(state.phase),
    activity: ACTIVITIES.has(state.activity) ? state.activity : 'none',
    phaseSince: finite(state.phaseSince),
    lastEventAt: finite(state.lastEventAt),
    eventCount: Number.isInteger(state.eventCount) && state.eventCount >= 0 ? state.eventCount : null,
    lastStep: stepOf(state.lastStep),
    busy: busyOf(state.busy),
    quietSince: finite(state.quietSince),
    subagents: { active: count(state.subagents?.active), seen: count(state.subagents?.seen) },
    usageSoFar: finite(state.usageSoFar),
    runStartedAt: finite(state.runStartedAt),
    classCap: finite(state.classCap),
    quietThreshold: finite(state.quietThreshold),
  };
};

const kindLabelOf = (kind, request) => {
  if (kind === 'review' && request?.variant === 'adversarial-review') return 'adversarial-review';
  return KIND_LABELS[kind] ?? kind;
};

const requestLabelOf = (kind, request) => {
  if (kind === 'gate') return 'gate window';
  if (kind === 'seed') return 'transfer seed';
  if (kind === 'task') return request?.write ? 'write task' : 'read-only task';
  return SCOPE_LABELS[request?.target?.kind ?? request?.target?.scope] ?? 'working tree';
};

const targetOf = (kind, request) => {
  const target = request?.target;
  if (kind !== 'review' || !target) return null;
  const scope = target.kind ?? target.scope ?? 'auto';
  return target.base ? `${scope}, base ${target.base}` : scope;
};

const totalTokens = (usage) => finite(usage?.total_tokens) ?? finite(usage?.totalTokens) ?? finite(usage?.total);

const inheritanceOf = (record) =>
  record && Array.isArray(record.parts)
    ? `${record.parts.length} inherited parts, ${Array.isArray(record.readErrors) ? record.readErrors.length : 0} read errors`
    : null;

/**
 * Reads the facts of one job that its views show, from the records of its folder or its ticket.
 *
 * @param {string} kind - The job kind of the view.
 * @param {{request?: object, state?: object, result?: object}} records - The request, the state and the result record; each may be absent.
 * @returns {JobDetail} The facts.
 */
export const jobDetail = (kind, { request, state, result }) => {
  const facts = result?.facts ?? null;
  const unique = (values) => [...new Set(values.filter((value) => typeof value === 'string' && value !== ''))];
  return {
    kindLabel: kindLabelOf(kind, request),
    requestLabel: requestLabelOf(kind, request),
    requestText: text(request?.taskText) ?? text(request?.focusText) ?? text(request?.rawArguments),
    target: targetOf(kind, request),
    write: Boolean(request?.write),
    commandMode: ['review', 'gate', 'task'].includes(kind) && !request?.write && request?.profile !== 'task-write' &&
      ['sandboxed', 'denied'].includes(state?.commandMode) ? state.commandMode : null,
    predecessor: text(request?.followUp?.predecessorId),
    run: {
      agyVersion: text(facts?.agyVersion) ?? text(state?.agy?.version),
      model: text(facts?.init?.model) ?? text(request?.model),
      effort: text(request?.effort),
      mode: text(state?.requestedMode) ?? text(request?.mode),
      permissionMode: text(facts?.init?.permissionMode) ?? text(state?.initPermissionMode),
      fallbackWarning: text(facts?.fallbackWarning) ?? text(state?.fallbackWarning),
    },
    subagentTypes: unique((facts?.subagents ?? []).map((subagent) => subagent?.type)),
    // WHY: the launch handlers record the placement of the launching call in request.json; the gate records it as a plain string.
    placement: text(request?.placement?.kind) ?? text(request?.placement) ?? text(state?.placement?.kind) ?? text(state?.placement),
    billingRoute: text(result?.billingRoute) ?? text(state?.billingRoute),
    tokens: totalTokens(facts?.usage),
    exit: facts?.exit ? { code: finite(facts.exit.code), signal: text(facts.exit.signal) } : null,
    statusLabel: text(facts?.resultStatus),
    finishedReason: text(facts?.finishedReason),
    agyError: text(facts?.agyError),
    softDenyNotices: (facts?.softDenyNotices ?? []).filter((notice) => typeof notice === 'string'),
    stderrTail: text(facts?.stderrTail),
    inheritance: inheritanceOf(request?.inheritance ?? state?.inheritance ?? result?.inheritance),
  };
};

/**
 * Builds the progress lines of a view from the newest entries of `events.ndjson`.
 *
 * A line holds the receive time, the step index, the checked tool name and the step state. Agy
 * text never reaches a line.
 *
 * @param {{at?: string, event?: object}[]} entries - The parsed entries of the file tail, oldest first.
 * @returns {string[]} At most 4 lines, oldest first, each at most 160 characters.
 */
export const progressLines = (entries) =>
  entries
    .filter((entry) => entry?.event?.kind === 'step' && Number.isInteger(entry.event.index))
    .slice(-PROGRESS_CAP)
    .map(({ at, event }) => {
      const clock = (typeof at === 'string' && CLOCK_TIME.exec(at)?.[1]) || '--:--:--';
      const tool = event.toolName ? ` ${toolLabel(event.toolName)}` : '';
      const state = typeof event.state === 'string' && TOOL_NAME.test(event.state) ? event.state : 'other';
      return `${clock} step ${event.index}${tool}, ${state}`.slice(0, PROGRESS_LINE_BOUND);
    });

/**
 * Cuts a follow-up lineage to the creating job and the newest 9 jobs, and counts the jobs left out.
 *
 * @param {{id: string, kind: string, state: string, pruned: boolean}[]} jobs - The whole lineage up to the viewed job, oldest first.
 * @returns {{followUps: {id: string, kind: string, state: string, pruned: boolean}[], followUpsLeftOut: number}} The jobs that the line shows and the count left out.
 */
export const followUpWindow = (jobs) => {
  if (jobs.length <= FOLLOW_UP_NEWEST + 1) return { followUps: jobs, followUpsLeftOut: 0 };
  return { followUps: [jobs[0], ...jobs.slice(-FOLLOW_UP_NEWEST)], followUpsLeftOut: jobs.length - FOLLOW_UP_NEWEST - 1 };
};

const shellTimeoutOf = (envTimeout) => {
  const value = typeof envTimeout === 'string' && envTimeout.trim() !== '' ? Number(envTimeout) : Number.NaN;
  return Number.isInteger(value) && value >= SHELL_TIMEOUT_MIN_MS && value <= SHELL_TIMEOUT_MAX_MS ? value : SHELL_TIMEOUT_DEFAULT_MS;
};

/**
 * Computes the bounds of one wait call.
 *
 * The slice stays below the shell timeout of the host, so a foreground call ends before the host
 * moves it to the background. The total wait spans several calls; each call waits at most one slice.
 * A call that the host runs in the background has no shell timeout, so its slice is the whole wait.
 *
 * @param {string | undefined} envTimeout - The raw BASH_DEFAULT_TIMEOUT_MS value of the companion's environment.
 * @param {number} totalMs - The total wait of this call, coerced from `--timeout-ms`.
 * @param {number} waitedMs - The milliseconds that this call has waited so far.
 * @param {boolean} [whole] - Whether this call waits the whole time.
 * @returns {WaitSlice} The bounds of the call at that point.
 */
export const waitSlice = (envTimeout, totalMs, waitedMs, whole = false) => {
  const shell = shellTimeoutOf(envTimeout);
  const total = Math.max(0, totalMs);
  const slice = whole ? total : Math.max(SLICE_FLOOR_MS, Math.min(SLICE_CAP_MS, shell - SLICE_MARGIN_MS));
  const waited = Math.max(0, waitedMs);
  const callMs = Math.min(slice, total);
  const totalSpent = waited >= total;
  return {
    shellTimeoutMs: shell,
    sliceMs: slice,
    timeoutMs: total,
    callMs,
    waited,
    remainingMs: Math.max(0, total - waited),
    sliceEnded: !totalSpent && waited >= callMs,
    totalSpent,
  };
};

const phaseOf = (view) => view.facts?.phase ?? view.phase ?? view.state;

const silence = (facts, now) => {
  const lastSignal = facts.lastEventAt ?? facts.runStartedAt;
  return { lastSignal, silentMs: Math.max(0, now - lastSignal) };
};

const stallLeftMs = (facts, lastSignal, now) => {
  const quietStart = Math.max(lastSignal, facts.quietSince ?? lastSignal);
  return Math.max(0, quietStart + facts.quietThreshold - now);
};

/**
 * Builds the quiet line of one job from its view facts and the caller's clock.
 *
 * The first matching form wins: no line for a terminal job, not running yet, the age of a recent
 * event, an open step as the busy source, a live command process as the busy source, or the time
 * left before the stall stop. A quiet period therefore never reads as a hang.
 *
 * @param {DetailedView} view - The job view with its view facts.
 * @param {number} now - The caller's clock in epoch milliseconds.
 * @returns {string | null} The quiet line, or null for a terminal job.
 */
export const quietLine = (view, now) => {
  if (view.terminal) return null;
  const facts = view.facts;
  if ((facts?.runStartedAt ?? null) === null) return `Quiet: not running yet (${phaseOf(view)}).`;
  const { lastSignal, silentMs } = silence(facts, now);
  if (facts.lastEventAt !== null && silentMs < RECENT_EVENT_MS) return `Last event: ${seconds(silentMs)} s ago.`;
  const quiet = `Quiet: no events for ${seconds(silentMs)} s.`;
  if (facts.busy?.source === 'open-step') return `${quiet} Busy: an open ${toolLabel(facts.busy.toolName)} step.`;
  if (facts.busy?.source === COMMAND_BUSY) return `${quiet} Busy: an open command step with a live tool process.`;
  if (facts.quietThreshold === null) return `${quiet} No busy source.`;
  const left = Math.ceil(stallLeftMs(facts, lastSignal, now) / 1000);
  return `${quiet} No busy source. The stall stop acts after ${minutes(facts.quietThreshold)} min of quiet, in ${left} s.`;
};

/**
 * Builds the short quiet form of the table cell of one job.
 *
 * @param {DetailedView} view - The job view with its view facts.
 * @param {number} now - The caller's clock in epoch milliseconds.
 * @returns {string} The cell text; empty for a terminal job.
 */
export const quietCell = (view, now) => {
  if (view.terminal) return '';
  const facts = view.facts;
  if ((facts?.runStartedAt ?? null) === null) return 'not running';
  const { lastSignal, silentMs } = silence(facts, now);
  const quiet = `${seconds(silentMs)} s`;
  if (facts.lastEventAt !== null && silentMs < RECENT_EVENT_MS) return quiet;
  if (facts.busy?.source === 'open-step') return `${quiet}, open ${toolLabel(facts.busy.toolName)} step`;
  if (facts.busy?.source === COMMAND_BUSY) return `${quiet}, live command`;
  if (facts.quietThreshold === null) return `${quiet}, no busy source`;
  return `${quiet}, stall stop in ${Math.ceil(stallLeftMs(facts, lastSignal, now) / 1000)} s`;
};

/**
 * Computes the time values of one view at the caller's clock.
 *
 * @param {DetailedView} view - The job view with its view facts and its creation and end times.
 * @param {number} now - The caller's clock in epoch milliseconds.
 * @returns {ViewTiming} The time values and the quiet texts.
 */
export const viewTiming = (view, now) => {
  const end = view.terminal && view.endedMs !== null ? view.endedMs : now;
  const facts = view.facts;
  return {
    elapsedMs: view.createdMs === null ? null : Math.max(0, end - view.createdMs),
    phaseMs: view.terminal || facts?.phaseSince == null ? null : Math.max(0, now - facts.phaseSince),
    runMs: facts?.runStartedAt == null ? null : Math.max(0, end - facts.runStartedAt),
    quietLine: quietLine(view, now),
    quietCell: quietCell(view, now),
  };
};

/**
 * Adds the time values at the caller's clock to one view.
 *
 * @param {DetailedView} view - The job view.
 * @param {number} now - The caller's clock in epoch milliseconds.
 * @returns {DetailedView} The view with its `timing` field.
 */
export const withTiming = (view, now) => ({ ...view, timing: viewTiming(view, now) });

const newestFirst = (left, right) => (right.createdMs ?? 0) - (left.createdMs ?? 0) || right.id.localeCompare(left.id);

const sumTokens = (views) => {
  const reported = views.map((view) => view.detail.tokens ?? view.facts?.usageSoFar ?? null).filter((value) => value !== null);
  return reported.length === 0 ? null : reported.reduce((sum, value) => sum + value, 0);
};

const gateLine = (gate, now) => ({
  enabled: gate.enabled,
  failurePolicy: gate.failurePolicy,
  breaker: gate.breaker,
  newestStop: gate.newestStop ? { decision: gate.newestStop.decision, ageMs: Math.max(0, now - gate.newestStop.at), jobId: gate.newestStop.jobId } : null,
});

const jobNotices = (views) => views.flatMap((view) => view.context.notices.map((notice) => `${view.id}: ${notice}`));

/**
 * Builds the status overview from the job views of the workspace and the session lineage.
 *
 * Every selection stays inside the lineage, which the relation of each view names. Jobs of other
 * sessions reach only the other-session line. Gate jobs stay out of the latest finished and recent
 * jobs unless the call asks for `--all`; an active gate job still shows in the table.
 *
 * @param {DetailedView[]} views - The job and ticket views that the bounded scan read, in any order.
 * @param {import('./session-links.mjs').Lineage} lineage - The session lineage of the call; empty without a session id.
 * @param {StatusOptions} options - The inputs that do not come from job views.
 * @param {number} now - The caller's clock in epoch milliseconds.
 * @returns {StatusModel} The status model.
 */
export const statusModel = (views, lineage, options, now) => {
  const timed = views.map((view) => withTiming(view, now)).toSorted(newestFirst);
  const mine = timed.filter(inCallLineage);
  const others = timed.filter((view) => !inCallLineage(view));
  const shown = (view) => view.terminal && (options.all || view.kind !== 'gate');
  const latestFinished = mine.find(shown) ?? null;
  const pool = options.all ? mine : mine.slice(0, RECENT_CAP);
  const othersFinished = others.filter((view) => view.terminal);
  const gateJobs = mine.filter((view) => view.kind === 'gate');
  return {
    all: options.all,
    session: {
      shortId: lineage.sessionId ? lineage.sessionId.slice(0, 8) : null,
      linked: lineage.predecessors.length,
      gap: lineage.sessionId ? options.linkGap : 'no-session',
    },
    gate: gateLine(options.gate, now),
    gateRuns: { count: gateJobs.length, tokens: sumTokens(gateJobs) },
    runSlots: options.runSlots,
    active: mine.filter((view) => !view.terminal),
    latestFinished,
    recent: pool.filter((view) => shown(view) && view.id !== latestFinished?.id),
    otherSessions: {
      active: others
        .filter((view) => !view.terminal)
        .slice(0, OTHER_ACTIVE_CAP)
        .map((view) => ({ id: view.id, kind: view.detail.kindLabel, phase: phaseOf(view) })),
      finishedCount: othersFinished.length,
      newestFinished: othersFinished.slice(0, OTHER_FINISHED_IDS).map((view) => view.id),
    },
    notices: [...options.readNotices, ...jobNotices(mine)],
  };
};
