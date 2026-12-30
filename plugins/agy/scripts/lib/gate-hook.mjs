// SPDX-License-Identifier: Apache-2.0
/** @file Runs one gated Stop of an enabled workspace, and takes the first turn mark of a session at SessionStart. */

import { createHash, randomBytes } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { PLUGIN_ROOT, readPromptTemplate, readSchema } from './assets.mjs';
import * as concurrency from './concurrency.mjs';
import * as disclosure from './disclosure.mjs';
import { STATE_DROPPED_NOTICE, addNotice, decide, failureGroup, guard, internalErrorDecision, renderOutput } from './gate-policy.mjs';
import { WINDOW_BOUND_MS, buildWindow, inheritMark, markOf, takeMark } from './gate-window.mjs';
import * as guidanceTable from './guidance.mjs';
import { COMPANION_ENTRY } from './handlers/cli-contract.mjs';
import * as hostSettings from './host-settings.mjs';
import { folderFacts, gateLaunch } from './launch-gate.mjs';
import { jobView } from './job-control.mjs';
import { observe } from './job-reader.mjs';
import { GATE_PROMPT_ASSET, GATE_SCHEMA_ASSET, MESSAGE_FILE } from './kind-gate.mjs';
import { DRIFT_BEFORE_FILE, WRITES_CAP_BYTES, WRITES_FILE } from './kind-task.mjs';
import { launch, takeFirstRunNotice } from './launch.mjs';
import * as processes from './process.mjs';
import * as readinessGate from './readiness-gate.mjs';
import * as redaction from './redact.mjs';
import * as sessionLinks from './session-links.mjs';
import {
  createGateState,
  createMark,
  createSuspension,
  pruneSessionFiles,
  readConfig,
  readGate,
  readNewestMark,
  readNewestState,
  readSuspension,
} from './state-gate.mjs';
import * as leases from './state-leases.mjs';
import * as sessions from './state-sessions.mjs';
import { SCHEMA_VERSION, checkStateRootArgument, createExclusive, isSessionId, listJobs, openRoot, readChecked, readJobFiles } from './state.mjs';
import { gateEnabledIn, inputWorkspace } from './stop-hook.mjs';
import { changedPaths } from './task-result.mjs';

/** Whether the SessionStart entry takes the first turn mark and the Stop entry runs the gated Stop; the owning package sets it once the gate hook is implemented. */
export const ACTIVE = true;

/**
 * The output of one gated Stop: at most one JSON object for stdout, and a diagnostic line for stderr.
 *
 * @typedef {object} GateOutput
 * @property {string} stdout - The JSON object of the decision, or empty to allow the stop.
 * @property {string} stderr - The diagnostic line for the hook log, or empty.
 */

/**
 * The one JSON object that a gated Stop prints on stdout. A silent allow prints no object.
 *
 * A block carries the decision and the reason. Every path that does not allow silently carries
 * the systemMessage, which holds plugin text, counts, job ids and class names only.
 *
 * @typedef {object} StopHookJson
 * @property {'block'} [decision] - Present only for a block.
 * @property {string} [reason] - The block reason for Claude; agy text sits inside the delegate block.
 * @property {string} [systemMessage] - The notice for the user.
 */

