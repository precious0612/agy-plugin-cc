// SPDX-License-Identifier: Apache-2.0
/** @file Looks at a project and tells which files the rights open and why everything else stays out. It reads names, types and times, and no content. */

import { existsSync, lstatSync } from 'node:fs';
import { join } from 'node:path';
import { askerOf, repositoryOf } from './git-classes.mjs';
import { inAnyOrder } from './measure.mjs';
import { changed, isChange, isDenied } from './read-whole.mjs';
import { stop } from './refusal.mjs';
import { barredBy, folded, foldersAbove, isClosedBy, isCovered, isOnWayTo, isRepositoryData, leadsInto } from './view-rule.mjs';

const MOST_DEPTH = 100;

// WHY: git and the disk can write the same accented name in two ways, so ignored names are compared in one of them.
const comparable = (path) => path.normalize('NFC');

const isText = ({ bytes, name }) => Buffer.from(name).equals(bytes);

const typeOf = (stats) => {
  if (stats.isDirectory()) return 'folder';
  if (stats.isFile()) return 'file';
  return stats.isSymbolicLink() ? 'link' : 'special';
};

/**
 * What one repository says about the files of the project, during one look. Paths are relative to the project folder.
 *
 * @typedef {object} Repository
 * @property {string} at - The folder about which it was asked: the project folder, or that of a submodule.
 * @property {import('./git-classes.mjs').Asked} place - The same folder as seen from the top of the repository.
 * @property {Map<string, 'tracked' | 'untracked'>} names - The files that it lists as a part of the project.
 * @property {Set<string>} submodules - The folders of its submodules.
 * @property {Set<string>} ignored - What it ignores.
 */

// Asks git about one project. All answers together may take a limited time.
const questionsAbout = (root, { env, limits }) => {
  const asker = askerOf(env);
  const asked = new Set();
  let leftMs = limits.gitMs;

  // The proof is the place without which the question makes no sense.
  const answerTo = async (question, proof) => {
    const begin = performance.now();
    const answer = await question(leftMs);
    leftMs -= performance.now() - begin;
    if (answer !== null) return answer;
    if (!existsSync(proof)) throw changed();
    // WHY: what git ignores is often private, so a project of git is not shown while git gives no sure answer about its files.
    return stop('view_unavailable', 'Git does not say for sure which files belong to this project and which it ignores.', 'Run "git status" in the project and remove the cause of its warning, its error or its delay.');
  };

  return {
    repositoryAt: async (at, place) => {
      asked.add(at);
      if (asked.size > limits.repositories) stop('view_too_large', `The approved folders hold more than ${limits.repositories} repositories.`);
      const { tracked, links, untracked, ignored } = await answerTo((ms) => asker.classesIn(place, ms), join(place.top, '.git'));
      const names = new Map([...tracked.map((path) => [`${at}${path}`, 'tracked']), ...untracked.map((path) => [`${at}${path}`, 'untracked'])]);
      return { at, place, names, submodules: new Set(links.map((path) => `${at}${path}/`)), ignored: new Set(ignored.map((path) => comparable(`${at}${path}`))) };
    },
    isUsedIn: (folder, top) => answerTo((ms) => asker.isUsedIn(folder, top, ms), join(folder, '.git')),
    isRuledOut: ({ at, place }, folder) => answerTo((ms) => asker.isIgnored({ top: place.top, within: `${place.within}${folder.slice(at.length)}` }, ms), join(root, folder)),
  };
};

const isSameFile = (place, { dev, ino }) => {
  const other = lstatSync(place, { bigint: true, throwIfNoEntry: false });
  return other?.dev === dev && other.ino === ino;
};

/**
 * One look at the names, types and times of a project.
 *
 * @typedef {object} Selection
 * @property {{path: string, stats: import('node:fs').BigIntStats, git: 'tracked' | 'untracked' | 'ignored' | null}[]} files - The approved files, each with its standing in git; null without a repository.
 * @property {{path: string, reason: import('./view-rule.mjs').Reason}[]} leftOut - What the rights cover or name and the view does not hold, by its highest folder.
 */

