// SPDX-License-Identifier: Apache-2.0
/** @file Decides whether the declared tool folders of the command executor may be opened to a command. */

import { lstatSync } from 'node:fs';
import { readFile, readdir } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { storedPath } from './confine.mjs';
import { isWithin } from './confine-rules.mjs';

// WHY: programs keep sign-ins, keys and private records in hidden folders and in Library, so only the hidden folders of known tool installers are open.
const PRIVATE_NAME = /^(?:\..*|Library)$/;
const INSTALLERS = new Set([
  '.asdf', '.bun', '.cargo', '.deno', '.fnm', '.goenv', '.jenv', '.local', '.nodenv', '.nvm', '.proto', '.pyenv', '.rbenv', '.rustup', '.rye', '.sdkman', '.volta',
]);
const SECRET_NAME = /^(?:\.netrc|\.git-credentials|\.pypirc|\.env|\.?credentials(?:\.json|\.toml)?|id_(?:rsa|dsa|ecdsa|ed25519)|.+\.(?:keychain-db|keyring))$/;
const SECRET_IN_NPM_SETTINGS = /_auth|_password/i;
const MOST_ENTRIES = 500_000;

const isPrivate = (name) => PRIVATE_NAME.test(name) && !INSTALLERS.has(name);

const isFolderInStoredForm = (path) => {
  try {
    return lstatSync(path).isDirectory() && storedPath(path) === path;
  } catch {
    return false;
  }
};

const holdsSecret = async (folder, { name }) => SECRET_NAME.test(name) || (name === '.npmrc' && SECRET_IN_NPM_SETTINGS.test(await readFile(join(folder, name), 'utf8')));

/**
 * Looks through folders for files whose name says that they hold a secret, without following links.
 *
 * @param {string[]} toolchain - The folders.
 * @param {number} most - The count of entries after which the search gives up.
 * @returns {Promise<string | null>} The reason against the folders, or null.
 */
const secretProblem = async (toolchain, most) => {
  // PERF: a tool folder can hold several hundred thousand entries, so one list grows and shrinks in place.
  const left = [...toolchain];
  let seen = 0;
  while (left.length > 0) {
    const folder = left.pop();
    const entries = await readdir(folder, { withFileTypes: true });
    seen += entries.length;
    if (seen > most) return 'the tool folders hold too many files to look through';
    for (const entry of entries) {
      if (entry.isDirectory()) left.push(join(folder, entry.name));
      else if (await holdsSecret(folder, entry)) return 'a tool folder holds a file that looks like a secret';
    }
  }
  return null;
};

/**
 * Finds the first reason why the declared tool folders must not be opened to a command.
 *
 * Every file in an accepted folder is readable for each command and can appear in its output. The
 * search for secrets goes by file names, so a secret under another name stays unnoticed.
 *
 * @param {object} config - The protected configuration.
 * @param {string[]} config.toolchain - The tool folders.
 * @param {string[]} config.searchPath - The folders for PATH.
 * @param {string} config.home - The home folder of the user.
 * @param {string} config.dataRoot - The data root of the plugin.
 * @param {number} [most] - The count of files and folders after which the search gives up and refuses.
 * @returns {Promise<string | null>} The reason without any path, or null for usable folders.
 */
export const toolchainProblem = async ({ toolchain, searchPath, home, dataRoot }, most = MOST_ENTRIES) => {
  if (!toolchain.every(isFolderInStoredForm)) return 'a tool folder does not exist or is not named by its stored path';
  if (toolchain.some((folder) => isWithin(home, folder))) return 'a tool folder contains the home folder';
  if (toolchain.some((folder) => isWithin(folder, dataRoot) || isWithin(dataRoot, folder))) return 'a tool folder overlaps the data root';
  if (toolchain.some((folder) => isWithin(folder, home) && isPrivate(relative(home, folder).split('/')[0]))) return 'a tool folder lies in a private folder of the user';
  if (searchPath.some((folder) => folder.includes(':') || !toolchain.some((granted) => isWithin(folder, granted)))) return 'a search folder lies outside the tool folders';
  return secretProblem(toolchain, most).catch(() => 'a tool folder cannot be looked through');
};
