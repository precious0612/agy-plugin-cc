// SPDX-License-Identifier: Apache-2.0
/** @file Finds a program by its name without ever looking into the folder that is being worked on. */

import { accessSync, constants, statSync } from 'node:fs';
import { delimiter, isAbsolute, join } from 'node:path';

/**
 * Keeps the parts of a search path that name one fixed folder.
 *
 * SAFETY: an empty or relative part means the working folder. That is often the project of a stranger,
 * where a file with the name of the program would run instead of it.
 *
 * @param {string} [searchPath] - The value of `PATH`.
 * @returns {string[]} The absolute folders in their order.
 */
export const fixedFolders = (searchPath = '') => searchPath.split(delimiter).filter((folder) => isAbsolute(folder));

const isProgram = (place) => {
  try {
    accessSync(place, constants.X_OK);
    return statSync(place).isFile();
  } catch {
    return false;
  }
};

/**
 * Finds a program in the fixed folders of a search path.
 *
 * @param {string | undefined} searchPath - The value of `PATH`.
 * @param {string} name - The name of the program.
 * @returns {string | null} Its absolute path, or null when no fixed folder holds it.
 */
export const programIn = (searchPath, name) => fixedFolders(searchPath).map((folder) => join(folder, name)).find((place) => isProgram(place)) ?? null;
