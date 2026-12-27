// SPDX-License-Identifier: Apache-2.0
/** @file Holds the `task-write` and `task-read-only` permission profiles: their overlays, init requirements and print-mode request tables. */

import { reviewProfile } from './agy-profiles-review.mjs';

/**
 * The settings overlay that `--settings` applies to one session only, `profile.json` in the job folder.
 *
 * The overlay replaces each permission list that it names, so every profile carries the user's
 * lists of the read that yields the inheritance record. The read-only profile allows web reads and converts asks to denies.
 *
 * @typedef {object} SettingsOverlay
 * @property {string} agentMode - The pinned agentMode: `accept-edits` for `task-write`, `""` (default mode) for the review and seed overlays.
 * @property {'request-review' | 'proceed-in-sandbox'} toolPermission - The pinned toolPermission; proceed-in-sandbox when sandboxed.
 * @property {false} allowNonWorkspaceAccess - The pinned outside access, always false.
 * @property {{allow?: readonly string[], ask?: readonly string[], deny: readonly string[]}} permissions - `task-write` copies the user's three lists unchanged; the review and seed overlays hold their fixed deny rules with the user's deny rules appended.
 */

/**
 * The facts that init must show before a task run gets its prompt, for one agy version.
 *
 * The adapter holds the prompt until init shows the expected
 * cwd, permission mode, conversation and no agent. A reported value in `conflictModes` ends the run
 * at K4 with `inherited_config_conflict`; every other mismatch ends it with `profile_unconfirmed`.
 *
 * @typedef {object} TaskExpectations
 * @property {'task-write' | 'task-read-only'} profile - The profile name.
 * @property {string} version - The agy version of the run.
 * @property {'request-review' | 'proceed-in-sandbox'} permissionMode - The expected init mode, which is always proceed-in-sandbox for writes.
 * @property {readonly string[]} conflictModes - The reported permission modes that end at K4 after excluding accepted values.
 * @property {false | object} probe - The required permissions for sandboxed read-only tasks, otherwise false.
 * @property {readonly string[]} [acceptedModes] - Accepted saved values.
 * @property {true} agentAbsent - Whether `init.agent` must be absent.
 * @property {true} cwdIsWorkspaceRoot - Whether `init.cwd` must equal the real path of the workspace root.
 * @property {true} conversationMatchesResume - Whether the `init.conversation_id` of a follow-up must equal the requested id.
 */

/**
 * One row of a print-mode request table: what agy does with one kind of backend request and what the plugin records.
 *
 * @typedef {object} RequestRow
 * @property {string} request - The request id: `overlay_deny_rule`, `scope_deny_rule`, `approval_needed`, `approved_action`, `agent_question`, `subagent_question`, `plan_review`, `mcp_elicitation`, `artifact_review`, `waiting_end`, `ask_permission_step` or `leading_slash_command`.
 * @property {'tool_error' | 'soft_deny' | 'run' | 'self_settle' | 'skip' | 'none' | 'status_waiting' | 'as_text' | 'unrecorded'} agyAction - What agy does in print mode.
 * @property {'deny_rule' | 'approval_unavailable' | null} denialKind - The denial kind that the codec records; null when no denial results.
 * @property {'K8' | null} conflict - K8 for an approval denial of an action that the profile allows; null otherwise.
 * @property {string | null} failureClass - The class that the row implies, such as `incomplete_run` for a WAITING end or `unclassified_tool` for an ask_permission step of a read-only job; null when the rule tables decide alone.
 * @property {string | null} resultLine - The fixed result line, such as `agy ended while waiting on input.`; null for none.
 */

/**
 * The print-mode request table of one profile.
 *
 * In print mode agy raises no request that a client answers, so the plugin selects no option and
 * saves no rule; the table records how each request ends.
 *
 * @typedef {object} RequestTable
 * @property {'print'} transport - The transport of the table.
 * @property {string} profile - The profile name.
 * @property {RequestRow[]} rows - One row per request id.
 */

/** The init permission modes that end a run at K4 when its profile does not accept them. */
export const K4_PERMISSION_MODES = Object.freeze(['strict', 'always-proceed']);

const TERMINAL_SANDBOX_MODE = 'proceed-in-sandbox';

const DOTTED_VERSION = /^\d+(?:\.\d+)*$/;

const versionParts = (version) => String(version).split('.').map((part) => Number.parseInt(part, 10));

const compareVersions = (left, right) => {
  const [a, b] = [versionParts(left), versionParts(right)];
  for (let at = 0; at < Math.max(a.length, b.length); at += 1) {
    const difference = (a[at] || 0) - (b[at] || 0);
    if (difference !== 0) return difference;
  }
  return 0;
};

/**
 * Finds the entry of a per-version table that applies to a version: its own entry, else the newest older one.
 *
 * @param {Record<string, unknown>} table - The table, keyed by dotted version numbers.
 * @param {string} version - The agy version of the run.
 * @returns {string | null} The key of the entry, or null when no entry lies at or below the version or the version does not parse.
 */
export const entryAtOrBelow = (table, version) => {
  if (!DOTTED_VERSION.test(String(version))) return null;
  const keys = Object.keys(table).filter((key) => compareVersions(key, version) <= 0);
  return keys.reduce((newest, key) => (newest === null || compareVersions(key, newest) > 0 ? key : newest), null);
};

