// SPDX-License-Identifier: Apache-2.0
/** @file Judges the facts of the permissions probe and of the init event against the expectations of a profile, without effects. */

import { reviewProfile } from './agy-profiles-review.mjs';
import { seedProfile } from './agy-profiles-seed.mjs';
import { taskReadOnlyProfile, taskWriteProfile } from './agy-profiles-task.mjs';
import { ruleSummary } from './agy-tools.mjs';

/**
 * The verdict of a profile confirmation.
 *
 * @typedef {object} Confirmation
 * @property {boolean} ok - Whether every fact meets the expectations.
 * @property {{fact: string, expected: unknown, found: unknown}[]} problems - The facts that contradict the profile or cannot be read.
 * @property {'strict' | 'always-proceed' | 'proceed-in-sandbox' | null} savedPermission - A saved permission value that init reports, for K4.
 */

const PARTS = Object.freeze({
  [reviewProfile.name]: reviewProfile,
  [taskWriteProfile.name]: taskWriteProfile,
  [taskReadOnlyProfile.name]: taskReadOnlyProfile,
  [seedProfile.name]: seedProfile,
});
const SAVED_VALUES = new Set(['strict', 'always-proceed', 'proceed-in-sandbox']);

const problem = (fact, expected, found) => ({ fact, expected, found });

/**
 * Reads the init expectations of a profile part in one form.
 *
 * The review part names its permitted and saved modes directly. The task and seed parts name one
 * expected mode, the saved modes that they accept and whether a schema or an agent may appear; a
 * denied read-only task accepts the same saved modes as a denied review. A write task names no mode
 * and runs under the mode of the user.
 *
 * @param {object} part - The expectations of a profile part for one agy version.
 * @returns {{ownMode?: boolean, permissionModes: readonly string[], savedPermissionModes: readonly string[], schema: boolean, schemaAbsent: boolean, agent: null}} The init expectations.
 */
const initExpectations = (part) =>
  part.init ?? {
    ownMode: part.permissionMode === null,
    permissionModes: part.permissionMode ? [part.permissionMode] : [],
    savedPermissionModes: part.acceptedModes ?? [],
    schema: false,
    schemaAbsent: part.schemaAbsent === true,
    agent: null,
  };

/**
 * Reads the probe expectations of a profile part in one form, or null for a part without a probe.
 *
 * @param {object} part - The expectations of a profile part for one agy version.
 * @returns {{status: string, numTurns: number, conversationId: string, deny: readonly string[]} | null} The probe expectations.
 */
const probeExpectations = (part) => {
  if (!part.probe) return null;
  if (!part.probe.envelope) return part.probe;
  const { envelope, fixedDenyRules } = part.probe;
  return { status: String(envelope.status).toUpperCase(), numTurns: envelope.numTurns, conversationId: envelope.conversationId, deny: fixedDenyRules };
};

/**
 * Resolves the expectations of a confirmation: a resolved record passes through, and an init-check record names its profile.
 *
 * @param {object} expectations - The resolved expectations, or the init-check record `{profile, cwd, schema, conversationId, commandMode}` of a kind.
 * @param {Partial<import('./backend.mjs').RunSpec>} runSpec - The RunSpec, for its profile and the version of its spawn.
 * @returns {{profile: string, init: object, probe: object | null, check: object}} The expectations with the profile name and the init-check record.
 */
const resolve = (expectations, runSpec) => {
  const profile = expectations?.profile ?? expectations?.check?.profile ?? runSpec?.permissionProfile;
  if (expectations?.init || expectations?.probe) return { ...expectations, profile, check: expectations.check ?? {} };
  if (!Object.hasOwn(PARTS, profile)) throw new Error(`The permission profile ${profile} is not available.`);
  const version = runSpec?.spawn?.version ?? runSpec?.installation?.version ?? runSpec?.probeFacts?.version ?? 'unknown';
  const part = PARTS[profile].expectations(version, { commandMode: expectations?.commandMode });
  return { profile, init: initExpectations(part), probe: probeExpectations(part), check: expectations ?? {} };
};

const sameIdentity = (left, right) =>
  Boolean(left && right) && left.size === right.size && left.mtimeMs === right.mtimeMs && left.dev === right.dev && left.ino === right.ino;

// WHY: A rule outside the overlay can widen a read-only run. A web grant can open the network to sandboxed commands.
const extraRules = (fact, allowedAction, expected, found = []) => {
  const wanted = new Set((expected ?? []).map((rule) => rule.trim()));
  return found.every((rule) => ruleSummary(rule).action === allowedAction && wanted.has(rule.trim()))
    ? [] : [problem(fact, 'no rule beyond the overlay list', 'further global rules')];
};

const isUnsandboxed = (rule) => ruleSummary(rule).action === 'unsandboxed';

const probeProblems = (expected, facts, profile) => {
  if (facts.missedBound) return [problem('probe.result', 'a probe result within the bound', 'no probe result within the bound')];
  if (!facts.readable) return [problem('probe.output', 'readable probe output', 'unreadable probe output')];
  const wanted = facts.ordinaryDeny ?? facts.expectedDeny ?? expected.deny ?? [];
  const reportedDeny = facts.globalDeny ?? [];
  const found = new Set(reportedDeny);
  // WHY: Accounts that ignore this action omit it everywhere. Any reported rule for it means the overlay must deny it.
  const supportsUnsandboxed = reportedDeny.some(isUnsandboxed) || (facts.rules ?? []).some(({ rule }) => isUnsandboxed(rule));
  const missing = wanted.filter((rule) => !found.has(rule) && (supportsUnsandboxed || !isUnsandboxed(rule)));
  return [
    ...(facts.exit && (facts.exit.code !== 0 || facts.exit.signal) ? [problem('probe.exit', 0, facts.exit.signal ?? facts.exit.code)] : []),
    ...(String(facts.status ?? '').toUpperCase() === expected.status ? [] : [problem('probe.status', expected.status, facts.status ?? null)]),
    ...(facts.numTurns === expected.numTurns ? [] : [problem('probe.num_turns', expected.numTurns, facts.numTurns ?? null)]),
    ...((facts.conversationId ?? '') === expected.conversationId ? [] : [problem('probe.conversation_id', 'empty', 'a conversation id')]),
    ...(profile === seedProfile.name ? [] : [
      ...extraRules('probe.global_allow', 'read_url', facts.expectedAllow, facts.globalAllow),
      ...extraRules('probe.global_ask', null, facts.expectedAsk, facts.globalAsk),
    ]),
    ...(missing.length === 0 ? [] : [problem('probe.global_deny', missing, 'rules missing from the global deny list')]),
  ];
};

