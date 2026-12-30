// SPDX-License-Identifier: Apache-2.0
/** @file Implements the task job kind: a rescue run under task-write or task-read-only that returns the response and the files written by agy. */

import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import * as agyTools from './agy-tools.mjs';
import { driftRecord } from './git.mjs';
import { renderPrompt } from './prompts.mjs';
import { renderTask } from './render-task.mjs';
import { homeOf, isOwnOutputPath, resolveOutputReadPath, SYSTEM_PORTS } from './review-read-paths.mjs';
import { readLedger } from './state-containment.mjs';
import { appendLine, createExclusive, findJobDir, readRecord } from './state.mjs';
import { bounds } from './supervision.mjs';
import { buildTaskResult, changedPaths, driftNote } from './task-result.mjs';

/**
 * The functions of other modules that the task kind calls, so a test can replace them.
 *
 * @typedef {object} TaskKindPorts
 * @property {(kind: string, profile: string) => import('./supervision.mjs').Bounds} bounds - The bounds of a job class.
 * @property {(root: string) => Promise<import('./git.mjs').DriftRecord>} driftRecord - Takes one drift record of the workspace.
 * @property {(version: string, name: string) => import('./agy-tools.mjs').ToolClass} toolClass - Sorts a tool into its class.
 * @property {(version: string, name: string, parameters: object | null) => string | null} toolPath - Names the path parameter value of a tool step, or null.
 * @property {(jobDir: string) => import('./state-containment.mjs').LedgerEntry[]} readLedger - Reads the descendant ledger of a job.
 * @property {() => string} now - The current time, ISO 8601 in UTC.
 */

/** The continue prompt copy in the job folder, which a follow-up without task text sends. */
export const CONTINUE_PROMPT_ASSET = 'task-continue.md';

/** The prompt assets of each task profile, with the preamble first and file extensions omitted. */
export const TASK_PROMPT_ASSETS = Object.freeze({
  'task-write': Object.freeze(['write-task']),
  'task-read-only': Object.freeze(['read-only-task', 'tool-rules-denied', 'tool-rules-sandboxed']),
});

const hasTask = (request) => typeof request.taskText === 'string' && request.taskText.trim() !== '';

const taskTemplates = (job) => {
  const asset = (file) => join(job.dir, 'assets', file);
  const load = (file) => readFileSync(asset(file), 'utf8');
  const [preamble] = TASK_PROMPT_ASSETS[job.request.profile];
  const templatePath = asset(`${preamble}.md`);
  return {
    templatePath,
    template: readFileSync(templatePath, 'utf8'),
    promptValues: Object.freeze({
      continuation: hasTask(job.request) ? '' : load(CONTINUE_PROMPT_ASSET),
      ...(job.request.profile === 'task-read-only' ? {
        denied: load('tool-rules-denied.md').trimEnd(),
        sandboxed: load('tool-rules-sandboxed.md').trimEnd(),
      } : {}),
    }),
  };
};

/** The first drift record of a task job, which a reader of a running job also reads. */
export const DRIFT_BEFORE_FILE = 'fingerprint.json';

/** The post-write digests of a write task, one WriteRecord per line. */
export const WRITES_FILE = 'writes.ndjson';

/** The size of `writes.ndjson` from which the worker appends no further line. */
export const WRITES_CAP_BYTES = 4 * 1024 * 1024;
const DIGEST_CHUNK_BYTES = 64 * 1024;

const DEFAULT_PORTS = Object.freeze({
  bounds,
  driftRecord,
  toolClass: (version, name) => agyTools.toolClass(version, name),
  toolPath: (version, name, parameters) => agyTools.toolPath(version, name, parameters),
  readLedger,
  now: () => new Date().toISOString(),
});

/**
 * Returns the real path of a path, or of its deepest existing folder with the missing rest appended.
 *
 * A link that leaves the workspace therefore resolves outside it, also for a file that a write step
 * names but that no longer exists.
 *
 * @param {string} path - An absolute path.
 * @returns {string} The resolved path.
 */
const realOrNearest = (path) => {
  try {
    return realpathSync(path);
  } catch {
    // WHY: a written path may no longer exist, so its deepest existing folder decides where it lies.
    const parent = dirname(path);
    return parent === path ? path : join(realOrNearest(parent), basename(path));
  }
};

