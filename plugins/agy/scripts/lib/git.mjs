// SPDX-License-Identifier: Apache-2.0
// Adapted from a reference plugin under the Apache License 2.0; see NOTICE. Changed for the agy plugin.
/** @file Runs hardened read-only git against the reviewed repository and returns its facts, patches and drift records. */

import { spawn, spawnSync } from 'node:child_process';
import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { driftFingerprint } from './fingerprint.mjs';
import { needsBranch } from './review-target.mjs';

/**
 * The git facts of a review target.
 *
 * Every git call runs without a shell, with an argument array, `core.quotePath=false` and `-z`
 * listings, and every diff passes `--no-ext-diff` and `--no-textconv`. Each further protection
 * applies only where the installed git supports it; `protections.missing` names the ones it lacks.
 * Ref names, paths, commit messages and diff text are repository text.
 *
 * @typedef {object} GitFacts
 * @property {string} root - The real path of the repository root.
 * @property {string | null} gitVersion - The installed git version, or null when `git --version` fails.
 * @property {{applied: string[], missing: string[]}} protections - The labels of the protections that the calls applied and of those that the installed git lacks, such as `optional-locks`, `attr-source`, `fsmonitor-off` or `literal-pathspecs`.
 * @property {'sha1' | 'sha256'} objectFormat - The object format of the repository, which selects its empty tree.
 * @property {string | null} head - The HEAD commit id, or null on an unborn branch.
 * @property {string | null} branch - The current branch name, or null on a detached HEAD.
 * @property {string | null} defaultBranch - The default branch that the detection found, or null.
 * @property {string | null} mergeBase - The merge-base commit id of a branch target, or null.
 * @property {{code: string, path: string, origPath?: string}[]} status - The entries of `git status --short --untracked-files=all -z`.
 * @property {{path: string, source: 'staged' | 'unstaged' | 'branch' | 'window', added: number | null, removed: number | null, binary: boolean}[]} changes - The line counts of each changed path; a rename lists both of its paths, one patch each.
 * @property {{path: string, source: 'staged' | 'unstaged' | 'branch'}[]} [changedNames] - The changed paths of a rename-aware listing, where a rename counts once by its new name; the file counts and the inline limit read it.
 * @property {{path: string, type: 'file' | 'dir' | 'link' | 'special', bytes: number | null}[]} untracked - The untracked entries with their type, from an lstat that follows no link.
 * @property {number} diffBytes - The diff size, counted up to the inline diff limit plus one byte.
 * @property {string[]} fileList - The tracked and untracked paths, for the load disclosure counts by name.
 * @property {{log: string, stat: string} | null} branchInfo - `git log --oneline --decorate` and `git diff --stat` over the pinned range of a branch target, or null.
 * @property {{stagedDiff: string | null, unstagedDiff: string | null, branchDiff: string | null, untracked: {path: string, text: string}[]} | null} [inline] - The diff texts and untracked file texts that an inline review carries, or null in context-file mode.
 * @property {'working-tree' | 'branch'} [kind] - The target kind that the facts describe.
 * @property {string | null} [baseRef] - The base ref of a branch target: the `--base` value or the default branch.
 * @property {boolean} [fileListComplete] - Whether the file listing finished within its time bound.
 */

/**
 * The drift record of the live repository, before the git facts or after the drain.
 *
 * The first record is saved as `fingerprint.json` for attribution while a job runs. Result writers
 * store drift summaries or notes to leave room for the job's answer.
 *
 * @typedef {object} DriftRecord
 * @property {string | null} head - The HEAD commit id, or null on an unborn branch.
 * @property {{code: string, path: string}[]} status - The read-only status listing.
 * @property {import('./fingerprint.mjs').Fingerprint} fingerprint - The drift fingerprint of every tracked, untracked and ignored entry.
 * @property {string} takenAt - The time of the record.
 */

/** The labels of the git protections that depend on the installed version, with the first version that offers each. */
export const VERSIONED_PROTECTIONS = Object.freeze([
  Object.freeze({ label: 'literal-pathspecs', since: [1, 8, 5] }),
  Object.freeze({ label: 'optional-locks', since: [2, 15, 0] }),
  Object.freeze({ label: 'fsmonitor-off', since: [2, 36, 0] }),
  Object.freeze({ label: 'attr-source', since: [2, 41, 0] }),
]);

