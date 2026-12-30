// SPDX-License-Identifier: Apache-2.0
// Adapted from a reference plugin under the Apache License 2.0; see NOTICE. Changed for the agy plugin.
/** @file Owns one job from its queued state to its terminal state, through the backend port and the per-kind handlers. */

import { createHash, randomBytes } from 'node:crypto';
import { readFileSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { commandRuleLabel } from './agy-command-mode.mjs';
import { toLogFacts } from './agy-events.mjs';
import { billingFacts, startupFacts } from './agy-signatures.mjs';
import { toolClass } from './agy-tools.mjs';
import * as backend from './backend.mjs';
import { admit } from './concurrency.mjs';
import { jobView } from './job-control.mjs';
import { handlerFor } from './kinds.mjs';
import { classifyJob } from './outcome.mjs';
import * as preflight from './preflight.mjs';
import { pidAlive, readIdentity } from './process.mjs';
import { boundsInForce, startReapersFor } from './reaper.mjs';
import * as redactLogs from './redact-logs.mjs';
import { readRunLog } from './redact-logs.mjs';
import { appendLedger, writeDrain } from './state-containment.mjs';
import { CODE_DEFAULTS, readDefaults } from './state-defaults.mjs';
import { leaseName, readLease, releaseLease, takeLease } from './state-leases.mjs';
import { listLive, removeLive } from './state-live.mjs';
import { RESULT_RECORD_BYTES, SCHEMA_VERSION, appendLine, createExclusive, exists, findJobDir, jobFolderBytes, openRoot, readChecked, readJobFiles, readRecord, writeAtomic } from './state.mjs';
import { identityVerdict, livenessVerdict, stopPlan } from './supervision.mjs';

const EVENTS_CAP_BYTES = 16 * 1024 * 1024;
const STDERR_CAP_BYTES = 1024 * 1024;
const NO_EXPECTATION = Object.freeze({ schema: null });
const VIEW_WRITE_GAP_MS = 1000;
const LAUNCH_POLL_MS = 25;
const LEASE_POLL_MS = 250;
// WHY: a transient failure of ps or of the CIM query passes within a few reads, and the worker records its identity once.
const SELF_READS = 5;
const MAX_RUN_BUDGET = 3;
const ACTIVITY_OF_CLASS = Object.freeze({ read: 'reading', effect: 'editing', web: 'reading the web', fanout: 'subagents' });
const WAITING = 'waiting-for-slot';
const PHASES = Object.freeze({
  review: { prepare: 'prepare', spawn: 'confirm', run: 'review', drain: 'verify' },
  gate: { prepare: 'prepare', spawn: 'confirm', run: 'review', drain: 'verify' },
  task: { prepare: 'starting', spawn: 'starting', run: 'running', drain: 'draining' },
  seed: { prepare: 'starting', spawn: 'starting', run: 'running', drain: 'draining' },
});

const now = () => new Date().toISOString();
const isoOf = (ms) => (ms === null || ms === undefined ? null : new Date(ms).toISOString());
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Waits for agy's exit or for a grace period, whichever comes first, and clears the grace timer when the exit wins.
 *
 * @param {Promise<unknown>} exit - Settles when agy exits.
 * @param {number} graceMs - The grace period.
 * @returns {Promise<void>} Settles at the exit or at the end of the grace period.
 */
const raceGrace = (exit, graceMs) =>
  new Promise((resolve) => {
    // PERF: a pending grace timer would hold the worker process open after its terminal record.
    const timer = setTimeout(resolve, graceMs);
    exit.then(() => {
      clearTimeout(timer);
      resolve();
    });
  });

const digestOf = (text) => ({ length: Buffer.byteLength(text), sha256: createHash('sha256').update(text).digest('hex') });

/**
 * Builds the record of `prompt.ndjson`: the stdin text, or only its length and digest when the kind keeps sent text out of the job folder.
 *
 * @param {string} stdinText - The encoded stdin event.
 * @param {'text' | 'digest' | undefined} form - The record form of the kind.
 * @returns {string} The record content.
 */
const promptRecordOf = (stdinText, form) => (form === 'digest' ? `${JSON.stringify(digestOf(stdinText))}\n` : stdinText);

/**
 * Builds the `events.ndjson` form of one event: a `user_input` step of a kind that keeps sent text out of the job folder carries only the length and digest of its text.
 *
 * @param {object} event - The decoded event.
 * @param {'text' | 'digest' | undefined} form - The record form of the kind.
 * @returns {object} The event to record.
 */
const recordedEventOf = (event, form) =>
  form === 'digest' && event.kind === 'step' && event.stepType === 'user_input' && typeof event.textDelta === 'string'
    ? { ...event, textDelta: null, textDigest: digestOf(event.textDelta) }
    : event;

/**
 * Splits a text into the source lines that the startup and billing signatures read.
 *
 * @param {string | null | undefined} text - The text of one stream.
 * @param {'stderr' | 'log'} source - The stream.
 * @returns {{source: 'stderr' | 'log', text: string}[]} The non-empty lines.
 */
const sourceLines = (text, source) =>
  String(text ?? '')
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => ({ source, text: line }));

/**
 * Retains the preflight decision and evidence without copying private permission lists into job facts.
 *
 * @param {import('./preflight.mjs').PreflightResult} checked - The completed preflight.
 * @param {import('./backend-print-probe.mjs').ProbeFacts | null} [probe] - Effective permissions when available.
 * @param {readonly string[]} [startedDenies] - The selective command denies of an overlay that started.
 * @returns {object} Facts for classification and result construction.
 */
export const preflightJobFacts = (checked, probe = null, startedDenies = []) => {
  const { record, conflicts, refused, transport, reasons, pinned, installation, commandMode, commandModeReason } = checked;
  const decision = { installation, commandMode, commandModeReason };
  return Object.freeze({
    preflight: Object.freeze({ record, conflicts, refused, transport, reasons, pinned, ...decision }),
    ...decision,
    expectedPermissionMode: pinned?.toolPermission ?? null,
    ...(probe ? { probe: probeSummary(probe) } : {}),
    ...(startedDenies.length > 0 ? {
      blockedCommands: Object.freeze({ count: startedDenies.length, labels: Object.freeze(startedDenies.map(commandRuleLabel)) }),
    } : {}),
  });
};

const probeSummary = ({ readable, missedBound, version, confirmation }) => Object.freeze({
  readable, missedBound, version, confirmation: confirmation ? { ok: confirmation.ok } : null,
});