/**
 * Resolves the path that a tool step names against the working folder and places it against the real workspace root.
 *
 * @param {string} named - The path parameter of the step.
 * @param {string} cwd - The working folder of the run.
 * @param {string} root - The real path of the workspace root.
 * @returns {{path: string, outside: boolean}} The path relative to the root with `/` separators when inside, else the resolved absolute path.
 */
export const resolveStepPath = (named, cwd, root) => {
  const real = realOrNearest(isAbsolute(named) ? resolve(named) : resolve(cwd, named));
  const within = relative(root, real);
  // WHY: only a first segment that is exactly `..` leaves the root; an inside name such as `..notes.md` also starts with two dots.
  const inside = within === '' || (within !== '..' && !within.startsWith(`..${sep}`) && !isAbsolute(within));
  if (!inside) return { path: real, outside: true };
  return { path: within === '' ? '.' : within.split(sep).join('/'), outside: false };
};

const uriOutside = (uri, root) => {
  if (!uri.startsWith('file:')) return true;
  try {
    return resolveStepPath(fileURLToPath(uri), root, root).outside;
  } catch {
    return true;
  }
};

/**
 * Builds the tool census of a task run: each tool step with its resolved path, its outside mark and its fan-out mark.
 *
 * A step counts as fan-out when its tool is a fan-out tool or when a subagent report names its step index.
 *
 * @param {NonNullable<import('./agy-events.mjs').RunFacts['toolSteps']>} toolSteps - The tool steps of the codec.
 * @param {NonNullable<import('./agy-events.mjs').RunFacts['subagents']>} subagents - The agy subagents that the steps report.
 * @param {string} cwd - The working folder of the run.
 * @param {string} root - The real path of the workspace root.
 * @param {{home: string, conversationId: string | null} | null} [ownRead] - The output folder inputs of a read-only rescue.
 * @returns {import('./outcome-task.mjs').Census} The census.
 */
export const taskCensus = (toolSteps, subagents, cwd, root, ownRead = null) => {
  const reported = new Set(subagents.map((subagent) => subagent.stepIndex).filter((index) => index !== null && index !== undefined));
  return Object.freeze({
    steps: toolSteps.map((step) => {
      const placed = typeof step.path === 'string' && step.path !== '' ? resolveStepPath(step.path, cwd, root) : null;
      const output = placed?.outside && step.toolClass === 'read' && ownRead?.home && ownRead.conversationId
        ? resolveOutputReadPath(step.path, cwd)
        : null;
      const ownOutput = ownRead && isOwnOutputPath(ownRead.home, ownRead.conversationId, output, SYSTEM_PORTS);
      return Object.freeze({
        stepIndex: step.stepIndex ?? null,
        name: step.name,
        toolClass: step.toolClass,
        lastState: step.lastState,
        open: step.open === true,
        path: ownOutput ? output : placed?.path ?? null,
        outside: Boolean(placed?.outside && !ownOutput),
        fanOut: step.toolClass === 'fanout' || reported.has(step.stepIndex),
      });
    }),
    subagents: subagents.map((subagent) =>
      Object.freeze({
        stepIndex: subagent.stepIndex ?? null,
        type: subagent.type ?? null,
        role: subagent.role ?? null,
        workspaces: (subagent.workspaces ?? []).map((uri) => ({ uri, outside: uriOutside(uri, root) })),
      }),
    ),
  });
};

/**
 * Digests a regular file without following a link.
 *
 * @param {string} path - The absolute path of the file.
 * @returns {string | null} The SHA-256 of the content in hex, or null when no regular file can be read without following a link.
 */
