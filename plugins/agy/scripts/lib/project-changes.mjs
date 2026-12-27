// SPDX-License-Identifier: Apache-2.0
/** @file Finds what changed in the copy of a project since a commit, and writes it as a list and as a patch. */

import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { ask, gitFrom } from './git-call.mjs';
import { repositoryOf } from './git-classes.mjs';
import { historyOf } from './git-history.mjs';
import { Refused, refuse, stop } from './refusal.mjs';
import { barredBy, isClosedBy, isCovered } from './view-rule.mjs';

const MIB = 1024 * 1024;

/** The largest file that a patch shows, the most that it takes from all files of both sides, and how long git may take for everything. */
export const CHANGE_LIMITS = Object.freeze({ fileBytes: MIB, allBytes: 8 * MIB, gitMs: 60_000 });

const EXECUTABLE = '100755';
const LARGE_FILE_NOTE = 'version https://git-lfs.github.com/spec/v1\n';
const MOST_NOTE_BYTES = 1024;

// WHY: git and the disk can write the same accented name in two ways.
const composed = (path) => path.normalize('NFC');

const idOf = (content, { id }) => createHash(id.length === 40 ? 'sha1' : 'sha256').update(`blob ${content.length}\0`).update(content).digest('hex');

// WHY: git can keep a text with other line ends than the disk has. Then no line has changed.
const withPlainEnds = (content) => Buffer.from(content.toString('latin1').replaceAll('\r\n', '\n'), 'latin1');

const isSame = (content, entry) => idOf(content, entry) === entry.id || (content.includes('\r\n') && idOf(withPlainEnds(content), entry) === entry.id);

const idsOf = (changes) => Array.from(new Set(changes.map(({ entry }) => entry.id)));

// A large file that git keeps elsewhere is recorded as a short note with its digest.
const isKeptElsewhere = ({ file, entry }, notes) => {
  const note = notes.get(entry?.id)?.toString('latin1') ?? '';
  return note.startsWith(LARGE_FILE_NOTE) && note.includes(`oid sha256:${file.sha256}\n`);
};

/**
 * One change.
 *
 * @typedef {object} Change
 * @property {'new' | 'changed' | 'deleted' | 'mode'} kind - What happened; `mode` when only the right to run the file changed.
 * @property {string} path - The path in the project.
 * @property {'large' | import('./view-rule.mjs').Reason | null} withoutPatch - Why the patch does not show it, or null when it does.
 */

const lineOf = ({ kind, path, withoutPatch }) => `${kind.padEnd(8)}${path}${withoutPatch === null ? '' : ` (not in the patch: ${withoutPatch})`}\n`;

// The first folder or name on a path that no view may show.
const reasonAgainst = (path) => {
  const names = path.split('/');
  return names.map((name, index) => barredBy(name, { isFolder: index < names.length - 1, isAtTop: index === 0, extensions: false })).find((reason) => reason !== null) ?? null;
};

const isThere = (place) => {
  try {
    return lstatSync(place, { throwIfNoEntry: false }) !== undefined;
  } catch (error) {
    if (error.code === 'ENOTDIR') return false;
    throw error;
  }
};

/**
 * Compares the copy with commits.
 *
 * WHY: git is asked about its own records alone, and the component compares by itself. When git
 * compares a file of the project, it can start a program that the project names. And so a change
 * always describes exactly the copy that the agent reads, whatever happens to the project meanwhile.
 *
 * @returns {(commit: string | null) => Promise<{kind: Change['kind'], path: string, file?: object, entry?: import('./git-history.mjs').Recorded}[]>} Finds the differences to a commit, or to nothing.
 */
