// SPDX-License-Identifier: Apache-2.0
/** @file Places the read steps of a review or gate run inside or outside the folders that the run may read, as the operating system resolves their paths. */

import { existsSync, lstatSync, realpathSync } from 'node:fs';
import nodePath from 'node:path';

/**
 * The path functions and the file system reads of the read-path resolver.
 *
 * The defaults are the path functions of this platform and the synchronous file system reads. A
 * test passes `path.win32` and a model file system to check the resolver for another platform.
 *
 * @typedef {object} ReadPathPorts
 * @property {import('node:path').PlatformPath} path - The path functions of the platform.
 * @property {(path: string) => boolean} exists - Whether the path exists; a link counts by its target.
 * @property {(path: string) => object | undefined} lstat - The entry of the path without following a link, or undefined when no entry exists.
 * @property {(path: string) => string} realpath - The real path of an existing path.
 */

/** @type {ReadPathPorts} */
const SYSTEM_PORTS = Object.freeze({
  path: nodePath,
  exists: existsSync,
  lstat: (path) => lstatSync(path, { throwIfNoEntry: false }),
  // WHY: POSIX resolves a `..` after a link from the link target, as realpath(3) does, while the JavaScript realpathSync of Node.js 22 to 26 removes it by name first; win32 removes it by name.
  realpath: nodePath.sep === '\\' ? realpathSync : realpathSync.native,
});

// WHY: win32 accepts both separators in one path, while a backslash is an ordinary name character on POSIX.
const SEPARATORS = Object.freeze({ '/': /\//, '\\': /[\\/]/ });

const realOrSame = (path, ports) => {
  try {
    return ports.realpath(path);
  } catch {
    return path;
  }
};

/**
 * Splits an absolute path into its root and its names, without resolving `.` or `..`.
 *
 * The root is `/` on POSIX and a drive, a share or the current drive on win32, so each prefix
 * built from it names a path on the drive of the original.
 *
 * @param {string} absolute - An absolute path.
 * @param {import('node:path').PlatformPath} paths - The path functions of the platform.
 * @returns {{root: string, names: string[]}} The root, which ends with a separator, and the names below it.
 */
const partsOf = (absolute, paths) => {
  const parsedRoot = paths.parse(absolute).root;
  return { root: paths.normalize(parsedRoot), names: absolute.slice(parsedRoot.length).split(SEPARATORS[paths.sep]).filter(Boolean) };
};

const within = (target, folder, paths) => {
  const rest = paths.relative(folder, target);
  return rest === '' || (rest !== '..' && !rest.startsWith(`..${paths.sep}`) && !paths.isAbsolute(rest));
};

const insideOf = (target, folders, paths) => folders.some((folder) => folder && within(target, folder, paths));

// WHY: the outside-read rule judges only reads that reached DONE or stayed open, so the census leaves failed reads unresolved.
const reached = (entry) => entry.lastState === 'done' || Boolean(entry.open);

const plainFolder = (path) => {
  try {
    return lstatSync(path).isDirectory();
  } catch {
    return false;
  }
};

/**
 * Resolves the path of a read step as the operating system resolves it after the run.
 *
 * The longest existing prefix resolves through its links; a missing rest keeps its names. The
 * prefixes start at the root of the path, so a path resolves on its own drive or share. A relative
 * path joins the repository root by name first. An absolute path keeps every `..` for the
 * operating system to resolve, so a `..` after a link counts from the link target. A rest that
 * climbs with `..` past a missing folder, a prefix that holds a dangling link and a name that the
 * system refuses, such as a name below a regular file, a name that is too long or a name in a
 * folder without permission, do not resolve.
 *
 * @param {string} path - The path parameter of the step.
 * @param {string} root - The real path of the repository root.
 * @param {ReadPathPorts} [ports] - The path functions and file system reads; those of this platform by default.
 * @returns {string | null} The resolved path, or null when it does not resolve.
 */
export const resolveReadPath = (path, root, ports = SYSTEM_PORTS) => {
  const paths = ports.path;
  if (typeof path !== 'string' || path === '' || path.includes('\0')) return null;
  const parts = partsOf(paths.isAbsolute(path) ? path : paths.join(root, path), paths);
  const prefixOf = (count) => parts.root + parts.names.slice(0, count).join(paths.sep);
  try {
    for (let keep = parts.names.length; keep >= 0; keep -= 1) {
      if (!ports.exists(prefixOf(keep))) continue;
      const rest = parts.names.slice(keep);
      // INVARIANT: the first missing name must be truly absent; a dangling link there does not resolve.
      if (rest.includes('..') || (rest.length > 0 && ports.lstat(prefixOf(keep + 1)))) return null;
      return paths.normalize(paths.join(ports.realpath(prefixOf(keep)), ...rest));
    }
  } catch {
    // WHY: the system refused a name of the path, so no read step can have opened a file there.
    return null;
  }
  return null;
};

/**
 * Resolves the path of every read step that reached DONE or stayed open, and tells whether it lies inside the repository root or the context folder.
 *
 * @param {import('./agy-events.mjs').RunFacts | null} facts - The facts of the run.
 * @param {string} root - The real path of the repository root.
 * @param {string | null} contextDir - The context folder of the run, or null when the run has none.
 * @param {ReadPathPorts} [ports] - The path functions and file system reads; those of this platform by default.
 * @returns {{stepIndex: number | null, path: string, resolved: string | null, inside: boolean}[]} One entry per such read step; `inside` is false for a path that does not resolve.
 */
export const readPathsOf = (facts, root, contextDir, ports = SYSTEM_PORTS) => {
  const folders = [realOrSame(root, ports), contextDir ? realOrSame(contextDir, ports) : null];
  return (facts?.toolSteps ?? [])
    .filter((entry) => entry.toolClass === 'read' && entry.path && reached(entry))
    .map((entry) => {
      const resolved = resolveReadPath(entry.path, root, ports);
      return { stepIndex: entry.stepIndex, path: entry.path, resolved, inside: resolved !== null && insideOf(resolved, folders, ports.path) };
    });
};

/**
 * Resolves the read paths of a finished review or gate job against the repository root of its request and its context folder.
 *
 * The context folder counts only while the job folder holds it as a plain folder: a job in inline
 * mode creates none and its run can read none, and the worker never creates a link there.
 *
 * @param {{dir: string, request: {workspaceRoot: string}}} job - The job folder and request.
 * @param {import('./agy-events.mjs').RunFacts | null} facts - The facts of the run.
 * @returns {ReturnType<typeof readPathsOf>} The read paths, which the outside-read rule reads.
 */
export const jobReadPaths = (job, facts) => {
  const contextDir = nodePath.join(job.dir, 'context');
  return readPathsOf(facts, job.request.workspaceRoot, plainFolder(contextDir) ? contextDir : null);
};
