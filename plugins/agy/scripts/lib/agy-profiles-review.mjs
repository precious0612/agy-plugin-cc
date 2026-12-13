// SPDX-License-Identifier: Apache-2.0
/** @file Holds the `review-read-only` permission profile: its fixed overlay rules, its expected facts and its request table, without effects. */

// WHY: the overlay replaces each permission list that it names, so the user's own deny rules are appended to keep them.
const FIXED = Object.freeze({
  agentMode: '',
  toolPermission: 'request-review',
  allowNonWorkspaceAccess: false,
  deny: Object.freeze(['write_file(*)', 'command(*)', 'mcp(*)', 'execute_url(*)', 'read_url(*)']),
});

// WHY: a saved always-proceed or proceed-in-sandbox value can win over the overlay, and the deny rules still cover every effect.
const SAVED_PERMISSION_MODES = Object.freeze(['always-proceed', 'proceed-in-sandbox']);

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
   * Builds the settings overlay of the profile from its fixed rules and the user's deny rules.
   *
   * @param {import('./agy-profiles.mjs').UserLists} userLists - The user's permission lists of the same settings read.
   * @returns {object} The overlay that `--settings` applies to the session only.
   */
  overlay: (userLists) => {
    const { deny, ...settings } = FIXED;
    return { ...settings, permissions: { deny: [...new Set([...deny, ...(userLists.deny ?? [])])] } };
  },
  /**
   * Names the facts that the permissions probe and the init event must show for this profile.
   *
   * The init must report `request-review`, or a saved always-proceed or proceed-in-sandbox value,
   * the output schema and no agent. The probe must report SUCCESS without a model turn or a
   * conversation, and its global deny list must hold every deny rule of the overlay.
   *
   * @param {string} version - The agy version of the run.
   * @returns {{profile: string, version: string, init: {permissionModes: readonly string[], savedPermissionModes: readonly string[], schema: boolean, agent: null}, probe: {status: string, numTurns: number, conversationId: string, deny: readonly string[]}}} The expectations of the profile.
   */
  expectations: (version) => ({
    profile: 'review-read-only',
    version,
    init: { permissionModes: Object.freeze([FIXED.toolPermission]), savedPermissionModes: SAVED_PERMISSION_MODES, schema: true, agent: null },
    probe: { status: 'SUCCESS', numTurns: 0, conversationId: '', deny: FIXED.deny },
  }),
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
  argv: (runSpec) => [],
});