const comparerOf = ({ root, copy, place, history }, { read, manifest }) => {
  const depth = place.within.split('/').length - 1;
  const inProject = (path) => composed(path).startsWith(composed(place.within));

  const kindOf = (file, entry) => {
    if (entry === undefined) return 'new';
    if (!isSame(readFileSync(join(copy, file.path)), entry)) return 'changed';
    return (entry.mode === EXECUTABLE) === file.executable ? null : 'mode';
  };

  return async (commit) => {
    const recorded = commit === null ? [] : await history.filesAt(commit);
    const entries = recorded.filter(({ path }) => inProject(path)).map((entry) => ({ ...entry, path: entry.path.split('/').slice(depth).join('/') }));
    const before = new Map(entries.filter(({ mode }) => mode.startsWith('100')).map((entry) => [composed(entry.path), entry]));
    // The files of a submodule belong to a history of their own.
    const modules = entries.filter(({ type }) => type === 'commit').map(({ path }) => `${composed(path)}/`);
    const files = manifest.files.filter(({ path, git }) => git !== 'ignored' && !modules.some((folder) => composed(path).startsWith(folder)));
    const present = files.map((file) => ({ kind: kindOf(file, before.get(composed(file.path))), path: file.path, file, entry: before.get(composed(file.path)) }));
    const differing = present.filter(({ kind }) => kind !== null);
    const notes = await history.contentsOf(idsOf(differing.filter(({ entry }) => entry !== undefined && entry.size <= MOST_NOTE_BYTES)));
    const known = new Set(manifest.files.map(({ path }) => composed(path)));
    const gone = Array.from(before).filter(([name, { path }]) => !known.has(name) && isCovered(read, path) && !isThere(join(root, path)));
    return [...differing.filter((change) => !isKeptElsewhere(change, notes)), ...gone.map(([, entry]) => ({ kind: 'deleted', path: entry.path, entry }))].sort((one, other) => (one.path < other.path ? -1 : 1));
  };
};

const NOTHING = 'Nothing changed since';

/**
 * Chooses the commit from which the changes count.
 *
 * @returns {Promise<{commit: string | null, about: string, found: object[]}>} The commit, null for a repository without one, how to name it, and the differences to it.
 */
const chooseBase = async ({ scope, base }, history, compareWith) => {
  const head = await history.commitAt('HEAD');
  const isAboutBranch = scope === 'branch' || base !== null;
  if (!isAboutBranch) {
    const about = head === null ? 'the beginning, because nothing was committed yet' : 'the last commit';
    const found = await compareWith(head);
    if (found.length > 0) return { commit: head, about, found };
    if (scope === 'uncommitted' || head === null) stop('view_unavailable', `${NOTHING} ${about}.`, 'Change something first, or name an earlier base.');
  }
  if (head === null) stop('view_unavailable', 'This branch has no commit yet.', 'Ask for the changes that are not committed.');
  const from = base === null ? await history.usualBase() : { name: base, commit: await history.commitAt(base) };
  if (from === null) stop('view_unavailable', `${isAboutBranch ? '' : `${NOTHING} the last commit, and `}the branch from which this one comes is not known.`, 'Name it as the base.');
  if (from.commit === null) stop('view_unavailable', 'The project has no commit with the name of the base.', 'Name a branch, a tag or a commit that is there.');
  const commit = await history.ancestorOf(head, from.commit);
  if (commit === null) stop('view_unavailable', 'This branch and the base have no commit in common.', 'Name another base.');
  const about = `this branch left ${from.name}`;
  const found = await compareWith(commit);
  return found.length > 0 ? { commit, about, found } : stop('view_unavailable', `${NOTHING} ${about}.`, 'Change something first, or name an earlier base.');
};

const write = (folder, path, content, isExecutable) => {
  mkdirSync(dirname(join(folder, path)), { recursive: true, mode: 0o700 });
  writeFileSync(join(folder, path), content, { mode: isExecutable ? 0o700 : 0o600, flag: 'wx' });
};

/**
 * Lets git show the differences between two folders.
 *
 * SAFETY: the folders can hold a `.gitattributes` of the project, which names filters. Without any configuration no such name stands for a program.
 *
 * @returns {Promise<Buffer>} The patch.
 */
const patchBetween = async (scratch, env, until) => {
  const { git, env: { PATH, LC_ALL } } = gitFrom(env);
  const closed = { PATH, LC_ALL, HOME: scratch, XDG_CONFIG_HOME: scratch, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CEILING_DIRECTORIES: dirname(scratch) };
  const { code, bytes } = await ask(scratch, ['-c', 'core.quotePath=false', 'diff', '--no-index', '--no-prefix', '--no-ext-diff', '--no-textconv', '--no-color', '--no-renames', '--', 'a', 'b'], { git, env: closed, until });
  return code === 0 || code === 1 ? bytes : stop('view_unavailable', 'Git could not write the patch of what changed.', 'Try again, or ask for fewer changes.');
};