/**
 * Builds the RunSpec of a job from its request, the settings of its kind and the bounds in force.
 *
 * The turn limit comes from the bounds, so the print timeout and the backstop share one source.
 *
 * @param {import('./kinds.mjs').JobContext} job - The job folder and request.
 * @param {import('./kinds.mjs').KindSettings} settings - The settings that `prepare` returned.
 * @param {import('./supervision.mjs').Bounds} limits - The bounds of the job class.
 * @param {import('./state-defaults.mjs').DefaultsView | null} defaults - The plugin defaults that the worker read before the spawn.
 * @returns {import('./backend.mjs').RunSpec} The RunSpec.
 */
const runSpecOf = (job, settings, limits, defaults) => ({
  jobId: job.id,
  kind: job.request.kind,
  cwd: settings.cwd,
  addDirs: settings.addDirs,
  schemaPath: settings.schemaPath,
  resume: job.request.resume ?? null,
  permissionProfile: settings.permissionProfile,
  customizationProfile: settings.customizationProfile,
  settingsPath: join(job.dir, 'profile.json'),
  model: job.request.model ?? null,
  effort: job.request.effort ?? null,
  logPath: join(job.dir, 'agy.log'),
  printTimeout: limits.printTimeout,
  supervision: limits,
  defaults,
  ...(settings.permissionsProbe ? { permissionsProbe: true } : {}),
  ...(settings.initCheck ? { initCheck: settings.initCheck } : {}),
});

const ownSandboxOf = (record) => record.settings?.toolPermission === 'proceed-in-sandbox' || record.settings?.enableTerminalSandbox === true;

const planFor = (spec, { record, userLists, transport, installation, commandMode, extraCommandDeny }) => Object.freeze({
  ...spec, userLists, transport, installation, commandMode,
  // WHY: a write task runs under the user's own settings, so only they tell whether its commands start in agy's sandbox.
  ownSandbox: spec.permissionProfile === 'task-write' && ownSandboxOf(record),
  ...(spec.initCheck ? { initCheck: Object.freeze({ ...spec.initCheck, commandMode }) } : {}),
  ...(commandMode === 'sandboxed' && preflight.projectPermissionsPresent(record) ? { projectPermissions: true } : {}),
  ...(extraCommandDeny?.length ? { extraCommandDeny } : {}),
  permissionsProbe: spec.permissionsProbe === true || commandMode === 'sandboxed',
});

const activityOf = (version, step) => {
  if (!step) return 'none';
  if (step.commandTool) return 'command';
  if (step.subagents > 0) return 'subagents';
  if (!step.toolName) return 'other tool';
  return ACTIVITY_OF_CLASS[toolClass(version, step.toolName)] ?? 'other tool';
};

const subagentCount = (value) => (Array.isArray(value) ? value.length : 0);

const tokensOf = (usage) => (usage && Number.isFinite(usage.total_tokens) ? usage.total_tokens : 0);

/**
 * Folds the step events of a run into the view facts that `state.json` carries.
 *
 * @param {Map<number, object>} steps - The newest state of each step, by index.
 * @param {string} version - The agy version of the run.
 * @param {(toolName: string | null) => boolean} commandTool - Whether a tool is the command tool.
 * @returns {{activity: string, subagents: {active: number, seen: number}, usageSoFar: number | null}} The step view facts.
 */
const stepView = (steps, version, commandTool) => {
  const all = [...steps.values()];
  const open = all.filter((step) => step.state !== 'done' && step.state !== 'error');
  const focus = open.at(-1) ?? all.at(-1) ?? null;
  const usage = all.reduce((sum, step) => sum + step.tokens, 0);
  return {
    activity: activityOf(version, focus && { ...focus, commandTool: commandTool(focus.toolName) }),
    subagents: { active: open.reduce((sum, step) => sum + step.subagents, 0), seen: all.reduce((sum, step) => sum + step.subagents, 0) },
    usageSoFar: all.length > 0 ? usage : null,
  };
};

const leaseOrder = (request, settings) => [
  ...(request.kind === 'task' && request.profile === 'task-write' ? [{ kind: 'write-slot', key: null }] : []),
  ...(request.followUp?.conversationId ? [{ kind: 'conversation', key: request.followUp.conversationId }] : []),
  ...(settings?.leases ?? []).filter((lease) => lease.kind !== 'run-slot' && lease.kind !== 'write-slot' && lease.kind !== 'conversation'),
];

const runBudget = (stateRoot) => {
  const value = readDefaults(stateRoot).values['max-parallel']?.value;
  return Number.isInteger(value) && value >= 1 ? Math.min(value, MAX_RUN_BUDGET) : CODE_DEFAULTS['max-parallel'];
};

/**
 * Reads a capped record file of the job folder as text.
 *
 * @param {string} path - The file.
 * @returns {string} The text, or an empty text when the file does not exist.
 * @throws {Error} When a present file cannot be read.
 */
