// SPDX-License-Identifier: Apache-2.0
/** @file Takes turn marks and builds the gate window with its job attribution and hash. */

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, readlink, realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';
import process from 'node:process';
import { createMarkNumbered, readNewestMark } from './state-gate.mjs';
import { SCHEMA_VERSION } from './state.mjs';

/**
 * The state of one changed or untracked path, as a mark or the current state records it.
 *
 * @typedef {object} PathState
 * @property {string} path - The path relative to the workspace root, as git lists it.
 * @property {'file' | 'link' | 'missing' | 'other'} type - The type of the path, read without following links.
 * @property {string | null} digest - The sha256 digest of the content, or null for a missing path or a path beyond the digest budget.
 * @property {string} [stamp] - The size and modification time of a file beyond the byte budget, which stands in for its digest in the window hash.
 */

/**
 * The workspace state that a mark records and that the window compares with it.
 *
 * @typedef {object} WorkspaceSnapshot
 * @property {string} head - The commit id of HEAD, or the empty tree of an unborn branch.
 * @property {PathState[]} paths - Each path that git status lists as changed or untracked; a rename counts as both of its paths.
 * @property {boolean} partial - Whether the digests stopped at 2,000 paths or 64 MiB.
 */

/**
 * One window path with its git status letter and its attribution flag.
 *
 * @typedef {object} WindowPath
 * @property {string} path - The path relative to the workspace root.
 * @property {string} status - The git status letters of the path, such as `M`, `A`, `D` or `??`; empty when git status no longer lists the path.
 * @property {string | null} digest - The current digest, read without following links.
 * @property {{kind: 'also_written' | 'changed_while_running', jobId: string} | null} flag - The attribution flag, or null for an edit of the turn.
 */

/**
 * The gate window: the edits since the turn mark that the gate run reviews.
 *
 * The record joins `request.json` of the gate job. The pure review target maps it to the target
 * kind `gate-window`, and the worker collects one patch per window path against the base commit.
 *
 * @typedef {object} GateWindow
 * @property {string} baseCommit - The HEAD of the mark, or HEAD without a usable mark.
 * @property {string} head - The current HEAD.
 * @property {WindowPath[]} paths - The window paths, flagged paths included.
 * @property {{path: string, jobId: string}[]} jobPaths - The paths that a task job wrote, left out of the review and listed with their job ids.
 * @property {'mark' | 'no_mark' | 'partial_mark'} note - The mark note: a window from a mark, or the fallback of every uncommitted change.
 * @property {string} hash - The sha256 of the base commit and the sorted pairs of path and current digest; a file beyond the byte budget contributes its size and modification time; HEAD stays out.
 */

/**
 * The records of one job whose run overlaps the time since the mark, as attribution reads them.
 *
 * @typedef {object} AttributionRecord
 * @property {string} jobId - The job id.
 * @property {boolean} running - Whether the job is still running.
 * @property {string} startedAt - The start time of the run.
 * @property {string | null} endedAt - The terminal time, or null while the job runs.
 * @property {{path: string, digest: string}[]} writes - The paths of DONE write steps with the newest post-write digest of each.
 * @property {import('./git.mjs').DriftRecord | null} drift - The first drift record of the job, or null.
 * @property {string[]} [changedPaths] - The workspace paths that changed while the job ran by its drift records, relative to the root or absolute inside it.
 */

/**
 * A window build: the window, and the current state that becomes the next mark when the decision moves it.
 *
 * @typedef {object} WindowBuild
 * @property {GateWindow} window - The gate window.
 * @property {WorkspaceSnapshot} current - The workspace state that the build read.
 */

/** The bound of the git calls and digests of one window, in milliseconds. */
export const WINDOW_BOUND_MS = 30_000;

/** The most paths whose content a snapshot digests. */
export const DIGEST_PATH_LIMIT = 2000;

/** The most bytes that the digests of one snapshot read. */
export const DIGEST_BYTE_LIMIT = 64 * 1024 * 1024;