// Chooses what the patch shows. The first files get the room that is there.
const choosePatched = (found, isClosed, limits) => {
  let left = limits.allBytes;
  return found.map((change) => {
    const sizes = [change.file?.bytes ?? 0, change.entry?.size ?? 0];
    // What is still in the project passed the rules when it was copied. What is gone is measured by them here.
    const reason = change.kind === 'deleted' ? reasonAgainst(change.path) ?? (isClosed(change.path) ? 'closed' : null) : null;
    const isLarge = Math.max(...sizes) > limits.fileBytes || sizes[0] + sizes[1] > left;
    if (reason === null && !isLarge) left -= sizes[0] + sizes[1];
    return { ...change, withoutPatch: reason ?? (isLarge ? 'large' : null) };
  });
};

/**
 * Writes what changed in a project beside its copy.
 *
 * The list names every change that the rights of the task cover. The patch leaves out large files,
 * and deleted ones that no view may show; the list says so for each.
 *
 * @param {{root: string, read: readonly string[], closed: readonly string[], manifest: import('./project-view.mjs').ViewManifest}} view - The real path of the project, the right to read, the places that the rules of the user close, and what the copy holds.
 * @param {{scope: 'auto' | 'uncommitted' | 'branch', base: string | null}} wanted - Since when: the last commit, or since the branch left its base. `auto` takes the first of them that shows a change.
 * @param {{copy: string, list: string, patch: string, scratch: string}} places - The copy, the two files to write, and a folder that does not exist yet and is gone afterwards.
 * @param {{env: Record<string, string | undefined>, limits?: Partial<typeof CHANGE_LIMITS>}} circumstances - The environment for git and the limits that differ from the usual ones.
 * @returns {Promise<{ok: true, since: {commit: string | null, about: string}, changes: Change[]} | import('./refusal.mjs').Refusal>} Since when the changes count and what they are; or the refusal, also when nothing changed.
 */
export const writeChanges = async ({ root, read, closed, manifest }, wanted, { copy, list, patch, scratch }, { env, limits: other = {} }) => {
  const limits = { ...CHANGE_LIMITS, ...other };
  const until = performance.now() + limits.gitMs;
  try {
    const place = repositoryOf(root);
    if (place === null) stop('view_unavailable', 'The project has no history in git, so nobody can tell what changed.', 'Ask without the changes, or work in a project with a history.');
    const history = historyOf(place.top, env, limits.gitMs);
    const { commit, about, found } = await chooseBase(wanted, history, comparerOf({ root, copy, place, history }, { read, manifest }));
    const changes = choosePatched(found, isClosedBy(closed), limits);
    const patched = changes.filter(({ withoutPatch }) => withoutPatch === null);
    const contents = await history.contentsOf(idsOf(patched.filter(({ entry }) => entry !== undefined)));

    for (const side of ['a', 'b']) mkdirSync(join(scratch, side), { recursive: true, mode: 0o700 });
    for (const { path, file, entry } of patched) {
      if (entry) write(join(scratch, 'a'), path, contents.get(entry.id), entry.mode === EXECUTABLE);
      if (file) write(join(scratch, 'b'), path, readFileSync(join(copy, path)), file.executable);
    }
    writeFileSync(patch, await patchBetween(scratch, env, until), { mode: 0o600, flag: 'wx' });
    const named = changes.map(({ kind, path, withoutPatch }) => ({ kind, path: withoutPatch === 'name' ? 'a name that cannot be shown' : path, withoutPatch }));
    writeFileSync(list, named.map(lineOf).join(''), { mode: 0o600, flag: 'wx' });
    return { ok: true, since: { commit, about }, changes: named };
  } catch (error) {
    if (error instanceof Refused) return error.refusal;
    if (error.code === 'EEXIST') return refuse('view_unavailable', 'Two changed files have names that the disk of the component takes for one.');
    throw error;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
};
