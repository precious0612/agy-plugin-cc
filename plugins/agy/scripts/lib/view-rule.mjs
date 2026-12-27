// SPDX-License-Identifier: Apache-2.0
/** @file Decides by name alone which files and folders of a project can never be a part of a view, and which of the others the rights cover. */

import { pathCovers } from './rights.mjs';

/**
 * Why something stays out of a view.
 *
 * - `git`: the inner data of a repository.
 * - `repository`: a separate repository inside the project. It is a project of its own and can be opened as such.
 * - `secret`: a name under which programs keep keys and passwords. The content is not examined.
 * - `extension`: a folder from which the agent loads hooks, connectors, plugins or skills.
 * - `closed`: the user's own rules of the agent deny it or ask about it.
 * - `ignored`: git ignores it, and the request does not name it.
 * - `unknown`: git does not say whether it belongs to the project.
 * - `link`: a link; it is never followed.
 * - `special`: neither a file nor a folder.
 * - `unreadable`: the system does not let the component read it.
 * - `name`: a name that is no text, or that a line could not show as it is.
 * - `missing`: a right names it, and nothing is there.
 *
 * @typedef {'git' | 'repository' | 'secret' | 'extension' | 'closed' | 'ignored' | 'unknown' | 'link' | 'special' | 'unreadable' | 'name' | 'missing'} Reason
 */

/** The reasons that no rule gives: something could not be read, classified or found. */
export const GAPS = Object.freeze(['unreadable', 'unknown', 'missing']);

const SECRET_FOLDERS = new Set(['.ssh', '.aws', '.azure', '.gnupg', '.kube', '.docker', '.gcloud', '.password-store']);
const SECRET_FILES = new Set([
  '.envrc', '.dev.vars', '.netrc', '_netrc', '.npmrc', '.pypirc', '.pgpass', '.my.cnf', '.htpasswd', '.git-credentials', '.dockercfg', '.dockerconfigjson', '.terraformrc', '.vault-token', '.yarnrc.yml',
  '.boto', '.s3cfg', '.kubeconfig', 'kubeconfig', 'auth.json', 'credentials', 'credentials.json', 'service-account.json', 'serviceaccountkey.json', 'application_default_credentials.json',
  'secrets.json', 'secrets.yml', 'secrets.yaml', 'secrets.toml',
]);
const SECRET_ENDINGS = ['.pem', '.key', '.p8', '.p12', '.pfx', '.jks', '.keystore', '.kdbx', '.ppk', '.tfstate', '.tfvars', '.tfvars.json'];
// Names that the tools of a provider give by themselves, with a changing part.
const SECRET_FORMS = [/^id_(?:rsa|dsa|ecdsa|ed25519)(?:_sk)?$/, /^client_secret.*\.json$/, /-firebase-adminsdk-.*\.json$/, /\.tfstate\..*backup$|\.tfstate\.backup$/];
const ENVIRONMENT = /^\.env(?:[._-].+)?$|\.env$/;
// WHY: these files show the names of the variables and hold no values, and a task often needs them.
const ENVIRONMENT_SAMPLE = /\.(?:example|sample|template|dist)$/;

const EXTENSION_FOLDERS = new Set(['.agents', '.agent', '.gemini']);
// WHY: these older names have no dot, so further down they are more likely an ordinary folder of the project.
const EXTENSION_FOLDERS_AT_TOP = new Set(['_agents', '_agent']);

const UNSHOWABLE = /[\p{Cc}\p{Bidi_Control}\u2028\u2029]/u;

/**
 * Brings a name into the form that it shares with every spelling that a disk could take for the same name.
 *
 * Some file systems treat names as one that differ in letter case, in the composition of accents or
 * by invisible characters. Going to capital letters and back also joins letters without a simple
 * pair, such as the long s with s and the sharp s with ss, as the disk of macOS does.
 *
 * @param {string} name - A name or a path.
 * @returns {string} The common form.
 */
export const folded =(name) => name.replace(/\p{Default_Ignorable_Code_Point}/gu, '').normalize('NFC').toLowerCase().toUpperCase().toLowerCase();

const isSecretFile = (name) =>
  SECRET_FILES.has(name) || SECRET_FORMS.some((form) => form.test(name)) || SECRET_ENDINGS.some((ending) => name.endsWith(ending)) || (ENVIRONMENT.test(name) && !ENVIRONMENT_SAMPLE.test(name));

