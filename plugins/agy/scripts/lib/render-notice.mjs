// SPDX-License-Identifier: Apache-2.0
/** @file Formats classification notices as plugin text with checked parameters, without effects. */

import { candidateNoticeText } from './render-inherited.mjs';
import { LIMITS, oneLine } from './render-text.mjs';

const MODES = Object.freeze(['request-review', 'proceed-in-sandbox', 'always-proceed', 'strict']);
const mode = (value) => MODES.includes(value) ? value : 'other';
const VERSION = /^\d+(?:\.\d+)*(?:-[A-Za-z0-9.-]+)?$/;
const version = (value) => typeof value === 'string' && value.length <= 32 && VERSION.test(value) ? value : 'unknown';
const LOCATIONS = Object.freeze({ temp: 'temporary', cache: 'build-cache' });
const location = (value) => typeof value === 'string' && Object.hasOwn(LOCATIONS, value) ? LOCATIONS[value] : 'temporary or build-cache';

const commandLabel = (value) => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._+-]*$/.test(value) ? value : 'other';
const blockedCommands = ({ count, labels }) => {
  if (!Number.isSafeInteger(count) || count < 1 || !Array.isArray(labels) || labels.length !== count) return null;
  const unique = [...new Set(labels.map(commandLabel))];
  if (count === 1) return `agy has 1 stored permission that lets a command run outside its sandbox: ${unique[0]}. This read-only job blocked that command, inside the sandbox too.`;
  const list = unique.slice(0, 10).join(', ');
  const more = unique.length > 10 ? `, and ${unique.length - 10} more` : '';
  return `agy has ${count} stored permissions that let commands run outside its sandbox: ${list}${more}. This read-only job blocked these commands, inside the sandbox too.`;
};

const PERMISSION_TEXT = Object.freeze({
  commands_off_platform: () => "Commands stay off in this read-only job, because the plugin uses agy's sandbox for read-only jobs on macOS only.",
  commands_off_version: (p) => `Commands stay off in this read-only job, because agy ${version(p.version)} is older than 1.5.32.`,
  commands_off_saved_mode: () => 'Commands stay off in this read-only job, because your saved agy Tool Permission is not proceed-in-sandbox, and the plugin adds no permission of its own.',
  commands_off_location: (p) => `Commands stay off in this read-only job, because the workspace lies in or contains a ${location(p.location)} folder that agy's sandbox lets commands write.`,
  commands_off_location_unresolved: () => "Commands stay off in this read-only job, because the plugin cannot resolve a temporary or build-cache folder that agy's sandbox lets commands write.",
  commands_off_rule: () => 'Commands stay off in this read-only job, because the plugin cannot show that your read_url deny or ask rules bind sandboxed commands.',
  commands_off_stored_wildcard: () => 'Commands stay off in this read-only job because a stored permission allows every command.',
  commands_off_stored_unclear: () => 'Commands stay off in this read-only job because the plugin could not read the form of a stored command permission.',
  commands_off_project_permissions: () => 'Commands stay off in this read-only job because the permission check did not show the project permissions.',
  commands_off_shared_permissions: () => 'Commands stay off in this read-only job because the permission check did not show the shared permissions of agy.',
  commands_off_stored_deny_missing: () => 'Commands stay off in this read-only job because the permission check did not confirm all the stored command blocks.',
  commands_off_stored_new: () => 'Commands stay off in this read-only job because another stored command permission appeared during the permission check.',
  stored_commands_blocked: blockedCommands,
  stopped_mode: (p) => `agy reported Tool Permission ${mode(p.value)}${p.expected === null ? '' : ` instead of ${mode(p.expected)}`}, so the job stopped before its prompt.`,
  stopped_binary: () => 'The agy binary changed after the plugin checked it, so the job stopped before its prompt.',
  command_approval_unavailable: () => 'agy asked for approval to run a command, which a read-only job cannot give.',
  saved_permission_accepted: (p) => `agy used your saved Tool Permission ${mode(p.value)}; the plugin denied commands and agy's write tools for this run.`,
});

/** The fixed set of permission notice ids that can appear in a gate Stop message. */
export const PERMISSION_NOTICE_IDS = Object.freeze(Object.keys(PERMISSION_TEXT));

// WHY: a notice parameter may name an agy version, whose dots carry no markup.
const CHECKED_VALUE = /^[a-z0-9._-]{1,64}$/;
/**
 * Checks a review diagnostic token without changing the accepted numeric and identifier forms.
 *
 * @param {unknown} value - The diagnostic field.
 * @returns {string} The checked token or the fixed fallback.
 */
