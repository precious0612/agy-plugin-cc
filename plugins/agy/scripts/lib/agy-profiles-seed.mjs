// SPDX-License-Identifier: Apache-2.0
/** @file Holds the `transfer-seed` permission profile: a deny-everything overlay with the user's deny rules appended, without effects. */

import { printRequestTable } from './agy-profiles-task.mjs';

/**
 * The facts that the permissions probe and init must show before a seed run gets its prompt, for one agy version.
 *
 * A seed confirms its profile like a review: one prompt-free permissions probe, then the init
 * check. A probe list without a fixed rule or without a user deny rule ends the seed with
 * `profile_unconfirmed`. A reported value in `conflictModes` ends it at K4 with
 * `inherited_config_conflict`.
 *
 * @typedef {object} SeedExpectations
 * @property {'transfer-seed'} profile - The profile name.
 * @property {string} version - The agy version of the run.
 * @property {object} probe - The facts that the permissions probe must show.
 * @property {string[]} probe.fixedDenyRules - The seven fixed deny rules that the global deny list must hold; the user's deny rules join them at run time.
 * @property {{status: 'success', numTurns: 0, conversationId: ''}} probe.envelope - The expected probe envelope.
 * @property {'request-review'} permissionMode - The expected `init.permission_mode`.
 * @property {string[]} acceptedModes - Further reported permission modes that the init check accepts.
 * @property {string[]} conflictModes - The reported permission modes that end at K4.
 * @property {true} agentAbsent - Whether `init.agent` must be absent.
 * @property {true} cwdIsRepositoryRoot - Whether `init.cwd` must equal the real path of the repository root.
 * @property {true} schemaAbsent - Whether init must report no output schema; the seed run sends none.
 */

/**
 * The deny rules that every seed overlay holds: every documented permission action, `unsandboxed` included.
 *
 * A seed allows no tool action, so a denied action has no side effect and the seed stays usable.
 */
export const SEED_FIXED_DENY = Object.freeze(['read_file(*)', 'write_file(*)', 'command(*)', 'unsandboxed(*)', 'mcp(*)', 'execute_url(*)', 'read_url(*)']);

/** The profile of a transfer seed run, which allows no tool action. */
export const seedProfile = Object.freeze({
  name: 'transfer-seed',
  /**
   * Builds the seed overlay: default mode, request-review, no outside access and the seven fixed deny rules with the user's deny rules appended.
   *
   * @param {import('./agy-profiles.mjs').UserLists} userLists - The user's lists of the read that yields the inheritance record.
   * @returns {import('./agy-profiles-task.mjs').SettingsOverlay} The overlay.
   */
  overlay: (userLists) => ({
    agentMode: '',
    toolPermission: 'request-review',
    allowNonWorkspaceAccess: false,
    permissions: { deny: [...new Set([...SEED_FIXED_DENY, ...(userLists.deny ?? [])])] },
  }),
  /**
   * Names the expected probe and init facts of a seed run for one agy version.
   *
   * The seed overlay denies a superset of the review rules, so the init check accepts a saved
   * always-proceed or proceed-in-sandbox value as reviews do; a reported strict value ends at K4.
   *
   * @param {string} version - The agy version of the run.
   * @returns {SeedExpectations} The expectations.
   */
  expectations: (version) => ({
    profile: 'transfer-seed',
    version,
    probe: { fixedDenyRules: [...SEED_FIXED_DENY], envelope: { status: 'success', numTurns: 0, conversationId: '' } },
    permissionMode: 'request-review',
    acceptedModes: ['always-proceed', 'proceed-in-sandbox'],
    conflictModes: ['strict'],
    agentAbsent: true,
    cwdIsRepositoryRoot: true,
    schemaAbsent: true,
  }),
  /**
   * Returns the print-mode request table of a seed run; the seed allows no action, so no approval denial points to K8.
   *
   * @returns {import('./agy-profiles-task.mjs').RequestTable} The request table.
   */
  requestTable: () => printRequestTable('transfer-seed', { allowsActions: false, askPermissionClass: 'seed_tool_action' }),
  /**
   * Returns the pinned flags of a seed run; the seed pins none, `--mode` included.
   *
   * @param {import('./backend-print.mjs').RunSpec} runSpec - The RunSpec.
   * @returns {string[]} The flags: none.
   */
  argv: (runSpec) => [],
});
