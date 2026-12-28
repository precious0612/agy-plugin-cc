// SPDX-License-Identifier: Apache-2.0
/** @file Finds what changed in the copy of a project since a commit, and writes it as a list and as a patch. */

import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { ask, gitFrom } from './git-call.mjs';
import { repositoryOf } from './git-classes.mjs';
import { historyOf } from './git-history.mjs';
import { Refused, refuse, stop } from './refusal.mjs';
import { barredBy, holderAmong, isClosedBy, isCovered } from './view-rule.mjs';

const MIB = 1024 * 1024;

/** The largest file that a patch shows, the most that it takes from all files of both sides, and how long git may take for everything. */
export const CHANGE_LIMITS = Object.freeze({ fileBytes: MIB, allBytes: 8 * MIB, gitMs: 60_000 });

const EXECUTABLE = '100755';
const LARGE_FILE_NOTE = 'version https://git-lfs.github.com/spec/v1\n';
const MOST_NOTE_BYTES = 1024;

// WHY: git and the disk can write the same accented name in two ways.
const composed = (path) => path.normalize('NFC');

const idOf = (content, { id }) => createHash(id.length === 40 ? 'sha1' : 'sha256').update(`blob ${content.length}\0`).update(content).digest('hex');

const withPlainEnds = (content) => Buffer.from(content.toString('latin1').replaceAll('\r\n', '\n'), 'latin1');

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
 * @property {'new' | 'changed' | 'deleted' | 'mode' | 'unknown'} kind - What happened; `mode` when only the right to run the file changed, and `unknown` for a file or folder that is not in the copy, so that nobody compared it.
 * @property {string} path - The path in the project.
 * @property {'large' | 'sparse' | import('./view-rule.mjs').Reason | null} withoutPatch - Why the patch does not show it, or null when it does; `sparse` for a file that git left out of the folder on purpose.
 */

const lineOf = ({ kind, path, withoutPatch }) => {
  const note = withoutPatch === null ? '' : ` (not in the patch: ${withoutPatch})`;
  return `${kind.padEnd(8)}${path}${note}\n`;
};

// The first folder or name on a path that no view may show.
const reasonAgainst = (path) => {
  const names = path.split('/');
  return names.map((name, index) => barredBy(name, { isFolder: index < names.length - 1, isAtTop: index === 0, extensions: false })).find((reason) => reason !== null) ?? null;
};

/**
 * Compares the copy with commits.
 *
 * WHY: git is asked about its own records and rules alone, and the component compares by itself.
 * When git compares a file of the project, it can start a program that the project names. And the
 * account of the copy names every place of the project: it is a file in the copy, it stayed out for
 * a reason, or it is not there. So each difference is a change of the copy that the agent reads, a
 * place that nobody compared, or a deleted file, whatever happens to the project meanwhile.
 *
 * @returns {(commit: string | null) => Promise<(Change & {file?: object, entry?: import('./git-history.mjs').Recorded})[]>} Finds the differences to a commit, or to nothing.
 */