const readBounded = (path) => {
  try {
    return readFileSync(path, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return '';
    throw error;
  }
};

const heartbeatAgeMs = (dir, nowMs) => {
  try {
    // WHY: the heartbeat is an empty file whose modification time is the beat.
    return nowMs - statSync(join(dir, 'heartbeat')).mtimeMs;
  } catch {
    return Infinity;
  }
};

// WHY: each key of these kinds names its own lease file, so a waiter for one key never stands in line for another.
const KEYED_LEASES = new Set(['conversation', 'transfer']);

/**
 * Tells whether the recorded wait of a job wants the same lease as a wanted resource.
 *
 * Run slots form one pool and the write slot is one lease per workspace, so the kind decides for
 * them. A conversation or transfer lease is one lease per key, so the key must match too.
 *
 * @param {{lease?: string, key?: string | number | null} | null | undefined} waitingFor - The `waitingFor` field of a waiting job's `state.json`.
 * @param {{kind: string, key: string | number | null}} want - The wanted resource.
 * @returns {boolean} True when the waiting job wants that lease.
 */
export const wantsSameLease = (waitingFor, want) =>
  waitingFor?.lease === want.kind && (!KEYED_LEASES.has(want.kind) || waitingFor.key === want.key);

/**
 * Lists the live jobs that wait for the lease of a wanted resource, as the admission rule reads them.
 *
 * @param {string} stateRoot - The opened state root.
 * @param {{kind: string, key: string | number | null}} want - The wanted resource.
 * @param {string | null} workspaceKey - The workspace of the lease, or null for run slots across workspaces.
 * @param {number} staleMs - The heartbeat age that makes a waiter stale.
 * @returns {import('./concurrency.mjs').Waiter[]} The waiters.
 */
const liveWaiters = (stateRoot, want, workspaceKey, staleMs) => {
  const nowMs = Date.now();
  return listLive(stateRoot)
    .entries.filter((entry) => workspaceKey === null || entry.workspaceKey === workspaceKey)
    .map((entry) => {
      const dir = join(stateRoot, 'workspaces', entry.workspaceKey, 'jobs', entry.jobId);
      const state = readRecord(join(dir, 'state.json'));
      if (state?.phase !== WAITING || !wantsSameLease(state.waitingFor, want)) return null;
      return { jobId: entry.jobId, createdAtMs: Date.parse(state.createdAt ?? entry.createdAt) || 0, wants: want.kind, stale: heartbeatAgeMs(dir, nowMs) > staleMs };
    })
    .filter(Boolean);
};

const withinPrepareBound = (prepared, boundMs) => {
  if (boundMs === null) return prepared;
  const overrun = Object.assign(new Error('The prepare phase passed its bound.'), { failureClass: 'preparation_failed' });
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(overrun), boundMs);
    prepared.then(
      (settings) => {
        clearTimeout(timer);
        resolve(settings);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
};

const VIEW_BUSY_SOURCES =Object.freeze({ open_step: 'open-step', tool_process: 'command-process' });

const viewBusy = (verdict) => (VIEW_BUSY_SOURCES[verdict.busy] ? { source: VIEW_BUSY_SOURCES[verdict.busy], toolName: verdict.busyTool } : null);

const stopPhaseOf = (activity) => {
  if (activity.resultAtMs !== null) return 'after_result';
  return activity.promptSent ? 'after_prompt' : 'before_prompt';
};

const leasable = (resource) => {
  try {
    leaseName(resource);
    return true;
  } catch {
    return false;
  }
};

// WHY: a cut below this length leaves too little of a text to read.
const MIN_TEXT_CAP = 1024;
const CORE_RESULT_FIELDS = Object.freeze(['schemaVersion', 'jobId', 'kind', 'outcome', 'notices', 'slot', 'rendered', 'completedAt']);

const serializedBytes = (value) => Buffer.byteLength(`${JSON.stringify(value, null, 2)}\n`);

const capText = (text, cap) => {
  if (text.length <= cap) return text;
  // INVARIANT: a split surrogate pair would cost six JSON bytes at one cap and four at the next.
  const end = text.codePointAt(cap - 1) > 0xffff ? cap - 1 : cap;
  const removed = text.length - end;
  const note = `\n[${removed} characters cut to fit the result record]`;
  // INVARIANT: the removed text pays for the note and the extra byte for its escaped line feed.
  return note.length < removed ? `${text.slice(0, end)}${note}` : text;
};

const capTexts = (value, cap) => {
  if (typeof value === 'string') return capText(value, cap);
  if (Array.isArray(value)) return value.map((item) => capTexts(item, cap));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([name, item]) => [name, capTexts(item, cap)]));
  return value;
};

const longestText = (value) => {
  if (typeof value === 'string') return value.length;
  if (value && typeof value === 'object') return Object.values(value).reduce((longest, item) => Math.max(longest, longestText(item)), 0);
  return 0;
};

const largestFit = (low, high, fits) => {
  if (low >= high) return low;
  const middle = Math.ceil((low + high) / 2);
  return fits(middle) ? largestFit(middle, high, fits) : largestFit(low, middle - 1, fits);
};

const fitCapped = (record, maxBytes, truncation) => {
  const entries = Object.entries(record);
  const canCap = (name) => !truncation.renderedWhole || name !== 'rendered';
  const capped = (cap) => ({
    ...Object.fromEntries(entries.map(([name, value]) => [name, canCap(name) ? capTexts(value, cap) : value])),
    truncated: { maxChars: cap, ...truncation },
  });
  const minimum = capped(MIN_TEXT_CAP);
  if (serializedBytes(minimum) > maxBytes) return truncation.renderedWhole ? null : minimum;
  const longest = entries.reduce((length, [name, value]) => canCap(name) ? Math.max(length, longestText(value)) : length, MIN_TEXT_CAP);
  const cap = largestFit(MIN_TEXT_CAP, longest, (candidate) => serializedBytes(capped(candidate)) <= maxBytes);
  return cap === MIN_TEXT_CAP ? minimum : capped(cap);
};

/**
 * Fits a result record to the reader's size bound while preserving the rendered answer when it fits.
 *
 * A record within the bound is returned as-is. Otherwise the largest common cap that fits is
 * recorded in `truncated.maxChars`, with a floor of 1,024 characters. The cap applies first to
 * texts outside the top-level `rendered`, then to those same texts among the core fields when
 * the record needs to drop fields. Only the last pass can cut `rendered`. A cut must shorten the
 * text even with its note. The `truncated` field names any dropped fields and records whether
 * the rendered answer stayed whole.
 *
 * The result may exceed the bound if the core fields still exceed it at the minimum cap.
 *
 * A record within the bound takes one serialization, O(n) in the record size n. A cut takes
 * O(n log m) per pass for a longest text of m characters, with at most three passes.
 *
 * @param {Record<string, unknown>} record - The result record.
 * @param {number} maxBytes - The size bound of the serialized record.
 * @returns {Record<string, unknown>} The fitted record.
 */
export const fitRecord = (record, maxBytes) => {
  if (serializedBytes(record) <= maxBytes) return record;
  const allFields = fitCapped(record, maxBytes, { renderedWhole: true });
  if (allFields) return allFields;
  const core = Object.fromEntries(Object.entries(record).filter(([name]) => CORE_RESULT_FIELDS.includes(name)));
  const droppedFields = Object.keys(record).filter((name) => !Object.hasOwn(core, name));
  const dropped = droppedFields.length > 0 ? { droppedFields } : {};
  return fitCapped(core, maxBytes, { ...dropped, renderedWhole: true }) ?? fitCapped(core, maxBytes, { ...dropped, renderedWhole: false });
};

const candidatesOf = (want, workspaceKey, budget) =>
  want.kind === 'run-slot'
    ? Array.from({ length: budget }, (_, at) => ({ kind: 'run-slot', workspaceKey, key: at + 1 }))
    : [{ kind: want.kind, workspaceKey, key: want.key }];

const refuseStart = (jobId, reason) => {
  process.stderr.write(`worker: job ${jobId}: ${reason}.\n`);
  return 1;
};

