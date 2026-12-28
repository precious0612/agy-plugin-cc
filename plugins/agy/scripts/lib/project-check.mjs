// SPDX-License-Identifier: Apache-2.0
/** @file Lists the project of an attempt before anything of it happens and once everything has ended, and says what changed in between and how far that reaches. The project is only read. */

import { writeFileSync } from 'node:fs';
import { textDigest } from './canonical.mjs';
import { compareInventories, reportOn } from './inventory-rule.mjs';
import { takeInventory } from './inventory.mjs';
import { storedOrNull } from './path-trust.mjs';
import { ofDisk } from './private-folder.mjs';

const MIB = 1024 * 1024;

/** The room that the file of a check takes at most, which is enough for the listing of some ten thousand files. */
export const CHECK_ROOM = Object.freeze({ bytes: 4 * MIB, entries: 1 });

// WHY: a run cannot write in the project, so its files are only read as a whole as far as nobody has to wait for it. Beyond that the report says how they were compared.
const LISTING = Object.freeze({ entries: 100_000, bytes: 256 * MIB });
const MOST_NAMED = 1000;

/**
 * A listing of the project from before an attempt.
 *
 * @typedef {{ok: true, root: string, listing: import('./inventory-rule.mjs').Inventory, sha256: string}} Baseline
 */

/**
 * Lists the project before an attempt and keeps the listing in a file.
 *
 * WHY: the comparison later uses the listing in the memory of this program. The file is for whoever
 * looks after this program was killed, and nobody can take it for more than it is, because it is
 * sealed only with the finished check.
 *
 * @param {string} workspace - The project folder.
 * @param {string} path - The new file of the check, which no run can read or write.
 * @param {number} [room] - The most bytes that the file may take.
 * @returns {Promise<Baseline | import('./refusal.mjs').Refusal>} The baseline, or the refusal when the project cannot be read or the file cannot be written.
 */
export const takeBaseline = async (workspace, path, room = CHECK_ROOM.bytes) => {
  const root = storedOrNull(workspace) ?? workspace;
  try {
    const listing = await takeInventory(root, { limits: LISTING });
    const text = JSON.stringify(listing);
    // A listing that is larger than its room leaves only what it has seen.
    writeFileSync(path, Buffer.byteLength(text) <= room ? text : JSON.stringify({ coverage: listing.coverage }));
    return { ok: true, root, listing, sha256: textDigest(text) };
  } catch (error) {
    return ofDisk(error, 'view_unavailable', 'The project or the record of its files');
  }
};

const listedAgain = async (root, earlier) => {
  try {
    return await takeInventory(root, { earlier, limits: LISTING });
  } catch (error) {
    if (typeof error.code !== 'string' || error.code.startsWith('ERR_')) throw error;
    return null;
  }
};

const named = (entries) => ({ count: entries.length, first: entries.slice(0, MOST_NAMED) });

const UNKNOWN = Object.freeze({ verdict: 'unknown', isWhole: false, added: named([]), removed: named([]), changed: named([]) });

/**
 * The changes of a task that may write, once they are sealed.
 *
 * @typedef {{ok: true, object: string, digest: string, changes: import('./changeset.mjs').Change[], problems: import('./changeset.mjs').Problem[], patch: {object: string, missing: object[]} | import('./refusal.mjs').Refusal}} SealedWork
 */

/**
 * What a check says about one part of the project. `first` names the first thousand of the `count` places; for a protected file with the digests of its content, as far as they are known.
 *
 * @typedef {{verdict: 'unchanged' | 'changed' | 'unknown', isWhole: boolean, added: {count: number, first: object[]}, removed: {count: number, first: object[]}, changed: {count: number, first: object[]}}} PartOfCheck
 */

/**
 * What became of the project during an attempt.
 *
 * @typedef {object} ProjectCheck
 * @property {1} version - The form of this record.
 * @property {boolean} isFinal - Whether every program of the attempt had provably ended before the second look.
 * @property {{count: number, first: string[]} | null} written - What agy changed in its copy without the right to do so; null when nobody can tell.
 * @property {{refusal: {code: string, reason: string} | null, object: string | null, digest: string | null, files: {count: number, first: object[]}, problems: {count: number, first: object[]}, patch: {object: string | null, reason: string | null, missing: {count: number, first: object[]}} | null} | null} changes - The sealed set of what a task with the right to write changed in its copy, by the object and the digest that name it, or why there is none; and the patch that shows it, with what it does not show, or why there is none; null for a task that only reads, and for one in which agy never worked.
 * @property {{sha256: string, coverage: ReturnType<typeof reportOn>} | null} before - The digest of the baseline, and what it has seen; null when the attempt ended before anybody had looked.
 * @property {{coverage: ReturnType<typeof reportOn>} | null} after - What the second look has seen; null when the project could not be read any more.
 * @property {PartOfCheck} ordinary - The ordinary files, folders and links.
 * @property {PartOfCheck} protected - The protected files.
 */

const kindOf = ({ before, after }) => {
  if (before === null) return 'added';
  return after === null ? 'deleted' : 'changed';
};

const accountOf = (work) => {
  if (!work.ok) return { refusal: { code: work.code, reason: work.reason }, object: null, digest: null, files: named([]), problems: named([]), patch: null };
  const files = work.changes.map((change) => ({ path: change.path, kind: kindOf(change), before: change.before?.sha256 ?? null, after: change.after?.sha256 ?? null }));
  const { object = null, reason = null, missing = [] } = work.patch;
  return { refusal: null, object: work.object, digest: work.digest, files: named(files), problems: named(work.problems), patch: { object, reason, missing: named(missing) } };
};

/**
 * Lists the project again and compares it with the baseline.
 *
 * @param {Baseline | import('./refusal.mjs').Refusal | null} baseline - The baseline, if there is one.
 * @param {{isFinal: boolean, written: string[] | null, work: SealedWork | import('./refusal.mjs').Refusal | null}} facts - Whether every program of the attempt has provably ended; what agy changed in its copy without the right to do so, or null when nobody can tell; and the sealed changes of a task that may write, why there are none, or null for any other task.
 * @returns {Promise<ProjectCheck>} What changed. For the project it names no cause, because the user works there too.
 */
export const checkProject = async (baseline, { isFinal, written, work }) => {
  const facts = { version: 1, isFinal, written: written && named(written), changes: work && accountOf(work) };
  if (!baseline?.ok) return { ...facts, before: null, after: null, ordinary: UNKNOWN, protected: UNKNOWN };
  const { root, listing: before, sha256 } = baseline;
  const after = await listedAgain(root, before);
  const found = after && compareInventories(before, after);
  const digestIn = (side, path) => side.protected[path]?.sha256 ?? null;
  const withDigests = (paths) => paths.map((path) => ({ path, before: digestIn(before, path), after: digestIn(after, path) }));
  const partOf = ({ verdict, isWhole, added, removed, changed }, entriesOf) => ({ verdict, isWhole, added: named(entriesOf(added)), removed: named(entriesOf(removed)), changed: named(entriesOf(changed)) });
  return {
    ...facts,
    before: { sha256, coverage: reportOn(before.coverage) },
    after: after && { coverage: reportOn(after.coverage) },
    ordinary: found ? partOf(found.ordinary, (paths) => paths.map((path) => ({ path }))) : UNKNOWN,
    protected: found ? partOf(found.protected, withDigests) : UNKNOWN,
  };
};