const CALL_TIMEOUT_MS = 60_000;
const LISTING_BYTES = 256 * 1024 * 1024;
// WHY: an inherited variable could point git at another repository, index or external diff program.
const REDIRECTING_VARIABLES = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_EXTERNAL_DIFF', 'GIT_ATTR_SOURCE'];
const DIFF_OPTIONS = ['--binary', '--no-ext-diff', '--no-textconv', '--submodule=diff'];

/**
 * A git failure that keeps the review from its facts; its class is `preparation_failed`.
 */
export class GitError extends Error {
  /**
   * Creates the error.
   *
   * @param {string} reason - The fixed label of the failure, such as `not_a_repository` or `pinned_commit_missing`.
   * @param {string} message - The plugin text of the failure.
   * @param {string} [detail] - The git stderr, which may hold repository text.
   */
  constructor(reason, message, detail = '') {
    super(message);
    /** The fixed label of the failure. */
    this.reason = reason;
    /** The class that a review records for the failure. */
    this.failureClass = 'preparation_failed';
    /** The git stderr of the failed call. */
    this.detail = detail;
  }
}

const versionParts = (text) => {
  const match = /(\d+)\.(\d+)\.(\d+)/.exec(text ?? '');
  return match ? match.slice(1, 4).map(Number) : null;
};

const atLeast = (parts, since) => Boolean(parts) && parts.reduce((order, value, at) => order || value - since[at], 0) >= 0;

/**
 * Names the protections that a git version applies and those that it lacks.
 *
 * @param {string | null} version - The installed git version, such as `2.40.2`.
 * @returns {{applied: string[], missing: string[]}} The protection labels.
 */
export const protectionsFor = (version) => {
  const parts = versionParts(version);
  return {
    applied: VERSIONED_PROTECTIONS.filter((entry) => atLeast(parts, entry.since)).map((entry) => entry.label),
    missing: VERSIONED_PROTECTIONS.filter((entry) => !atLeast(parts, entry.since)).map((entry) => entry.label),
  };
};

const baseEnv = (env) => Object.fromEntries(Object.entries(env).filter(([name]) => !REDIRECTING_VARIABLES.includes(name)));

/**
 * The hardened call context of one repository: the environment and the global options that every git call carries.
 *
 * @typedef {object} GitContext
 * @property {string} root - The repository root.
 * @property {Record<string, string | undefined>} env - The environment of each call.
 * @property {string[]} globals - The global options before each subcommand.
 */

/**
 * Builds the hardened call context of a repository from the protections of its git version.
 *
 * @param {string} root - The repository root.
 * @param {{applied: string[]}} protections - The protections that the installed git applies.
 * @param {string | null} emptyTree - The empty tree of the object format, for the attribute source.
 * @param {Record<string, string | undefined>} env - The environment of the caller.
 * @returns {GitContext} The context.
 */
const contextOf = (root, protections, emptyTree, env) => {
  const has = (label) => protections.applied.includes(label);
  return {
    root,
    env: {
      ...baseEnv(env),
      GIT_LITERAL_PATHSPECS: '1',
      GIT_TERMINAL_PROMPT: '0',
      GIT_PAGER: 'cat',
      ...(has('optional-locks') ? { GIT_OPTIONAL_LOCKS: '0' } : {}),
    },
    globals: [
      ...(has('attr-source') && emptyTree ? [`--attr-source=${emptyTree}`] : []),
      '-c',
      'core.quotePath=false',
      ...(has('fsmonitor-off') ? ['-c', 'core.fsmonitor=false'] : []),
    ],
  };
};

const runGit = (context, args, { input, maxBytes = LISTING_BYTES, timeoutMs = CALL_TIMEOUT_MS } = {}) => {
  const result = spawnSync('git', [...context.globals, ...args], {
    cwd: context.root,
    env: context.env,
    shell: false,
    windowsHide: true,
    input: input ?? '',
    maxBuffer: maxBytes,
    timeout: timeoutMs,
  });
  return {
    status: result.status,
    stdout: result.stdout ? result.stdout.toString('utf8') : '',
    stderr: result.stderr ? result.stderr.toString('utf8') : '',
    error: result.error ?? null,
  };
};

const checked = (context, args, reason, options) => {
  const result = runGit(context, args, options);
  if (result.error || result.status !== 0) {
    throw new GitError(reason, `A read-only git call failed (${reason}).`, result.error ? result.error.message : result.stderr.slice(-2000));
  }
  return result.stdout;
};

const optional = (context, args) => {
  const result = runGit(context, args);
  return result.error || result.status !== 0 ? null : result.stdout.trim() || null;
};

