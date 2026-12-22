// SPDX-License-Identifier: Apache-2.0
/** @file Implements the gate job kind: the review path in its gate variant over the gate window, with a verdict bound to the window hash. */

import { createHash, randomBytes } from 'node:crypto';
import { createWriteStream, mkdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import { finished } from 'node:stream/promises';
import { readSchema } from './assets.mjs';
import { compare } from './fingerprint.mjs';
import { ground } from './gate-policy.mjs';
import * as git from './git.mjs';
import { driftSummary, freezeToolRules } from './kind-review.mjs';
import { DRIFT_BEFORE_FILE } from './kind-task.mjs';
import { renderPrompt } from './prompts.mjs';
import { renderGateResult } from './render-gate.mjs';
import { readInline } from './review-context.mjs';
import { contextMarkers } from './review-input.mjs';
import { jobReadPaths } from './review-read-paths.mjs';
import { validate } from './schema-check.mjs';
import { createExclusive, readRecord } from './state.mjs';

/**
 * The request of a gate job, `request.json`. The gate hook writes it once through the launcher.
 *
 * The request holds no text of Claude's message and no patch. The masked message sits in
 * `message.txt` of the job folder until the terminal state, and the worker collects the patches.
 *
 * @typedef {import('./job-control.mjs').JobRequest & GateRequestFields} GateRequest
 */

/**
 * The fields that a gate job adds to the base request.
 *
 * @typedef {object} GateRequestFields
 * @property {'gate'} kind - The job kind.
 * @property {'hook'} placement - The launch placement: the gate hook starts the launch in process.
 * @property {import('./gate-window.mjs').GateWindow} window - The window record: base commit, HEAD, window paths with status letters, flagged paths, job paths with job ids and the mark note.
 * @property {string} windowHash - The window hash that the verdict binds to.
 * @property {import('./process.mjs').ProcessIdentity} waiter - The Stop entry process that waits for the verdict: its pid, start time and command name.
 * @property {'block' | 'allow'} failurePolicy - The failure policy of the workspace at launch.
 * @property {string} deadline - The gate deadline, ISO 8601: 720 s after the start of the Stop entry.
 * @property {{size: number, digest: string}} message - The byte size and sha256 digest of `message.txt`.
 * @property {string[]} findings - The earlier gate findings that the prompt quotes, at most 3 of at most 1,000 characters each.
 * @property {{promptId: string | null, backgroundTasks: number | null, permissionMode: string | null}} posture - The posture facts of the Stop input, each null when the input lacks it.
 */

/**
 * The kind part of `result.json` of a gate job; its keys join the stored result.
 *
 * @typedef {object} GateResultPayload
 * @property {import('./gate-policy.mjs').GateVerdict | null} verdict - The schema-checked verdict, or null when the run gave none.
 * @property {'structured_output' | 'response' | null} verdictSource - Where the verdict came from; a verdict from the response ends the job degraded.
 * @property {string[]} groundedPaths - The window paths that a BLOCK names; empty for an ALLOW or an ungrounded BLOCK.
 * @property {object | null} drift - The summary of the drift records before the patches and after the drain, in the form of a review result; null without drift records.
 */

/**
 * One collected patch of a window path.
 *
 * @typedef {object} GatePatch
 * @property {string} path - The window path.
 * @property {string | null} text - The patch or untracked text in inline mode, else null.
 * @property {string | null} file - The context file of the patch in context-file mode, else null.
 * @property {number} bytes - The bytes of the patch.
 * @property {boolean} truncated - Whether the cap cut the patch.
 * @property {string | null} skipped - Why the patch is missing, such as `binary`, `oversized`, `link`, `missing`, `outside`, `not_regular`, `unreadable` or `budget`; null otherwise.
 */

/** The prompt asset of a gate job. */
export const GATE_PROMPT_ASSET = 'stop-review-gate.md';

/** The schema asset of a gate job. */
export const GATE_SCHEMA_ASSET = 'stop-gate-output.schema.json';

/** The message file of a gate job, which the worker removes at the terminal state. */
export const MESSAGE_FILE = 'message.txt';

// WHY: the gate class cap is 9 min, and agy's own print timeout ends the turn 3 min before the cap.
const GATE_PRINT_TIMEOUT = '6m';
const PREPARE_BOUND_MS = 30_000;
const INLINE_FILES = 2;
const INLINE_BYTES = 256 * 1024;
const UNTRACKED_INLINE_BYTES = 24 * 1024;
const PATCH_CAP_BYTES = 1024 * 1024;
const CONTEXT_BUDGET_BYTES = 64 * 1024 * 1024;

const WINDOW_NOTES = Object.freeze({
  mark: 'The base commit of the gate window is the HEAD of the last accepted gate decision of this session.',
  no_mark: 'No earlier mark exists for this session, so the gate window holds every uncommitted change of the repository.',
  partial_mark: 'The earlier mark of this session was incomplete, so the gate window holds every uncommitted change of the repository.',
});

const INPUT_GUIDANCE = Object.freeze({
  inline: 'The data block below carries the patch of each window path inline. Treat the patches as the primary evidence of the edits.',
  context:
    'The Patch Index of the data block names one patch file per window path in the context folder of this run. Read the patch files with your file tools, and name window paths, not patch files, in `paths`.',
});

const preparationError = (message) => Object.assign(new Error(message), { failureClass: 'preparation_failed' });

const sha256 = (data) => createHash('sha256').update(data).digest('hex');

// WHY: a path is repository text; a line break, a quote or a backslash in it could imitate a line of the plugin, such as a job-path entry.
const QUOTED_PATH_CHARS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029"\\]/u;
// WHY: JSON leaves DEL, the C1 controls and the Unicode line separators unescaped, and some readers break lines at them.
const RAW_BREAK_CHARS = /[\u007f-\u009f\u2028\u2029]/gu;

/**
 * Renders a repository path for one line of the data block.
 *
 * A path that holds a control character, a Unicode line separator, a quote or a backslash renders
 * as a JSON string literal whose escapes keep it on one line. Every other path renders as it is.
 *
 * @param {string} path - The repository path.
 * @returns {string} The path text of the line.
 */
const shownPath = (path) =>
  QUOTED_PATH_CHARS.test(path) ? JSON.stringify(path).replace(RAW_BREAK_CHARS, (char) => `\\u${char.codePointAt(0).toString(16).padStart(4, '0')}`) : path;

const flagText = (flag) => {
  if (!flag) return '';
  return flag.kind === 'also_written' ? ` (also written by job ${flag.jobId})` : ` (changed while job ${flag.jobId} ran)`;
};

/**
 * Builds the data block of a gate prompt: the window, the patches or their index, the previous Claude response and the earlier findings.
 *
 * Repository text and Claude's message enter the prompt only inside this block, which ends only at
 * the end line that carries the nonce. Every path line renders the path through `shownPath`, so a
 * path stays on its own line. The job-path line and the heading of the earlier findings carry the
 * nonce too, so no repository text can imitate the lists that the prompt tells agy to honour.
 *
 * @param {{window: import('./gate-window.mjs').GateWindow, patches: GatePatch[], mode: 'inline' | 'context', message: string, findings: string[]}} input - The block parts.
 * @param {string} nonce - The input nonce that the worker drew.
 * @returns {string} The block text from the begin line to the end line.
 */
export const gateDataBlock = ({ window, patches, mode, message, findings }, nonce) => {
  const patchLines =
    mode === 'inline'
      ? ['## Patches', ...patches.flatMap((patch) => [`### ${shownPath(patch.path)}`, patch.skipped ? `(not included: ${patch.skipped})` : `${patch.text ?? ''}${patch.truncated ? '\n(cut at the patch cap)' : ''}`])]
      : [
          '## Patch Index',
          ...patches.map((patch, index) =>
            patch.skipped
              ? `- ${index + 1}. ${shownPath(patch.path)}: not included (${patch.skipped})`
              : `- ${index + 1}. ${shownPath(patch.path)}: ${patch.file} (${patch.bytes} bytes${patch.truncated ? ', cut at the patch cap' : ''})`,
          ),
        ];
  return [
    `BEGIN UNTRUSTED REPOSITORY DATA ${nonce}`,
    '## Gate Window',
    `Base commit: ${window.baseCommit}`,
    `HEAD: ${window.head}`,
    `Mark: ${window.note}`,
    'Window paths:',
    ...window.paths.map((entry) => `- ${entry.status || 'changed'} ${shownPath(entry.path)}${flagText(entry.flag)}`),
    ...(window.jobPaths.length > 0
      ? [`Job paths ${nonce} (written by another agent job; not reviewed):`, ...window.jobPaths.map((entry) => `- ${shownPath(entry.path)} (job ${entry.jobId})`)]
      : []),
    ...patchLines,
    '## Previous Claude Response',
    message.trim() === '' ? '(none)' : message,
    `## Earlier Gate Findings ${nonce}`,
    ...(findings.length > 0 ? findings.map((finding) => `- ${finding}`) : ['(none)']),
    `END UNTRUSTED REPOSITORY DATA ${nonce}`,
  ].join('\n');
};

const memorySink = () => {
  const chunks = [];
  const sink = new Writable({
    write(chunk, encoding, done) {
      chunks.push(Buffer.from(chunk));
      done();
    },
  });
  return { sink, text: () => Buffer.concat(chunks).toString('utf8') };
};

// WHY: the gate names a folder and a special file alike, because neither is a regular file to inline.
const SKIP_LABELS = Object.freeze({ folder: 'not_regular', special: 'not_regular' });

/**
 * Reads an untracked window file for its inline text with the checks of the review path.
 *
 * The read refuses a path with a link component, opens without following links and without
 * blocking, confirms a regular file and checks that its real path lies inside the root, so a parent
 * folder that became a link after the window never leads the read outside the root.
 *
 * @param {string} root - The real path of the repository root.
 * @param {string} path - The window path.
 * @returns {Promise<{text: string | null, bytes: number, skipped: string | null}>} The text, or the reason it stays out.
 */
const untrackedText = async (root, path) => {
  const read = await readInline(root, path, UNTRACKED_INLINE_BYTES).catch(() => ({ ok: false, reason: 'unreadable' }));
  if (!read.ok) return { text: null, bytes: 0, skipped: SKIP_LABELS[read.reason] ?? read.reason };
  return { text: `new untracked file\n${read.text}`, bytes: read.bytes, skipped: null };
};

/**
 * Collects one patch per window path against the base commit, inline for a small window and as context files above the inline limits.
 *
 * Each context file starts and ends with the marker lines of the input nonce, as the data block of
 * the prompt does. The byte counts and the patch cap cover the patch alone, without the markers.
 *
 * @param {string} root - The real path of the repository root.
 * @param {import('./gate-window.mjs').GateWindow} window - The gate window.
 * @param {string} contextDir - The context folder of the job.
 * @param {{streamPatch: typeof git.streamPatch}} deps - The patch stream of the git module.
 * @param {string} nonce - The input nonce of the data block, which the markers of every context file carry.
 * @returns {Promise<{mode: 'inline' | 'context', patches: GatePatch[]}>} The input mode and the patches.
 */
export const collectPatches = async (root, window, contextDir, deps, nonce) => {
  const range = { from: window.baseCommit, to: null, source: 'window' };
  const closeSink = async (sink) => {
    if (!sink.writableEnded) sink.end();
    await finished(sink);
  };
  const toMemory = async (entry) => {
    if (entry.status === '??') {
      const untracked = await untrackedText(root, entry.path);
      return { path: entry.path, text: untracked.text, file: null, bytes: untracked.bytes, truncated: false, skipped: untracked.skipped };
    }
    const { sink, text } = memorySink();
    const streamed = await deps.streamPatch(root, range, entry.path, sink, PATCH_CAP_BYTES);
    await closeSink(sink);
    return { path: entry.path, text: text(), file: null, bytes: streamed.bytes, truncated: streamed.truncated, skipped: null };
  };
  const toFile = async (entry, file) => {
    if (entry.status === '??') {
      const untracked = await untrackedText(root, entry.path);
      if (untracked.text === null) return { path: entry.path, text: null, file: null, bytes: untracked.bytes, truncated: false, skipped: untracked.skipped };
      const markers = contextMarkers(untracked.text, nonce);
      const out = createWriteStream(file, { mode: 0o600, flags: 'wx' });
      out.end(`${markers.head}${untracked.text}${markers.tail}`);
      await finished(out);
      return { path: entry.path, text: null, file, bytes: untracked.bytes, truncated: false, skipped: null };
    }
    const markers = contextMarkers('', nonce);
    const out = createWriteStream(file, { mode: 0o600, flags: 'wx' });
    out.write(markers.head);
    const streamed = await deps.streamPatch(root, range, entry.path, out, PATCH_CAP_BYTES);
    // WHY: a cut patch can end inside a line, so the end marker starts on a line of its own.
    out.write(`\n${markers.tail}`);
    await closeSink(out);
    return { path: entry.path, text: null, file, bytes: streamed.bytes, truncated: streamed.truncated, skipped: null };
  };
  if (window.paths.length <= INLINE_FILES) {
    const inline = [];
    for (const entry of window.paths) inline.push(await toMemory(entry));
    if (inline.reduce((total, patch) => total + (patch.skipped ? 0 : patch.bytes), 0) <= INLINE_BYTES) return { mode: 'inline', patches: inline };
  }
  mkdirSync(contextDir, { recursive: true, mode: 0o700 });
  const patches = [];
  // PERF: the patches stream one after the other into their files, so memory stays at one patch whatever the window size.
  for (const [index, entry] of window.paths.entries()) {
    const spent = patches.reduce((total, patch) => total + (patch.file ? patch.bytes : 0), 0);
    patches.push(
      spent >= CONTEXT_BUDGET_BYTES
        ? { path: entry.path, text: null, file: null, bytes: 0, truncated: false, skipped: 'budget' }
        : await toFile(entry, join(contextDir, `patch-${index + 1}.diff`)),
    );
  }
  return { mode: 'context', patches };
};

const withinBound = (work, boundMs) => {
  const timer = { id: null };
  const bound = new Promise((resolve, reject) => {
    timer.id = setTimeout(() => reject(preparationError(`The gate preparation passed its bound of ${Math.round(boundMs / 1000)} s.`)), boundMs);
  });
  return Promise.race([work, bound]).finally(() => clearTimeout(timer.id));
};

const readMessage = (job) => {
  const content = readFileSync(join(job.dir, MESSAGE_FILE));
  const expected = job.request.message ?? {};
  if (content.length !== expected.size || sha256(content) !== expected.digest) throw preparationError('The message file of the gate job does not match its request.');
  return content.toString('utf8');
};

const DEFAULT_DEPS = Object.freeze({ streamPatch: (...args) => git.streamPatch(...args), driftRecord: (...args) => git.driftRecord(...args), prepareBoundMs: PREPARE_BOUND_MS });

const realOrSame = (path) => {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
};

// WHY: the job folders under the state root change during every run, so a state root inside the repository stays out of the drift records.
const driftOptions = (job) => ({ exclude: [realOrSame(job.stateRoot)] });

/**
 * Takes the first drift record of a gate run and keeps it in the job folder, where readers of the running job find it.
 *
 * @param {import('./kinds.mjs').JobContext} job - The job folder and request.
 * @param {typeof git.driftRecord} driftRecord - The drift record reader.
 * @returns {Promise<import('./git.mjs').DriftRecord>} The record.
 * @throws {Error} With the class `preparation_failed` when the record cannot be taken.
 */
const firstDriftRecord = async (job, driftRecord) => {
  const before = await driftRecord(job.request.workspaceRoot, driftOptions(job)).catch((error) => {
    throw preparationError(`The first drift record of the gate run failed: ${error?.message ?? String(error)}`);
  });
  createExclusive(join(job.dir, DRIFT_BEFORE_FILE), before);
  return before;
};

const lazySchema = (() => {
  const cache = { schema: null };
  return () => {
    // PERF: the schema asset is read once per process and kept, because every gate result checks a verdict against it.
    cache.schema ??= readSchema('stop-gate-output');
    return cache.schema;
  };
})();

const parseJson = (text) => {
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false };
  }
};