// WHY: an unborn branch has no HEAD commit, so the mark and the patches compare with the empty tree of the object format.
const EMPTY_TREES = Object.freeze({
  sha1: '4b825dc642cb6eb9a060e54bf8d69288fbee4904',
  sha256: '6ef19b41225c5369f1c104d45d8d85efa9b057b53b14b4b9b939dd74decc5321',
});
const GIT_OUTPUT_MAX_BYTES = 256 * 1024 * 1024;
const RENAME_CODES = new Set(['R', 'C']);

const failure = (problem) => ({ ok: false, problem });

const versionAtLeast = (version, [major, minor]) => version !== null && (version[0] > major || (version[0] === major && version[1] >= minor));

/**
 * Runs one read-only git call without a shell, within the time left before the deadline.
 *
 * @param {string} root - The repository root, the working folder of git.
 * @param {string[]} args - The arguments after the protection options.
 * @param {{deadline: number, prefix: string[]}} context - The deadline in epoch milliseconds and the protection options.
 * @returns {Promise<{ok: true, stdout: Buffer} | {ok: false, problem: string, code?: number | string}>} The output, or the failure label.
 */
const runGit = (root, args, { deadline, prefix }) =>
  new Promise((resolve) => {
    const timeout = deadline - Date.now();
    if (timeout <= 0) return resolve(failure('bound'));
    // INVARIANT: no call passes an option that writes a file, and optional locks stay off, so the calls never change the repository.
    const env = { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_LITERAL_PATHSPECS: '1' };
    execFile(
      'git',
      [...prefix, ...args],
      { cwd: root, env, timeout, killSignal: 'SIGKILL', maxBuffer: GIT_OUTPUT_MAX_BYTES, encoding: 'buffer', windowsHide: true, shell: false },
      (error, stdout) => {
        if (error?.killed || error?.signal === 'SIGKILL') return resolve(failure('bound'));
        if (error) return resolve({ ok: false, problem: 'git_failed', code: error.code ?? null });
        return resolve({ ok: true, stdout });
      },
    );
    return undefined;
  });

const parseVersion = (text) => {
  const match = /(\d+)\.(\d+)/.exec(text);
  return match ? [Number(match[1]), Number(match[2])] : null;
};

/**
 * Finds the protections that the installed git supports and the object format of the repository.
 *
 * @param {string} root - The repository root.
 * @param {number} deadline - The deadline in epoch milliseconds.
 * @returns {Promise<{ok: true, prefix: string[], emptyTree: string} | {ok: false, problem: string}>} The protection options and the empty tree.
 */
const gitContext = async (root, deadline) => {
  const base = ['-c', 'core.quotePath=false'];
  const version = await runGit(root, ['--version'], { deadline, prefix: [] });
  if (!version.ok) return version;
  const parsed = parseVersion(version.stdout.toString('utf8'));
  const format = await runGit(root, ['rev-parse', '--show-object-format'], { deadline, prefix: base });
  if (!format.ok && format.problem === 'bound') return format;
  const emptyTree = format.ok && format.stdout.toString('utf8').trim() === 'sha256' ? EMPTY_TREES.sha256 : EMPTY_TREES.sha1;
  const prefix = [
    ...base,
    ...(versionAtLeast(parsed, [2, 36]) ? ['-c', 'core.fsmonitor=false'] : []),
    ...(versionAtLeast(parsed, [2, 41]) ? [`--attr-source=${emptyTree}`] : []),
  ];
  return { ok: true, prefix, emptyTree };
};

const readHead = async (root, context) => {
  const head = await runGit(root, ['rev-parse', '--verify', '--quiet', 'HEAD'], context);
  if (head.ok) return { ok: true, head: head.stdout.toString('utf8').trim() };
  if (head.problem === 'bound') return head;
  // WHY: an unborn branch fails the HEAD lookup inside a valid repository, so the git folder decides between the two.
  const gitDir = await runGit(root, ['rev-parse', '--git-dir'], context);
  return gitDir.ok ? { ok: true, head: context.emptyTree } : failure('git_failed');
};