export const checkedToken = (value) => (typeof value === 'number' || (typeof value === 'string' && CHECKED_VALUE.test(value)) ? String(value) : 'other');
const REVIEW_TEXT = Object.freeze({
  drift: (p) => `The repository changed during the review: ${checkedToken(p.added)} added, ${checkedToken(p.removed)} removed and ${checkedToken(p.modified)} modified entries.`,
  drift_partial: () => 'The drift check is partial, because the repository holds more entries than the listing budget.',
  dirty_branch_review: () => 'The working tree had uncommitted changes during this branch review, so files that agy read can differ from the pinned head commit.',
  decode_failures: (p) => `${checkedToken(p.count)} output lines of agy did not decode.`,
  unknown_events: (p) => `${checkedToken(p.count)} output events of agy have an unknown type.`,
  unknown_stderr_lines: (p) => `${checkedToken(p.count)} stderr lines of agy match no known form.`,
  other_tool_error: (p) => `The tool ${checkedToken(p.tool)} reported ${checkedToken(p.count)} errors.`,
  unclassified_tool: (p) => `The tool ${checkedToken(p.tool)} is not in the tool table and ran ${checkedToken(p.count)} steps.`,
  schema_echo_differs: () => 'The schema that agy echoed differs from the schema that the run sent.',
  structured_output_missing: () => 'The review came from the response text, because agy returned no structured output.',
  location: (p) => `${checkedToken(p.unknownPaths)} findings name no path of the repository or the diff, and ${checkedToken(p.lineOrder)} findings end before they start.`,
  input_stubs: (p) => `${checkedToken(p.count)} patches exceeded the context budget and stayed out of the review input.`,
  input_skipped: (p) => `${checkedToken(p.count)} untracked entries stayed out of the inline text; they stay readable in the repository.`,
  git_protection_missing: (p) => `The installed git lacks the protection ${checkedToken(p.protection)}.`,
});

const TASK_TEXT = Object.freeze({
  outside_read: (p) => `agy read ${p.count} file(s) outside the workspace root.`,
  unknown_tool: (p) => {
    const summary = `agy used ${p.count} step(s) of tools that the plugin does not classify`;
    const tools = p.tools ? `: ${p.tools}` : '';
    return `${summary}${tools}.`;
  },
  fanout: (p) => `agy started ${p.count} subagent step(s); the plugin tracks no change that a subagent makes outside the workspace root.`,
  outside_write: (p) => `agy wrote ${p.count} file(s) outside the workspace root; the list marks them outside.`,
  overlaps: (p) => `${p.count} file(s) changed again after agy wrote them; the list above names them.`,
  other_changes: (p) => `${p.count} other workspace path(s) changed during the job; a job command, a hook, Claude or you may have changed them.`,
  drift_unavailable: () => 'The plugin could not compare the workspace before and after the job, so the list of other changes can be incomplete.',
  census_unavailable: () => 'The run reported no tool steps, so the plugin cannot list the files that agy wrote.',
  resume_notice: () => 'agy reported at the start of the resumed turn that it stopped earlier subagents or background tasks.',
  version_changed: (p) => `The conversation continued under agy ${p.after}; the previous job ran agy ${p.before}.`,
  second_driver: () => 'agy reported that another agy session uses this conversation too.',
  resume_unavailable: () => 'The workspace path holds a line break or a control character, or it is too long, so no resume line is shown.',
});

// WHY: a rescue and a review report the same gaps in what the plugin could read, in the same words.
const SHARED_TEXT = Object.freeze(['other_tool_error', 'decode_failures', 'unknown_events', 'unknown_stderr_lines']);

const cleanTaskParams = (params) => Object.fromEntries(
  Object.entries(params).map(([key, value]) => [key, oneLine(value, LIMITS.line)]),
);

/**
 * Renders one plugin notice, keeping the established task and review forms for diagnostic notices.
 *
 * @param {import('./outcome.mjs').Notice} entry - The stored notice id and its parameters.
 * @param {'review' | 'task' | 'gate'} kind - The view that displays the notice.
 * @returns {string | null} The notice text, or null when the view cannot display the entry.
 */
export const renderNotice = (entry, kind) => {
  if (typeof entry?.id !== 'string') return null;
  const candidate = candidateNoticeText(entry);
  if (candidate) return candidate;
  const params = entry.params ?? {};
  if (typeof params !== 'object' || Array.isArray(params)) return null;
  if (Object.hasOwn(PERMISSION_TEXT, entry.id)) return PERMISSION_TEXT[entry.id](params);
  if (kind === 'gate') return null;
  if ((kind === 'review' || SHARED_TEXT.includes(entry.id)) && Object.hasOwn(REVIEW_TEXT, entry.id)) return REVIEW_TEXT[entry.id](params);
  if (kind === 'task') {
    const cleaned = cleanTaskParams(params);
    if (Object.hasOwn(TASK_TEXT, entry.id)) return TASK_TEXT[entry.id](cleaned);
    const detail = Object.entries(cleaned).map(([key, value]) => `${key} ${value}`);
    return [oneLine(entry.id, LIMITS.line), ...detail].join('; ');
  }
  const detail = Object.entries(params).map(([key, value]) => `${checkedToken(key)} ${checkedToken(value)}`);
  const id = checkedToken(entry.id);
  const suffix = detail.length > 0 ? `: ${detail.join(', ')}` : '';
  return `Notice ${id}${suffix}.`;
};