export const digestNoFollow = (path) => {
  const open = () => {
    // WHY: Windows has no O_NOFOLLOW, so the link check there is an lstat right before the open.
    if (constants.O_NOFOLLOW === undefined && lstatSync(path).isSymbolicLink()) return null;
    return openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  };
  const hashOpen = (fd) => {
    if (!fstatSync(fd).isFile()) return null;
    const hash = createHash('sha256');
    const buffer = Buffer.alloc(DIGEST_CHUNK_BYTES);
    // PERF: a chunked read keeps the memory of a large written file bounded.
    for (let read = readSync(fd, buffer); read > 0; read = readSync(fd, buffer)) hash.update(buffer.subarray(0, read));
    return hash.digest('hex');
  };
  try {
    const fd = open();
    if (fd === null) return null;
    try {
      return hashOpen(fd);
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }
};

/**
 * Reads the post-write digests of a job folder in step order.
 *
 * @param {string} jobDir - The job folder.
 * @returns {import('./task-result.mjs').WriteRecord[]} The records; an unreadable line stays out.
 */
export const readWriteRecords = (jobDir) => {
  const text = (() => {
    try {
      return readFileSync(join(jobDir, WRITES_FILE), 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') return '';
      throw error;
    }
  })();
  return text
    .split('\n')
    .filter((line) => line.trim() !== '')
    .flatMap((line) => {
      try {
        return [JSON.parse(line)];
      } catch {
        return [];
      }
    });
};

/**
 * Reads the inheritance digest of the job that a follow-up continues, from its `inherited.json`.
 *
 * @param {string} stateRoot - The opened state root.
 * @param {object | null | undefined} followUp - The follow-up of the request.
 * @returns {string | null} The digest, or null for a fresh job or a predecessor without a readable record.
 */
const predecessorDigestOf = (stateRoot, followUp) => {
  const dir = followUp?.predecessorId ? findJobDir(stateRoot, followUp.predecessorId) : undefined;
  const digest = dir ? readRecord(join(dir, 'inherited.json'))?.digest : null;
  return typeof digest === 'string' ? digest : null;
};

const unique = (values) => [...new Set(values)];

/**
 * Creates the task kind over a set of ports.
 *
 * @param {TaskKindPorts} ports - The functions of other modules that the kind calls.
 * @returns {import('./kinds.mjs').KindHandler} The task kind handler.
 */
export const makeTaskKind = (ports) =>
  Object.freeze({
    /**
     * Prepares the job folder and returns the run settings.
     *
     * The settings take the permission profile and the working folder of the request, no extra
     * folder, no output schema, the frozen templates and the turn limit of the
     * profile's class. They hold the init expectations: the working folder, the follow-up's
     * conversation id and no agent. The worker selects the permissions check once it knows the
     * read-only command mode.
     * The running review gate reads the full first drift record from the job folder. The settings
     * carry its note.
     *
     * @param {import('./kinds.mjs').JobContext} job - The job folder and its `TaskRequest`.
     * @returns {Promise<import('./kinds.mjs').KindSettings>} The run settings.
     * @throws {Error} When the working folder is gone, or the bounds or the drift record cannot be read.
     */
    prepare: async (job) => {
      const request = job.request;
      const cwd = realpathSync(request.cwd);
      const turnLimit = ports.bounds('task', request.profile).printTimeout;
      const before = await ports.driftRecord(request.workspaceRoot);
      createExclusive(join(job.dir, DRIFT_BEFORE_FILE), before);
      return Object.freeze({
        permissionProfile: request.profile,
        customizationProfile: 'inherit',
        cwd,
        addDirs: [],
        schemaPath: null,
        ...taskTemplates(job),
        printTimeout: turnLimit,
        expectation: { schema: null },
        initCheck: { profile: request.profile, cwd, conversationId: request.resume ?? null },
        mode: request.profile === 'task-write' ? 'accept-edits' : null,
        jobFacts: { drift: { before: driftNote(before), after: null }, predecessorDigest: predecessorDigestOf(job.stateRoot, request.followUp) },
      });
    },
    /**
     * Renders the turn text from the request and the template.
     *
     * The preamble renders separately so the task text stays verbatim. A follow-up without task
     * text appends the rendered continuation.
     *
     * @param {import('./task-request.mjs').TaskRequest} request - The content of `request.json`.
     * @param {string} template - The preamble for the task profile.
     * @param {Record<string, string>} values - Rule texts and any continuation.
     * @param {string | null} commandMode - The selected read-only policy.
     * @returns {string} The turn text.
     */
    buildPrompt: (request, template, values, commandMode) => {
      const rules = request.profile === 'task-read-only' ? { TOOL_RULES: values[commandMode] } : {};
      const preamble = renderPrompt(template, rules);
      return preamble + (hasTask(request) ? request.taskText : renderPrompt(values.continuation, {}));
    },
    /**
     * Records the post-write digest of a DONE write step of a write task in `writes.ndjson`.
     *
     * The digest follows no link and reads only inside the workspace root; a path outside keeps a null digest.
     *
     * @param {import('./kinds.mjs').JobContext} job - The job folder and request.
     * @param {import('./agy-events.mjs').AgentEvent} event - One event of the run.
     * @returns {void}
     */
    onEvent: (job, event) => {
      if (job.request.profile !== 'task-write' || event.kind !== 'step' || event.stepType !== 'tool' || event.state !== 'done') return;
      // INVARIANT: the worker records the agy version in state.json before the first event of the run arrives.
      const version = readRecord(join(job.dir, 'state.json'))?.agy?.version ?? 'unknown';
      if (ports.toolClass(version, event.toolName) !== 'effect') return;
      const named = ports.toolPath(version, event.toolName, event.parameters ?? null);
      if (typeof named !== 'string' || named === '') return;
      const placed = resolveStepPath(named, job.request.cwd, job.request.workspaceRoot);
      const digest = placed.outside ? null : digestNoFollow(join(job.request.workspaceRoot, placed.path));
      appendLine(join(job.dir, WRITES_FILE), JSON.stringify({ path: placed.path, digest, stepIndex: event.index, at: ports.now() }), WRITES_CAP_BYTES);
    },
    /**
     * Takes the facts after containment, including drift notes and the changed paths.
     *
     * A missing second drift record never fails the task, because drift never decides a task state.
     * The classification and the result use the same comparison of the two full records.
     *
     * @param {import('./kinds.mjs').JobContext} job - The job folder and request.
     * @param {import('./agy-events.mjs').RunFacts} facts - The facts of the drained run.
     * @returns {Promise<Partial<import('./outcome-task.mjs').TaskJobFacts>>} The job facts for the classification and the result.
     */
    verify: async (job, facts) => {
      const { request } = job;
      const root = request.workspaceRoot;
      const ownRead = request.profile === 'task-read-only' ? { home: homeOf(process.env), conversationId: facts?.conversationId ?? null } : null;
      const census = Array.isArray(facts?.toolSteps) ? taskCensus(facts.toolSteps, facts.subagents ?? [], request.cwd, root, ownRead) : null;
      const records = readWriteRecords(job.dir);
      const insidePaths = unique(records.map((record) => record.path).filter((path) => !isAbsolute(path)));
      const final = Object.fromEntries(insidePaths.map((path) => [path, digestNoFollow(join(root, path))]));
      const after = await ports.driftRecord(root).catch(() => null);
      const before = readRecord(join(job.dir, DRIFT_BEFORE_FILE)) ?? null;
      return {
        census,
        writes: { records, final },
        drift: { before: driftNote(before), after: driftNote(after) },
        changedPaths: changedPaths({ before, after }),
        ledger: ports.readLedger(job.dir),
      };
    },
    /**
     * Builds the stored result and its rendering.
     *
     * The payload is `{task: TaskResult}`, null when no agy process started. The render input is a
     * `TaskRenderInput`, and the rendering comes from `renderTask`. The census marks replace the
     * unmarked tool steps and subagents of the codec in the result.
     *
     * @param {import('./kinds.mjs').ResultInput} input - The job id, request, facts, outcome, notices, job facts and nonce.
     * @returns {import('./kinds.mjs').KindResult} The stored result.
     */
    buildResult: (input) => {
      const { jobId, request, facts, outcome, notices = [], jobFacts = {}, nonce } = input;
      const census = jobFacts.census ?? null;
      // WHY: attribution describes the raw evidence in order, before duplicate reports are merged.
      const sources = new Map((jobFacts.denialSources ?? []).map((source) => [source.denial, source]));
      const denials = (facts?.denials ?? []).map((denial, index) => ({
        ...denial, allowRule: denial.allowRule ?? sources.get(index)?.allowRule ?? null, label: sources.get(index)?.label,
      }));
      const marked = facts ? { ...facts, denials, ...(census ? { toolSteps: census.steps, subagents: census.subagents } : {}) } : null;
      const task = marked ? buildTaskResult(marked, jobFacts.ledger ?? [], jobFacts.writes, jobFacts.drift ?? undefined, jobFacts.changedPaths) : null;
      const message = outcome.message ?? jobFacts.preparation?.message;
      const renderInput = {
        jobId,
        profile: request.profile,
        outcome: {
          state: outcome.state,
          failureClass: outcome.failureClass,
          ...(outcome.qualifications ? { qualifications: outcome.qualifications } : {}),
          ...(message ? { message } : {}),
        },
        result: task,
        workspaceRoot: request.cwd ?? request.workspaceRoot,
        notices,
      };
      return { payload: { task }, renderInput, rendered: renderTask(renderInput, nonce) };
    },
  });

/** The task kind: a delegated rescue run, write or read-only, that may continue a conversation. */
export const taskKind = makeTaskKind(DEFAULT_PORTS);