/**
 * Parses the NUL-separated output of `git status --porcelain -z`.
 *
 * A rename or copy entry holds the new path and then the original path in its own field.
 *
 * @param {Buffer} output - The status output.
 * @returns {{code: string, path: string}[]} One entry per path; a rename yields both paths.
 */
export const parseStatus = (output) => {
  const fields = output.toString('utf8').split('\0');
  const entries = [];
  // PERF: a loop keeps the parse linear and the stack flat for a status of many thousands of paths.
  for (let index = 0; index < fields.length && fields[index] !== ''; index += 1) {
    const code = fields[index].slice(0, 2);
    entries.push({ code, path: fields[index].slice(3) });
    if ((RENAME_CODES.has(code[0]) || RENAME_CODES.has(code[1])) && fields[index + 1]) {
      index += 1;
      entries.push({ code, path: fields[index] });
    }
  }
  return entries;
};

const codeUnitOrder = (a, b) => {
  if (a < b) return -1;
  return a > b ? 1 : 0;
};

const sha256 = (data) => createHash('sha256').update(data).digest('hex');

const insideRoot = (root, path) => path === root || path.startsWith(root.endsWith(sep) ? root : `${root}${sep}`);

/**
 * Digests one path without following links and without leaving the workspace root.
 *
 * @param {string} root - The real path of the workspace root.
 * @param {string} path - The path relative to the root.
 * @param {{bytesLeft: number}} budget - The bytes that the digests of this snapshot may still read.
 * @returns {Promise<{state: PathState, bytes: number, budgetHit: boolean}>} The path state and the bytes read.
 */
const digestPath = async (root, path, budget) => {
  const absolute = join(root, path);
  const parent = await realpath(dirname(absolute)).catch(() => null);
  if (parent === null) return { state: { path, type: 'missing', digest: null }, bytes: 0, budgetHit: false };
  if (!insideRoot(root, parent)) return { state: { path, type: 'other', digest: null }, bytes: 0, budgetHit: false };
  const target = join(parent, basename(absolute));
  const stats = await lstat(target).catch(() => null);
  if (!stats) return { state: { path, type: 'missing', digest: null }, bytes: 0, budgetHit: false };
  if (stats.isSymbolicLink()) {
    const text = await readlink(target).catch(() => null);
    return { state: { path, type: 'link', digest: text === null ? null : sha256(text) }, bytes: 0, budgetHit: false };
  }
  if (!stats.isFile()) return { state: { path, type: 'other', digest: null }, bytes: 0, budgetHit: false };
  // WHY: without a digest, the size and the modification time still show a content change in the window hash.
  if (stats.size > budget.bytesLeft) return { state: { path, type: 'file', digest: null, stamp: `${stats.size}:${stats.mtimeMs}` }, bytes: 0, budgetHit: true };
  // SAFETY: O_NOFOLLOW refuses a link that replaced the file after the lstat, so the read never leaves the root.
  const handle = await open(target, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)).catch(() => null);
  if (!handle) return { state: { path, type: 'other', digest: null }, bytes: 0, budgetHit: false };
  try {
    const content = await handle.readFile();
    return { state: { path, type: 'file', digest: sha256(content) }, bytes: content.length, budgetHit: false };
  } finally {
    await handle.close();
  }
};

/**
 * Digests a list of paths in order within the path, byte and time budgets.
 *
 * @param {string} root - The real path of the workspace root.
 * @param {string[]} paths - The paths relative to the root.
 * @param {number} deadline - The deadline in epoch milliseconds.
 * @returns {Promise<{ok: true, states: PathState[], partial: boolean} | {ok: false, problem: string}>} The path states, or the bound failure.
 */