const comparerOf = ({ copy, history }, { read, closed, manifest }) => {
  const known = new Set(manifest.files.map(({ path }) => composed(path)));
  const isClosed = isClosedBy(closed);

  // Finds the files of the copy that differ from their entries.
  const differencesOf = async (files, before) => {
    const kindOf = (file, entry) => {
      if (entry === undefined) return 'new';
      if (idOf(readFileSync(join(copy, file.path)), entry) !== entry.id) return 'changed';
      return (entry.mode === EXECUTABLE) === file.executable ? null : 'mode';
    };
    const found = files.flatMap((file) => {
      const entry = before.get(composed(file.path));
      const kind = kindOf(file, entry);
      return kind === null ? [] : [{ kind, path: file.path, withoutPatch: null, file, entry }];
    });
    const changed = found.filter(({ kind }) => kind === 'changed');
    const notes = await history.contentsOf(idsOf(changed.filter(({ entry }) => entry.size <= MOST_NOTE_BYTES)));
    const free = await history.freeEndsAmong(changed.filter(({ path, entry }) => idOf(withPlainEnds(readFileSync(join(copy, path))), entry) === entry.id).map(({ path }) => path));
    return found.filter((change) => !isKeptElsewhere(change, notes) && !free.has(change.path));
  };

  // Finds what is not in the copy: the deleted files, and the places that nobody compared.
  const absencesOf = async (outside, before, kept) => {
    const holderOf = holderAmong(outside.map(({ path }) => composed(path)));
    const absent = Array.from(before).filter(([name, { path }]) => !known.has(name) && isCovered(read, path));
    const holders = new Set(absent.map(([name]) => holderOf(name)));
    const sparse = new Map(kept.filter(({ path, isSparse }) => isSparse && !known.has(composed(path)) && isCovered(read, path)).map((entry) => [composed(entry.path), entry]));
    const gone = absent.filter(([name]) => holderOf(name) === undefined && !sparse.has(name)).map(([, entry]) => entry);
    const ignored = await history.ignoredAmong([...outside, ...gone].map(({ path }) => path));
    // The inner data of a repository matters only when git keeps it like other files.
    const matters = ({ path, reason }) => holders.has(composed(path)) || (reason !== 'git' && !ignored.has(path));
    // What is still in the project passed the rules when it was copied. What is gone is measured by them here.
    const reasonOf = (path) => reasonAgainst(path) ?? (isClosed(path) ? 'closed' : null) ?? (ignored.has(path) ? 'ignored' : null);
    return [
      ...gone.map((entry) => ({ kind: 'deleted', path: entry.path, withoutPatch: reasonOf(entry.path), entry })),
      ...outside.filter(matters).map(({ path, reason }) => ({ kind: 'unknown', path, withoutPatch: reason })),
      ...Array.from(sparse).filter(([name, { id }]) => before.get(name)?.id !== id).map(([, { path }]) => ({ kind: 'unknown', path, withoutPatch: 'sparse' })),
    ];
  };

  return async (commit) => {
    const entries = commit === null ? [] : await history.filesAt(commit);
    const before = new Map(entries.filter(({ type }) => type === 'blob').map((entry) => [composed(entry.path), entry]));
    const kept = await history.keptNow();
    // The files of a submodule belong to a history of their own.
    const modules = Array.from(new Set([...entries, ...kept].filter(({ type, path }) => type === 'commit' && isCovered(read, `${path}/`)).map(({ path }) => `${path}/`)));
    const moduleOf = holderAmong(modules.map((path) => composed(path)));
    const isOwn = ({ path }) => moduleOf(composed(path)) === undefined;
    return [
      ...(await differencesOf(manifest.files.filter((file) => isOwn(file) && (file.git !== 'ignored' || before.has(composed(file.path)))), before)),
      ...(await absencesOf(manifest.leftOut.filter((place) => isOwn(place) && place.reason !== 'missing'), before, kept)),
      ...modules.map((path) => ({ kind: 'unknown', path, withoutPatch: 'repository' })),
    ].sort((one, other) => (one.path < other.path ? -1 : 1));
  };
};

const isChange = ({ kind }) => kind !== 'unknown';

const nothingSince = (about, found) => {
  if (found.length === 0) return `Nothing changed since ${about}.`;
  const places = found.length === 1 ? '1 file or folder that stays out of it was' : `${found.length} files or folders that stay out of it were`;
  return `Nothing in the copy changed since ${about}. ${places} not compared.`;
};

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
    if (found.some(isChange)) return { commit: head, about, found };
    if (scope === 'uncommitted' || head === null) stop('view_unavailable', nothingSince(about, found), 'Change something first, or name an earlier base.');
  }
  if (head === null) stop('view_unavailable', 'This branch has no commit yet.', 'Ask for the changes that are not committed.');
  const from = base === null ? await history.usualBase() : { name: base, commit: await history.commitAt(base) };
  if (from === null) stop('view_unavailable', isAboutBranch ? 'The branch from which this one comes is not known.' : 'The copy shows no change since the last commit, and the branch from which this one comes is not known.', 'Name it as the base.');
  if (from.commit === null) stop('view_unavailable', 'The project has no commit with the name of the base.', 'Name a branch, a tag or a commit that is there.');
  const commit = await history.ancestorOf(head, from.commit);
  if (commit === null) stop('view_unavailable', 'This branch and the base have no commit in common.', 'Name another base.');
  const about = `this branch left ${from.name}`;
  const found = await compareWith(commit);
  return found.some(isChange) ? { commit, about, found } : stop('view_unavailable', nothingSince(about, found), 'Change something first, or name an earlier base.');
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

