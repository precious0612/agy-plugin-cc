// SPDX-License-Identifier: Apache-2.0
/** @file Reads what a run left in its copy and puts the changes into one sealed set. The copy is only read. */

import { createHash } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import { inOrder } from './canonical.mjs';
import { changesBetween, problemsWith } from './changeset.mjs';
import { roomFor, writeChangeset } from './changeset-file.mjs';
import { inAnyOrder } from './measure.mjs';
import { pacer } from './pacer.mjs';
import { changed, chunksOf, isChange, isDenied, stampOf } from './read-whole.mjs';
import { Refused, refuse, stop } from './refusal.mjs';
import { isHiddenBy } from './view-rule.mjs';

const MOST_DEPTH = 100;
const OWNER_CAN_RUN = 0o100n;
// WHY: the run did not see these folders, because they are other repositories or submodules that are not there. A file that it put there would land in them.
const NOT_OF_THE_PROJECT = Object.freeze(['git', 'repository', 'unknown']);

/**
 * The most that is read of a copy, unless a deployment sets other limits. A run can add files, so this is more than a view holds at its start.
 *
 * @type {Readonly<{entries: number, bytes: number}>}
 */
export const COPY_LIMITS = Object.freeze({ entries: 200_000, bytes: 1024 * 1024 * 1024 });

/**
 * Reads the state of one file.
 *
 * @param {string | Buffer} place - The file.
 * @param {import('node:fs').BigIntStats} stats - What the system said about it, without following a link.
 * @param {() => Promise<void>} breathe - Lets other work go first.
 * @returns {Promise<import('./changeset.mjs').FileState>} The state.
 * @throws {Error} With the code `ECHANGED` when it changes meanwhile; otherwise as the system refuses it.
 */
export const readState = async (place, stats, breathe) => {
  const hash = createHash('sha256');
  for (const chunk of chunksOf(place, stats)) {
    hash.update(chunk);
    await breathe();
  }
  // WHY: reading a large file takes a while, and somebody can save it meanwhile, in place or as another file under this name.
  if (stampOf(lstatSync(place, { bigint: true })) !== stampOf(stats)) throw changed();
  return { bytes: Number(stats.size), sha256: hash.digest('hex'), executable: (stats.mode & OWNER_CAN_RUN) !== 0n };
};

// Reads every file below a folder. What is no readable file with a name of text is only named.
const statesIn = async (root, limits, breathe) => {
  const [files, strange, folders] = [[], [], [{ path: '', depth: 0 }]];
  const seen = { entries: 0, bytes: 0n };
  const count = (bytes) => {
    seen.entries += 1;
    seen.bytes += bytes;
    if (seen.entries > limits.entries || seen.bytes > BigInt(limits.bytes)) stop('changes_too_large', `The copy holds more than ${limits.entries} entries or ${limits.bytes} bytes.`);
  };

  const visit = async ({ path: folder, depth }, bytes) => {
    const name = bytes.toString('utf8');
    const path = `${folder}${name}`;
    const place = Buffer.concat([Buffer.from(join(root, folder, '/')), bytes]);
    const stats = lstatSync(place, { bigint: true });
    const isText = Buffer.from(name).equals(bytes);
    count(stats.isFile() ? stats.size : 0n);
    if (isText && stats.isDirectory() && depth < MOST_DEPTH) folders.push({ path: `${path}/`, depth: depth + 1 });
    else if (isText && stats.isFile()) files.push({ path, ...(await readState(place, stats, breathe)) });
    else strange.push(path);
  };

  // Names a place that the system does not let the component read, and goes on.
  const orName = async (path, act) => {
    try {
      await act();
    } catch (error) {
      if (!isDenied(error)) throw error;
      strange.push(path);
    }
  };

  while (folders.length > 0) {
    const folder = folders.pop();
    await orName(folder.path === '' ? './' : folder.path, async () => {
      for (const bytes of inAnyOrder(join(root, folder.path))) {
        await orName(`${folder.path}${bytes.toString('utf8')}`, () => visit(folder, bytes));
        await breathe();
      }
    });
  }
  // In order, because the disk lists a folder in any order and the digest of the set also names the problems.
  return { files, strange: inOrder(strange) };
};

/**
 * Seals the changes that a run made in its copy. All its writers must have stopped.
 *
 * The set also keeps changes that may not go into the project, so that they can be looked at. Its
 * list of problems is a part of what the digest names, and an import refuses a set with problems.
 *
 * @param {string} copy - The folder of the copy.
 * @param {Pick<import('./project-view.mjs').ViewManifest, 'files' | 'leftOut' | 'digest'>} manifest - The manifest of the view that was copied there.
 * @param {{write: readonly string[], open: (bytes: number) => {ok: true, path: string} | import('./refusal.mjs').Refusal, limits?: Partial<typeof COPY_LIMITS>}} call - The right to write of the task, what gives an empty file for a set of this size, and the limits that differ from the usual ones.
 * @returns {Promise<{ok: true, digest: string, changes: import('./changeset.mjs').Change[], problems: import('./changeset.mjs').Problem[]} | import('./refusal.mjs').Refusal>} The digest that an approval must name, the changes and the problems; or the refusal.
 */
export const takeChanges = async (copy, manifest, { write, open, limits = {} }) => {
  const breathe = pacer();
  try {
    const { files, strange } = await statesIn(copy, { ...COPY_LIMITS, ...limits }, breathe);
    const isHidden = isHiddenBy(strange);
    // Nobody can tell what became of a file in a place that cannot be read, so it is not called deleted.
    const changes = changesBetween(manifest.files.filter(({ path }) => !isHidden(path)), files);
    const foreign = manifest.leftOut.filter(({ path, reason }) => path.endsWith('/') && NOT_OF_THE_PROJECT.includes(reason)).map(({ path }) => path);
    const problems = problemsWith(changes, { strange, foreign, write });
    const set = { base: manifest.digest, changes, problems };
    const file = open(roomFor(set));
    if (!file.ok) return file;
    return { ok: true, digest: await writeChangeset(file.path, set, (path) => join(copy, path), { breathe }), changes, problems };
  } catch (error) {
    if (error instanceof Refused) return error.refusal;
    if (isChange(error)) return refuse('source_unsettled', 'The copy still changes, so a program of the run is still at work.');
    throw error;
  }
};