/**
 * Reads the installed git version without touching any repository.
 *
 * @param {Record<string, string | undefined>} [env] - The environment of the caller.
 * @returns {string | null} The version, such as `2.45.1`, or null when git does not answer.
 */
export const gitVersion = (env = process.env) => {
  const result = spawnSync('git', ['--version'], { env: baseEnv(env), shell: false, windowsHide: true, encoding: 'utf8', timeout: 10_000 });
  if (result.error || result.status !== 0) return null;
  const parts = versionParts(result.stdout);
  return parts ? parts.join('.') : null;
};

const splitZ = (text) => text.split('\0').filter((entry) => entry !== '');

const RENAME_CODES = new Set(['R', 'C']);

/**
 * Parses `git status --porcelain -z` output into status entries; a rename or copy carries its original path.
 *
 * Either status column can name a rename or a copy: the index column, or the work-tree column for
 * an intent-to-add file, such as ` R new\0old\0`.
 *
 * @param {string} text - The NUL-separated output.
 * @returns {{code: string, path: string, origPath?: string}[]} The entries.
 */
export const parseStatus = (text) => {
  const tokens = text.split('\0');
  const entries = [];
  for (let at = 0; at < tokens.length; at += 1) {
    const token = tokens[at];
    if (token.length < 4) continue;
    const code = token.slice(0, 2);
    const path = token.slice(3);
    // WHY: a rename or copy entry is followed by its original path as the next NUL field.
    if (RENAME_CODES.has(code[0]) || RENAME_CODES.has(code[1])) {
      entries.push({ code, path, origPath: tokens[at + 1] });
      at += 1;
    } else {
      entries.push({ code, path });
    }
  }
  return entries;
};

const parseNumstat = (text, source) =>
  splitZ(text).flatMap((record) => {
    const [added, removed, ...rest] = record.split('\t');
    const path = rest.join('\t');
    if (!path) return [];
    const binary = added === '-' && removed === '-';
    return [{ path, source, added: binary ? null : Number(added), removed: binary ? null : Number(removed), binary }];
  });

const lstatEntry = (root, path) => {
  try {
    const stat = lstatSync(join(root, path));
    if (stat.isSymbolicLink()) return { path, type: 'link', bytes: null };
    if (stat.isDirectory()) return { path, type: 'dir', bytes: null };
    if (stat.isFile()) return { path, type: 'file', bytes: stat.size };
    return { path, type: 'special', bytes: null };
  } catch {
    return { path, type: 'special', bytes: null };
  }
};

const hasRef = (context, ref) => runGit(context, ['show-ref', '--verify', '--quiet', ref]).status === 0;

const detectDefaultBranch = (context) => {
  const remoteHead = optional(context, ['symbolic-ref', '-q', 'refs/remotes/origin/HEAD']);
  if (remoteHead?.startsWith('refs/remotes/origin/')) {
    // WHY: the remote default names a branch that may exist only under origin/, so the name must stay resolvable.
    const name = remoteHead.slice('refs/remotes/origin/'.length);
    return hasRef(context, `refs/heads/${name}`) ? name : `origin/${name}`;
  }
  for (const candidate of ['main', 'master', 'trunk']) {
    if (runGit(context, ['show-ref', '--verify', '--quiet', `refs/heads/${candidate}`]).status === 0) return candidate;
    if (runGit(context, ['show-ref', '--verify', '--quiet', `refs/remotes/origin/${candidate}`]).status === 0) return `origin/${candidate}`;
  }
  return null;
};

const commitOf = (context, ref) => (ref && !ref.startsWith('-') ? optional(context, ['rev-parse', '-q', '--verify', `${ref}^{commit}`]) : null);

const requireCommit = (context, id) => {
  if (!id || runGit(context, ['cat-file', '-e', `${id}^{commit}`]).status !== 0) {
    throw new GitError('pinned_commit_missing', 'A pinned commit of the review target no longer exists.');
  }
  return id;
};

/**
 * Counts the bytes of git output without keeping them, and stops one byte past the limit.
 *
 * @param {GitContext} context - The hardened call context.
 * @param {string[]} args - The git arguments.
 * @param {number} limit - The byte limit.
 * @returns {Promise<number>} The bytes counted, at most `limit + 1`.
 */
