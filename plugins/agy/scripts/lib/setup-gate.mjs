// SPDX-License-Identifier: Apache-2.0
/** @file Applies the review-gate flags of the setup command to the gate files of one workspace. */

import { markOf, takeMark } from './gate-window.mjs';
import { createMark, readConfig, removeGate, writeConfig, writeGate } from './state-gate.mjs';
import { SCHEMA_VERSION, ensureWorkspace, isSessionId } from './state.mjs';

/** Whether the setup handler dispatches the gate flags to this module; the owning package sets it once the flags are implemented. */
export const ACTIVE = true;

/** The argv grammar part of the gate flags, which the setup handler merges into its own grammar. */
export const GATE_GRAMMAR = Object.freeze({
  values: Object.freeze({ 'review-gate-failure': Object.freeze(['block', 'allow']) }),
  flags: Object.freeze(['enable-review-gate', 'disable-review-gate']),
});

/**
 * The gate flags of one setup call, as the parsed argv names them.
 *
 * `enable-review-gate` turns the gate of this workspace on, `disable-review-gate` turns it off,
 * and `review-gate-failure` sets the failure policy of this workspace.
 *
 * @typedef {{'enable-review-gate'?: boolean, 'disable-review-gate'?: boolean, 'review-gate-failure'?: 'block' | 'allow'}} GateFlags
 */

/**
 * The facts that the setup handler gathers before it applies the gate flags.
 *
 * @typedef {object} GateSetupContext
 * @property {string} stateRoot - The opened, writable state root; setup runs outside the Claude Code sandbox.
 * @property {{root: string, key: string}} workspace - The workspace of the call.
 * @property {boolean} gitRoot - Whether the workspace root holds a git repository.
 * @property {boolean} stateRootInside - Whether the workspace root contains the state root.
 * @property {string} sessionId - The session of the setup call, whose next turn mark the enable takes.
 * @property {boolean} hooksActive - Whether a start record of the session exists, readiness check R12.
 * @property {import('./readiness-gate.mjs').CoveringGrant[]} grants - The covering grants of readiness check R21.
 * @property {string} disclosureVersion - The version of the gate disclosure that setup prints.
 * @property {string} now - The call time, ISO 8601; it becomes the enable time.
 */

/**
 * The refusal of `--enable-review-gate`.
 *
 * @typedef {object} GateRefusal
 * @property {'hooks_inactive' | 'covering_grant' | 'no_git_root' | 'state_root_in_workspace'} reason - The refusal case.
 * @property {string[]} sources - The covering grants by source for `covering_grant`; empty otherwise.
 */

/**
 * What the gate flags changed, for the setup report and the gate disclosure.
 *
 * @typedef {object} GateSetupResult
 * @property {{type: 'usage_error', message: string} | null} usageError - The usage error of both flags of a pair, or null.
 * @property {GateRefusal | null} refusal - The refusal of an enable, or null.
 * @property {'enabled' | 'disabled' | 'unchanged'} gate - The effect on `gate.json`.
 * @property {'block' | 'allow' | null} policyWritten - The failure policy that this call wrote to `config.json`, or null.
 * @property {number | null} markNumber - The number of the turn mark that the enable took, or null.
 * @property {{workspaceRoot: string, failurePolicy: 'block' | 'allow', version: string} | null} disclosure - The facts of the gate disclosure to print after an enable, or null.
 * @property {string[]} actionsTaken - The fixed labels of the writes, for the JSON report.
 */

/** The time budget of the turn mark that an enable takes, in milliseconds. */
const ENABLE_MARK_BUDGET_MS = 30_000;

const usage = (message) => ({ type: 'usage_error', message });

const result = (fields) => ({
  usageError: null,
  refusal: null,
  gate: 'unchanged',
  policyWritten: null,
  markNumber: null,
  disclosure: null,
  actionsTaken: [],
  ...fields,
});

/**
 * Names the first refusal case of an enable, in the fixed order of the cases.
 *
 * @param {GateSetupContext} context - The facts of the call.
 * @returns {GateRefusal | null} The refusal, or null when the enable may proceed.
 */
export const enableRefusal = (context) => {
  if (!context.hooksActive) return { reason: 'hooks_inactive', sources: [] };
  if (context.grants.length > 0) return { reason: 'covering_grant', sources: [...new Set(context.grants.map((grant) => grant.source))] };
  if (!context.gitRoot) return { reason: 'no_git_root', sources: [] };
  if (context.stateRootInside) return { reason: 'state_root_in_workspace', sources: [] };
  return null;
};

const currentPolicy = (context, written) => {
  if (written) return written;
  const read = readConfig(context.stateRoot, context.workspace.key);
  return read.status === 'valid' ? read.value.failurePolicy : 'block';
};

/**
 * Applies the gate flags of one setup call.
 *
 * Both flags of a pair are a usage error. `--enable-review-gate` refuses in four cases: hooks
 * inactive in the session, a covering grant, no git root, and a workspace that contains the state
 * root. A refused enable writes no file. An enable writes `gate.json` whole with the enable time
 * and the disclosure version, then takes the next turn mark of the setup session. A disable
 * removes `gate.json`. The policy flag writes `config.json` whole without a prior read.
 *
 * @param {GateFlags} flags - The gate flags of the parsed argv.
 * @param {GateSetupContext} context - The facts of the call.
 * @returns {Promise<GateSetupResult>} What changed, the refusal or the usage error.
 * @throws {Error} When a gate file cannot be written.
 */
export const applyGateFlags = async (flags, context) => {
  const enable = Boolean(flags['enable-review-gate']);
  const disable = Boolean(flags['disable-review-gate']);
  const policy = flags['review-gate-failure'];
  if (enable && disable) return result({ usageError: usage('Pass --enable-review-gate or --disable-review-gate, not both.') });
  if (policy !== undefined && policy !== 'block' && policy !== 'allow') return result({ usageError: usage('--review-gate-failure takes block or allow.') });
  const refusal = enable ? enableRefusal(context) : null;
  if (refusal) return result({ refusal });
  const key = context.workspace.key;
  if (policy) writeConfig(context.stateRoot, key, { schemaVersion: SCHEMA_VERSION, failurePolicy: policy });
  const policyActions = policy ? ['failure_policy_written'] : [];
  if (disable) {
    const removed = removeGate(context.stateRoot, key);
    return result({ gate: removed ? 'disabled' : 'unchanged', policyWritten: policy ?? null, actionsTaken: [...policyActions, ...(removed ? ['gate_disabled'] : [])] });
  }
  if (!enable) return result({ policyWritten: policy ?? null, actionsTaken: policyActions });
  ensureWorkspace(context.stateRoot, context.workspace);
  writeGate(context.stateRoot, key, { schemaVersion: SCHEMA_VERSION, enabledAt: context.now, disclosureVersion: context.disclosureVersion });
  const taken = isSessionId(context.sessionId ?? '') ? await takeMark(context.workspace.root, ENABLE_MARK_BUDGET_MS) : { ok: false };
  const markNumber = taken.ok ? createMark(context.stateRoot, key, context.sessionId, markOf(taken.snapshot, context.now, 'setup')) : null;
  return result({
    gate: 'enabled',
    policyWritten: policy ?? null,
    markNumber,
    disclosure: { workspaceRoot: context.workspace.root, failurePolicy: currentPolicy(context, policy), version: context.disclosureVersion },
    actionsTaken: [...policyActions, 'gate_enabled', ...(markNumber === null ? [] : ['turn_mark_taken'])],
  });
};