const digestAll = async (root, paths, deadline) => {
  const states = [];
  const budget = { bytesLeft: DIGEST_BYTE_LIMIT };
  let partial = paths.length > DIGEST_PATH_LIMIT;
  // PERF: the digests run one after the other in a loop, so memory stays at one file and the stack stays flat.
  for (const [index, path] of paths.entries()) {
    if (Date.now() >= deadline) return failure('bound');
    if (index >= DIGEST_PATH_LIMIT) {
      states.push({ path, type: 'other', digest: null });
    } else {
      const { state, bytes, budgetHit } = await digestPath(root, path, budget);
      states.push(state);
      budget.bytesLeft -= bytes;
      partial = partial || budgetHit;
    }
  }
  return { ok: true, states, partial };
};

/**
 * Reads HEAD, the status listing and the path digests of the workspace.
 *
 * @param {string} root - The real path of the workspace root.
 * @param {number} deadline - The deadline in epoch milliseconds.
 * @returns {Promise<{ok: true, snapshot: WorkspaceSnapshot, status: Map<string, string>, context: {deadline: number, prefix: string[], emptyTree: string}} | {ok: false, problem: string}>} The snapshot with the status letters by path.
 */
const readSnapshot = async (root, deadline) => {
  const protections = await gitContext(root, deadline);
  if (!protections.ok) return protections;
  const context = { deadline, prefix: protections.prefix, emptyTree: protections.emptyTree };
  const head = await readHead(root, context);
  if (!head.ok) return head;
  const listed = await runGit(root, ['status', '--porcelain', '-z', '--untracked-files=all'], context);
  if (!listed.ok) return listed;
  const entries = parseStatus(listed.stdout);
  const status = new Map(entries.map((entry) => [entry.path, entry.code.trim() || entry.code]));
  const paths = [...status.keys()].sort(codeUnitOrder);
  const digests = await digestAll(root, paths, deadline);
  if (!digests.ok) return digests;
  return { ok: true, snapshot: { head: head.head, paths: digests.states, partial: digests.partial }, status, context };
};

/**
 * Takes the current workspace state for a turn mark.
 *
 * The call runs the read-only `git rev-parse --verify HEAD` and `git status --porcelain -z
 * --untracked-files=all` under the git protections that the installed git supports, and digests
 * each listed path without following links. Beyond 2,000 paths or 64 MiB the snapshot is partial.
 *
 * @param {string} root - The real path of the workspace root.
 * @param {number} budget - The time budget in milliseconds; a snapshot beyond it is not taken.
 * @returns {Promise<{ok: true, snapshot: WorkspaceSnapshot} | {ok: false, problem: string}>} The snapshot, or the fixed label of the failure.
 */
export const takeMark = async (root, budget) => {
  const read = await readSnapshot(root, Date.now() + budget);
  return read.ok ? { ok: true, snapshot: read.snapshot } : failure(read.problem);
};

const relativeInside = (root, path) => {
  if (typeof path !== 'string' || path === '') return null;
  if (!isAbsolute(path)) return path.split(sep).join('/');
  const inner = relative(root, path);
  // WHY: only a first segment that is exactly `..` leaves the root; an inside name such as `..notes.md` also starts with two dots.
  return inner && inner !== '..' && !inner.startsWith(`..${sep}`) && !isAbsolute(inner) ? inner.split(sep).join('/') : null;
};

/**
 * Decides the attribution of one changed path by the job records, which run oldest first.
 *
 * A job whose newest digest of the path equals the current digest wrote the current content, so
 * the path leaves the window under the newest such job. A path that jobs wrote with other content
 * stays with the flag of its newest writer. A path that changed while a job ran stays with that flag.
 *
 * @param {string} path - The changed path.
 * @param {string | null} digest - Its current digest.
 * @param {{jobId: string, writes: Map<string, string>, changed: Set<string>}[]} jobs - The normalized job records, oldest first.
 * @returns {{jobPath: string} | {flag: WindowPath['flag']}} A job path, or the flag of a window path.
 */
