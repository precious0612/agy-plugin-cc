// SPDX-License-Identifier: Apache-2.0
/** @file Takes the view of a project that the rights of a task give, for its run and for a later look whether that still is the same. */

import { homedir } from 'node:os';
import { takeView } from './project-view.mjs';
import { closedToAgents } from './user-rules.mjs';

/**
 * Takes the view of a task.
 *
 * @param {import('./submission.mjs').SealedForm} form - The sealed form.
 * @param {{target: string | null, env: Record<string, string | undefined>}} call - An empty private folder for the copy, or null to copy nothing; and the surrounding environment.
 * @returns {Promise<{ok: true, manifest: import('./project-view.mjs').ViewManifest, closed: readonly string[]} | import('./refusal.mjs').Refusal>} What the view holds, and the places that the user's own rules of agy close; or the refusal.
 */
export const viewFor = async ({ workspace, effective: { read }, named }, { target, env }) => {
  const rules = closedToAgents(env.HOME ?? homedir(), workspace);
  if (!rules.ok) return rules;
  const { closed } = rules;
  const view = await takeView(workspace, { read, named, extensions: false, closed }, { target, env });
  return view.ok ? { ok: true, manifest: view.manifest, closed } : view;
};
