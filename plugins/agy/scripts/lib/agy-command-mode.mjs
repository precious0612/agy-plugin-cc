// SPDX-License-Identifier: Apache-2.0
/** @file Decides whether read-only shell commands are available and names the first condition that prevents them. */

import { entryAtOrBelow } from './agy-profiles-task.mjs';
import { ruleSummary } from './agy-tools.mjs';

// WHY: commands stay denied on older versions because terminal sandbox write protection is confirmed only from this version onward.
const SANDBOX_SUPPORT = Object.freeze({ '1.5.32': true });
const inside = (path, root) => path === root || path.startsWith(root === '/' ? root : `${root}/`);
const overlaps = (workspace, roots) => roots.some((root) =>
  root !== null && (inside(workspace, root) || inside(root, workspace)));

const denied = (commandModeReason) => Object.freeze({ commandMode: 'denied', commandModeReason });
const SANDBOXED = Object.freeze({ commandMode: 'sandboxed', commandModeReason: null });

/**
 * Restricts a sandboxed job when any effective scope limits URL reads.
 *
 * @param {import('./backend-print-probe.mjs').ProbeFacts['rules']} rules - Confirmed permission entries across scopes.
 * @returns {ReturnType<typeof decideCommandMode>} The final command policy.
 */
export const commandModeForRules = (rules) =>
  rules.some(({ kind, rule }) => (kind === 'deny' || kind === 'ask') && ruleSummary(rule).action === 'read_url')
    ? denied('read_url_rule') : SANDBOXED;

/**
 * Checks the command policy of a probe after the ordinary profile checks pass.
 *
 * @param {import('./backend-print-probe.mjs').ProbeFacts['rules']} rules - Effective rules across scopes.
 * @param {{storedCommands: readonly string[], projectPermissions: boolean, sharedPermissions?: boolean, scopes?: string[], globalDeny?: string[], extraCommandDeny?: readonly string[]}} inputs - The stored commands, scope evidence and any selective denies.
 * @returns {ReturnType<typeof decideCommandMode>} The first reason to switch off commands, if any.
 */
export const commandModeForProbe = (rules, { storedCommands, projectPermissions, sharedPermissions, scopes = [], globalDeny = [], extraCommandDeny = [] }) => {
  if (sharedPermissions && !scopes.includes('shared')) return denied('shared_permissions_missing');
  if (storedCommands.some((rule) => ruleSummary(rule).targetsAll)) return denied('stored_command_wildcard');
  if (rules.some(({ scope, kind, rule }) => scope !== 'global' && kind === 'allow' &&
    /^command/i.test(rule.trim()) && ruleSummary(rule).action !== 'command')) return denied('stored_command_unclear');
  const policy = commandModeForRules(rules);
  if (policy.commandMode === 'denied') return policy;
  if (projectPermissions && !scopes.includes('project')) return denied('project_permissions_missing');
  if (extraCommandDeny.length > 0) {
    const found = new Set(globalDeny);
    if (extraCommandDeny.some((rule) => !found.has(rule))) return denied('stored_command_deny_missing');
    const first = new Set(extraCommandDeny);
    if (storedCommands.some((rule) => !first.has(rule))) return denied('stored_command_new');
  }
  return SANDBOXED;
};

const PLAIN_NAME = /^[A-Za-z0-9][A-Za-z0-9._+-]*$/;
const SEPARATOR = /[/\\]/;

/**
 * Names a stored command permission without reporting an argument, directory or pattern.
 *
 * @param {string} rule - The confirmed native command rule.
 * @returns {string} A plain command name, pattern or other.
 */
export const commandRuleLabel = (rule) => {
  const target = /^command\((.*)\)$/s.exec(rule.trim())?.[1].trim() ?? '';
  if (target.startsWith('regex:')) return 'pattern';
  const [first] = target.split(/\s+/, 1);
  if (PLAIN_NAME.test(first)) return first;
  if (first === target && SEPARATOR.test(first) && !first.includes('=')) {
    const name = first.split(SEPARATOR).at(-1);
    if (PLAIN_NAME.test(name)) return name;
  }
  return 'other';
};

/**
 * Selects one mode for a read-only job from resolved paths and settings summaries.
 *
 * @param {{platform: string, version: string, toolPermission: string | null, workspace: string, tempRoots: (string | null)[], cacheRoots: (string | null)[], readUrlDeny: boolean, readUrlAsk: boolean}} inputs - Facts available after installation selection, with null for an unresolved root.
 * @returns {Readonly<{commandMode: 'denied' | 'sandboxed', commandModeReason: string | null}>} The decision, with a reason only when commands stay off.
 */
export const decideCommandMode = ({ platform, version, toolPermission, workspace, tempRoots, cacheRoots, readUrlDeny, readUrlAsk }) => {
  if (platform !== 'darwin') return denied('platform');
  if (!entryAtOrBelow(SANDBOX_SUPPORT, version)) return denied('version');
  // WHY: only this saved value makes agy itself run commands unasked and inside its sandbox; the plugin adds no such grant.
  if (toolPermission !== 'proceed-in-sandbox') return denied('saved_mode');
  if (overlaps(workspace, tempRoots)) return denied('location_temp');
  if (overlaps(workspace, cacheRoots)) return denied('location_cache');
  // WHY: a writable root that could not be resolved may still overlap the workspace.
  if (tempRoots.includes(null) || cacheRoots.includes(null)) return denied('location_unresolved');
  if (readUrlDeny || readUrlAsk) return denied('read_url_rule');
  return SANDBOXED;
};