/**
 * The effects that a gated Stop uses, so a test can replace the providers of other modules.
 *
 * @typedef {object} GateDeps
 * @property {Record<string, string | undefined>} env - The environment of the hook process.
 * @property {string} cwd - The working folder of the hook process.
 * @property {() => number} now - The wall clock in epoch milliseconds.
 * @property {(ms: number) => Promise<void>} sleep - Waits a number of milliseconds.
 * @property {(pid: number) => Promise<import('./process.mjs').ProcessIdentity | null>} identity - Reads the identity of a process.
 * @property {(stateRoot: string, workspaceKey: string, sessionId: string, holder: import('./process.mjs').ProcessIdentity) => Promise<{status: 'taken' | 'held', release: () => void}>} lease - Takes the gate lease of the session.
 * @property {() => readonly string[]} acceptedDisclosureVersions - The gate disclosure versions that still authorize a review.
 * @property {(text: string) => string} redact - Masks Claude's message.
 * @property {(context: {stateRoot: string, dataFolder: string, workspace: {root: string, key: string}, workingFolder: string}) => import('./readiness-gate.mjs').CoveringGrant[]} grants - Evaluates readiness check R21.
 * @property {(context: {stateRoot: string, dataFolder: string, workspace: {root: string, key: string}}) => Promise<import('./readiness.mjs').LaunchVerdict> | import('./readiness.mjs').LaunchVerdict} launchGate - Decides the hook launch.
 * @property {(stateRoot: string, workspaceKey: string, sessionId: string) => string[]} activeJobs - Lists the active jobs of the session lineage.
 * @property {(stateRoot: string) => string | null} firstRunNotice - Returns the notice when it takes the first-run marker, or null when the marker exists or cannot be written.
 * @property {(stateRoot: string, sessionId: string) => string | null} predecessorOf - Names the session that /clear replaced, from the link record.
 * @property {(stateRoot: string, workspaceKey: string, root: string, mark: import('./state-gate.mjs').TurnMark | null) => import('./gate-window.mjs').AttributionRecord[]} jobRecords - Reads the job records for the attribution.
 * @property {(failureClass: string) => string | null} fixFor - The fix text of a failure class.
 * @property {(request: import('./launch.mjs').LaunchRequest) => {jobId: string, jobDir: string}} launch - Launches the gate job.
 * @property {{deadlineMs: number, pollMs: number, windowMs: number}} bounds - The gate deadline from the start of the Stop entry, the poll interval and the window bound.
 */

const GATE_DEADLINE_MS = 720_000;
const POLL_MS = 500;
const MARK_BUDGET_MS = 2000;
const MESSAGE_MAX_BYTES = 16 * 1024;
const MESSAGE_CUT_NOTE = '\n[agy plugin: the message was cut to 16 KiB]';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const VERDICT_STATES = new Set(['completed', 'degraded']);
// WHY: the writer appends a line while the file stays below its cap, so the last line can pass the cap.
const WRITES_READ_BYTES = 2 * WRITES_CAP_BYTES;
// WHY: the probe record holds up to 1 MiB of probe output, which JSON escaping can grow several times.
const PROBE_READ_BYTES = 16 * 1024 * 1024;
const PROBE_FILE = 'probe.json';
const SELECTIVE_PROBE_FILE = 'probe-selective.json';
const DENIED_PROBE_FILE = 'probe-denied.json';
// WHY: a drift record lists up to 100,000 entries, each with its path, type, size and time.
const DRIFT_READ_BYTES = 32 * 1024 * 1024;

const canonicalSession = (value) => {
  if (typeof value !== 'string') return null;
  const id = UUID.test(value) ? value.toLowerCase() : value;
  return isSessionId(id) ? id : null;
};

const sameIdentity = (a, b) => Boolean(a && b) && a.pid === b.pid && a.startedAt === b.startedAt && a.command === b.command;

/**
 * Takes the gate lease of a session, and replaces a lease whose holder fails the identity check.
 *
 * @param {string} stateRoot - The opened state root.
 * @param {string} workspaceKey - The workspace key.
 * @param {string} sessionId - The session id.
 * @param {import('./process.mjs').ProcessIdentity} holder - The identity of this Stop entry.
 * @returns {Promise<{status: 'taken' | 'held', release: () => void}>} Whether this Stop holds the lease, and its release.
 */
const takeGateLease = async (stateRoot, workspaceKey, sessionId, holder) => {
  const resource = { kind: 'gate', workspaceKey, key: sessionId };
  const fields = { jobId: null, reaperId: null, sessionId, workspaceKey, holder };
  const held = { status: 'held', release: () => {} };
  const taken = { status: 'taken', release: () => leases.releaseLease(stateRoot, resource, holder) };
  const first = leases.takeLease(stateRoot, resource, fields);
  if (first.taken) return taken;
  if (!first.record) return held;
  const current = await processes.identity(first.record.holder?.pid);
  const ageMs = Date.now() - Date.parse(first.record.takenAt ?? '');
  const lease = { name: `gate-${sessionId}`, workspaceKey, holder: first.record };
  const stale = concurrency.staleHolder(lease, { holderAlive: sameIdentity(current, first.record.holder), jobTerminal: null, liveEntry: null, agySurvivor: null, ageMs });
  if (!stale || !leases.reclaimLease(stateRoot, resource, first.record)) return held;
  return leases.takeLease(stateRoot, resource, fields).taken ? taken : held;
};