const attribute = (path, digest, jobs) => {
  const owner = jobs.findLast((job) => job.writes.has(path) && job.writes.get(path) === digest);
  if (owner) return { jobPath: owner.jobId };
  const writer = jobs.findLast((job) => job.writes.has(path));
  if (writer) return { flag: { kind: 'also_written', jobId: writer.jobId } };
  const witness = jobs.find((job) => job.changed.has(path));
  return { flag: witness ? { kind: 'changed_while_running', jobId: witness.jobId } : null };
};

const startMs = (record) => {
  const ms = Date.parse(String(record.startedAt));
  return Number.isNaN(ms) ? 0 : ms;
};

// WHY: the start times come as time texts, so the order compares their time values; the job id breaks ties and orders unreadable times the same way in every read.
const byStart = (a, b) => startMs(a) - startMs(b) || codeUnitOrder(String(a.jobId), String(b.jobId));

// WHY: only a running job compares the live workspace with its first drift record; a finished job names its changes in its result.
const firstRecordOf = (record) =>
  record.running && Array.isArray(record.drift?.fingerprint?.entries)
    ? { entries: new Map(record.drift.fingerprint.entries.map((entry) => [entry.path, entry])), partial: Boolean(record.drift.fingerprint.partial) }
    : null;

const normalizeJobs = (root, jobRecords) =>
  [...jobRecords]
    .sort(byStart)
    .map((record) => ({
      jobId: record.jobId,
      writes: new Map(
        (record.writes ?? [])
          .map((write) => [relativeInside(root, write.path), write.digest])
          .filter(([path]) => path !== null),
      ),
      changed: new Set((record.changedPaths ?? []).map((path) => relativeInside(root, path)).filter((path) => path !== null)),
      firstRecord: firstRecordOf(record),
    }));

const entryType = (stats) => {
  if (stats.isSymbolicLink()) return 'link';
  if (stats.isDirectory()) return 'dir';
  return stats.isFile() ? 'file' : 'other';
};

/**
 * Reads the type, size and modification time of one window path without following links and without leaving the root.
 *
 * @param {string} root - The real path of the workspace root.
 * @param {string} path - The path relative to the root.
 * @returns {Promise<{type: string, size: number, mtimeMs: number} | null>} The entry as a drift fingerprint lists it, or null for a missing path or a path outside the root.
 */
const liveEntry = async (root, path) => {
  const absolute = join(root, path);
  const parent = await realpath(dirname(absolute)).catch(() => null);
  if (parent === null || !insideRoot(root, parent)) return null;
  const stats = await lstat(join(parent, basename(absolute))).catch(() => null);
  return stats ? { type: entryType(stats), size: stats.isDirectory() ? 0 : stats.size, mtimeMs: stats.mtimeMs } : null;
};

// WHY: a folder's time changes with every entry that it gains or loses, so folders compare by type, as the drift comparison does.
const sameEntry = (left, right) => left.type === right.type && (left.type === 'dir' || (left.size === right.size && left.mtimeMs === right.mtimeMs));

const changedSinceRecord = (firstRecord, live) => (path) => {
  const before = firstRecord.entries.get(path);
  const after = live.get(path) ?? null;
  if (before && after) return !sameEntry(before, after);
  // WHY: a listing that its budget cut names no entry beyond the budget, so a missing entry there is no evidence of a change.
  if (firstRecord.partial) return false;
  return Boolean(before) !== Boolean(after);
};

/**
 * Adds to each running job with a first drift record the window paths whose type, size or modification time differs from that record.
 *
 * @param {string} root - The real path of the workspace root.
 * @param {string[]} paths - The window paths.
 * @param {ReturnType<typeof normalizeJobs>} jobs - The normalized job records.
 * @param {number} deadline - The deadline in epoch milliseconds.
 * @returns {Promise<{ok: true, jobs: ReturnType<typeof normalizeJobs>} | {ok: false, problem: string}>} The jobs with their changed paths, or the bound failure.
 */