const queuedRequest = (dir, jobId, claim) => {
  // WHY: the job reader caps its copy of the request, but the worker needs the full prompt.
  const request = readChecked(join(dir, 'request.json'), {
    maxBytes: Infinity,
    validate: (value) => value !== null && typeof value === 'object' && !Array.isArray(value),
  });
  if (request.status !== 'valid') return { exit: refuseStart(jobId, 'request.json is missing or unreadable') };
  const files = readJobFiles(dir, jobId);
  const unreadable = files.unreadable.find((name) => ['state.json', 'result.json', 'reap.json'].includes(name));
  if (unreadable) return { exit: refuseStart(jobId, `${unreadable} is unreadable`) };
  const state = files.state;
  if (jobView(files).terminal || (state && (state.worker || state.state !== 'queued')) || exists(claim)) return { exit: 0 };
  return { request: request.value };
};

const waitForLaunch = async (path, boundMs) => {
  const deadline = performance.now() + boundMs;
  while (performance.now() < deadline) {
    const { value } = readChecked(path, { maxBytes: Infinity });
    const pid = value?.workerPid;
    const remainingMs = deadline - performance.now();
    if (remainingMs <= 0) break;
    if (Number.isInteger(pid) && pid > 0) return pid;
    await delay(Math.min(LAUNCH_POLL_MS, remainingMs));
  }
  return null;
};

/**
 * Runs the job loop of one worker process.
 *
 * The worker waits for its launch record and claims the queued job before it writes the running
 * state with its process identity, beats a heartbeat and watches for
 * `cancel.json`, which it acknowledges at once. It prepares the kind, takes its leases in the fixed
 * order (write slot, conversation, kind leases, run slot) while it waits in phase
 * `waiting-for-slot`, checks preflight, confirms permissions when required,
 * records the stdin event and starts the run through the port. Each supervision tick asks the liveness rules
 * for a stop and runs the stop sequence of the plan through the port. After the drain it writes
 * `drain.json`, releases its leases in reverse order, classifies the facts with the supervision
 * facts and writes `result.json`, within the reader bound, before the terminal `state.json`. It
 * keeps the conversation lease and the live entry while the drain names a surviving agy process,
 * and the transfer lease until the seed's ledger record exists. It counts the lines that the caps of
 * `events.ndjson` and `stderr.log` keep out, in `state.json` and `result.json`. A vanished root
 * marker or job folder stops the run and ends the worker without a write.
 *
 * @param {{stateRoot: string, jobId: string}} job - The state root and the job id.
 * @param {string} [platform] - Platform used for the preflight command decision.
 * @returns {Promise<number>} The exit status of the worker process.
 */