const modeVerdict = (expected, mode) => {
  if (expected.ownMode) {
    return mode === 'strict' ? { problems: [problem('init.permission_mode', 'a mode other than strict', mode)], savedPermission: mode } : { problems: [], savedPermission: null };
  }
  if (expected.permissionModes.includes(mode)) return { problems: [], savedPermission: null };
  if (expected.savedPermissionModes.includes(mode)) return { problems: [], savedPermission: mode };
  return {
    problems: [problem('init.permission_mode', expected.permissionModes[0], mode ?? null)],
    savedPermission: SAVED_VALUES.has(mode) ? mode : null,
  };
};

const initVerdict = (expected, check, init, runSpec) => {
  if (!init) return { problems: [problem('init', 'an init event', null)], savedPermission: null };
  const cwd = check.cwd ?? runSpec?.cwd ?? null;
  const schema = check.schema ?? expected.schema;
  const conversation = check.conversationId ?? null;
  const mode = modeVerdict(expected, init.permissionMode);
  const problems = [
    ...(cwd !== null && init.cwd !== cwd ? [problem('init.cwd', 'the real path of the repository root', 'another folder')] : []),
    ...mode.problems,
    ...(schema && !init.schemaAccepted ? [problem('init.json_schema', 'present', 'absent')] : []),
    ...((check.schemaAbsent ?? expected.schemaAbsent) && init.schemaAccepted ? [problem('init.json_schema', 'absent', 'present')] : []),
    ...(conversation !== null && init.conversationId !== conversation ? [problem('init.conversation_id', 'the conversation of the follow-up', 'another conversation')] : []),
    ...(init.agent ? [problem('init.agent', 'absent', 'an agent')] : []),
  ];
  // WHY: K4 reads the saved value of a stopped run, so an accepted saved value counts only when nothing else stopped the run.
  const savedPermission = mode.problems.length > 0 || problems.length === 0 ? mode.savedPermission : null;
  return { problems, savedPermission };
};

const identityProblems = (probeFacts, runSpec) => [
  ...(runSpec?.spawn?.version === 'unknown' ? [problem('identity', 'an unchanged binary during the spawn', 'a changed binary')] : []),
  ...(probeFacts?.identity && runSpec?.spawn?.identity && !sameIdentity(probeFacts.identity, runSpec.spawn.identity)
    ? [problem('identity', 'the binary of the probe spawn', 'another binary')]
    : []),
];

/**
 * Confirms the permissions probe of a run before its review process starts.
 *
 * @param {object} expectations - The expectations of the profile, or the init-check record that names the profile.
 * @param {object} probeFacts - The parsed facts of the permissions probe.
 * @param {Partial<import('./backend.mjs').RunSpec>} runSpec - The RunSpec, for its profile.
 * @returns {Confirmation} The verdict of the probe alone.
 * @throws {Error} When the profile does not exist or has no permissions probe.
 */
export const confirmProbe = (expectations, probeFacts, runSpec) => {
  const resolved = resolve(expectations, runSpec);
  if (!resolved.probe) throw new Error('The permission profile has no permissions probe.');
  const problems = probeProblems(resolved.probe, probeFacts, resolved.profile);
  return { ok: problems.length === 0, problems, savedPermission: null };
};

/**
 * Confirms a profile from the probe facts and the init facts of one run.
 *
 * The verdict passes only when the probe facts, when present, meet the probe expectations, the
 * init event reports the expected working folder, a permitted permission mode, the output schema
 * that the profile sends or no schema for a profile that sends none, the conversation of a
 * follow-up and no agent, and the binary of the review spawn equals the binary of the probe spawn.
 * A denied read-only job or seed accepts saved always-proceed and proceed-in-sandbox values. A
 * saved value that the profile does not accept fails and is recorded for K4.
 *
 * @param {object} expectations - The expectations of the profile for the agy version, or the init-check record `{profile, cwd, schema, conversationId, commandMode}` of the kind.
 * @param {object | null} probeFacts - The parsed facts of the permissions probe, or null for a run without a probe.
 * @param {object | null} initFacts - The init event of the run, or null when none arrived.
 * @param {import('./backend.mjs').RunSpec} runSpec - The RunSpec, for its cwd, conversation and profile.
 * @returns {Confirmation} The verdict.
 * @throws {Error} When the profile does not exist.
 */
export const confirm = (expectations, probeFacts, initFacts, runSpec) => {
  const resolved = resolve(expectations, runSpec);
  const init = initVerdict(resolved.init, resolved.check, initFacts, runSpec);
  const problems = [...(probeFacts && resolved.probe ? probeProblems(resolved.probe, probeFacts, resolved.profile) : []), ...init.problems, ...identityProblems(probeFacts, runSpec)];
  return { ok: problems.length === 0, problems, savedPermission: init.savedPermission };
};