/**
 * Finds a JSON verdict in a response text: the whole text, a fenced JSON block, or the outermost object.
 *
 * @param {unknown} text - The response text.
 * @returns {unknown} The parsed value, or undefined when no candidate parses.
 */
const jsonInResponse = (text) => {
  if (typeof text !== 'string' || text.trim() === '') return undefined;
  const fenced = /```(?:json)?\s*\n([\s\S]*?)\n\s*```/.exec(text)?.[1];
  const outer = text.includes('{') && text.includes('}') ? text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1) : null;
  return [text.trim(), fenced, outer].filter(Boolean).map(parseJson).find((parsed) => parsed.ok)?.value;
};

/**
 * Extracts the verdict of a gate run: structured output first, then a JSON verdict in the response.
 *
 * @param {import('./agy-events.mjs').RunFacts | null} facts - The facts of the run.
 * @param {object} schema - The gate output schema.
 * @returns {{verdict: import('./gate-policy.mjs').GateVerdict | null, verdictSource: GateResultPayload['verdictSource']}} The schema-checked verdict and its source.
 */
export const verdictOf = (facts, schema) => {
  if (!facts) return { verdict: null, verdictSource: null };
  if (facts.structuredOutput !== null && facts.structuredOutput !== undefined && validate(schema, facts.structuredOutput).length === 0) {
    return { verdict: facts.structuredOutput, verdictSource: 'structured_output' };
  }
  const candidate = jsonInResponse(facts.responseText ?? facts.response);
  return candidate !== undefined && validate(schema, candidate).length === 0 ? { verdict: candidate, verdictSource: 'response' } : { verdict: null, verdictSource: null };
};

