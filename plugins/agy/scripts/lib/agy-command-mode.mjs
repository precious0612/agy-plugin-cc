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
 * Selects one mode for a read-only job from resolved paths and settings summaries.
 *
 * @param {{platform: string, version: string, toolPermission: string | null, workspace: string, tempRoots: (string | null)[], cacheRoots: (string | null)[], readUrlDeny: boolean, readUrlAsk: boolean}} inputs - Facts available after installation selection, with null for an unresolved root.
 * @returns {Readonly<{commandMode: 'denied' | 'sandboxed', commandModeReason: string | null}>} The decision, with a reason only when commands stay off.
 */
export const decideCommandMode = ({ platform, version, toolPermission, workspace, tempRoots, cacheRoots, readUrlDeny, readUrlAsk }) => {
  if (platform !== 'darwin') return denied('platform');
  if (!entryAtOrBelow(SANDBOX_SUPPORT, version)) return denied('version');
  if (toolPermission === 'always-proceed') return denied('saved_mode');
  if (overlaps(workspace, tempRoots)) return denied('location_temp');
  if (overlaps(workspace, cacheRoots)) return denied('location_cache');
  // WHY: a writable root that could not be resolved may still overlap the workspace.
  if (tempRoots.includes(null) || cacheRoots.includes(null)) return denied('location_unresolved');
  if (readUrlDeny || readUrlAsk) return denied('read_url_rule');
  return SANDBOXED;
};