/**
 * Builds the print-mode request table of a profile.
 *
 * In print mode agy raises no request that a client answers, so the plugin selects no option and
 * saves no rule; each row records how one kind of request ends and what the plugin records.
 *
 * @param {string} profile - The profile name.
 * @param {object} options - What sets the profile apart.
 * @param {boolean} options.allowsActions - Whether the profile allows an action, at least a read inside the workspace root; only then can an approval denial point to K8.
 * @param {string | null} options.askPermissionClass - The class of an ask_permission step: `unclassified_tool` for a read-only job, the tool-step class of a seed, null for a write task that only notes it.
 * @returns {RequestTable} The request table.
 */
export const printRequestTable = (profile, { allowsActions, askPermissionClass }) => {
  const row = (request, agyAction, fields = {}) => ({ request, agyAction, denialKind: null, conflict: null, failureClass: null, resultLine: null, ...fields });
  return {
    transport: 'print',
    profile,
    rows: [
      row('overlay_deny_rule', 'tool_error', { denialKind: 'deny_rule' }),
      row('scope_deny_rule', 'unrecorded', { denialKind: 'deny_rule' }),
      row('approval_needed', 'soft_deny', { denialKind: 'approval_unavailable', conflict: allowsActions ? 'K8' : null }),
      row('approved_action', 'run'),
      row('agent_question', 'self_settle'),
      row('subagent_question', 'skip'),
      row('plan_review', 'none'),
      row('mcp_elicitation', 'unrecorded'),
      row('artifact_review', 'unrecorded'),
      row('waiting_end', 'status_waiting', { failureClass: 'incomplete_run', resultLine: 'agy ended while waiting on input.' }),
      row('ask_permission_step', 'unrecorded', { failureClass: askPermissionClass }),
      row('leading_slash_command', 'as_text'),
    ],
  };
};

const effortFlag = (runSpec) => (runSpec?.effort ? ['--effort', runSpec.effort] : []);

/** The profile of a write task: `--mode accept-edits`, the same agentMode in the overlay and the user's three lists copied. */
export const taskWriteProfile = Object.freeze({
  name: 'task-write',
  /**
   * Builds the overlay of a write task from the user's lists.
   *
   * The overlay copies the user's allow, ask and deny lists unchanged and adds no rule of its own,
   * because it replaces each list that it names.
   *
   * @param {import('./agy-profiles.mjs').UserLists} userLists - The user's lists of the read that yields the inheritance record.
   * @returns {SettingsOverlay} The overlay.
   */
  overlay: (userLists) => Object.freeze({
    agentMode: 'accept-edits',
    toolPermission: TERMINAL_SANDBOX_MODE,
    allowNonWorkspaceAccess: false,
    permissions: Object.freeze({
      allow: Object.freeze([...(userLists.allow ?? [])]),
      ask: Object.freeze([...(userLists.ask ?? [])]),
      deny: Object.freeze([...(userLists.deny ?? [])]),
    }),
  }),
  /**
   * Names the expected init facts of a write task for one agy version.
   *
   * @param {string} version - The agy version of the run.
   * @returns {TaskExpectations} The expectations.
   */
  expectations: (version) => Object.freeze({
    profile: 'task-write',
    version,
    permissionMode: TERMINAL_SANDBOX_MODE,
    conflictModes: K4_PERMISSION_MODES,
    probe: false,
    agentAbsent: true,
    cwdIsWorkspaceRoot: true,
    conversationMatchesResume: true,
  }),
  /**
   * Returns the print-mode request table of a write task.
   *
   * @returns {RequestTable} The request table.
   */
  requestTable: () => printRequestTable('task-write', { allowsActions: true, askPermissionClass: null }),
  /**
   * Returns the pinned flags of a write task: `--mode accept-edits`, `--sandbox` and the requested `--effort`.
   *
   * @param {import('./backend-print.mjs').RunSpec} runSpec - The RunSpec.
   * @returns {string[]} The flags.
   */
  argv: (runSpec) => ['--mode', 'accept-edits', '--sandbox', ...effortFlag(runSpec)],
});

/** The profile of a read-only task, which reuses the review overlay. */
export const taskReadOnlyProfile = Object.freeze({
  name: 'task-read-only',
  overlay: reviewProfile.overlay,
  /**
   * Names the expected init facts for a read-only task and the global permissions checked in sandboxed mode.
   *
   * @param {string} version - The installation version.
   * @param {{commandMode?: string}} [options] - The selected mode.
   * @returns {TaskExpectations} The expectations.
   */
  expectations: (version, options) => {
    const { init, probe } = reviewProfile.expectations(version, options);
    const permissionMode = init.permissionModes[0];
    return Object.freeze({
      profile: 'task-read-only',
      version,
      permissionMode,
      acceptedModes: init.savedPermissionModes,
      conflictModes: Object.freeze(K4_PERMISSION_MODES.filter((mode) => mode !== permissionMode && !init.savedPermissionModes.includes(mode))),
      probe: options?.commandMode === 'sandboxed' ? probe : false,
      agentAbsent: true,
      cwdIsWorkspaceRoot: true,
      conversationMatchesResume: true,
    });
  },
  /**
   * Returns the print-mode request table of a read-only task.
   *
   * @returns {RequestTable} The request table.
   */
  requestTable: () => printRequestTable('task-read-only', { allowsActions: true, askPermissionClass: 'unclassified_tool' }),
  /**
   * Returns the pinned flags of a read-only task: the sandbox flag when selected and the requested effort.
   *
   * @param {import('./backend-print.mjs').RunSpec} runSpec - The RunSpec.
   * @returns {string[]} The flags.
   */
  argv: (runSpec) => [...reviewProfile.argv(runSpec), ...effortFlag(runSpec)],
});