const NO_ADDITIONS = Object.freeze({ head: [], block: [], notices: [] });

/** The gate kind: a stop-time review of the gate window under the review profile. */
export const gateKind = Object.freeze({
  /**
   * Prepares the job folder and returns the run settings.
   *
   * The run takes the review profile, the permissions probe and the init check in the live
   * repository root. The preparation takes the first drift record and collects the patches within
   * 30 s; beyond the bound the job fails with `preparation_failed`. The prompt record keeps only a
   * digest, because the prompt holds Claude's message.
   *
   * @param {import('./kinds.mjs').JobContext} job - The job folder and request.
   * @param {{streamPatch?: typeof git.streamPatch, driftRecord?: typeof git.driftRecord, prepareBoundMs?: number}} [deps] - The patch stream, the drift record reader and the prepare bound; the git module and 30 s by default.
   * @returns {Promise<import('./kinds.mjs').KindSettings>} The run settings.
   * @throws {Error} With the class `preparation_failed` when the message file differs from its request, the first drift record fails or the bound passes.
   */
  prepare: async (job, deps = {}) => {
    const { streamPatch, driftRecord, prepareBoundMs } = { ...DEFAULT_DEPS, ...deps };
    const request = job.request;
    const root = request.workspaceRoot;
    const message = readMessage(job);
    const contextDir = join(job.dir, 'context');
    // WHY: the context files and the data block of the prompt carry one nonce, so the patch files are marked before the prompt exists.
    const nonce = randomBytes(8).toString('hex');
    const gathered = async () => {
      const before = await firstDriftRecord(job, driftRecord);
      return { before, ...(await collectPatches(root, request.window, contextDir, { streamPatch }, nonce)) };
    };
    const collected = await withinBound(gathered(), prepareBoundMs);
    const schemaPath = join(job.dir, 'assets', GATE_SCHEMA_ASSET);
    const dataBlock = gateDataBlock({ window: request.window, patches: collected.patches, mode: collected.mode, message, findings: request.findings ?? [] }, nonce);
    return {
      permissionProfile: 'review-read-only',
      customizationProfile: 'inherit',
      cwd: root,
      addDirs: collected.mode === 'context' ? [contextDir] : [],
      schemaPath,
      templatePath: join(job.dir, 'assets', GATE_PROMPT_ASSET),
      printTimeout: GATE_PRINT_TIMEOUT,
      expectation: { schema: JSON.parse(readFileSync(schemaPath, 'utf8')) },
      permissionsProbe: true,
      initCheck: { profile: 'review-read-only', cwd: root, schema: true },
      promptRecord: 'digest',
      promptValues: { ...freezeToolRules(job), WINDOW_NOTE: WINDOW_NOTES[request.window.note] ?? WINDOW_NOTES.no_mark, INPUT_GUIDANCE: INPUT_GUIDANCE[collected.mode], DATA_BLOCK: dataBlock },
      jobFacts: {
        workspaceRoot: root,
        contextDir: collected.mode === 'context' ? contextDir : null,
        gateWindow: { pathCount: request.window.paths.length, note: request.window.note, hash: request.windowHash },
        drift: { before: collected.before, after: null, change: null },
      },
    };
  },
  /**
   * Renders the turn text from the template and the prompt values that `prepare` computed.
   *
   * @param {GateRequest} request - The content of `request.json`.
   * @param {string} template - The prompt template copy of the job folder.
   * @param {Record<string, string>} values - The prompt values: the window note, the input guidance and the data block.
   * @param {string} commandMode - The selected read-only policy.
   * @returns {string} The turn text.
   * @throws {Error} When the template names a placeholder that the values lack.
   */
  buildPrompt: (request, template, values, commandMode = 'denied') => renderPrompt(template, { ...values, TOOL_RULES: values[commandMode] }),
  /**
   * Takes the after-drain facts: whether the run returned a valid gate verdict, its read paths and its drift records.
   *
   * The fan-out rule reads a valid verdict like a valid review. The read paths place every read
   * step that reached DONE or stayed open inside or outside the repository root and the context
   * folder, for the outside-read rule. The second drift record comes after the drain. A second
   * record that fails leaves the change unknown and never fails the run.
   *
   * @param {import('./kinds.mjs').JobContext} job - The job folder and request.
   * @param {import('./agy-events.mjs').RunFacts} facts - The facts of the run.
   * @returns {Promise<{validReviewResult: boolean, readPaths: ReturnType<typeof jobReadPaths>, drift: {before: object | null, after: object | null, change: object | null}}>} The job facts of the check.
   */
  verify: async (job, facts) => {
    const before = readRecord(join(job.dir, DRIFT_BEFORE_FILE)) ?? null;
    const after = await git.driftRecord(job.request.workspaceRoot, driftOptions(job)).catch(() => null);
    return {
      validReviewResult: verdictOf(facts, JSON.parse(readFileSync(join(job.dir, 'assets', GATE_SCHEMA_ASSET), 'utf8'))).verdict !== null,
      readPaths: jobReadPaths(job, facts),
      drift: { before, after, change: before?.fingerprint && after?.fingerprint ? compare(before.fingerprint, after.fingerprint) : null },
    };
  },
  /**
   * Builds the stored result and its rendering.
   *
   * @param {import('./kinds.mjs').ResultInput} input - The job id, request, facts, outcome and nonce.
   * @returns {import('./kinds.mjs').KindResult} The stored result; its payload is a GateResultPayload.
   */
  buildResult: (input) => {
    const { verdict, verdictSource } = verdictOf(input.facts, lazySchema());
    const groundedPaths = verdict && input.request.window ? ground(verdict, input.request.window) : [];
    // WHY: the next gate window flags the paths that the drift summary names as changed while this run ran.
    const payload = { verdict, verdictSource, groundedPaths, drift: driftSummary(input.jobFacts?.drift) };
    const renderInput = {
      jobId: input.jobId,
      outcome: input.outcome,
      decision: input.outcome.failureClass === 'gate_abandoned' ? 'none' : null,
      verdict,
      groundedPaths,
      window: { pathCount: input.request.window?.paths?.length ?? 0, baseCommit: input.request.window?.baseCommit ?? '' },
      conversationId: input.facts?.conversationId ?? null,
      workspaceRoot: input.request.workspaceRoot,
      systemMessage: null,
    };
    const record = { jobId: input.jobId, outcome: input.outcome, notices: input.notices ?? [], facts: input.facts, renderInput, ...payload };
    return { payload, renderInput, rendered: renderGateResult(record, { id: input.jobId, state: input.outcome.state, failureClass: input.outcome.failureClass }, input.nonce, NO_ADDITIONS) };
  },
  /**
   * Removes the copies of sent text and the first drift record after the terminal state: `message.txt`, `prompt.ndjson`, `context/` and `fingerprint.json`.
   *
   * Only readers of a running job read the first drift record; the result keeps the drift summary,
   * so a finished gate job, which runs at every Stop, keeps no listing of the whole repository.
   *
   * @param {import('./kinds.mjs').JobContext} job - The job folder and request.
   * @param {import('./outcome.mjs').Outcome} outcome - The classified outcome.
   * @returns {Promise<void>} Settles when the cleanup ends.
   */
  afterTerminal: async (job, outcome) => {
    rmSync(join(job.dir, MESSAGE_FILE), { force: true });
    rmSync(join(job.dir, 'prompt.ndjson'), { force: true });
    rmSync(join(job.dir, 'context'), { recursive: true, force: true });
    rmSync(join(job.dir, DRIFT_BEFORE_FILE), { force: true });
  },
});
