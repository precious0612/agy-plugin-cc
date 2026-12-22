// SPDX-License-Identifier: Apache-2.0
/** @file Builds permission notices from the preflight decision and run evidence, without effects. */

import { actionKindOf } from './agy-conflicts.mjs';

const notice = (id, params = {}) => Object.freeze({ id, params: Object.freeze(params) });
const COMMANDS_OFF = Object.freeze({
  platform: () => notice('commands_off_platform'),
  version: (job) => notice('commands_off_version', { version: job.installation?.version ?? null }),
  saved_mode: () => notice('commands_off_saved_mode'),
  location_temp: () => notice('commands_off_location', { location: 'temp' }),
  location_cache: () => notice('commands_off_location', { location: 'cache' }),
  location_unresolved: () => notice('commands_off_location_unresolved'),
  read_url_rule: () => notice('commands_off_rule'),
});

const isCommandApproval = (denial) =>
  denial.kind === 'approval_unavailable' && ['command', 'unsandboxed'].includes(actionKindOf(denial));

/**
 * Lists permission notices for a review, gate or rescue without affecting its outcome.
 *
 * @param {import('./outcome.mjs').ClassifyInput} input - The job and run facts.
 * @param {boolean} readOnly - Whether the job uses a read-only profile.
 * @returns {import('./outcome.mjs').Notice[]} The permission notices, each at most once.
 */
export const permissionNotices = ({ jobFacts, runFacts: run }, readOnly) => {
  const job = jobFacts ?? {};
  const denied = readOnly && job.commandMode === 'denied';
  const off = denied && Object.hasOwn(COMMANDS_OFF, job.commandModeReason) ? COMMANDS_OFF[job.commandModeReason](job) : null;
  const beforePrompt = run?.promptSent === false;
  // WHY: a mode mismatch is a stop only when the init check prevented prompt delivery.
  const modeStop = beforePrompt && run.pluginStop?.reason === 'init_check' &&
    run.confirmation?.problems?.some(({ fact }) => fact === 'init.permission_mode');
  const saved = run?.confirmation?.ok ? run.confirmation.savedPermission : null;
  return [
    ...(off ? [off] : []),
    ...(modeStop ? [notice('stopped_mode', { value: job.reportedPermissionMode ?? null, expected: job.expectedPermissionMode ?? null })] : []),
    ...(job.binaryChanged && (!run || beforePrompt) ? [notice('stopped_binary')] : []),
    ...(readOnly && job.commandMode === 'sandboxed' && job.reportedPermissionMode === 'proceed-in-sandbox' &&
      run?.denials?.some(isCommandApproval) ? [notice('command_approval_unavailable')] : []),
    ...(denied && ['always-proceed', 'proceed-in-sandbox'].includes(saved) ? [notice('saved_permission_accepted', { value: saved })] : []),
  ];
};
