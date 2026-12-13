// SPDX-License-Identifier: Apache-2.0
/** @file Creates, fills and removes the plugin-owned folders of a review job: the context folder and the probe folder. */

import { constants, createWriteStream, existsSync, lstatSync, mkdirSync, readdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import { isAbsolute, join, sep } from 'node:path';
import { streamPatch } from './git.mjs';
import { groupAlive } from './process.mjs';
import { contextMarkers, patchFileName, patchIndex } from './review-input.mjs';
import { loadDisclosureCounts } from './review-target.mjs';
import { SCHEMA_VERSION, createExclusive, readRecord } from './state.mjs';

/**
 * The input record of one review job, `workspaces/<key>/jobs/<job id>/review-manifest.json`.
 *
 * The worker writes it once in phase `prepare`. Status and result read its load disclosure counts
 * when the launch output marked them as pending. Paths in the record are repository text.
 *
 * @typedef {object} ReviewManifest
 * @property {number} schemaVersion - The schema version of the record.
 * @property {'inline' | 'context'} inputMode - Whether the git context travels in the prompt or in the context folder.
 * @property {string | null} contextDir - The context folder of the job, or null in inline mode.
 * @property {{changed: number, staged: number, unstaged: number, untracked: number, added: number, removed: number}} counts - The file and line counts of the target.
 * @property {{index: number, path: string, file: string, bytes: number}[]} patches - The patch files of the context folder in patch-index order; empty in inline mode.
 * @property {{path: string, bytes: number, added: number | null, removed: number | null}[]} stubs - The patches that the context budget replaced with stubs.
 * @property {{path: string, reason: string}[]} skipped - The untracked entries left out of the inline text, with their reason.
 * @property {{inlineBudgetBytes: number, perPatchBytes: number, perReviewBytes: number}} budgets - The budgets that applied.
 * @property {{hooksFiles: number, mcpConfigFiles: number, pluginManifests: number, pluginFolders: number, agentFiles: number}} loadDisclosure - The counts of repository customization files by name.
 */

const FOLDERS = Object.freeze(['context', 'probe']);
// WHY: O_NOFOLLOW refuses a link in the last component and O_NONBLOCK keeps a FIFO from blocking the open; a platform without them falls back to the checks around the open.
const INLINE_OPEN_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
// WHY: a NUL byte in the head of a file marks it as binary, as the reference collection does.
const BINARY_PROBE_BYTES = 8000;

const fileCounts = (facts) => {
  const tree = facts.kind !== 'branch';
  const changes = facts.changes;
  // WHY: the file counts follow the rename-aware listing, as the estimate does, so a rename counts once by its new name.
  const named = facts.changedNames ?? changes;
  return {
    changed: new Set([...named.map((change) => change.path), ...(tree ? facts.untracked.map((entry) => entry.path) : [])]).size,
    staged: named.filter((change) => change.source === 'staged').length,
    unstaged: named.filter((change) => change.source === 'unstaged').length,
    untracked: tree ? facts.untracked.length : 0,
    added: changes.reduce((sum, change) => sum + (change.added ?? 0), 0),
    removed: changes.reduce((sum, change) => sum + (change.removed ?? 0), 0),
  };
};

const finish = (stream) =>
  new Promise((resolve, reject) => {
    stream.once('error', reject);
    stream.end(resolve);
  });

const rangeOf = (entry, facts) => {
  if (entry.source === 'staged' || entry.source === 'unstaged') return { from: null, to: null, source: entry.source };
  return { from: facts.mergeBase, to: facts.head, source: entry.source };
};

const writePatch = async (root, contextDir, entry, at, facts, nonce, cap) => {
  const path = join(contextDir, patchFileName(at + 1));
  const sink = createWriteStream(path, { flags: 'wx', mode: 0o600 });
  const markers = contextMarkers('', nonce);
  sink.write(markers.head);
  const streamed = await streamPatch(root, rangeOf(entry, facts), entry.path, sink, cap);
  sink.write(`\n${markers.tail}`);
  await finish(sink);
  return { path: entry.path, source: entry.source, ...streamed, file: path };
};

const summaryText = (facts, plan, index, contextDir) =>
  [
    `Review input: ${plan.patches.length} patches in ${contextDir}`,
    '',
    'Patch index:',
    ...index.entries.map((entry) => `${entry.file}\t${entry.source ?? 'diff'}\t${entry.bytes} bytes\t${entry.path}`),
    '',
    'Stubs:',
    ...index.stubs.map((stub) => `${stub.path}\t${stub.bytes} bytes\t+${stub.added ?? '?'} -${stub.removed ?? '?'}`),
    '',
    'Skipped files:',
    ...plan.skipped.map((entry) => `${entry.path}\t${entry.reason}`),
    '',
    'Git status:',
    ...facts.status.map((entry) => `${entry.code} ${entry.path}`),
    ...(facts.branchInfo ? ['', 'Commit log:', facts.branchInfo.log.trimEnd(), '', 'Diff stat:', facts.branchInfo.stat.trimEnd()] : []),
  ].join('\n');

const fillContext = async (job, facts, plan, nonce) => {
  const contextDir = join(job.dir, 'context');
  mkdirSync(contextDir, { mode: 0o700 });
  mkdirSync(join(contextDir, 'patches'), { mode: 0o700 });
  const streamed = [];
  for (const [at, entry] of plan.patches.entries()) {
    // PERF: patches stream one at a time, so only one git process and one file stay open.
    streamed.push(await writePatch(facts.root, contextDir, entry, at, facts, nonce, plan.limits.perPatchBytes));
  }
  const index = patchIndex(streamed, plan.limits);
  const kept = new Set(index.entries.map((entry) => entry.index));
  streamed.forEach((patch, at) => {
    if (!kept.has(at + 1)) unlinkSync(patch.file);
  });
  const markers = contextMarkers(summaryText(facts, plan, index, contextDir), nonce);
  writeFileSync(join(contextDir, 'summary.md'), `${markers.head}${summaryText(facts, plan, index, contextDir)}${markers.tail}`, { flag: 'wx', mode: 0o600 });
  return { contextDir, entries: index.entries.map((entry) => ({ ...entry, file: join(contextDir, entry.file) })), stubs: index.stubs };
};

/**
 * Prepares the review folders of a job and writes its manifest.
 *
 * The function creates `probe/` and, in context-file mode, `context/` exclusively. It streams one
 * patch per changed path into `context/patches/`, writes `context/summary.md` with the patch index,
 * the stubs and the skipped files, and wraps every context file in the data markers of the input nonce.
 *
 * @param {import('./kinds.mjs').JobContext} job - The job folder and request.
 * @param {import('./git.mjs').GitFacts} facts - The git facts of the pinned target.
 * @param {import('./review-target.mjs').InputPlan} plan - The input plan of the review.
 * @param {string} [nonce] - The input nonce of the data markers; required in context-file mode.
 * @returns {Promise<ReviewManifest>} The manifest that the function wrote.
 * @throws {Error} When a folder already exists, a write fails or a git call fails.
 */
export const prepare = async (job, facts, plan, nonce = '') => {
  mkdirSync(join(job.dir, 'probe'), { mode: 0o700 });
  const context = plan.mode === 'context' ? await fillContext(job, facts, plan, nonce) : { contextDir: null, entries: [], stubs: [] };
  const manifest = {
    schemaVersion: SCHEMA_VERSION,
    inputMode: plan.mode,
    contextDir: context.contextDir,
    counts: fileCounts(facts),
    patches: context.entries,
    stubs: context.stubs,
    skipped: plan.skipped,
    budgets: { inlineBudgetBytes: plan.limits.inlineBudgetBytes, perPatchBytes: plan.limits.perPatchBytes, perReviewBytes: plan.limits.perReviewBytes },
    loadDisclosure: loadDisclosureCounts(facts.fileList ?? []),
  };
  createExclusive(join(job.dir, 'review-manifest.json'), manifest);
  return manifest;
};

const linkInPath = (root, segments) => {
  for (let depth = 1; depth <= segments.length; depth += 1) {
    const stat = lstatSync(join(root, ...segments.slice(0, depth)), { throwIfNoEntry: false });
    if (!stat) return 'missing';
    if (stat.isSymbolicLink()) return 'link';
  }
  return null;
};

const isText = (buffer) => !buffer.subarray(0, BINARY_PROBE_BYTES).includes(0);

/**
 * Reads one untracked file for inline use, only when no component of its path is a link.
 *
 * The read opens the file without following a link and without blocking, confirms a regular file
 * with fstat and checks that its real path lies inside the root.
 *
 * @param {string} root - The real path of the repository root.
 * @param {string} path - The repository path of the untracked file.
 * @param {number} limit - The byte limit of one inline file.
 * @returns {Promise<{ok: true, text: string, bytes: number} | {ok: false, reason: string}>} The text, or the reason that keeps the file out, such as link, special, binary or oversized.
 */
export const readInline = async (root, path, limit) => {
  const segments = String(path).split('/');
  if (!path || isAbsolute(path) || path.includes('\0') || segments.some((segment) => segment === '..' || segment === '')) return { ok: false, reason: 'outside' };
  const linked = linkInPath(root, segments);
  if (linked) return { ok: false, reason: linked };
  const absolute = join(root, ...segments);
  const shape = lstatSync(absolute);
  if (shape.isDirectory()) return { ok: false, reason: 'folder' };
  if (!shape.isFile()) return { ok: false, reason: 'special' };
  if (shape.size > limit) return { ok: false, reason: 'oversized' };
  const handle = await open(absolute, INLINE_OPEN_FLAGS).catch((error) => ({ error }));
  if (handle.error) return { ok: false, reason: handle.error.code === 'ELOOP' ? 'link' : 'unreadable' };
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) return { ok: false, reason: 'special' };
    if (stat.size > limit) return { ok: false, reason: 'oversized' };
    const real = await realpath(absolute);
    if (real !== root && !real.startsWith(root + sep)) return { ok: false, reason: 'outside' };
    const buffer = Buffer.alloc(limit + 1);
    const { bytesRead } = await handle.read(buffer, 0, limit + 1, 0);
    if (bytesRead > limit) return { ok: false, reason: 'oversized' };
    const content = buffer.subarray(0, bytesRead);
    return isText(content) ? { ok: true, text: content.toString('utf8'), bytes: bytesRead } : { ok: false, reason: 'binary' };
  } finally {
    await handle.close();
  }
};