export const runWorker = async ({ stateRoot, jobId }, platform = process.platform) => {
  const opened = openRoot(stateRoot, { create: false });
  const dir = opened.ok ? findJobDir(stateRoot, jobId) : undefined;
  if (!dir) {
    process.stderr.write(`worker: job ${jobId} was not found in ${stateRoot}.\n`);
    return 1;
  }
  const file = (name) => join(dir, name);
  const claim = file('worker-claim.json');
  const initial = queuedRequest(dir, jobId, claim);
  if (initial.exit !== undefined) return initial.exit;
  const limits = boundsInForce(initial.request);
  const workerPid = await waitForLaunch(file('launch.json'), limits.launchBoundMs);
  if (workerPid === null) return refuseStart(jobId, 'launch.json did not name a worker within the launch bound');
  if (workerPid !== process.pid) return refuseStart(jobId, `launch.json names another worker (pid ${workerPid})`);
  const { request, exit } = queuedRequest(dir, jobId, claim);
  if (exit !== undefined) return exit;
  if (!createExclusive(claim, { schemaVersion: SCHEMA_VERSION, pid: process.pid, at: now() })) return 0;

  const reaped = () => exists(file('reap.json'));
  const handler = handlerFor(request.kind);
  const job = { id: jobId, dir, request, stateRoot };
  const plan = stopPlan(backend.capabilities(), process.platform, limits);
  const phases = PHASES[request.kind] ?? PHASES.task;
  const workspaceKey = request.workspaceKey;
  const ownRead = await readIdentity(process.pid, { reads: SELF_READS });
  const own = ownRead.status === 'live' ? ownRead.identity : null;
  const me = own ? { pid: own.pid, startedAt: own.startedAt, command: own.command } : { pid: process.pid, startedAt: 'unknown', command: 'unknown' };

  // INVARIANT: the worker is the only writer of state.json after the spawn, so it holds the current record in memory.
  const writer = { current: { ...readRecord(file('state.json')) }, lastWriteMs: 0, timer: null, silenced: false };
  const flush = () => {
    clearTimeout(writer.timer);
    writer.timer = null;
    if (writer.silenced) return;
    writer.lastWriteMs = Date.now();
    try {
      writeAtomic(file('state.json'), writer.current);
    } catch (error) {
      // WHY: a removed job folder or data folder fails the write before the heartbeat sees it; the root check then silences every write.
      checkRoots();
      if (!watch.rootGone) throw error;
    }
  };
  const viewFlush = () => {
    try {
      flush();
    } catch {
      // WHY: a view write runs on a timer or a tick, where a throw would end the worker; the next save writes the same record again.
    }
  };
  const save = (patch, { throttled = false } = {}) => {
    const phaseChanged = patch.phase !== undefined && patch.phase !== writer.current.phase;
    writer.current = { ...writer.current, ...patch, ...(phaseChanged ? { phaseSince: Date.now() } : {}), updatedAt: now() };
    if (!throttled || phaseChanged) return flush();
    if (Date.now() - writer.lastWriteMs >= VIEW_WRITE_GAP_MS) return viewFlush();
    writer.timer ??= setTimeout(viewFlush, VIEW_WRITE_GAP_MS - (Date.now() - writer.lastWriteMs));
    return undefined;
  };

  const watch = { cancel: false, rootGone: false, roots: { rootMarker: true, jobFolder: true, workspaceRoot: true }, waiterAlive: request.kind === 'gate' ? true : null };
  const workspaceRoot = request.workspaceRoot ?? null;
  const checkRoots = () => {
    const roots = { rootMarker: exists(join(stateRoot, 'root.json')), jobFolder: exists(dir), workspaceRoot: workspaceRoot === null || exists(workspaceRoot) };
    watch.roots = roots;
    if (!roots.rootMarker || !roots.jobFolder) {
      watch.rootGone = true;
      writer.silenced = true;
    }
  };
  const checkWaiter = async () => {
    if (request.kind !== 'gate' || !request.waiter) return;
    const verdict = identityVerdict(await readIdentity(request.waiter.pid), request.waiter);
    // WHY: a failed read tells nothing about the Stop entry, so the watch keeps its last verdict until a read succeeds.
    if (verdict !== 'unknown') watch.waiterAlive = verdict === 'same';
  };
  const checkCancel = () => {
    if (watch.cancel || watch.rootGone || !exists(file('cancel.json'))) return;
    watch.cancel = true;
    save({ cancelAcknowledgedAt: now() });
  };
  const beat = () => {
    checkRoots();
    if (watch.rootGone) return;
    const at = new Date();
    try {
      utimesSync(file('heartbeat'), at, at);
    } catch {
      // WHY: the job folder can vanish between the root check and the beat; the next check stops the run.
      checkRoots();
    }
    void checkWaiter();
  };

  save({
    state: 'running',
    phase: request.kind === 'review' || request.kind === 'gate' ? phases.prepare : WAITING,
    // WHY: an identity that no read gave stays empty, so a reaper checks the worker by its command line instead of a value that no later read can match.
    worker: { pid: me.pid, pgid: own?.pgid ?? null, startedAt: own?.startedAt ?? null, command: own?.command ?? null },
    classCap: limits.classCapMs,
    quietThreshold: limits.quietThresholdMs,
  });
  writeFileSync(file('heartbeat'), '');
  const heartbeat = setInterval(beat, limits.heartbeatMs);
  const cancelWatch = setInterval(checkCancel, limits.cancelWatchMs);
  const stopWatches = () => {
    clearInterval(heartbeat);
    clearInterval(cancelWatch);
  };
  // INVARIANT: every exit path of the job body, a thrown error included, stops the watches, so the worker process ends.
  const jobBody = async () => {
    startReapersFor(stateRoot, listLive(stateRoot).entries.filter((entry) => entry.workspaceKey === workspaceKey && entry.jobId !== jobId), 'worker', limits);

    const held = [];
    const createdAtMs = Date.parse(request.createdAt ?? writer.current.createdAt ?? '') || Date.now();
    const leaseWait = { waitedMs: 0, wanted: null, holders: [] };
    const reported = new Set();
    const take = (resource) => takeLease(stateRoot, resource, { jobId, reaperId: null, sessionId: null, workspaceKey, holder: me });
    const waitFor = async (want, boundMs, boundKind) => {
      const budget = runBudget(stateRoot);
      const scope = want.kind === 'run-slot' ? null : workspaceKey;
      for (;;) {
        checkCancel();
        if (watch.rootGone) return { exit: true };
        if (watch.cancel) return { cancelled: true };
        const candidates = candidatesOf(want, workspaceKey, budget);
        const leases = candidates.map((resource) => {
          const holder = readLease(stateRoot, resource);
          return { name: leaseName(resource), workspaceKey: scope, holder, stale: holder ? !pidAlive(holder.holder.pid) : false, resource };
        });
        const waiters = liveWaiters(stateRoot, want, scope, limits.heartbeatStaleMs);
        const admission = admit({ jobId, createdAtMs, wants: want.kind }, leases, waiters);
        if (admission.admitted) {
          const resource = candidates.find((candidate) => leaseName(candidate) === admission.lease);
          if (take(resource).taken) {
            held.push(resource);
            return { taken: resource };
          }
        }
        const staleLeases = leases.filter((lease) => lease.stale && lease.holder && !reported.has(lease.holder.jobId ?? lease.holder.reaperId));
        staleLeases.forEach((lease) => {
          reported.add(lease.holder.jobId ?? lease.holder.reaperId);
          startReapersFor(stateRoot, [{ jobId: lease.holder.jobId, workspaceKey: lease.holder.workspaceKey }], 'waiter', limits, { force: true });
        });
        leaseWait.wanted = want.kind;
        leaseWait.holders = admission.holders;
        save({ phase: WAITING, waitingFor: { lease: want.kind, key: want.key ?? null, holders: admission.holders, ahead: admission.ahead } }, { throttled: true });
        if (boundMs !== null && leaseWait.waitedMs >= boundMs) return { exceeded: { bound: boundKind, boundMs } };
        await delay(LEASE_POLL_MS);
        leaseWait.waitedMs += LEASE_POLL_MS;
      }
    };
    // INVARIANT: a release removes only a lease that this worker holds, so a repeated release never touches a later holder's lease.
    const releaseHeld = (kept = () => false) => {
      held
        .toReversed()
        .filter((resource) => !kept(resource))
        .forEach((resource) => releaseLease(stateRoot, resource, me));
    };
    const isTransfer = (resource) => resource.kind === 'transfer';
    const runFailures = [];
    const dropped = { events: 0, stderr: 0 };
    const appendCounted = (name, line, capBytes, counter) => {
      if (appendLine(file(name), line, capBytes)) return;
      dropped[counter] += 1;
      save({ dropped: { ...dropped } }, { throttled: true });
    };

    const supervision = { stop: null, verdict: null, leaseWait: null, spawnedAtMs: null, startupStop: null, earlyProcesses: [] };
    const ledgerSeen = [];
    const supervisionFacts = (survivors) => ({
      jobClass: limits.jobClass,
      stop: supervision.stop,
      leaseWait: supervision.leaseWait,
      deadlines:
        supervision.spawnedAtMs === null
          ? null
          : {
              spawnedAt: isoOf(supervision.spawnedAtMs),
              turnLimitAt: isoOf(supervision.spawnedAtMs + limits.turnLimitMs),
              backstopAt: isoOf(supervision.spawnedAtMs + limits.backstopMs),
              classCapAt: isoOf(supervision.spawnedAtMs + limits.classCapMs),
            },
      quiet: supervision.verdict ? { busy: supervision.verdict.busy, quietSince: isoOf(supervision.verdict.quietSinceMs) } : null,
      suspendedMs: supervision.verdict?.suspension?.suspendedMs ?? 0,
      survivors,
      startupStop: supervision.startupStop,
      earlyProcesses: supervision.earlyProcesses,
    });

    let checkedFacts = {};
    const jobFactsOf = (settings, extra) => ({ cancelRequested: exists(file('cancel.json')), ...settings?.jobFacts, ...checkedFacts, ...extra });
    const maskLogs = () => {
      if (redactLogs.ACTIVE) redactLogs.maskLogCopies(dir, { prefix: '', homePrefix: process.env.HOME ?? process.env.USERPROFILE ?? null });
    };
    const classifyRun = (facts, settings, jobFacts, survivors) =>
      classifyJob({
        kind: request.kind,
        request,
        runFacts: facts,
        supervisionFacts: supervisionFacts(survivors),
        jobFacts,
        expectation: settings?.expectation ?? NO_EXPECTATION,
      });
    const finish = async (facts, settings, { outcome, notices, slot }, classifiedFacts, survivors) => {
      if (reaped()) return;
      const added = handler.beforeResult ? ((await handler.beforeResult(job, { outcome, notices, slot }, facts)) ?? {}) : {};
      // WHY: a seed's ledger record exists from here on, so a second seed of the key that takes the transfer lease reads it.
      releaseHeld((resource) => !isTransfer(resource));
      const jobFacts = { ...classifiedFacts, ...added };
      const result = handler.buildResult({ jobId, request, facts, outcome, notices, jobFacts, expectation: settings?.expectation ?? NO_EXPECTATION, nonce: randomBytes(8).toString('hex') });
      const record = {
        schemaVersion: SCHEMA_VERSION,
        jobId,
        kind: request.kind,
        outcome,
        ...(notices.length > 0 ? { notices } : {}),
        ...(slot ? { slot } : {}),
        ...result.payload,
        renderInput: result.renderInput,
        facts,
        supervision: supervisionFacts(survivors),
        dropped: { ...dropped },
        rendered: result.rendered,
        completedAt: now(),
        folderBytes: jobFolderBytes(dir),
      };
      createExclusive(file('result.json'), fitRecord(record, RESULT_RECORD_BYTES));
      save({ state: outcome.state, phase: 'done', failureClass: outcome.failureClass, completedAt: now(), drain: facts?.drain ?? null, waitingFor: null });
    };
    const conclude = async (facts, settings, extra, survivors = 0) => {
      const jobFacts = jobFactsOf(settings, extra);
      const classification = classifyRun(facts, settings, jobFacts, survivors);
      await finish(facts, settings, classification, jobFacts, survivors);
      if (handler.afterTerminal) await handler.afterTerminal(job, classification.outcome);
    };
    const endWithoutRun = async (settings, extra) => {
      releaseHeld();
      // WHY: a permissions probe before a failed preparation leaves a raw probe.log that can hold the account address.
      maskLogs();
      await conclude(null, settings, extra);
      removeLive(stateRoot, jobId);
      stopWatches();
      return 0;
    };
    const endSilently = () => {
      writer.silenced = true;
      stopWatches();
      return 0;
    };

    const preparationOf = (error) => ({
      preparation: { failureClass: error.failureClass ?? 'preparation_failed', message: error.message, ...(error.reason ? { reason: error.reason } : {}) },
      ...(error.probeFacts ? { probe: probeSummary(error.probeFacts) } : {}),
      ...(error.reason === 'binary_changed' ? { binaryChanged: true } : {}),
      ...(error.jobFacts ?? {}),
    });

    const before = await (async () => {
      const prepared = { settings: null };
      try {
        for (const want of leaseOrder(request, null)) {
          const waited = await waitFor(want, limits.queueBoundMs, 'queue');
          if (!waited.taken) return waited;
        }
        save({ phase: phases.prepare, waitingFor: null });
        prepared.settings = await withinPrepareBound(handler.prepare(job), limits.prepareBoundMs);
        for (const want of leaseOrder(request, prepared.settings).filter((lease) => !held.some((resource) => resource.kind === lease.kind))) {
          const waited = await waitFor(want, limits.queueBoundMs, 'queue');
          if (!waited.taken) return { ...waited, settings: prepared.settings };
        }
        // WHY: a kind check that needs its own lease, such as the newest ledger record under the transfer lease, runs once the lease is held.
        const leased = handler.afterLeases ? await handler.afterLeases(job) : {};
        const settings = { ...prepared.settings, jobFacts: { ...prepared.settings.jobFacts, ...leased } };
        prepared.settings = settings;
        const slot = await waitFor({ kind: 'run-slot', key: null }, limits.gateSlotWaitMs ?? limits.queueBoundMs, limits.gateSlotWaitMs === null ? 'queue' : 'gate_slot');
        if (!slot.taken) return { ...slot, settings };
        save({ phase: phases.spawn, waitingFor: null, requestedMode: settings.mode ?? null });
        return { settings };
      } catch (error) {
        return { error, settings: prepared.settings };
      }
    })();
    if (before.exit) return endSilently();
    if (before.cancelled) return endWithoutRun(before.settings ?? null, {});
    if (before.error) return endWithoutRun(before.settings, preparationOf(before.error));
    if (before.exceeded) {
      supervision.leaseWait = { ...before.exceeded, exceeded: true, waitedMs: leaseWait.waitedMs, wanted: leaseWait.wanted, holders: leaseWait.holders };
      const gate = before.exceeded.bound === 'gate_slot';
      const message = `The job waited ${Math.round(leaseWait.waitedMs / 1000)} s for the ${leaseWait.wanted} lease, held by ${leaseWait.holders.join(', ') || 'another job'}.`;
      return endWithoutRun(before.settings, { preparation: { failureClass: gate ? 'parallel_cap' : 'preparation_failed', message } });
    }

    const steps = new Map();
    const runState = { version: 'unknown', handle: null, stopping: null };
    const commandTool = (toolName) => Boolean(runState.handle?.activity?.().openSteps.some((step) => step.toolName === toolName && step.commandTool));
    const recordStep = (event) => {
      const prior = steps.get(event.index);
      steps.set(event.index, {
        index: event.index,
        toolName: event.toolName ?? prior?.toolName ?? null,
        state: event.state,
        subagents: subagentCount(event.subagents) || prior?.subagents || 0,
        tokens: tokensOf(event.usage) || prior?.tokens || 0,
        at: Date.now(),
      });
      const step = steps.get(event.index);
      save(
        {
          lastStep: { index: step.index, toolName: step.toolName, state: step.state, stepType: event.stepType, at: step.at },
          ...stepView(steps, runState.version, commandTool),
        },
        { throttled: true },
      );
    };
    const onEvent = (event) => {
      try {
        recordEvent(event);
      } catch (error) {
        // WHY: a removed data folder makes every record write fail; the next root check then stops the run without a write.
        checkRoots();
        if (!watch.rootGone) throw error;
      }
    };
    // WHY: a failed identity read at the spawn leaves the run record without a start time, and a reaper verifies agy only with one.
    const recordAgyIdentity = (entry) => {
      const agy = writer.current.agy;
      if (entry.origin !== 'agy' || !agy || agy.startedAt) return;
      save({ agy: { ...agy, startedAt: entry.identity.startedAt, command: entry.identity.command } });
    };
    const takeConversationLease = (conversationId) => {
      const resource = { kind: 'conversation', workspaceKey, key: conversationId };
      // WHY: agy supplies the id, so an id that cannot name a lease file leaves the run without the lease instead of ending the worker.
      if (!leasable(resource)) {
        runFailures.push({ check: 'conversation_lease', at: now(), reason: 'The conversation id of the init event cannot name a lease file.' });
        return;
      }
      if (take(resource).taken) held.push(resource);
    };
    const recordEvent = (event) => {
      if (watch.rootGone) return;
      if (event.kind === 'ledger') {
        ledgerSeen.push(event.entry);
        appendLedger(dir, event.entry);
        recordAgyIdentity(event.entry);
        return;
      }
      const at = now();
      const recorded = event.kind === 'decode_failure' ? { at, raw: event.raw } : { at, event: recordedEventOf(event, before.settings.promptRecord) };
      appendCounted('events.ndjson', JSON.stringify(recorded), EVENTS_CAP_BYTES, 'events');
      if (event.kind === 'notice') appendCounted('stderr.log', event.text, STDERR_CAP_BYTES, 'stderr');
      if (event.kind !== 'notice') save({ lastEventAt: Date.now(), eventCount: (writer.current.eventCount ?? 0) + 1 }, { throttled: true });
      if (event.kind === 'init') {
        save({ phase: phases.run, conversationId: event.conversationId, initPermissionMode: event.permissionMode });
        if (request.kind === 'task' && !request.followUp && event.conversationId) takeConversationLease(event.conversationId);
      }
      if (event.kind === 'step' && event.index !== null) recordStep(event);
      if (handler.onEvent) handler.onEvent(job, event);
    };

    const interrupted = () => {
      if (reaped()) return { stop: true };
      return watch.cancel || exists(file('cancel.json')) ? { settings: before.settings, cancelled: true } : null;
    };

    const needsPermissionProbe = (planned, confirmed) => planned.permissionsProbe && !confirmed;

    /**
     * Confirms the final policy before prompt construction, checking a replacement overlay only when required.
     *
     * @param {import('./backend.mjs').RunSpec} spec - The job specification before policy selection.
     * @param {import('./preflight.mjs').PreflightResult} selected - The initial preflight decision.
     * @returns {Promise<{planned: ReturnType<typeof planFor>, probeFacts: import('./backend-print-probe.mjs').ProbeFacts | null} | {stop: true} | {settings: object, cancelled?: true, refused?: true}>} The confirmed plan and evidence, or an early worker outcome.
     * @throws {Error} When preflight or permission confirmation fails.
     */
    const confirmPolicy = async (spec, selected) => {
      const publish = (checked, probe) => {
        checkedFacts = preflightJobFacts(checked, probe);
        const { commandMode, commandModeReason, expectedPermissionMode } = checkedFacts;
        const { record, ...summary } = checkedFacts.preflight;
        const inheritance = { parts: record.parts, readErrors: record.readErrors };
        save({ preflight: summary, inheritance, commandMode, commandModeReason, expectedPermissionMode });
      };
      const afterSelection = interrupted();
      if (afterSelection?.stop) return afterSelection;
      if (selected.refused || selected.error || afterSelection) {
        publish(selected);
        if (selected.refused) return { settings: before.settings, refused: true };
        if (selected.error) throw selected.error;
        return afterSelection;
      }
      // WHY: a sandboxed overlay can reveal restrictions absent from the saved settings.
      const initial = planFor(spec, selected);
      const first = selected.commandMode === 'sandboxed' ? await backend.confirmProfile(initial).catch((error) => {
        if (!reaped()) publish(selected);
        throw error;
      }) : null;
      if (reaped()) return { stop: true };
      let checked = first ? preflight.applyProbeRules(selected, spec, first) : selected;
      const changed = checked !== selected;
      let planned = changed ? planFor(spec, checked) : initial;
      let confirmed = changed ? null : first;
      publish(checked, confirmed);
      const afterSelectionCheck = interrupted();
      if (afterSelectionCheck) return afterSelectionCheck;
      if (planned.extraCommandDeny) {
        const selective = await backend.confirmProfile(planned);
        const afterSelective = interrupted();
        if (afterSelective) return afterSelective;
        const final = preflight.applyProbeRules(checked, spec, selective);
        if (final === checked) {
          confirmed = selective;
          checkedFacts = preflightJobFacts(checked, confirmed);
        } else {
          checked = final;
          planned = planFor(spec, checked);
          publish(checked);
          const beforeDenied = interrupted();
          if (beforeDenied) return beforeDenied;
        }
      }
      const probeFacts = needsPermissionProbe(planned, confirmed)
        ? await backend.confirmProfile({ ...planned, reconfirm: changed })
        : confirmed;
      if (probeFacts && !confirmed) checkedFacts = preflightJobFacts(checked, probeFacts);
      return Object.freeze({ planned, probeFacts });
    };

    const started = await (async () => {
      const { settings } = before;
      try {
        // WHY: the defaults count as read before the first spawn, the permissions probe included, so a later setup change cannot split one job.
        const defaults = readDefaults(stateRoot);
        const spec = runSpecOf(job, settings, limits, defaults);
        const initialStop = interrupted();
        if (initialStop) return initialStop;
        const selected = await preflight.runPreflight(job, spec, process.env, platform);
        const policy = await confirmPolicy(spec, selected);
        if (!('planned' in policy)) return policy;
        const { planned, probeFacts } = policy;
        const afterConfirmation = interrupted();
        if (afterConfirmation) return afterConfirmation;
        const template = settings.template ?? readFileSync(settings.templatePath, 'utf8');
        const turnText = handler.buildPrompt(request, template, settings.promptValues ?? {}, planned.commandMode);
        const run = Object.freeze({ ...planned, turnText, probeFacts });
        createExclusive(file('prompt.ndjson'), promptRecordOf(backend.encodeTurn(run), settings.promptRecord));
        const beforeStart = interrupted();
        if (beforeStart) return beforeStart;
        const handle = await backend.start(run, onEvent);
        if (planned.extraCommandDeny) {
          checkedFacts = preflightJobFacts(checkedFacts.preflight, probeFacts, planned.extraCommandDeny);
        }
        return { settings, handle, preflight: checkedFacts.preflight };
      } catch (error) {
        return { settings, error };
      }
    })();
    if (started.stop) {
      releaseHeld();
      stopWatches();
      return 0;
    }
    if (started.cancelled) return endWithoutRun(started.settings, {});
    if (started.error) return endWithoutRun(started.settings, preparationOf(started.error));
    if (started.refused) return endWithoutRun(started.settings, {});

    const { settings, handle } = started;
    runState.handle = handle;
    runState.version = handle.version;
    supervision.spawnedAtMs = Date.parse(handle.startedAt) || Date.now();
    save({
      transport: handle.transport,
      agy: {
        pid: handle.pid,
        pgid: handle.pgid,
        startedAt: handle.processIdentity?.startedAt ?? null,
        command: handle.processIdentity?.command ?? null,
        jobId,
        logPath: join(dir, 'agy.log'),
        transport: handle.transport,
        path: handle.agyPath,
        version: handle.version,
        identity: handle.identity,
        spawnedAt: handle.startedAt,
      },
      runStartedAt: supervision.spawnedAtMs,
    });

    const portMethod = (step) => (step.method === 'interrupt' && step.target === 'leader' ? 'interrupt-leader' : step.method);
    const milestoneOf = (activity) => {
      if (activity.userInputAtMs !== null) return 'first_step';
      if (activity.initAtMs === null) return 'spawn';
      return activity.promptSent ? 'user_event' : 'init';
    };
    const runStop = async (trigger, source, activity) => {
      const fact = { trigger, phase: stopPhaseOf(activity), source, at: now(), signals: [] };
      supervision.stop = fact;
      if (trigger === 'startup') {
        supervision.startupStop = { promptSent: activity.promptSent, milestone: milestoneOf(activity) };
        // WHY: K6 names a slow MCP server only by an early process that still lived when the startup stop began.
        supervision.earlyProcesses = ledgerSeen.filter((entry) => entry.origin === 'early' && pidAlive(entry.identity.pid));
      }
      if (trigger !== 'root_vanished') save({ phase: 'stopping', stopTrigger: trigger });
      for (const step of trigger === 'startup' ? plan.startupSteps : plan.steps) {
        if (handle.activity().exited) break;
        const sent = await backend.cancel(handle, portMethod(step));
        fact.signals.push({ signal: step.signal ?? 'taskkill', at: sent.at, target: step.target, pid: handle.pid, pgid: handle.pgid, sent: sent.sent, reason: sent.sent ? null : 'not_delivered' });
        await raceGrace(handle.exit, step.graceMs);
      }
    };
    const tick = () => {
      if (runState.stopping) return;
      // WHY: a vanished root fails the view writes of this tick, so the tick checks the roots first and stops the run instead.
      checkRoots();
      checkCancel();
      const activity = handle.activity();
      const verdict = livenessVerdict(
        {
          bounds: limits,
          agyAlive: !activity.exited,
          spawnedAtMs: supervision.spawnedAtMs,
          promptSent: activity.promptSent,
          userInputAtMs: activity.userInputAtMs,
          signInPrompt: activity.signInPrompt,
          lastEventAtMs: activity.lastEventAtMs,
          resultAtMs: activity.resultAtMs,
          openSteps: activity.openSteps,
          liveToolProcesses: activity.liveToolProcesses,
          quietSinceMs: supervision.verdict ? supervision.verdict.quietSinceMs : supervision.spawnedAtMs,
          roots: watch.roots,
          waiterAlive: watch.waiterAlive,
          cancelRequested: watch.cancel,
          suspension: supervision.verdict?.suspension ?? null,
        },
        Date.now(),
      );
      supervision.verdict = verdict;
      if (!watch.rootGone) save({ busy: viewBusy(verdict), quietSince: verdict.quietSinceMs }, { throttled: true });
      if (!verdict.stop) return;
      runState.stopping = runStop(verdict.stop, verdict.stopSource, activity);
      // WHY: the drain awaits the stop and reports its failure; this handler keeps a failed stop from ending the worker before agy's exit.
      runState.stopping.catch(() => {});
    };
    const supervise = setInterval(tick, limits.cancelWatchMs);
    try {
      const facts = await handle.facts;
      clearInterval(supervise);
      await runState.stopping;
      if (watch.rootGone || supervision.stop?.trigger === 'root_vanished') return endSilently();
      save({ phase: phases.drain });
      const drain = facts.drain ?? {};
      const survivors = drain.survivors ?? [];
      const agySurvivor = survivors.some((entry) => entry.origin === 'agy');
      writeDrain(dir, {
        jobId,
        owner: 'worker',
        end: drain.end ?? (supervision.stop ? 'stop' : 'natural'),
        pipesClosed: drain.pipesClosed ?? false,
        signals: [...(supervision.stop?.signals ?? []), ...(drain.signals ?? [])],
        survivors,
        unverified: [],
        finalCensus: drain.finalCensus ?? { at: now(), liveMembers: survivors.length },
        failures: [...(drain.failures ?? []), ...runFailures],
        completedAt: drain.completedAt ?? now(),
      });
      // WHY: a second seed of the key reads the ledger once it holds the transfer lease, so that lease outlives the ledger record of `conclude`.
      releaseHeld((resource) => isTransfer(resource) || (agySurvivor && resource.kind === 'conversation'));
      maskLogs();
      const log = readRunLog(dir);
      const stderrText = readBounded(file('stderr.log'));
      const run = { ...facts, logFacts: log === null ? null : toLogFacts(log, facts.agyVersion) };
      const verified = handler.verify ? await handler.verify(job, run) : {};
      const attribution = preflight.ACTIVE
        ? preflight.attributeRun(run, started.preflight, request, { supervision: supervisionFacts(survivors.length), contextDir: settings.jobFacts?.contextDir ?? null })
        : {};
      const startup = startupFacts(run.agyVersion, [...sourceLines(stderrText, 'stderr'), ...sourceLines(log, 'log')]);
      const billing = billingFacts(run.agyVersion, sourceLines(stderrText, 'stderr'), run.agyError);
      await conclude(run, settings, {
        reportedPermissionMode: run.init?.permissionMode ?? null,
        binaryChanged: run.confirmation?.problems.some(({ fact }) => fact === 'identity') ?? false,
        startup, billing, ...attribution, ...verified,
      }, survivors.length);
      if (!agySurvivor) removeLive(stateRoot, jobId);
      return 0;
    } catch (error) {
      // WHY: the facts settle only after agy's exit, so a signal here could reach only a process that took agy's number; a vanished root ends without a write.
      checkRoots();
      if (watch.rootGone) return endSilently();
      throw error;
    } finally {
      clearInterval(supervise);
      stopWatches();
      flush();
      // WHY: a failed step or a reaped job skips the release after the ledger record, so every exit of the run releases the transfer lease.
      releaseHeld((resource) => !isTransfer(resource));
    }
  };
  try {
    return await jobBody();
  } finally {
    stopWatches();
  }
};