const resolvedPath = (path) => {
  try {
    return { path, realPath: realpathSync(path) };
  } catch {
    return { path, realPath: null };
  }
};

// WHY: setup and the launch gate read the same settings with the same home folder and the same folders, so the Stop finds every grant that blocks the toggle.
const collectGrants = ({ stateRoot, dataFolder, workspace, workingFolder, env }) => {
  const view = hostSettings.readHostSettings(stateRoot, env.CLAUDE_CONFIG_DIR ?? null, workspace.root, process.platform, { home: env.HOME ?? null });
  return readinessGate.grantsOnDataFolder(view, folderFacts(workingFolder, view, env), resolvedPath(dataFolder));
};

// WHY: a hook launch meets the same facts as a command launch: the name signals, the probes, the agy candidate and its cached window.
const hookLaunchVerdict = async ({ stateRoot, workspace, env }) => (await gateLaunch('review', { 'state-root': stateRoot }, env, { hookLaunch: true, cwd: workspace.root })).verdict;

const lineageActiveJobs = (stateRoot, workspaceKey, sessionId) => {
  const lineage = (() => {
    try {
      return sessionLinks.lineage(sessionId, sessions.readLinks(stateRoot, sessionId));
    } catch {
      // WHY: the running-task note is advisory, so a lineage that cannot be read narrows the note to this session.
      return { sessionId, predecessors: [] };
    }
  })();
  const owned = (id, ownerId) => {
    if (ownerId === sessionId) return true;
    try {
      return sessionLinks.inLineage(id, ownerId, lineage);
    } catch {
      return false;
    }
  };
  return listJobs(stateRoot, { workspaceKey })
    .map(({ id, dir }) => jobView(readJobFiles(dir, id)))
    .filter((view) => !view.terminal && view.kind !== 'gate' && owned(view.id, view.sessionId))
    .map((view) => view.id);
};

const linkedPredecessor = (stateRoot, sessionId) => sessions.readLinks(stateRoot, sessionId).find((link) => link.sessionId === sessionId)?.predecessorId ?? null;

const ndjsonRecords = (text) =>
  text
    .split('\n')
    .filter((line) => line.trim() !== '')
    .flatMap((line) => {
      try {
        return [JSON.parse(line)];
      } catch {
        return [];
      }
    });

/**
 * Reads the post-write digests of a job folder under the reader checks: no link, a regular file of the user within the size bound.
 *
 * @param {string} dir - The job folder.
 * @returns {object[]} The parsed lines in file order; empty when the file is missing or fails a check.
 */
const readWrites = (dir) => {
  const read = readChecked(join(dir, WRITES_FILE), { maxBytes: WRITES_READ_BYTES, parse: ndjsonRecords });
  return read.status === 'valid' ? read.value : [];
};

/**
 * Reads the first drift record of a running job under the reader checks.
 *
 * @param {string} dir - The job folder.
 * @returns {import('./git.mjs').DriftRecord | null} The record, or null when the job took none or the file fails a check.
 */
const readFirstDrift = (dir) => {
  const read = readChecked(join(dir, DRIFT_BEFORE_FILE), { maxBytes: DRIFT_READ_BYTES, validate: (value) => Array.isArray(value?.fingerprint?.entries) });
  return read.status === 'valid' ? read.value : null;
};

/**
 * Lists the workspace paths that the stored drift of a finished job names.
 *
 * Review, gate and seed results can store a drift summary with lists of added, removed and modified
 * entries. A seed result without both listings stores an array of notes that name no paths.
 * An older seed result stores both full drift records in an array. Their difference names the
 * changed paths for attribution.
 *
 * @param {object | undefined} result - The content of `result.json`.
 * @returns {string[]} The changed paths, relative to the workspace root.
 */
const storedDriftPaths = (result) => {
  const drift = result?.drift;
  if (Array.isArray(drift)) return drift.length >= 2 ? changedPaths({ before: drift[0], after: drift.at(-1) }) : [];
  const change = drift?.change;
  return change ? [...(change.added ?? []), ...(change.removed ?? []), ...(change.modified ?? [])] : [];
};