/**
 * Takes out of a patch what is too large for it. The first files get the room that is there.
 *
 * @template {{withoutPatch: string | null, file?: {bytes: number}, entry?: {size: number}}} T
 * @param {T[]} found - The changes, each with the size of the file now and before, as far as there is one.
 * @param {typeof CHANGE_LIMITS} [limits] - The limits.
 * @returns {T[]} The same changes; one that is too large says so.
 */
export const withoutLarge = (found, limits = CHANGE_LIMITS) => {
  let left = limits.allBytes;
  return found.map((change) => {
    if (change.withoutPatch !== null) return change;
    const sizes = [change.file?.bytes ?? 0, change.entry?.size ?? 0];
    if (Math.max(...sizes) > limits.fileBytes || sizes[0] + sizes[1] > left) return { ...change, withoutPatch: 'large' };
    left -= sizes[0] + sizes[1];
    return change;
  });
};

/**
 * Writes a patch between two states of some files.
 *
 * @param {{path: string, before: {content: Buffer, executable: boolean} | null, after: {content: Buffer, executable: boolean} | null}[]} files - Each file with its two states; null where there is none.
 * @param {string} scratch - A folder that does not exist yet and is gone afterwards.
 * @param {{env: Record<string, string | undefined>, until?: number}} circumstances - The environment for git, and the moment on the clock of `performance` at which it must be done.
 * @returns {Promise<Buffer>} The patch.
 * @throws {Refused} When git cannot write it.
 */
export const patchOf = async (files, scratch, { env, until = performance.now() + CHANGE_LIMITS.gitMs }) => {
  try {
    for (const side of ['a', 'b']) mkdirSync(join(scratch, side), { recursive: true, mode: 0o700 });
    for (const { path, before, after } of files) {
      if (before) write(join(scratch, 'a'), path, before.content, before.executable);
      if (after) write(join(scratch, 'b'), path, after.content, after.executable);
    }
    return await patchBetween(scratch, env, until);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
};

/**
 * Writes what changed in a project beside its copy.
 *
 * The list names every change that the rights of the task cover, and every place that nobody could
 * compare because it is not in the copy. The patch leaves out large files, and deleted ones that no
 * view may show; the list says so for each.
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
    const history = historyOf(place, env, limits.gitMs);
    if (!(await history.isOwn())) stop('view_unavailable', 'The history that git finds for this project lies outside of it.', 'Ask without the changes. A submodule and a repository that shares its objects with another one cannot show them; a worktree of "git worktree add" can.');
    const { commit, about, found } = await chooseBase(wanted, history, comparerOf({ copy, history }, { read, closed, manifest }));
    const changes = withoutLarge(found, limits);
    const patched = changes.filter(({ withoutPatch }) => withoutPatch === null);
    const contents = await history.contentsOf(idsOf(patched.filter(({ entry }) => entry !== undefined)));

    const files = patched.map(({ path, file, entry }) => ({
      path,
      before: entry ? { content: contents.get(entry.id), executable: entry.mode === EXECUTABLE } : null,
      after: file ? { content: readFileSync(join(copy, path)), executable: file.executable } : null,
    }));
    writeFileSync(patch, await patchOf(files, scratch, { env, until }), { mode: 0o600, flag: 'wx' });
    const named = changes.map(({ kind, path, withoutPatch }) => ({ kind, path: withoutPatch === 'name' ? 'a name that cannot be shown' : path, withoutPatch }));
    writeFileSync(list, named.map(lineOf).join(''), { mode: 0o600, flag: 'wx' });
    return { ok: true, since: { commit, about }, changes: named };
  } catch (error) {
    if (error instanceof Refused) return error.refusal;
    if (error.code === 'EEXIST') return refuse('view_unavailable', 'Two changed files have names that the disk of the component takes for one.');
    throw error;
  }
};
