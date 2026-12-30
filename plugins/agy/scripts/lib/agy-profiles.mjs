// SPDX-License-Identifier: Apache-2.0
/** @file Dispatches each permission profile to the module that holds its overlay, expectations, request table and pinned flags, without effects. */

import { confirm } from './agy-profiles-confirm.mjs';
import { reviewProfile } from './agy-profiles-review.mjs';
import { seedProfile } from './agy-profiles-seed.mjs';
import { taskReadOnlyProfile, taskWriteProfile } from './agy-profiles-task.mjs';
import { toolClass } from './agy-tools.mjs';

/**
 * The permission lists of the user's agy CLI settings file, from one read.
 *
 * @typedef {object} UserLists
 * @property {string[]} deny - The deny rules.
 * @property {string[]} [allow] - The allow rules.
 * @property {string[]} [ask] - The ask rules.
 */

/**
 * The part of one permission profile.
 *
 * @typedef {object} ProfilePart
 * @property {string} name - The profile name.
 * @property {(userLists: UserLists, options?: object) => object | null} overlay - Builds the settings overlay, or gives null for a profile that runs under the user's own settings.
 * @property {(version: string, options?: object) => object} expectations - Names the expected probe and init facts per agy version.
 * @property {() => object} requestTable - Returns the print-mode request table.
 * @property {(runSpec: import('./backend.mjs').RunSpec) => string[]} argv - Returns the agy flags that the profile pins.
 */

/** The part of each permission profile. Each part module has one owner. */
export const PROFILES = Object.freeze({
  [reviewProfile.name]: reviewProfile,
  [taskWriteProfile.name]: taskWriteProfile,
  [taskReadOnlyProfile.name]: taskReadOnlyProfile,
  [seedProfile.name]: seedProfile,
});

/**
 * Tells whether a permission profile exists.
 *
 * @param {string} name - The profile name.
 * @returns {boolean} True for a registered profile.
 */
export const hasProfile = (name) => Object.hasOwn(PROFILES, name);

const partOf = (name) => {
  if (!hasProfile(name)) throw new Error(`The permission profile ${name} is not available.`);
  return PROFILES[name];
};

/**
 * Builds the settings overlay of a profile from its fixed rules and the user's lists.
 *
 * @param {string} name - The profile name.
 * @param {UserLists} userLists - The user's lists of the same settings read.
 * @param {Partial<import('./backend.mjs').RunSpec>} [runSpec] - The RunSpec, for the selected read-only command mode.
 * @returns {object | null} The overlay, or null for a profile that runs under the user's own settings.
 * @throws {Error} When the profile does not exist.
 */
export const overlay = (name, userLists, runSpec = {}) => partOf(name).overlay(userLists, runSpec);

/**
 * Tells whether a profile restricts the run with a settings overlay.
 *
 * @param {string} name - The profile name.
 * @returns {boolean} False for a profile that runs under the user's own settings.
 * @throws {Error} When the profile does not exist.
 */
export const hasOverlay = (name) => overlay(name, { allow: [], ask: [], deny: [] }) !== null;

/**
 * Names the facts that the probe and the init event must show for a profile.
 *
 * @param {string} name - The profile name.
 * @param {string} version - The agy version of the run.
 * @param {{commandMode?: string}} [options] - Profile options.
 * @returns {object} The expectations.
 * @throws {Error} When the profile does not exist.
 */
export const expectations = (name, version, options) => partOf(name).expectations(version, options);

/**
 * Returns the print-mode request table of a profile.
 *
 * @param {string} name - The profile name.
 * @returns {object} The request table.
 * @throws {Error} When the profile does not exist.
 */
export const requestTable = (name) => partOf(name).requestTable();

/**
 * Returns the agy flags that a profile pins for a run.
 *
 * @param {string} name - The profile name.
 * @param {import('./backend.mjs').RunSpec} runSpec - The RunSpec.
 * @returns {string[]} The pinned flags; never `--mode auto` and never `--dangerously-skip-permissions`.
 * @throws {Error} When the profile does not exist.
 */
export const profileArgv = (name, runSpec) => partOf(name).argv(runSpec);

export { confirm, toolClass };