/**
 * Reads the attribution records of the jobs of a workspace whose run overlaps the time since the mark.
 *
 * The writes come from `writes.ndjson`, the newest digest of each path last. The changed paths come
 * from the other changes of a finished task and the paths named by the drift summaries of finished
 * review, gate and seed jobs. A running job supplies its first drift record.
 *
 * @param {string} stateRoot - The opened state root.
 * @param {string} workspaceKey - The workspace key.
 * @param {string} root - The workspace root.
 * @param {import('./state-gate.mjs').TurnMark | null} mark - The mark of the window, or null.
 * @returns {import('./gate-window.mjs').AttributionRecord[]} The records.
 */
const attributionRecords = (stateRoot, workspaceKey, root, mark) => {
  const markMs = mark ? Date.parse(mark.at) : null;
  return listJobs(stateRoot, { workspaceKey }).flatMap(({ id, dir }) => {
    const records = readJobFiles(dir, id);
    if (!records.request) return [];
    const view = jobView(records);
    const endedAt = view.terminal ? records.state?.completedAt ?? records.result?.completedAt ?? records.reap?.at ?? null : null;
    if (markMs !== null && endedAt && Date.parse(endedAt) < markMs) return [];
    const digests = [...(records.result?.task?.digests ?? []), ...readWrites(dir)].filter((entry) => typeof entry?.path === 'string');
    const newest = new Map(digests.map((entry) => [entry.path, entry.digest]));
    return [
      {
        jobId: id,
        running: !view.terminal,
        // WHY: the worker start time is the text of the process start, which no date parser reads on Linux, so the order takes the ISO creation time.
        startedAt: records.request.createdAt ?? '',
        endedAt,
        writes: [...newest].map(([path, digest]) => ({ path, digest })),
        drift: view.terminal ? null : readFirstDrift(dir),
        changedPaths: [...(records.result?.task?.otherChanges ?? []), ...storedDriftPaths(records.result)].filter((path) => typeof path === 'string'),
      },
    ];
  });
};

const fixText = (failureClass) => {
  try {
    return guidanceTable.guidance(failureClass, {}).text;
  } catch {
    // WHY: the fix text is advisory, so a class without a guidance entry keeps the class name alone.
    return null;
  }
};

/**
 * Builds the default effects of a gated Stop from the modules that own them.
 *
 * @param {Record<string, string | undefined>} env - The environment of the hook process.
 * @param {string} cwd - The working folder of the hook process.
 * @returns {GateDeps} The effects.
 */
export const defaultDeps = (env, cwd) => ({
  env,
  cwd,
  now: () => Date.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  identity: (pid) => processes.identity(pid),
  lease: takeGateLease,
  acceptedDisclosureVersions: () => disclosure.acceptedVersions('gate'),
  redact: (text) => redaction.redact(text, env.HOME ?? env.USERPROFILE ?? null).text,
  grants: (context) => collectGrants({ ...context, env }),
  launchGate: (context) => hookLaunchVerdict({ ...context, env }),
  activeJobs: lineageActiveJobs,
  firstRunNotice: takeFirstRunNotice,
  predecessorOf: linkedPredecessor,
  jobRecords: attributionRecords,
  fixFor: fixText,
  launch: (request) => launch(request),
  bounds: { deadlineMs: GATE_DEADLINE_MS, pollMs: POLL_MS, windowMs: WINDOW_BOUND_MS },
});

/**
 * Masks Claude's last message and cuts it to 16 KiB with a truncation note.
 *
 * @param {unknown} message - last_assistant_message of the Stop input.
 * @param {(text: string) => string} redact - The masking function.
 * @returns {string} The masked message.
 */
export const maskedMessage = (message, redact) => {
  const masked = redact(typeof message === 'string' ? message : '');
  if (Buffer.byteLength(masked) <= MESSAGE_MAX_BYTES) return masked;
  const keep = MESSAGE_MAX_BYTES - Buffer.byteLength(MESSAGE_CUT_NOTE);
  // WHY: a cut inside a multi-byte character leaves a replacement character, which the trim removes.
  const cut = Buffer.from(masked).subarray(0, keep).toString('utf8').replace(/\uFFFD$/, '');
  return `${cut}${MESSAGE_CUT_NOTE}`;
};