const withDriftChanges = async (root, paths, jobs, deadline) => {
  if (!jobs.some((job) => job.firstRecord)) return { ok: true, jobs };
  const live = new Map();
  // PERF: the reads run one after the other, so the deadline check stays exact and the open files stay at one.
  for (const path of paths) {
    if (Date.now() >= deadline) return failure('bound');
    const entry = await liveEntry(root, path);
    if (entry) live.set(path, entry);
  }
  return {
    ok: true,
    jobs: jobs.map((job) => (job.firstRecord ? { ...job, changed: new Set([...job.changed, ...paths.filter(changedSinceRecord(job.firstRecord, live))]) } : job)),
  };
};

/**
 * Computes the window hash: the base commit and the sorted pairs of path and current digest.
 *
 * The caller passes the stamp of a file beyond the byte budget as its digest, so a content change
 * of such a file changes the hash.
 *
 * @param {string} baseCommit - The base commit of the window.
 * @param {{path: string, digest: string | null}[]} paths - The window paths.
 * @returns {string} The sha256 in hex.
 */
export const windowHash = (baseCommit, paths) => {
  const hash = createHash('sha256').update(`${baseCommit}\n`);
  [...paths]
    .sort((a, b) => codeUnitOrder(a.path, b.path))
    .forEach((entry) => hash.update(`${entry.path}\u0000${entry.digest ?? '-'}\n`));
  return hash.digest('hex');
};

const sameState = (a, b) => a.type === b.type && a.digest === b.digest;

/**
 * Lists the paths that differ between the mark and the current state, plus the paths of commits since the mark.
 *
 * @param {string} root - The real path of the workspace root.
 * @param {import('./state-gate.mjs').TurnMark} mark - The usable mark.
 * @param {WorkspaceSnapshot} current - The current state.
 * @param {{deadline: number, prefix: string[], emptyTree: string}} context - The git context.
 * @returns {Promise<{ok: true, paths: string[]} | {ok: false, problem: string}>} The changed paths.
 */
const changedSinceMark = async (root, mark, current, context) => {
  const before = new Map(mark.paths.map((entry) => [entry.path, entry]));
  const now = new Map(current.paths.map((entry) => [entry.path, entry]));
  const listed = [...new Set([...before.keys(), ...now.keys()])].filter((path) => {
    const a = before.get(path);
    const b = now.get(path);
    // WHY: a digest that the budget skipped is unknown, so the path stays in the window rather than escape review.
    return !a || !b || !sameState(a, b) || (b.type === 'file' && b.digest === null);
  });
  if (mark.head === current.head) return { ok: true, paths: listed };
  const committed = await runGit(root, ['diff', '--name-only', '-z', '--no-ext-diff', '--no-textconv', mark.head, current.head, '--'], context);
  if (!committed.ok) return committed;
  const names = committed.stdout.toString('utf8').split('\0').filter(Boolean);
  return { ok: true, paths: [...new Set([...listed, ...names])] };
};

/**
 * Builds the gate window from the mark, the current state and the job records.
 *
 * Paths whose type or digest differs from the mark form the window, together with the paths of
 * commits since the mark HEAD. A path that a DONE write step names leaves the window while its
 * digest equals the job's newest digest. Other paths that changed while a job ran keep a flag.
 * Without a mark, or with a partial mark, the window holds every changed path against HEAD. A mark
 * whose HEAD git no longer resolves yields the same fallback window.
 *
 * @param {string} root - The real path of the workspace root.
 * @param {import('./state-gate.mjs').TurnMark | null} mark - The newest turn mark of the session, or null.
 * @param {AttributionRecord[]} jobRecords - The records of every job of the workspace whose run overlaps the time since the mark.
 * @param {{budgetMs?: number}} [options] - The time bound of the git calls and digests, 30 s by default.
 * @returns {Promise<{ok: true, build: WindowBuild} | {ok: false, problem: string}>} The build, or the fixed label of the failure.
 */