/**
 * Prepares to look at a project, as often as needed.
 *
 * In a project of git a file is approved only when git lists it as a part of the project. A file
 * that git does not mention stays out, because its silence can have any reason. The answer of git
 * can only take away: it is asked last, after the rights, the names and the kinds of the entries.
 *
 * A project ends where another repository begins. Its submodules belong to it, because it has
 * recorded them, and each speaks for its own files alone.
 *
 * @param {string} root - The real path of the project folder.
 * @param {{read: readonly string[], named: readonly string[], extensions: boolean, closed?: readonly string[]}} approved - The rights, as `takeView` gets them.
 * @param {{env: Record<string, string | undefined>, limits: {entries: number, repositories: number, gitMs: number}, breathe: () => Promise<void>}} circumstances - The environment for git, the limits, and what lets other work go first.
 * @returns {{usesGit: boolean, look: () => Promise<Selection | null>}} Whether the project belongs to a repository, and the look; it gives null when a part of the project changed under it, and throws a `Refused` when there can be no view.
 */
export const observerOf = (root, { read, named, extensions, closed = [] }, { env, limits, breathe }) => {
  const questions = questionsAbout(root, { env, limits });
  const isClosed = isClosedBy(closed);
  // WHY: only the repository that git itself uses in the project folder counts. A further one above it often ignores the whole folder, for example when the project is a second worktree or lies in a home folder under git.
  const ownPlace = repositoryOf(root);
  const isNamed = new Set(named);

  const leave = (path, reason) => ({ kind: 'leftOut', item: { path, reason } });

  const refuseWayThrough = (link) => {
    const at = read.findIndex((entry) => entry.startsWith(`${link}/`));
    if (at >= 0) stop('view_unavailable', `Entry ${at + 1} of the right to read leads through a link.`, 'Name the real place in the workspace; a link is never followed.');
  };

  // Tells what a repository says about a file that it does not ignore. A disk can find a name in another spelling, so a listed name in one counts when it leads to the same file.
  const classOf = async (repository, path, stats) => {
    if (repository.names.has(path)) return repository.names.get(path);
    if (repository.spellings === undefined) {
      repository.spellings = new Map();
      for (const name of repository.names.keys()) {
        const form = folded(name);
        repository.spellings.set(form, [...(repository.spellings.get(form) ?? []), name]);
        await breathe();
      }
    }
    const other = repository.spellings.get(folded(path))?.find((name) => isSameFile(join(root, name), stats));
    return other === undefined ? 'unknown' : repository.names.get(other);
  };

  /**
   * Tells how git stands to an entry: whether it ignores it, and whether the request lifts that.
   *
   * The request lifts it by naming the file itself, or a folder on which a rule of git lies. Git also
   * lists a folder in which it ignores every single file; naming such a folder does not ask for the
   * private files in it.
   */
  const standingOf = async ({ repository, isIgnored, isLifted }, path, isFolder) => ({
    isIgnored: isIgnored || repository.ignored.has(comparable(path)),
    // A folder is also asked about when git does not list it, because it can hold a file that git keeps.
    isLifted: isLifted || (isNamed.has(path) && (!isFolder || (await questions.isRuledOut(repository, path)))),
  });

  const examineFolder = async ({ repository, depth }, path, standing) => {
    const isSubmodule = repository?.submodules.has(path) === true;
    const hasGit = existsSync(join(root, path, '.git'));
    // Git says nothing about the files of a submodule whose repository is not there.
    if (isSubmodule && !hasGit) return leave(path, 'unknown');
    // A `.git` alone makes no repository. Where git goes on to the one of the project, that one lists the files here like all others.
    if (hasGit && !isSubmodule && (repository === null || !(await questions.isUsedIn(join(root, path), repository.place.top)))) return leave(path, 'repository');
    if (depth === MOST_DEPTH) stop('view_too_large', `More than ${MOST_DEPTH} folders lie inside each other.`);
    return { kind: 'folders', item: { path, repository, ...standing, isSubmodule, depth: depth + 1 } };
  };

  const examineFile = async (repository, path, stats, standing) => {
    if (repository === null) return { kind: 'files', item: { path, stats, git: null } };
    const git = standing.isIgnored ? 'ignored' : await classOf(repository, path, stats);
    return git === 'unknown' ? leave(path, 'unknown') : { kind: 'files', item: { path, stats, git } };
  };

  // Tells why the name or the kind of an entry keeps it out.
  const reasonAgainst = (child, type, isAtTop) => {
    const reason = isText(child) ? barredBy(child.name, { isFolder: type === 'folder', isAtTop, extensions }) : 'name';
    return reason ?? (type === 'link' || type === 'special' ? type : null);
  };

  // Decides on one entry of a folder: it is a file of the view, it is left out, or it is a folder to look into. Null stands for an entry that no right covers.
  const examine = async (folder, child) => {
    const stats = lstatSync(Buffer.concat([Buffer.from(`${join(root, folder.path)}/`), child.bytes]), { bigint: true });
    const type = typeOf(stats);
    const isFolder = type === 'folder';
    const path = `${folder.path}${child.name}${isFolder ? '/' : ''}`;
    if (type === 'link') refuseWayThrough(path);
    if (!(isFolder ? leadsInto(read, path) : isCovered(read, path))) return null;
    const reason = reasonAgainst(child, type, folder.path === '') ?? (isClosed(path) ? 'closed' : null);
    if (reason !== null) return leave(path, reason);
    const standing = folder.repository === null ? { isIgnored: false, isLifted: false } : await standingOf(folder, path, isFolder);
    if (standing.isIgnored && !standing.isLifted && !(isFolder && isOnWayTo(named, path))) return leave(path, 'ignored');
    return isFolder ? examineFolder(folder, path, standing) : examineFile(folder.repository, path, stats, standing);
  };

  const childrenOf = async (place, countEntry) => {
    const children = [];
    for (const bytes of inAnyOrder(place)) {
      countEntry();
      children.push({ bytes, name: bytes.toString('utf8') });
      await breathe();
    }
    return children;
  };

  const inSubmodule = async (folder) => {
    const repository = await questions.repositoryAt(folder.path, { top: join(root, folder.path).replace(/\/$/, ''), within: '' });
    return { ...folder, repository, isIgnored: repository.ignored.has(comparable(folder.path)), isLifted: false };
  };

  const enter = async (folder, countEntry) => {
    const children = await childrenOf(join(root, folder.path), countEntry);
    if (isRepositoryData(children.map(({ name }) => name))) return folder.path === '' ? stop('view_unavailable', 'The project folder holds the inner data of a repository.') : [leave(folder.path, 'git')];
    const known = folder.isSubmodule ? await inSubmodule(folder) : folder;
    const found = [];
    for (const child of children) {
      found.push(await examine(known, child));
      await breathe();
    }
    return found.filter((finding) => finding !== null);
  };

  // A right that names something nobody met names nothing, unless a folder on the way was left out.
  const missingFrom = (met) => Array.from(new Set(read)).filter((entry) => entry !== './' && !met.has(entry) && !foldersAbove(entry).some((folder) => met.get(folder) === 'leftOut'));

  const projectFolder = async () => {
    const repository = ownPlace === null ? null : await questions.repositoryAt('', ownPlace);
    return { path: '', repository, isIgnored: repository?.ignored.has('') === true, isLifted: false, isSubmodule: false, depth: 0 };
  };

  const lookThrough = async () => {
    const found = { files: [], leftOut: [], folders: [await projectFolder()] };
    const met = new Map();
    let entries = 0;
    const countEntry = () => {
      entries += 1;
      if (entries > limits.entries) stop('view_too_large', `The approved folders hold more than ${limits.entries} entries.`);
    };
    const enterOrLeave = async (folder) => {
      try {
        return await enter(folder, countEntry);
      } catch (error) {
        if (folder.path === '' || !isDenied(error)) throw error;
        return [leave(folder.path, 'unreadable')];
      }
    };
    while (found.folders.length > 0) {
      for (const { kind, item } of await enterOrLeave(found.folders.pop())) {
        found[kind].push(item);
        met.set(item.path, kind);
      }
    }
    return { files: found.files, leftOut: [...found.leftOut, ...missingFrom(met).map((path) => ({ path, reason: 'missing' }))] };
  };

  const look = async () => {
    try {
      return await lookThrough();
    } catch (error) {
      if (isChange(error)) return null;
      throw error;
    }
  };

  return { usesGit: ownPlace !== null, look };
};