const outputOf = (decided, stderr = '') => ({ stdout: renderOutput(decided), stderr });

const effectiveFindings = (facts) => (facts.sessionState && facts.sessionState.enabledAt === facts.gate.config.enabledAt ? facts.sessionState.findings : []);

const readStepThree = ({ deps, stateRoot, workspace, sessionId }) => {
  const gate = readGate(stateRoot, workspace.key);
  const newest = readNewestState(stateRoot, workspace.key, sessionId);
  const activeJobIds = (() => {
    try {
      return deps.activeJobs(stateRoot, workspace.key, sessionId);
    } catch {
      return [];
    }
  })();
  return {
    stateNumber: newest.number,
    facts: {
      gate: { status: gate.status === 'valid' ? 'valid' : 'invalid', config: gate.value },
      sessionState: newest.read.status === 'valid' ? newest.read.value : null,
      nowMs: deps.now(),
      activeJobIds,
    },
  };
};

const readWindow = async ({ deps, stateRoot, workspace, sessionId }) => {
  // WHY: the next mark records this time; a time before the snapshot keeps every job that ends after the snapshot in the next attribution.
  const snapshotAt = new Date(deps.now()).toISOString();
  const config = readConfig(stateRoot, workspace.key);
  const existing = readNewestMark(stateRoot, workspace.key, sessionId);
  const predecessor = existing ? null : deps.predecessorOf(stateRoot, sessionId);
  const inherited = predecessor ? inheritMark(join(stateRoot, 'workspaces', workspace.key), sessionId, predecessor) : null;
  const mark = existing?.mark ?? inherited;
  const built = await buildWindow(workspace.root, mark, deps.jobRecords(stateRoot, workspace.key, workspace.root, mark), { budgetMs: deps.bounds.windowMs });
  return {
    build: built.ok ? built.build : null,
    snapshotAt,
    facts: {
      failurePolicy: config.status === 'valid' ? config.value.failurePolicy : 'block',
      configInvalid: config.status === 'invalid',
      window: built.ok ? { ok: true, window: built.build.window, problem: null } : { ok: false, window: null, problem: built.problem },
    },
  };
};

/**
 * The gatherer of each guard step whose facts the hook reads: the step facts, and the context values that the writes need later.
 */
const GATHERERS = Object.freeze({
  3: async (ctx) => {
    const read = readStepThree(ctx);
    return { facts: read.facts, context: { stateNumber: read.stateNumber } };
  },
  4: async (ctx, facts) => {
    const read = readSuspension(ctx.stateRoot, ctx.workspace.key, facts.gate.config.enabledAt);
    return { facts: { suspension: read.status === 'valid' ? read.value : null }, context: {} };
  },
  5: async (ctx) => ({ facts: { acceptedDisclosureVersions: ctx.deps.acceptedDisclosureVersions() }, context: {} }),
  7: async (ctx) => ({
    facts: { grants: readinessGate.ACTIVE ? ctx.deps.grants({ stateRoot: ctx.stateRoot, dataFolder: ctx.dataFolder, workspace: ctx.workspace, workingFolder: ctx.workingFolder }) : [] },
    context: {},
  }),
  8: async (ctx) => {
    const read = await readWindow(ctx);
    return { facts: read.facts, context: { build: read.build, snapshotAt: read.snapshotAt } };
  },
  12: async (ctx) => ({ facts: { launchVerdict: await ctx.deps.launchGate({ stateRoot: ctx.stateRoot, dataFolder: ctx.dataFolder, workspace: ctx.workspace }) }, context: {} }),
});

/**
 * Tells whether the last recorded permissions probe of a gate job missed its startup bound.
 *
 * A probe stop with sign-in, network or sandbox evidence takes its startup class, so a
 * `profile_unconfirmed` with a missed probe bound has no startup evidence.
 *
 * @param {string} jobDir - The job folder.
 * @returns {boolean} True when the probe record passes the reader checks and names a missed bound.
 */
const probeMissedBound = (jobDir) => {
  const limits = { maxBytes: PROBE_READ_BYTES };
  // WHY: only the last probe can explain a failure to confirm the final overlay.
  for (const name of [DENIED_PROBE_FILE, SELECTIVE_PROBE_FILE, PROBE_FILE]) {
    const read = readChecked(join(jobDir, name), limits);
    if (read.status !== 'absent') return read.status === 'valid' && read.value?.facts?.missedBound === true;
  }
  return false;
};