const removeEntry = (path) => {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return;
  // INVARIANT: a link in place of a folder is removed itself and never followed.
  if (stat.isSymbolicLink() || !stat.isDirectory()) unlinkSync(path);
  else rmSync(path, { recursive: true, force: true });
};

/**
 * Removes the context folder and the probe folder of a job without following links.
 *
 * @param {import('./kinds.mjs').JobContext | {dir: string}} job - The job folder.
 * @returns {Promise<void>} Settles when both folders are gone.
 */
export const remove = async (job) => {
  FOLDERS.forEach((name) => removeEntry(join(job.dir, name)));
};

const TERMINAL = new Set(['completed', 'degraded', 'partial', 'failed', 'cancelled']);

const readOrNull = (path) => {
  try {
    return existsSync(path) ? readRecord(path) : null;
  } catch {
    return null;
  }
};

const agyGroupGone = (state) => {
  const pgid = state?.agy?.pgid ?? null;
  return !Number.isInteger(pgid) || !groupAlive(pgid);
};

// WHY: a link in place of the jobs folder or of a job folder must never lead the prune outside the state root, so only a plain folder counts.
const plainFolder = (path) => {
  try {
    return lstatSync(path).isDirectory();
  } catch {
    return false;
  }
};

/**
 * Removes the context and probe folders of every terminal job of a workspace, at a launch.
 *
 * A job with a result or a terminal state loses its folders. A job that a reader reaped loses them
 * only after its recorded agy process group is gone, because that group can still read them. The
 * prune reads only a jobs folder and job folders that lstat reports as plain folders, so it never
 * follows a link out of the state root.
 *
 * @param {string} workspaceDir - The workspace folder of the state root.
 * @returns {number} The count of jobs whose folders the call removed.
 */
export const pruneFolders = (workspaceDir) => {
  const jobsDir = join(workspaceDir, 'jobs');
  if (!plainFolder(jobsDir)) return 0;
  return readdirSync(jobsDir).filter((id) => {
    const dir = join(jobsDir, id);
    if (!plainFolder(dir) || !FOLDERS.some((name) => existsSync(join(dir, name)))) return false;
    const state = readOrNull(join(dir, 'state.json'));
    const reaped = existsSync(join(dir, 'reap.json'));
    const terminal = existsSync(join(dir, 'result.json')) || TERMINAL.has(state?.state);
    if (!(terminal || reaped) || (reaped && !terminal && !agyGroupGone(state))) return false;
    FOLDERS.forEach((name) => removeEntry(join(dir, name)));
    return true;
  }).length;
};