/**
 * Finds out whether a name keeps an entry out of every view.
 *
 * @param {string} name - The name of the entry, without its folder.
 * @param {{isFolder: boolean, isAtTop: boolean, extensions: boolean}} facts - Whether it is a folder, whether it lies directly in the workspace, and whether the task may load extensions.
 * @returns {Reason | null} The reason, or null when the name does not matter.
 */
export const barredBy = (name, { isFolder, isAtTop, extensions }) => {
  if (UNSHOWABLE.test(name) || !name.isWellFormed()) return 'name';
  const plain = folded(name);
  // WHY: in a further worktree or a submodule `.git` is a file that leads to the repository.
  if (plain === '.git') return 'git';
  if (isFolder && !extensions && (EXTENSION_FOLDERS.has(plain) || (isAtTop && EXTENSION_FOLDERS_AT_TOP.has(plain)))) return 'extension';
  const isSecret = isFolder ? SECRET_FOLDERS.has(plain) : isSecretFile(plain);
  return isSecret ? 'secret' : null;
};

/**
 * Tells whether rights cover a path.
 *
 * @param {readonly string[]} read - The entries of the right to read.
 * @param {string} path - The path in the workspace; a folder ends with a slash.
 * @returns {boolean} True when one entry covers all of it.
 */
export const isCovered = (read, path) => read.some((entry) => pathCovers(entry, path));

/**
 * Prepares the question whether a path is one of some places or lies in one, in whatever spelling a disk could take for it.
 *
 * @param {readonly string[]} places - The places, without a slash at the end.
 * @returns {(path: string) => boolean} Tells it for one path in the workspace; a folder ends with a slash.
 */
export const isClosedBy = (places) => {
  const closed = places.map((place) => `${folded(place)}/`);
  if (closed.length === 0) return () => false;
  return (path) => {
    const plain = `${folded(path)}/`;
    return closed.some((place) => plain.startsWith(place));
  };
};

/**
 * Tells whether anything inside a folder can be covered.
 *
 * @param {readonly string[]} read - The entries of the right to read.
 * @param {string} folder - The folder, with a slash at its end.
 * @returns {boolean} True when an entry covers the folder or names something inside it.
 */
export const leadsInto = (read, folder) => isCovered(read, folder) || read.some((entry) => entry.startsWith(folder));

/**
 * Lists the folders on the way to an entry.
 *
 * @param {string} entry - A path in the workspace, such as `a/b/c.js` or `a/b/`.
 * @returns {string[]} The folders above it, from the highest, each with a slash at its end.
 */
export const foldersAbove = (entry) => {
  const segments = entry.replace(/\/$/, '').split('/');
  return segments.slice(1).map((_, index) => `${segments.slice(0, index + 1).join('/')}/`);
};

/**
 * Prepares the question which of some places holds a path.
 *
 * @param {readonly string[]} places - The places. A folder ends with a slash. One without a slash can be a folder too, when not even its kind could be found out.
 * @returns {(path: string) => string | undefined} Gives the place that is the path itself or a folder above it, or nothing.
 */
export const holderAmong = (places) => {
  const known = new Set(places);
  return (path) => ['./', path, ...foldersAbove(path).flatMap((folder) => [folder, folder.slice(0, -1)])].find((place) => known.has(place));
};

/**
 * Prepares the question whether a path lies in a place that nobody could read, so that nothing is known about it.
 *
 * @param {readonly string[]} places - The places, as `holderAmong` takes them.
 * @returns {(path: string) => boolean} Tells it for one path.
 */
export const isHiddenBy = (places) => {
  const holderOf = holderAmong(places);
  return (path) => holderOf(path) !== undefined;
};

/**
 * Tells whether a request named an entry itself or something inside it.
 *
 * WHY: a folder that is named opens what git ignores only when git ignores the folder itself. Who
 * asks for `src/` does not ask for the private files that git ignores in it.
 *
 * @param {readonly string[]} named - The entries that the request named.
 * @param {string} path - The path in the workspace; a folder ends with a slash.
 * @returns {boolean} True when the way to a named entry leads through the path or ends there.
 */
export const isOnWayTo = (named, path) => (path.endsWith('/') ? named.some((entry) => entry.startsWith(path)) : named.includes(path));

/**
 * Tells whether a folder holds the inner data of a repository, whatever its name is.
 *
 * @param {readonly string[]} names - The names of its entries.
 * @returns {boolean} True for a bare repository and for a folder that git keeps apart from the files.
 */
export const isRepositoryData = (names) => {
  const plain = new Set(names.map((name) => folded(name)));
  return ['head', 'objects', 'refs'].every((name) => plain.has(name));
};