/**
 * Launches the gate job of a window and waits for its end or for the deadline.
 *
 * @param {object} ctx - The context of the Stop.
 * @param {import('./gate-policy.mjs').GuardFacts} facts - The facts of the passed guard steps.
 * @returns {Promise<import('./gate-policy.mjs').GateRunEnd & {jobDir: string | null}>} The end of the run.
 */
const runGate = async (ctx, facts) => {
  const { deps, input, workspace, sessionId, clock } = ctx;
  const window = facts.window.window;
  const message = maskedMessage(input.last_assistant_message, deps.redact);
  const deadlineIso = new Date(deps.now() + Math.max(0, deps.bounds.deadlineMs - clock())).toISOString();
  const request = {
    schemaVersion: SCHEMA_VERSION,
    kind: 'gate',
    sessionId,
    workspaceKey: workspace.key,
    workspaceRoot: workspace.root,
    flags: {},
    rawArguments: '',
    model: null,
    effort: null,
    write: false,
    resume: null,
    wait: true,
    profile: 'review-read-only',
    createdAt: new Date(deps.now()).toISOString(),
    placement: 'hook',
    window,
    windowHash: window.hash,
    waiter: ctx.holder,
    failurePolicy: facts.failurePolicy ?? 'block',
    deadline: deadlineIso,
    message: { size: Buffer.byteLength(message), digest: createHash('sha256').update(message).digest('hex') },
    findings: effectiveFindings(facts),
    posture: {
      promptId: typeof input.prompt_id === 'string' ? input.prompt_id : null,
      backgroundTasks: Array.isArray(input.background_tasks) ? input.background_tasks.length : null,
      permissionMode: typeof input.permission_mode === 'string' ? input.permission_mode : null,
    },
  };
  const assets = [
    { name: GATE_PROMPT_ASSET, content: readPromptTemplate('stop-review-gate') },
    { name: GATE_SCHEMA_ASSET, content: `${JSON.stringify(readSchema('stop-gate-output'), null, 2)}\n` },
  ];
  const launchedAt = clock();
  const launched = (() => {
    try {
      return deps.launch({ stateRoot: ctx.stateRoot, workspace, request, assets, companionPath: COMPANION_ENTRY, files: [{ name: MESSAGE_FILE, content: message }] });
    } catch {
      return null;
    }
  })();
  if (!launched) {
    return { jobId: null, jobDir: null, outcome: { state: 'failed', failureClass: 'launch_failed', schemaErrors: [] }, deadline: false, verdict: null, notices: [], startupBoundMissed: false, durationMs: clock() - launchedAt };
  }
  const { jobId, jobDir } = launched;
  const waitEnd = async () => {
    for (;;) {
      const observed = observe(jobDir, jobId);
      if (observed.view.terminal) return observed;
      const left = deps.bounds.deadlineMs - clock();
      if (left <= 0) return null;
      await deps.sleep(Math.min(deps.bounds.pollMs, left));
    }
  };
  const ended = await waitEnd();
  const durationMs = clock() - launchedAt;
  if (!ended) {
    createExclusive(join(jobDir, 'cancel.json'), { schemaVersion: SCHEMA_VERSION, requestedAt: new Date(deps.now()).toISOString(), requestedBy: sessionId });
    return { jobId, jobDir, outcome: null, deadline: true, verdict: null, notices: [], startupBoundMissed: false, durationMs };
  }
  const result = ended.records.result;
  const outcome = ended.view.source === 'reap' || !result ? { state: ended.view.state, failureClass: ended.view.failureClass, schemaErrors: [] } : result.outcome;
  const startupBoundMissed = outcome.failureClass === 'profile_unconfirmed' && (probeMissedBound(jobDir) || result?.facts?.pluginStop?.reason === 'startup_bound');
  return {
    jobId,
    jobDir,
    outcome,
    deadline: false,
    verdict: VERDICT_STATES.has(outcome.state) ? result?.verdict ?? null : null,
    notices: result?.notices ?? [],
    startupBoundMissed,
    durationMs,
    fix: outcome.failureClass ? deps.fixFor(outcome.failureClass) : null,
  };
};

