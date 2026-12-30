// SPDX-License-Identifier: Apache-2.0
/** @file Holds the `review-read-only` permission profile: its fixed overlay rules, its expected facts and its request table, without effects. */

import { ruleSummary } from './agy-tools.mjs';

const BASE_DENY = Object.freeze(['mcp(*)', 'execute_url(*)', 'unsandboxed(*)']);
const EMPTY = Object.freeze([]);
const SAVED_PERMISSION_MODES = Object.freeze(['always-proceed', 'proceed-in-sandbox']);

const rules = (sandbox) => Object.freeze({
  ask: EMPTY,
  deny: Object.freeze(['write_file(*)', ...(sandbox ? [] : ['command(*)']), ...BASE_DENY]),
});
const DENIED = Object.freeze({ toolPermission: 'request-review', permissions: rules(false), saved: SAVED_PERMISSION_MODES, flags: EMPTY });
const SANDBOXED = Object.freeze({ toolPermission: 'proceed-in-sandbox', permissions: rules(true), saved: EMPTY, flags: Object.freeze(['--sandbox']) });
const policyOf = (options) => options?.commandMode === 'sandboxed' ? SANDBOXED : DENIED;

// WHY: print mode raises no request that a client answers, so each row states what the plugin does with agy's own handling.
const REQUEST_TABLE = Object.freeze({
  transport: 'print',
  answers: false,
  rows: Object.freeze([
    Object.freeze({ request: 'overlay_deny_rule', agy: 'ends the step with a TOOL_ERROR and continues', handling: 'denial:deny_rule' }),
    Object.freeze({ request: 'other_scope_deny_rule', agy: 'unrecorded', handling: 'denial:deny_rule' }),
    Object.freeze({ request: 'approval_needed', agy: 'soft-denies with exit 0, denied_actions and a stderr notice', handling: 'denial:approval_unavailable' }),
    Object.freeze({ request: 'approved_action', agy: 'runs the action without a request', handling: 'census' }),
    Object.freeze({ request: 'agent_question', agy: 'the agent settles the choice itself', handling: 'none' }),
    Object.freeze({ request: 'subagent_question', agy: 'skips the question', handling: 'none' }),
    Object.freeze({ request: 'plan_review', agy: 'never arises, because no profile uses plan mode', handling: 'none' }),
    Object.freeze({ request: 'mcp_elicitation', agy: 'unrecorded; the overlay denies MCP calls', handling: 'class_cap' }),
    Object.freeze({ request: 'artifact_review', agy: 'applies the saved policy', handling: 'inheritance_record' }),
    Object.freeze({ request: 'wait_for_input', agy: 'ends with status WAITING', handling: 'incomplete_run' }),
    Object.freeze({ request: 'ask_permission_step', agy: 'unrecorded', handling: 'unknown_tool' }),
    Object.freeze({ request: 'slash_command', agy: 'sends the text literally under --disable-slash-commands', handling: 'inert' }),
  ]),
});

/** The profile that every review, adversarial review and gate run uses. */
export const reviewProfile = Object.freeze({
  name: 'review-read-only',
  /**
   * Restricts the user's own permissions to what a read-only job needs, and grants nothing that the user did not allow.
   *
   * Of the user's allow rules only the web read rules stay, because the others can start an action
   * with an effect. Asks become denies, because print mode cannot collect an approval.
   *
   * @param {import('./agy-profiles.mjs').UserLists} userLists - The user's permission lists.
   * @param {{commandMode?: string, extraCommandDeny?: readonly string[]}} [options] - The selected mode and any selective denies.
   * @returns {object} The session overlay.
   */
  overlay: ({ allow = [], deny = [], ask = [] }, options) => {
    const { toolPermission, permissions } = policyOf(options);
    const extraCommandDeny = options?.commandMode === 'sandboxed' ? options.extraCommandDeny ?? EMPTY : EMPTY;
    return Object.freeze({
      agentMode: '',
      toolPermission,
      allowNonWorkspaceAccess: false,
      permissions: Object.freeze({
        ...permissions,
        allow: Object.freeze([...new Set(allow)].filter((rule) => ruleSummary(rule).action === 'read_url')),
        deny: Object.freeze([...new Set([...permissions.deny, ...deny, ...ask, ...extraCommandDeny])]),
      }),
    });
  },
  /**
   * Names the expected init facts and global permissions for the review's command mode.
   *
   * @param {string} version - The installation version.
   * @param {{commandMode?: string}} [options] - The selected mode.
   * @returns {object} The expected init and global permissions.
   */
  expectations: (version, options) => {
    const { toolPermission, permissions, saved } = policyOf(options);
    return Object.freeze({
      profile: 'review-read-only',
      version,
      init: Object.freeze({ permissionModes: Object.freeze([toolPermission]), savedPermissionModes: saved, schema: true, agent: null }),
      probe: Object.freeze({ status: 'SUCCESS', numTurns: 0, conversationId: '', ...permissions }),
    });
  },
  /**
   * Returns the print-mode request table of the profile: the answer to each backend request kind.
   *
   * @returns {typeof REQUEST_TABLE} The request table; print mode answers no request.
   */
  requestTable: () => REQUEST_TABLE,
  /**
   * Returns the extra agy flags that the profile pins for a run.
   *
   * @param {import('./backend.mjs').RunSpec} runSpec - The RunSpec.
   * @returns {string[]} The extra flags; reviews pin no mode flag.
   */
  argv: (runSpec) => [...policyOf(runSpec).flags],
});
