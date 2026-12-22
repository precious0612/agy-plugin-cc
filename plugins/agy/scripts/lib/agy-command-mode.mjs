// SPDX-License-Identifier: Apache-2.0
/** @file Decides whether read-only shell commands are available and names the first condition that prevents them. */

import { entryAtOrBelow } from './agy-profiles-task.mjs';

// WHY: commands stay denied on older versions because terminal sandbox write protection is confirmed only from this version onward.
const SANDBOX_SUPPORT = Object.freeze({ '1.5.32': true });
const inside = (path, roots) => roots.some((root) => path === root || path.startsWith(root.endsWith('/') ? root : `${root}/`));

/**
 * Selects one mode for a read-only job from resolved paths and settings summaries.
 *
 * @param {{platform: string, version: string, toolPermission: string | null, workspace: string, tempRoots: string[], cacheRoots: string[], readUrlDeny: boolean, readUrlAsk: boolean}} inputs - Facts available after installation selection.
 * @returns {Readonly<{commandMode: 'denied' | 'sandboxed', commandModeReason: string | null}>} The decision, with a reason only when commands stay off.
 */
export const decideCommandMode = ({ platform, version, toolPermission, workspace, tempRoots, cacheRoots, readUrlDeny, readUrlAsk }) => {
  const denied = (commandModeReason) => Object.freeze({ commandMode: 'denied', commandModeReason });
  if (platform !== 'darwin') return denied('platform');
  if (!entryAtOrBelow(SANDBOX_SUPPORT, version)) return denied('version');
  if (toolPermission === 'always-proceed') return denied('saved_mode');
  if (inside(workspace, tempRoots)) return denied('location_temp');
  if (inside(workspace, cacheRoots)) return denied('location_cache');
  if (readUrlDeny || readUrlAsk) return denied('read_url_rule');
  return Object.freeze({ commandMode: 'sandboxed', commandModeReason: null });
};