/**
 * Writes what a decision changes: the suspension, the next turn mark, the next session state, the decision record of the job and the prune.
 *
 * @param {import('./gate-policy.mjs').GateDecision} decided - The decision.
 * @param {object} ctx - The context of the Stop.
 * @param {import('./gate-policy.mjs').GuardFacts} facts - The facts of the Stop.
 * @param {(import('./gate-policy.mjs').GateRunEnd & {jobDir: string | null}) | null} run - The end of the gate run, or null for a guard step.
 * @returns {import('./gate-policy.mjs').GateDecision} The decision, with a notice when another Stop took the state number.
 */
const applyDecision = (decided, ctx, facts, run) => {
  const { stateRoot, workspace, sessionId, deps } = ctx;
  const at = new Date(deps.now()).toISOString();
  const suspendClass = run ? failureGroup(run).suspendClass : null;
  if (decided.suspend && suspendClass && facts.gate?.config) {
    createSuspension(stateRoot, workspace.key, { schemaVersion: SCHEMA_VERSION, enabledAt: facts.gate.config.enabledAt, jobId: run.jobId ?? 'none', failureClass: suspendClass, at });
  }
  if (decided.mark === 'moves' && ctx.build) createMark(stateRoot, workspace.key, sessionId, markOf(ctx.build.current, ctx.snapshotAt, 'Stop'));
  const stored = decided.nextState ? createGateState(stateRoot, workspace.key, sessionId, (ctx.stateNumber ?? 0) + 1, decided.nextState) : true;
  const final = stored ? decided : addNotice(decided, STATE_DROPPED_NOTICE);
  if (run?.jobDir) {
    createExclusive(join(run.jobDir, 'gate-decision.json'), {
      schemaVersion: SCHEMA_VERSION,
      decision: final.decision,
      source: final.source,
      failureClass: final.failureClass,
      systemMessage: final.systemMessage,
      windowHash: final.windowHash,
      at,
    });
  }
  pruneSessionFiles(stateRoot, workspace.key, sessionId);
  return final;
};

const errorLabel = (error) => (error?.name && error.name !== 'Error' ? error.name : 'gate_hook');

/**
 * Runs one gated Stop: the guard steps in order with the gate lease at step 2, then the window, the launch, the wait, the decision, the state file and the output.
 *
 * Step 1 needs no file. A missing or invalid session id, an unusable state root and every error
 * allow the stop with the internal-error notice. The lease is released after the writes of the
 * decision.
 *
 * @param {import('./stop-hook.mjs').StopInput} input - The Stop hook input.
 * @param {string} dataFolder - The plugin data folder.
 * @param {() => number} clock - The clock that measures the deadline from the start of the Stop entry, in milliseconds.
 * @param {Partial<GateDeps>} [overrides] - Replacements of the default effects, such as the environment, a launcher or the bounds.
 * @returns {Promise<GateOutput>} The output of the Stop entry.
 */