export const buildWindow = async (root, mark, jobRecords, options = {}) => {
  const deadline = Date.now() + (options.budgetMs ?? WINDOW_BOUND_MS);
  const read = await readSnapshot(root, deadline);
  if (!read.ok) return failure(read.problem);
  const { snapshot: current, status, context } = read;
  const usable = mark && !mark.partial;
  const changed = usable ? await changedSinceMark(root, mark, current, context) : null;
  if (changed && !changed.ok && changed.problem === 'bound') return failure('bound');
  const fromMark = Boolean(changed?.ok);
  const paths = fromMark ? changed.paths : current.paths.map((entry) => entry.path);
  const known = new Map(current.paths.map((entry) => [entry.path, entry]));
  const missing = paths.filter((path) => !known.has(path)).sort(codeUnitOrder);
  const extra = await digestAll(root, missing, deadline);
  if (!extra.ok) return failure(extra.problem);
  const states = new Map([...known, ...extra.states.map((entry) => [entry.path, entry])]);
  const attributed = await withDriftChanges(root, paths, normalizeJobs(root, jobRecords), deadline);
  if (!attributed.ok) return failure(attributed.problem);
  const { jobs } = attributed;
  const placed = [...paths].sort(codeUnitOrder).map((path) => {
    const digest = states.get(path)?.digest ?? null;
    return { path, digest, status: status.get(path) ?? '', ...attribute(path, digest, jobs) };
  });
  const windowPaths = placed.filter((entry) => !('jobPath' in entry)).map(({ path, status: letters, digest, flag }) => ({ path, status: letters, digest, flag }));
  const jobPaths = placed.filter((entry) => 'jobPath' in entry).map((entry) => ({ path: entry.path, jobId: entry.jobPath }));
  const baseCommit = fromMark ? mark.head : current.head;
  const fallbackNote = mark?.partial ? 'partial_mark' : 'no_mark';
  const note = fromMark ? 'mark' : fallbackNote;
  const hashed = windowPaths.map((entry) => ({ path: entry.path, digest: entry.digest ?? states.get(entry.path)?.stamp ?? null }));
  return {
    ok: true,
    build: {
      window: { baseCommit, head: current.head, paths: windowPaths, jobPaths, note, hash: windowHash(baseCommit, hashed) },
      current,
    },
  };
};

/**
 * Copies the newest mark of the predecessor session as the first mark of a session that /clear linked.
 *
 * The copy goes to `marks/1.json` of the new session through an exclusive create and records
 * `inherited from <session id> mark <n>` as its writer.
 *
 * @param {string} root - The workspace folder of the state root, `workspaces/<key>`.
 * @param {string} sessionId - The new session.
 * @param {string} predecessorId - The session that /clear replaced.
 * @returns {import('./state-gate.mjs').TurnMark | null} The copied mark, or null when the predecessor has no mark here or the session already has one.
 */
export const inheritMark = (root, sessionId, predecessorId) => {
  const stateRoot = dirname(dirname(root));
  const workspaceKey = basename(root);
  if (readNewestMark(stateRoot, workspaceKey, sessionId)) return null;
  const newest = readNewestMark(stateRoot, workspaceKey, predecessorId);
  if (!newest) return null;
  const copy = { ...newest.mark, schemaVersion: SCHEMA_VERSION, writer: `inherited from ${predecessorId} mark ${newest.number}` };
  return createMarkNumbered(stateRoot, workspaceKey, sessionId, 1, copy) ? copy : null;
};

/**
 * Builds the turn mark record of a snapshot.
 *
 * @param {WorkspaceSnapshot} snapshot - The workspace state.
 * @param {string} at - The time of the snapshot, ISO 8601.
 * @param {string} writer - SessionStart, setup or Stop.
 * @returns {import('./state-gate.mjs').TurnMark} The mark; a partial snapshot keeps only its digested paths.
 */
export const markOf = (snapshot, at, writer) => ({
  schemaVersion: SCHEMA_VERSION,
  head: snapshot.head,
  paths: snapshot.partial ? snapshot.paths.filter((entry) => entry.digest !== null).slice(0, DIGEST_PATH_LIMIT) : snapshot.paths,
  partial: snapshot.partial,
  at,
  writer,
});
