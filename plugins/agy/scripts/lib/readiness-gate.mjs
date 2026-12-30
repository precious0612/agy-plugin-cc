// SPDX-License-Identifier: Apache-2.0
/** @file Finds the folders that sandboxed commands can write and that cover the data folder, without effects. */

/** Whether the readiness report and the gated Stop evaluate this check; the owning package sets it once the check is implemented. */
export const ACTIVE = true;

/**
 * A path as the command line names it, with its real path.
 *
 * @typedef {object} ResolvedPath
 * @property {string} path - The path as given.
 * @property {string | null} realPath - The real path, or null when the path does not resolve.
 */

/**
 * The folders that the shell resolves for the check.
 *
 * @typedef {object} FolderFacts
 * @property {ResolvedPath} workingFolder - The working folder of the call.
 * @property {ResolvedPath | null} tmpdir - TMPDIR, or null when it is unset.
 * @property {Record<string, string | null>} realPaths - The real path of each folder that the settings view lists, keyed by the folder as the view lists it; null when it does not resolve.
 */

/**
 * A folder that sandboxed commands can write and that contains the data folder.
 *
 * @typedef {object} CoveringGrant
 * @property {'allowWrite' | 'edit_allow_rule' | 'additional_directory' | 'working_folder' | 'tmpdir'} source - The kind of grant.
 * @property {string | null} file - The label of the settings file that holds the entry or rule, or null for the working folder and TMPDIR.
 * @property {string} folder - The folder as its source names it.
 */

// WHY: an Edit rule or an allowWrite entry can name a folder through a trailing glob, which covers the folder itself.
const TRAILING_GLOB = /[\\/]\*{1,2}$/;
const WINDOWS_PATH = /^(?:[A-Za-z]:[\\/]|\\\\)/;

const withoutGlobs = (path) => (TRAILING_GLOB.test(path) ? withoutGlobs(path.replace(TRAILING_GLOB, '')) : path);

const withoutTrailingSlashes = (path) => (path.length > 1 && path.endsWith('/') ? withoutTrailingSlashes(path.slice(0, -1)) : path);

// WHY: a glob before the end of a path cannot be decided by a segment comparison, so the path counts as the
// whole folder before its first glob; both callers then err toward "covered", which withholds the sandbox
// exclusion entry and stands the gate down.
const GLOB_CHARACTER = /[*?[]/;

/**
 * Returns the part of a settings path before its first segment with a glob character.
 *
 * @param {string} path - The settings path.
 * @param {string} [separator] - The native path separator, when the path can also use it.
 * @returns {string} The fixed prefix, or the whole path if it has no glob.
 */
export const beforeFirstGlob = (path, separator = '/') => {
  const at = path.search(GLOB_CHARACTER);
  return at < 0 ? path : path.slice(0, Math.max(path.lastIndexOf('/', at), path.lastIndexOf(separator, at)) + 1);
};

const comparable = (path) => {
  const unglobbed = withoutGlobs(path);
  const unified = WINDOWS_PATH.test(unglobbed) ? unglobbed.replaceAll('\\', '/').toLowerCase() : unglobbed;
  return withoutTrailingSlashes(beforeFirstGlob(unified)) || '/';
};

/**
 * Tells whether a folder contains a path or equals it, by comparing whole path segments.
 *
 * Both sides drop trailing globs and trailing separators first, so a settings entry such as
 * `~/dev/**` names the folder `~/dev`. A Windows path, one with a drive letter or a UNC prefix,
 * compares with unified separators and without case. The comparison reads no file system, so a
 * caller that must see through links passes the real paths as well.
 *
 * @param {string | null} folder - The folder.
 * @param {string | null} path - The path.
 * @returns {boolean} True when the folder is the path or one of its ancestors; false when either side is absent.
 */
export const contains = (folder, path) => {
  if (!folder || !path) return false;
  const outer = comparable(folder);
  const inner = comparable(path);
  return outer === inner || inner.startsWith(outer === '/' ? '/' : `${outer}/`);
};

const covers = (candidate, dataFolder) =>
  contains(candidate.path, dataFolder.path) ||
  contains(candidate.realPath, dataFolder.realPath) ||
  contains(candidate.realPath, dataFolder.path) ||
  contains(candidate.path, dataFolder.realPath);

const scopedCandidates = (values, source, realPaths) =>
  (values ?? [])
    .filter((entry) => typeof entry?.value === 'string' && entry.value !== '')
    .map((entry) => ({ source, file: entry.scope ?? null, path: entry.value, realPath: realPaths?.[entry.value] ?? null }));

/**
 * Lists the covering grants of readiness check R21.
 *
 * The folders are the working folder, TMPDIR, the folders of `permissions.additionalDirectories`,
 * and the allowWrite paths and Edit allow-rule paths of the readable settings sources. A folder
 * covers the data folder when it contains the data folder by command-line path or by real path.
 * Each grant appears once.
 *
 * @param {import('./host-settings.mjs').HostSettingsView} view - The settings view of the readable sources.
 * @param {FolderFacts} folders - The working folder, TMPDIR and the real paths of the view's folders.
 * @param {ResolvedPath} dataFolder - The data folder with its real path.
 * @returns {CoveringGrant[]} The covering grants in source order; empty when the check passes.
 */
export const grantsOnDataFolder = (view, folders, dataFolder) => {
  const candidates = [
    { source: 'working_folder', file: null, ...folders.workingFolder },
    ...(folders.tmpdir ? [{ source: 'tmpdir', file: null, ...folders.tmpdir }] : []),
    ...scopedCandidates(view?.additionalDirectories, 'additional_directory', folders.realPaths),
    ...scopedCandidates(view?.allowWrite, 'allowWrite', folders.realPaths),
    ...scopedCandidates(view?.editAllowPaths, 'edit_allow_rule', folders.realPaths),
  ];
  const grants = candidates.filter((candidate) => covers(candidate, dataFolder)).map(({ source, file, path }) => ({ source, file, folder: path }));
  const keyOf = (grant) => `${grant.source}\u0000${grant.file}\u0000${grant.folder}`;
  return grants.filter((grant, index) => grants.findIndex((other) => keyOf(other) === keyOf(grant)) === index);
};