const measure = (context, args, limit) =>
  new Promise((resolve, reject) => {
    const child = spawn('git', [...context.globals, ...args], { cwd: context.root, env: context.env, shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    let bytes = 0;
    child.stdout.on('data', (chunk) => {
      bytes += chunk.length;
      if (bytes > limit) child.kill('SIGTERM');
    });
    child.once('error', (error) => reject(new GitError('git_failed', 'A read-only git call failed (git_failed).', error.message)));
    child.once('close', (code, signal) => {
      if (bytes > limit) resolve(limit + 1);
      else if (code === 0) resolve(bytes);
      else reject(new GitError('git_failed', 'A read-only git call failed (git_failed).', String(signal ?? code)));
    });
  });

const measureAll = async (context, argSets, limit) => {
  let total = 0;
  for (const args of argSets) {
    total += await measure(context, args, limit - total);
    if (total > limit) return limit + 1;
  }
  return total;
};

/**
 * Opens the hardened call context of a repository: the git version, its protections, the object format and the empty tree.
 *
 * @param {string} root - The real path of the repository root.
 * @param {Record<string, string | undefined>} [env] - The environment of the caller.
 * @returns {{context: GitContext, version: string | null, protections: {applied: string[], missing: string[]}, objectFormat: 'sha1' | 'sha256', emptyTree: string | null}} The context and its facts.
 */
export const openRepository = (root, env = process.env) => {
  const version = gitVersion(env);
  const protections = protectionsFor(version);
  const plain = contextOf(root, { applied: protections.applied.filter((label) => label !== 'attr-source') }, null, env);
  const format = optional(plain, ['rev-parse', '--show-object-format']) === 'sha256' ? 'sha256' : 'sha1';
  // WHY: hashing an empty tree without -w writes nothing and yields the empty tree of the repository's own object format.
  const emptyTree = optional(plain, ['hash-object', '-t', 'tree', '--stdin']);
  return { context: contextOf(root, protections, emptyTree, env), version, protections, objectFormat: format, emptyTree };
};

// WHY: the file counts follow a rename-aware listing, so a rename counts once by its new name and does not push a small target into context-file mode.
const namesOf = (context, args, source) => splitZ(checked(context, ['diff', ...args, '--name-only', '-z', '--no-ext-diff', '--no-textconv'], 'git_failed')).map((path) => ({ path, source }));

const treeFacts = async (context, status, root, limits) => {
  const staged = parseNumstat(checked(context, ['diff', '--cached', '--numstat', '-z', '--no-renames', '--no-ext-diff', '--no-textconv'], 'git_failed'), 'staged');
  const unstaged = parseNumstat(checked(context, ['diff', '--numstat', '-z', '--no-renames', '--no-ext-diff', '--no-textconv'], 'git_failed'), 'unstaged');
  const changedNames = [...namesOf(context, ['--cached'], 'staged'), ...namesOf(context, [], 'unstaged')];
  const untracked = status.filter((entry) => entry.code === '??').map((entry) => lstatEntry(root, entry.path));
  const diffBytes = await measureAll(context, [['diff', '--cached', ...DIFF_OPTIONS], ['diff', ...DIFF_OPTIONS]], limits.inlineDiffBytes);
  return { changes: [...staged, ...unstaged], changedNames, untracked, diffBytes, branchInfo: null };
};

const branchFacts = async (context, head, mergeBase, limits) => {
  const changes = parseNumstat(checked(context, ['diff', '--numstat', '-z', '--no-renames', '--no-ext-diff', '--no-textconv', mergeBase, head], 'git_failed'), 'branch');
  const changedNames = namesOf(context, [mergeBase, head], 'branch');
  const log = checked(context, ['log', '--oneline', '--decorate', `${mergeBase}..${head}`], 'git_failed');
  const stat = checked(context, ['diff', '--stat', '--no-ext-diff', '--no-textconv', mergeBase, head], 'git_failed');
  const diffBytes = await measureAll(context, [['diff', ...DIFF_OPTIONS, mergeBase, head]], limits.inlineDiffBytes);
  return { changes, changedNames, untracked: [], diffBytes, branchInfo: { log, stat } };
};

const NO_BRANCH_FACTS = Object.freeze({ changes: [], changedNames: [], untracked: [], diffBytes: 0, branchInfo: null });

const targetFacts = (context, kind, refs, status, root, limits) => {
  if (kind !== 'branch') return treeFacts(context, status, root, limits);
  return refs.head && refs.mergeBase ? branchFacts(context, refs.head, refs.mergeBase, limits) : Promise.resolve(NO_BRANCH_FACTS);
};

const fileListOf = (context, status, timeoutMs) => {
  const result = runGit(context, ['ls-files', '-z'], { timeoutMs });
  const untracked = status.filter((entry) => entry.code === '??').map((entry) => entry.path);
  if (result.error || result.status !== 0) return { fileList: untracked, complete: false };
  return { fileList: [...new Set([...splitZ(result.stdout), ...untracked])], complete: true };
};

const branchTarget = (context, target, head) => {
  if (target.kind === 'branch') {
    // WHY: the launcher records the base ref that it resolved, the detected default branch included, so the pinned facts keep naming it.
    return { baseRef: target.baseRef ?? target.base ?? null, defaultBranch: null, head: requireCommit(context, target.head), mergeBase: requireCommit(context, target.mergeBase) };
  }
  const defaultBranch = target.base ? null : detectDefaultBranch(context);
  const baseRef = target.base ?? defaultBranch;
  const baseCommit = commitOf(context, baseRef);
  const mergeBase = head && baseCommit ? optional(context, ['merge-base', head, baseCommit]) : null;
  return { baseRef, defaultBranch, head, mergeBase };
};

/**
 * Collects the git facts of a review target with hardened read-only git.
 *
 * An unresolved target (`{scope, base}`) takes the working tree or the branch diff by the scope
 * rules and detects the default branch; a pinned target (`kind`, `head`, `mergeBase`) reads the
 * pinned commits and fails when one of them no longer exists.
 *
 * @param {string} root - The real path of the repository root.
 * @param {Partial<import('./review-target.mjs').ReviewTarget>} target - The pinned target, or the scope and base of an unresolved request.
 * @param {import('./review-target.mjs').InputPlan['limits']} limits - The inline limits; the size check stops reading above the inline diff limit.
 * @param {{env?: Record<string, string | undefined>, listingTimeoutMs?: number}} [options] - The environment and the time bound of the file listing.
 * @returns {Promise<GitFacts>} The git facts.
 * @throws {GitError} When the folder is no git repository, a pinned commit is missing or a git call fails.
 */
export const collectFacts = async (root, target, limits, options = {}) => {
  const opened = openRepository(root, options.env ?? process.env);
  const { context } = opened;
  if (runGit(context, ['rev-parse', '--git-dir']).status !== 0) throw new GitError('not_a_repository', 'This command must run inside a git repository.');
  const head = optional(context, ['rev-parse', '-q', '--verify', 'HEAD^{commit}']);
  const branch = optional(context, ['symbolic-ref', '-q', '--short', 'HEAD']);
  const status = parseStatus(checked(context, ['status', '--porcelain', '-z', '--untracked-files=all'], 'git_failed'));
  const kind = target.kind ?? (needsBranch(status, target) ? 'branch' : 'working-tree');
  const refs = kind === 'branch' ? branchTarget(context, target, head) : { baseRef: null, defaultBranch: null, head, mergeBase: null };
  const parts = await targetFacts(context, kind, refs, status, root, limits);
  const listing = fileListOf(context, status, options.listingTimeoutMs ?? CALL_TIMEOUT_MS);
  return {
    root,
    gitVersion: opened.version,
    protections: opened.protections,
    objectFormat: opened.objectFormat,
    head: refs.head,
    branch,
    defaultBranch: refs.defaultBranch,
    mergeBase: refs.mergeBase,
    status,
    ...parts,
    fileList: listing.fileList,
    fileListComplete: listing.complete,
    kind,
    baseRef: refs.baseRef,
  };
};

/**
 * Reads the diff texts of an inline review in memory; only targets within the inline limits reach this call.
 *
 * @param {string} root - The real path of the repository root.
 * @param {GitFacts} facts - The git facts of the pinned target.
 * @param {{env?: Record<string, string | undefined>}} [options] - The environment of the caller.
 * @returns {{stagedDiff: string | null, unstagedDiff: string | null, branchDiff: string | null}} The diff texts of the target kind.
 * @throws {GitError} When a git call fails.
 */
export const inlineDiffs = (root, facts, options = {}) => {
  const { context } = openRepository(root, options.env ?? process.env);
  if (facts.kind === 'branch') {
    return { stagedDiff: null, unstagedDiff: null, branchDiff: facts.mergeBase && facts.head ? checked(context, ['diff', ...DIFF_OPTIONS, facts.mergeBase, facts.head], 'git_failed') : '' };
  }
  return {
    stagedDiff: checked(context, ['diff', '--cached', ...DIFF_OPTIONS], 'git_failed'),
    unstagedDiff: checked(context, ['diff', ...DIFF_OPTIONS], 'git_failed'),
    branchDiff: null,
  };
};

// WHY: a range without an end compares its start with the working tree, as a gate window does.
const rangeRefs = (range) => [range.from, ...(range.to ? [range.to] : [])];

const patchArgs = (range, path) => {
  const base = ['diff', ...DIFF_OPTIONS, '--no-renames'];
  if (range.source === 'staged') return [...base.slice(0, 1), '--cached', ...base.slice(1), '--', path];
  if (range.source === 'unstaged') return [...base, '--', path];
  return [...base, ...rangeRefs(range), '--', path];
};

const numstatArgs = (range, path) => {
  const base = ['diff', '--numstat', '-z', '--no-renames', '--no-ext-diff', '--no-textconv'];
  if (range.source === 'staged') return [...base.slice(0, 1), '--cached', ...base.slice(1), '--', path];
  if (range.source === 'unstaged') return [...base, '--', path];
  return [...base, ...rangeRefs(range), '--', path];
};

const writeChunk = (sink, chunk) => (sink.write(chunk) ? Promise.resolve() : new Promise((resolve) => sink.once('drain', resolve)));

/**
 * Streams the patch of one changed path from its own git call into a sink, under a byte cap.
 *
 * The call reads the path literally after `--`. Bytes beyond the cap never reach the sink; the
 * function keeps counting them up to sixteen times the cap so that a stub can name the size, and
 * then stops the git process.
 *
 * @param {string} root - The real path of the repository root.
 * @param {{from: string | null, to: string | null, source: 'staged' | 'unstaged' | 'branch' | 'window'}} range - The pinned commits or the index side that the patch compares.
 * @param {string} path - The repository path of the changed file.
 * @param {import('node:stream').Writable} sink - The stream that receives the patch bytes.
 * @param {number} cap - The byte cap of the patch.
 * @param {{env?: Record<string, string | undefined>}} [options] - The environment of the caller.
 * @returns {Promise<{bytes: number, truncated: boolean, added: number | null, removed: number | null}>} The bytes of the full patch as far as counted, the truncation and the line counts.
 * @throws {GitError} When the git call fails.
 */
export const streamPatch = async (root, range, path, sink, cap, options = {}) => {
  const { context } = openRepository(root, options.env ?? process.env);
  const [counts] = parseNumstat(checked(context, numstatArgs(range, path), 'git_failed'), range.source);
  const ceiling = cap * 16;
  const child = spawn('git', [...context.globals, ...patchArgs(range, path)], { cwd: root, env: context.env, shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
  const closed = new Promise((resolve, reject) => {
    child.once('error', (error) => reject(new GitError('git_failed', 'A read-only git call failed (git_failed).', error.message)));
    child.once('close', (code, signal) => resolve({ code, signal }));
  });
  let bytes = 0;
  for await (const chunk of child.stdout) {
    const room = Math.max(0, cap - bytes);
    if (room > 0) await writeChunk(sink, room >= chunk.length ? chunk : chunk.subarray(0, room));
    bytes += chunk.length;
    if (bytes > ceiling) {
      child.kill('SIGTERM');
      break;
    }
  }
  const end = await closed;
  if (bytes <= ceiling && end.code !== 0) throw new GitError('git_failed', 'A read-only git call failed (git_failed).', String(end.signal ?? end.code));
  return { bytes, truncated: bytes > cap, added: counts?.added ?? null, removed: counts?.removed ?? null };
};

/**
 * Takes one drift record of the live repository: HEAD, the read-only status and the drift fingerprint.
 *
 * @param {string} root - The real path of the repository root.
 * @param {{budget?: number, exclude?: string[], env?: Record<string, string | undefined>}} [options] - The entry budget, the real paths that the listing leaves out, such as a state root inside the repository, and the environment.
 * @returns {Promise<DriftRecord>} The drift record.
 * @throws {GitError} When the status call fails.
 */
export const driftRecord = async (root, options = {}) => {
  const { context } = openRepository(root, options.env ?? process.env);
  const head = optional(context, ['rev-parse', '-q', '--verify', 'HEAD^{commit}']);
  const status = parseStatus(checked(context, ['status', '--porcelain', '-z', '--untracked-files=all'], 'git_failed')).map(({ code, path }) => ({ code, path }));
  const fingerprint = await driftFingerprint(root, options.budget ?? 100_000, { exclude: options.exclude ?? [] });
  return { head, status, fingerprint, takenAt: new Date().toISOString() };
};
