// SPDX-License-Identifier: Apache-2.0
/** @file Shows the sealed changes of a task as a patch that a person or a program can read and check. */

import { isUtf8 } from 'node:buffer';
import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import { textDigest } from './canonical.mjs';
import { patchOf, withoutLarge } from './project-changes.mjs';
import { chunksOf } from './read-whole.mjs';

// Reads a file only as exactly the one that a change names. Anything else gives nothing.
const contentAt = (path, { bytes, sha256 }) => {
  try {
    const stats = lstatSync(path, { bigint: true });
    if (!stats.isFile() || stats.size !== BigInt(bytes)) return undefined;
    const content = Buffer.concat(Array.from(chunksOf(path, stats), (part) => Buffer.from(part)));
    return textDigest(content) === sha256 ? content : undefined;
  } catch (error) {
    if (typeof error.code !== 'string' || error.code.startsWith('ERR_')) throw error;
    return undefined;
  }
};

const sideAt = (folder, path, state) => (state === null ? null : { content: contentAt(join(folder, path), state), executable: state.executable });

const reasonFor = (sides) => {
  const contents = sides.filter((side) => side !== null).map(({ content }) => content);
  if (contents.includes(undefined)) return 'moved';
  // WHY: git takes a file with a zero byte for no text and shows nothing of it, and then it refuses the whole patch.
  return contents.every((content) => isUtf8(content) && !content.includes(0)) ? null : 'no_text';
};

/**
 * Writes the changes of a task as a patch.
 *
 * WHY: agy changed the copy itself, so the earlier content of a file is only in the project any more.
 * When the user has changed it there meanwhile, the patch cannot show it, and says so.
 *
 * @param {{changes: import('./changeset.mjs').Change[], problems: import('./changeset.mjs').Problem[]}} set - The sealed changes.
 * @param {{copy: string, project: string, scratch: string}} places - The copy, the project, which is only read, and a folder that does not exist yet and is gone afterwards.
 * @param {Record<string, string | undefined>} env - The environment for git.
 * @returns {Promise<{text: string, missing: {path: string, reason: 'problem' | 'large' | 'moved' | 'no_text'}[]}>} The patch, and the changes that it does not show: one that may not go into the project, a large file, one whose earlier or later content is not there any more, and one that is no text.
 * @throws {import('./refusal.mjs').Refused} When git cannot write it.
 */
export const showWork = async ({ changes, problems }, { copy, project, scratch }, env) => {
  const unfit = new Set(problems.map(({ path }) => path));
  const sized = withoutLarge(changes.map(({ path, before, after }) => ({ path, before, after, file: after ?? undefined, entry: before === null ? undefined : { size: before.bytes }, withoutPatch: unfit.has(path) ? 'problem' : null })));
  const found = sized.map(({ path, before, after, withoutPatch }) => {
    const sides = withoutPatch === null ? [sideAt(project, path, before), sideAt(copy, path, after)] : [];
    return { path, reason: withoutPatch ?? reasonFor(sides), before: sides[0], after: sides[1] };
  });
  const text = (await patchOf(found.filter(({ reason }) => reason === null), scratch, { env })).toString('utf8');
  return { text, missing: found.filter(({ reason }) => reason !== null).map(({ path, reason }) => ({ path, reason })) };
};