export const runGatedStop = async (input, dataFolder, clock, overrides = {}) => {
  const env = overrides.env ?? process.env;
  const deps = { ...defaultDeps(env, overrides.cwd ?? process.cwd()), ...overrides };
  const first = guard({ stopHookActive: input?.stop_hook_active === true });
  if ('decided' in first) return outputOf(first.decided);
  try {
    const sessionId = canonicalSession(input.session_id);
    if (!sessionId) return outputOf(internalErrorDecision('session_id'));
    const stateRoot = join(dataFolder, 'state');
    if (!checkStateRootArgument(stateRoot, PLUGIN_ROOT).ok || !openRoot(stateRoot, { create: false }).ok) return outputOf(internalErrorDecision('state_root'));
    const workspace = await inputWorkspace(input, env, deps.cwd);
    if (!workspace || !gateEnabledIn(dataFolder, workspace.key)) return { stdout: '', stderr: '' };
    const holder = await deps.identity(process.pid);
    // WHY: a lease without a readable holder is never released and never reclaimed, so it would hold the gate of the session for good.
    if (!holder) return outputOf(internalErrorDecision('identity'));
    const lease = await deps.lease(stateRoot, workspace.key, sessionId, holder);
    const ctx = Object.freeze({
      deps,
      input,
      stateRoot,
      dataFolder,
      workspace,
      sessionId,
      clock,
      holder,
      workingFolder: typeof input.cwd === 'string' ? input.cwd : deps.cwd,
      stateNumber: 0,
      build: null,
      snapshotAt: null,
    });
    const decideFrom = async (facts, gathered) => {
      const answer = guard(facts);
      const context = { ...ctx, ...gathered };
      if ('decided' in answer) return { decided: answer.decided, facts, run: null, context };
      if (answer.pendingStep === 13) {
        const run = await runGate(context, facts);
        // WHY: the breaker and decision times must reflect the full time spent waiting for agy.
        return { decided: decide({ ...facts, nowMs: deps.now(), nonce: randomBytes(8).toString('hex') }, run), facts, run, context };
      }
      const gatherer = GATHERERS[answer.pendingStep];
      if (!gatherer) throw new Error(`The gate hook has no facts for step ${answer.pendingStep}.`);
      const step = await gatherer(context, facts);
      return decideFrom({ ...facts, ...step.facts }, { ...gathered, ...step.context });
    };
    const final = await decideFrom({ stopHookActive: false, lease: lease.status }, {})
      .then(({ decided, facts, run, context }) => (
        // WHY: a Stop that did not take the lease writes no gate file, so it cannot race the holder.
        lease.status === 'taken' ? applyDecision(decided, context, facts, run) : decided
      ))
      .finally(() => lease.release());
    const output = outputOf(final);
    // WHY: the notice is for visible output, so a silent decision or a failed release leaves it available.
    const notice = lease.status === 'taken' && output.stdout ? deps.firstRunNotice(stateRoot) : null;
    return notice ? outputOf(addNotice(final, notice)) : output;
  } catch (error) {
    return outputOf(internalErrorDecision(errorLabel(error)), `agy stop hook: ${error?.message ?? String(error)}\n`);
  }
};

/**
 * Takes the first turn mark of a new session in an enabled workspace, or copies the predecessor's newest mark after /clear.
 *
 * The source startup takes a fresh mark within 2 s. The source clear copies the predecessor's
 * newest mark when the link exists. Resume, compact, fork and an unread input take no mark. A
 * failure leaves the session without a mark, so its first gated Stop reviews every uncommitted
 * change.
 *
 * @param {object} input - The SessionStart hook input with session_id, cwd and source, or `{unread: true}` when it missed its bound.
 * @param {import('./session-records.mjs').HookContext} context - The hook context.
 * @param {{predecessorOf?: (stateRoot: string, sessionId: string) => string | null, now?: () => number}} [overrides] - Replacements of the link read and the clock.
 * @returns {Promise<void>} Settles when the mark exists or no mark applies.
 */
export const onSessionStart = async (input, context, overrides = {}) => {
  const predecessorOf = overrides.predecessorOf ?? linkedPredecessor;
  const now = overrides.now ?? (() => Date.now());
  try {
    const sessionId = canonicalSession(input?.session_id);
    if (input?.unread || !sessionId || (input.source !== 'startup' && input.source !== 'clear')) return;
    const workspace = await inputWorkspace(input, context.env ?? {}, process.cwd());
    if (!workspace || !gateEnabledIn(context.dataDir, workspace.key)) return;
    if (!openRoot(context.stateRoot, { create: false }).ok || readNewestMark(context.stateRoot, workspace.key, sessionId)) return;
    if (input.source === 'startup') {
      // WHY: the mark records the time before its snapshot, so a job that ends during the snapshot keeps its attribution.
      const snapshotAt = new Date(now()).toISOString();
      const taken = await takeMark(workspace.root, MARK_BUDGET_MS);
      if (taken.ok) createMark(context.stateRoot, workspace.key, sessionId, markOf(taken.snapshot, snapshotAt, 'SessionStart'));
      return;
    }
    const predecessor = predecessorOf(context.stateRoot, sessionId);
    if (predecessor) inheritMark(join(context.stateRoot, 'workspaces', workspace.key), sessionId, predecessor);
  } catch {
    // WHY: SessionStart must never fail on the gate; a session without a mark falls back to the window of every uncommitted change.
  }
};
