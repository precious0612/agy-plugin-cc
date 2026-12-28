// SPDX-License-Identifier: Apache-2.0
/** @file Takes the view of a project for one task: all approved files in one common state, copied or only digested, and a list of everything that stays out. The project is only read. */

import { createHash } from 'node:crypto';
import { lstatSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { setTimeout as sleep } from 'node:timers/promises';
import { digestOf } from './canonical.mjs';
import { pacer } from './pacer.mjs';
import { isInside, storedOrNull } from './path-trust.mjs';
import { changed, chunksOf, isChange, isDenied, stampOf } from './read-whole.mjs';
import { Refused, refuse, stop } from './refusal.mjs';
import { CopyError, NO_COPY, copyInto } from './view-copy.mjs';
import { GAPS } from './view-rule.mjs';
import { observerOf } from './view-selection.mjs';

/**
 * The largest view, unless a deployment sets other limits: its files and bytes, what is looked at to find them, and how long git may take over all its answers.
 *
 * @type {Readonly<{files: number, bytes: number, entries: number, repositories: number, gitMs: number}>}
 */
export const VIEW_LIMITS = Object.freeze({ files: 8000, bytes: 128 * 1024 * 1024, entries: 200_000, repositories: 100, gitMs: 60_000 });

// WHY: a file that is saved once while it is copied needs three looks: before the change, after it, and one that finds everything at rest. This leaves room for a few more.
const LOOKS = 10;
const OWNER_CAN_RUN = 0o100n;

const REST_MS = 50;
// WHY: some disks and network folders note times in steps of one or two seconds.
const COARSE_REST_MS = 2100;
const SECOND_NS = 1_000_000_000n;

const byPath = (one, two) => (one.path < two.path ? -1 : 1);

/**
 * Waits until files have rested.
 *
 * WHY: the clock of a file system moves in steps, so a second change right after the first can leave
 * no trace. After a file was seen unchanged for longer than one step, every later change shows in its
 * times. The times themselves say nothing about that, because the clock of the disk can be wrong.
 *
 * @returns {(files: {path: string, stamp: string, stats: import('node:fs').BigIntStats}[]) => Promise<void>} Waits for the files of a look that was just made.
 */
const restKeeper = () => {
  const seen = new Map();
  const leftFor = ({ path, stamp, stats }, now) => {
    if (seen.get(path)?.stamp !== stamp) seen.set(path, { stamp, since: now });
    return seen.get(path).since + (stats.ctimeNs % SECOND_NS === 0n ? COARSE_REST_MS : REST_MS) - now;
  };
  return async (files) => {
    const now = performance.now();
    const left = files.reduce((longest, file) => Math.max(longest, leftFor(file, now)), 0);
    if (left > 0) await sleep(Math.ceil(left));
  };
};

const checkSize = (files, limits) => {
  const bytes = files.reduce((sum, { stats }) => sum + stats.size, 0n);
  if (files.length > limits.files || bytes > BigInt(limits.bytes)) {
    stop('view_too_large', `The approved files are ${files.length} with ${bytes} bytes together; a view holds at most ${limits.files} with ${limits.bytes} bytes.`);
  }
};

// Reads one file into its digest and into the copy.
const takeFile = async (root, copy, { path, stats }, breathe) => {
  const source = join(root, path);
  const executable = (stats.mode & OWNER_CAN_RUN) !== 0n;
  const hash = createHash('sha256');
  const file = copy.begin(path);
  try {
    for (const chunk of chunksOf(source, stats)) {
      hash.update(chunk);
      file.write(chunk);
      await breathe();
    }
    // WHY: a folder on the way can have been replaced by a link in the meantime; then the file came from somewhere else.
    if (storedOrNull(source) !== source) throw changed();
    file.finish(executable);
  } finally {
    file.close();
  }
  return { path, bytes: Number(stats.size), sha256: hash.digest('hex'), executable };
};

/**
 * Takes every file of a look that was not taken in the same state before, and removes the copies of older states.
 *
 * @returns {Promise<Map<string, {stamp: string, file: object | null}>>} The taken files by their path; null for one that the system does not let the component read.
 */
const takeAll = async (root, copy, files, earlier, { rest, breathe }) => {
  const stamps = new Map(files.map(({ path, stamp }) => [path, stamp]));
  const taken = new Map(Array.from(earlier).filter(([path, { stamp }]) => stamps.get(path) === stamp));
  for (const path of earlier.keys()) {
    if (!taken.has(path)) copy.discard(path);
    await breathe();
  }
  const due = files.filter(({ path }) => !taken.has(path));
  await rest(due);
  for (const entry of due) {
    await breathe();
    try {
      taken.set(entry.path, { stamp: entry.stamp, file: await takeFile(root, copy, entry, breathe) });
    } catch (error) {
      if (!isDenied(error) && !isChange(error)) throw error;
      copy.discard(entry.path);
      if (isDenied(error)) taken.set(entry.path, { stamp: entry.stamp, file: null });
    }
  }
  return taken;
};

/**
 * What a view holds. Its digest names the version of the project that a task works on.
 *
 * @typedef {object} ViewManifest
 * @property {{path: string, bytes: number, sha256: string, executable: boolean, git: 'tracked' | 'untracked' | 'ignored' | null}[]} files - The files in the order of their paths, each with its standing in git. An ignored one is there because the request named it; null stands for a file outside of any repository.
 * @property {{path: string, reason: import('./view-rule.mjs').Reason}[]} leftOut - What the rights cover or name and the view does not hold, by its highest folder.
 * @property {'complete' | 'excluded' | 'partial'} coverage - `complete` when nothing was left out, `excluded` when only rules kept something out, and `partial` when something could not be read, classified or found.
 * @property {boolean} usesGit - Whether the project belongs to a repository. Without one no file stays out because it is ignored.
 * @property {string} digest - The digest over the paths, sizes, contents and modes of all files. Their standing in git does not count, because it is no part of what the task reads.
 */

const coverageOf = (leftOut) => {
  if (leftOut.length === 0) return 'complete';
  return leftOut.some(({ reason }) => GAPS.includes(reason)) ? 'partial' : 'excluded';
};

const manifestOf = (taken, { files: selected, leftOut: skipped }, usesGit) => {
  const contents = Array.from(taken.values()).flatMap(({ file }) => file ?? []).sort(byPath);
  const standing = new Map(selected.map(({ path, git }) => [path, git]));
  const unreadable = Array.from(taken).flatMap(([path, { file }]) => (file === null ? [{ path, reason: 'unreadable' }] : []));
  const leftOut = [...skipped, ...unreadable].sort(byPath);
  return { files: contents.map((file) => ({ ...file, git: standing.get(file.path) })), leftOut, coverage: coverageOf(leftOut), usesGit, digest: digestOf(contents) };
};

const checkCoverage = ({ coverage, leftOut }) => {
  if (coverage !== 'partial') return;
  const counts = GAPS.map((gap) => `${leftOut.filter(({ reason }) => reason === gap).length} ${gap}`);
  stop('view_incomplete', `The task needs everything that the rights cover, but a part cannot be shown: ${counts.join(', ')}.`);
};

const doubtsIn = ({ leftOut }) => leftOut.filter(({ reason }) => reason === 'unknown').map(({ path }) => path).sort().join('\0');

const fillView = async (root, approved, { copy, limits, env }) => {
  const breathe = pacer();
  const { usesGit, look } = observerOf(root, approved, { env, limits, breathe });
  const rest = restKeeper();
  let [taken, doubts] = [new Map(), ''];
  for (let count = 0; count < LOOKS; count += 1) {
    const selection = await look();
    if (selection === null) {
      await sleep(REST_MS);
      continue;
    }
    const files = selection.files.map((file) => ({ ...file, stamp: stampOf(file.stats) }));
    checkSize(files, limits);
    // WHY: only when nothing changed between a look before the first read and one after the last did all files exist together in this state.
    const isSettled = taken.size === files.length && files.every(({ path, stamp }) => taken.get(path)?.stamp === stamp);
    // WHY: a file that appears between the answer of git and the look into its folder is unknown for that moment only.
    if (isSettled && doubtsIn(selection) === doubts) return manifestOf(taken, selection, usesGit);
    doubts = doubtsIn(selection);
    taken = await takeAll(root, copy, files, taken, { rest, breathe });
  }
  return stop('source_unsettled', 'The approved files did not come to rest while they were copied.');
};

const isFolderAt = (place) => place !== null && lstatSync(place).isDirectory();

const checkPlaces = (root, place) => {
  if (!isFolderAt(root)) stop('view_unavailable', 'The project folder does not exist.');
  if (place === undefined) return;
  if (!isFolderAt(place) || readdirSync(place).length > 0) stop('view_unavailable', 'The place for the copy is missing or not empty.');
  if (isInside(place, root)) stop('view_unavailable', 'The place for the copy lies inside the project.');
};

const refusalFor = (error) => {
  if (error instanceof Refused) return error.refusal;
  const failure = error instanceof CopyError ? error.cause : error;
  if (typeof failure.code !== 'string' || failure.code.startsWith('ERR_')) throw failure;
  if (failure.code === 'EEXIST') return refuse('view_unavailable', 'Two approved files or folders have names that the disk of the component takes for one.');
  return refuse('view_unavailable', `A file or folder cannot be read or copied (${failure.code}).`);
};

/**
 * Copies the files of an earlier view once more, out of its copy and never out of the project.
 *
 * @param {string} from - The stored path of the earlier copy.
 * @param {(import('./changeset.mjs').FileState & {path: string})[]} files - What it must hold.
 * @param {string} target - An empty private folder.
 * @returns {Promise<{ok: true} | import('./refusal.mjs').Refusal>} That the target holds exactly these files; or the refusal, when one of them is not what it must be. Nothing is left in the target then.
 */
export const copyAgain = async (from, files, target) => {
  const [breathe, copy] = [pacer(), copyInto(target)];
  try {
    for (const { git, ...file } of files) {
      const taken = await takeFile(from, copy, { path: file.path, stats: lstatSync(join(from, file.path), { bigint: true }) }, breathe);
      if (digestOf(taken) !== digestOf(file)) throw changed();
    }
    return { ok: true };
  } catch (error) {
    copy.clear();
    return refusalFor(error);
  }
};

/**
 * Takes the view of a project that a task gets.
 *
 * Only files that a right covers get in, and none that is a secret by its name, a link, or the inner
 * data of git. In a project of git a file must also be one that git lists as tracked, or as untracked
 * and not ignored. One that git ignores gets in only when the request itself named it, or named a
 * folder that a rule of git ignores as such; one that git does not mention never does. A separate
 * repository inside the project is a project of its own and stays out as a whole. All files are in
 * the state that they had together at one moment. With a target they are copied there; without one
 * they are only read, for work in place.
 *
 * @param {string} workspace - The project folder.
 * @param {{read: readonly string[], named: readonly string[], extensions: boolean, closed?: readonly string[]}} approved - The entries of the right to read; those among them that the request itself named and that are not the whole workspace; whether the task may load extensions of the project; and the places that the user's own rules of the agent close, without a slash at the end.
 * @param {object} call - The circumstances of the call.
 * @param {string | null} call.target - An empty private folder outside of the project, or null to copy nothing.
 * @param {boolean} [call.withoutGaps] - Whether to refuse a view with the coverage `partial`, for work whose result is wrong when a part is missing.
 * @param {Partial<typeof VIEW_LIMITS>} [call.limits] - The limits that differ from the usual ones.
 * @param {Record<string, string | undefined>} [call.env] - The environment for git.
 * @returns {Promise<{ok: true, manifest: ViewManifest} | import('./refusal.mjs').Refusal>} The manifest, or the refusal. After a refusal nothing is left in the target.
 */
export const takeView = async (workspace, approved, { target, withoutGaps = false, limits = {}, env = process.env }) => {
  let copy = NO_COPY;
  try {
    const root = storedOrNull(workspace);
    const place = target === null ? undefined : storedOrNull(target);
    checkPlaces(root, place);
    if (place !== undefined) copy = copyInto(place);
    const manifest = await fillView(root, approved, { copy, limits: { ...VIEW_LIMITS, ...limits }, env });
    if (withoutGaps) checkCoverage(manifest);
    return { ok: true, manifest };
  } catch (error) {
    copy.clear();
    return refusalFor(error);
  }
};
