// SPDX-License-Identifier: Apache-2.0
/** @file Runs the preflight of one job before its prompt is built: inventory, conflict facts, inheritance record, installation, command mode and transport choice. */

import { realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import process from 'node:process';
import { commandModeForProbe, decideCommandMode } from './agy-command-mode.mjs';
import { agyEnv } from './agy-env.mjs';
import * as conflicts from './agy-conflicts.mjs';
import { inventory as readInventory } from './agy-inventory.mjs';
import { PROFILES, hasProfile } from './agy-profiles.mjs';
import { ruleSummary } from './agy-tools.mjs';
import { CAPABILITIES, pickInstallation } from './backend-print.mjs';
import { homeOf, isOwnOutputPath, resolveOutputReadPath, SYSTEM_PORTS } from './review-read-paths.mjs';
import { createExclusive } from './state.mjs';
import { choose, needs } from './transport-choice.mjs';

/** Whether the worker runs this preflight before the spawn; the owning package sets it once the preflight is implemented. */
export const ACTIVE = true;

/**
 * The values that the chosen transport pins for a run. The worker records them in `state.json`; `inherited.json` holds saved values only.
 *
 * @typedef {object} PinnedValues
 * @property {string | null} agentMode - The agentMode of the overlay, `""`; null for a write task, which has no overlay.
 * @property {'request-review' | 'proceed-in-sandbox' | null} toolPermission - The toolPermission of the overlay; proceed-in-sandbox with the sandbox flag; null without an overlay.
 * @property {boolean | null} allowNonWorkspaceAccess - The allowNonWorkspaceAccess of the overlay, always false; null without an overlay.
 * @property {string | null} mode - The `--mode` value that the profile passes, `accept-edits` for a write task; null for every other profile.
 * @property {boolean} terminalSandbox - Whether the profile adds `--sandbox` to argv.
 */

/**
 * The result of the preflight of one job.
 *
 * A refused result ends the job under rule 1c before any agy process; it still holds the record,
 * which names the refused part. A result that is not refused carries the transport choice and the
 * user's three lists of the read that yields the record, so the overlay and `inherited.json` agree.
 *
 * @typedef {object} PreflightResult
 * @property {import('./agy-inventory.mjs').InheritanceRecord} record - The inheritance record that `inherited.json` holds.
 * @property {import('./agy-profiles.mjs').UserLists} userLists - The allow, ask and deny lists of the same read, for the overlay.
 * @property {import('./agy-conflicts.mjs').ConflictFact[]} conflicts - The conflict facts that refuse the job before any agy process (K1, K2, K3).
 * @property {boolean} refused - Whether a conflict fact refuses the job.
 * @property {'print' | 'acp'} transport - The chosen transport; print mode for every job until a verified transport-table entry and an ACP channel for the effective toolPermission exist.
 * @property {{transport: string, need: string, reason: string}[]} reasons - Why each adapter that the choice passed over does not cover the needs of the job class.
 * @property {ReturnType<typeof pickInstallation> | null} installation - The selected installation when available.
 * @property {'sandboxed' | 'denied' | null} commandMode - The read-only command policy, if reached.
 * @property {string | null} commandModeReason - The first unmet condition.
 * @property {readonly string[]} [extraCommandDeny] - Stored command grants to deny in the sandboxed overlay.
 * @property {Error} [error] - A failure after recording inheritance.
 * @property {PinnedValues | null} pinned - The values that the chosen transport pins; null for a refused job.
 */

const NO_ENTRY = 'no verified transport-table entry for this agy version and platform';
const SIGNALS_ONLY = 'print mode stops a run by signals only';

// WHY: print mode serves each of these needs through its overlay, its flags or its init event.
const PRINT_COVERS = Object.freeze([
  ...(CAPABILITIES.settingsOverlay ? ['settingsOverlay'] : []),
  ...(CAPABILITIES.outputSchema ? ['outputSchema'] : []),
  ...(CAPABILITIES.slashExpansionFlag ? ['slashSuppression'] : []),
  ...(CAPABILITIES.resume ? ['resume'] : []),
  'permissionsProbe',
  'initFacts',
  'model',
  'effort',
  'tokenUsage',
]);

/**
 * Names the job class of a run: the review classes and the seed by kind, tasks by their profile.
 *
 * @param {Partial<import('./backend.mjs').RunSpec>} runSpec - The RunSpec.
 * @returns {string} The job class: review, gate, task-write, task-read-only or seed.
 */
export const jobClassOf = (runSpec) => (runSpec.kind === 'task' ? runSpec.permissionProfile : runSpec.kind);

/**
 * Takes the inventory of the configuration that a run inherits. This is the `inventory` operation of the backend port.
 *
 * The read takes the HOME of the worker's environment, which agy receives unchanged, and the cwd of
 * the run. The key presence reads the environment that agy receives.
 *
 * @param {import('./backend.mjs').RunSpec} runSpec - The RunSpec.
 * @param {Record<string, string | undefined>} env - The environment of the worker.
 * @returns {{record: import('./agy-inventory.mjs').InheritanceRecord, userLists: import('./agy-profiles.mjs').UserLists}} The record and the user's lists.
 */
export const inventory = (runSpec, env) => readInventory(jobClassOf(runSpec), homeOf(env), runSpec.cwd, agyEnv(env));

/**
 * Derives the conflict facts that refuse a job before any agy process. This is the `preflight` operation of the backend port.
 *
 * @param {import('./backend.mjs').RunSpec} runSpec - The RunSpec.
 * @param {import('./agy-inventory.mjs').InheritanceRecord} record - The inheritance record.
 * @returns {import('./agy-conflicts.mjs').ConflictFact[]} The conflict facts.
 */
export const preflight = (runSpec, record) => conflicts.preflight(record, runSpec.permissionProfile);

/**
 * Reports, per adapter, the needs that it covers. This is the `offers` operation of the backend port.
 *
 * No agy version has a verified transport-table entry, so the ACP adapter covers no need of any
 * class and the offers run no version probe. Print mode covers every need but protocol cancel.
 *
 * @param {import('./backend.mjs').RunSpec} runSpec - The RunSpec.
 * @param {import('./agy-inventory.mjs').InheritanceRecord} record - The inheritance record.
 * @returns {import('./transport-choice.mjs').Offer[]} The offers of each adapter.
 */
export const offers = (runSpec, record) => {
  const needed = needs(jobClassOf(runSpec), runSpec);
  const all = [...(needed.required ?? []), ...(needed.preferred ?? [])];
  return [
    { transport: 'print', covers: [...PRINT_COVERS], gaps: all.filter((need) => !PRINT_COVERS.includes(need)).map((need) => ({ need, reason: SIGNALS_ONLY })) },
    { transport: 'acp', covers: [], gaps: all.map((need) => ({ need, reason: NO_ENTRY })) },
  ];
};

/**
 * Names the values that a print-mode run of a profile pins: the overlay keys and the mode and sandbox flags.
 *
 * @param {import('./backend.mjs').RunSpec} runSpec - The RunSpec.
 * @param {import('./agy-profiles.mjs').UserLists} userLists - The user's lists of the read.
 * @returns {PinnedValues | null} The pinned values, or null for an unknown profile.
 */
const pinnedValues = (runSpec, userLists) => {
  if (!hasProfile(runSpec.permissionProfile)) return null;
  const part = PROFILES[runSpec.permissionProfile];
  const overlay = part.overlay(userLists, runSpec);
  const argv = part.argv(runSpec);
  const modeAt = argv.indexOf('--mode');
  return Object.freeze({
    agentMode: overlay?.agentMode ?? null,
    toolPermission: overlay?.toolPermission ?? null,
    allowNonWorkspaceAccess: overlay?.allowNonWorkspaceAccess ?? null,
    mode: modeAt >= 0 ? argv[modeAt + 1] : null,
    terminalSandbox: argv.includes('--sandbox'),
  });
};

const withPolicy = (checked, spec, policy) => Object.freeze({
  ...checked, ...policy, pinned: pinnedValues({ ...spec, ...policy }, checked.userLists),
});

/**
 * Checks the inventory for project permission files or a failed read of their folder.
 *
 * @param {import('./agy-inventory.mjs').InheritanceRecord} record - The job's inheritance record.
 * @returns {boolean} Whether the probe needs to cover project permissions.
 */
export const projectPermissionsPresent = (record) =>
  record.parts.some(({ part, counts }) => part === 'grants' && counts?.projectFiles >= 1) ||
  record.readErrors.some(({ fileLabel }) => fileLabel === '~/.gemini/config/projects');

const sharedPermissionsPresent = (record) =>
  record.parts.some(({ part, counts }) => part === 'grants' && counts?.sharedCommandAllow >= 1) ||
  record.readErrors.some(({ fileLabel }) => fileLabel === '~/.gemini/config/config.json');

/**
 * Pins the final read-only policy to the same settings and installation after checking effective rules.
 *
 * @param {PreflightResult} checked - The sandboxed preflight.
 * @param {import('./backend.mjs').RunSpec} spec - The job specification.
 * @param {Pick<import('./backend-print-probe.mjs').ProbeFacts, 'rules' | 'scopes' | 'globalDeny'>} report - The effective permissions of this probe.
 * @returns {PreflightResult} The original preflight or its restricted replacement.
 */
export const applyProbeRules = (checked, spec, { rules, scopes, globalDeny }) => {
  const storedCommands = [...new Set(rules
    .filter(({ scope, kind, rule }) => scope !== 'global' && kind === 'allow' && ruleSummary(rule).action === 'command')
    .map(({ rule }) => rule))];
  const { extraCommandDeny } = checked;
  const policy = commandModeForProbe(rules, {
    storedCommands, projectPermissions: projectPermissionsPresent(checked.record), sharedPermissions: sharedPermissionsPresent(checked.record),
    scopes, globalDeny, extraCommandDeny,
  });
  if (policy.commandMode === 'denied') return withPolicy(checked, spec, { ...policy, extraCommandDeny: Object.freeze([]) });
  if (extraCommandDeny?.length || storedCommands.length === 0) return checked;
  return withPolicy(checked, spec, { ...policy, extraCommandDeny: Object.freeze(storedCommands) });
};

const canonicalFolder = (path, optional = false) => {
  try {
    return realpathSync.native(path);
  } catch (error) {
    if (error.code === 'ENOENT') {
      const parent = dirname(path);
      if (parent !== path) {
        const resolved = canonicalFolder(parent, optional);
        return resolved === null ? null : join(resolved, basename(path));
      }
    }
    if (optional) return null;
    throw error;
  }
};

const commandPolicy = (job, runSpec, settings, version, env, platform) => {
  if (!['review-read-only', 'task-read-only'].includes(runSpec.permissionProfile)) return {};
  const home = homeOf(env);
  return decideCommandMode({
    platform,
    version,
    toolPermission: settings.toolPermission,
    workspace: canonicalFolder(job.request.workspaceRoot ?? runSpec.cwd),
    tempRoots: [canonicalFolder(tmpdir(), true), '/tmp', '/private/tmp', '/private/var/folders'],
    cacheRoots: [canonicalFolder(join(home, '.cache'), true), canonicalFolder(join(home, 'Library', 'Caches'), true)],
    readUrlDeny: Boolean(settings.permissions.deny.kinds.read_url),
    readUrlAsk: Boolean(settings.permissions.ask.kinds.read_url),
  });
};

/**
 * Runs the preflight step of the worker: inventory, conflict facts, `inherited.json` and the transport choice.
 *
 * One read yields the record and the user's lists, so the overlay that the adapter writes and
 * `inherited.json` show the same saved values. The worker writes `inherited.json` once, refused
 * jobs included, because the record names the refused part.
 *
 * @param {import('./kinds.mjs').JobContext} job - The job folder and request.
 * @param {import('./backend.mjs').RunSpec} runSpec - The RunSpec before the spawn.
 * @param {Record<string, string | undefined>} env - The environment of the worker.
 * @param {string} [platform] - The platform for command selection.
 * @returns {Promise<PreflightResult>} The preflight result.
 * @throws {Error} When `inherited.json` already exists or cannot be written.
 */
export const runPreflight = async (job, runSpec, env, platform = process.platform) => {
  const { record, userLists } = inventory(runSpec, env);
  const found = preflight(runSpec, record);
  const refused = found.length > 0;
  const offered = offers(runSpec, record);
  const transport = choose(needs(jobClassOf(runSpec), runSpec), offered);
  const reasons = offered.filter((offer) => offer.transport !== transport).flatMap((offer) => offer.gaps.map((gap) => ({ transport: offer.transport, ...gap })));
  createExclusive(join(job.dir, 'inherited.json'), record);
  const base = { record, userLists, conflicts: found, refused, transport, reasons, pinned: null, installation: null, commandMode: null, commandModeReason: null };
  if (refused) return Object.freeze(base);
  let selected = base;
  try {
    const installation = pickInstallation(env);
    selected = { ...base, installation };
    const policy = commandPolicy(job, runSpec, record.settings, installation.version, env, platform);
    return withPolicy(selected, runSpec, policy);
  } catch (error) {
    return Object.freeze({ ...selected, error });
  }
};

/**
 * The run conflict facts and the denial sources of a finished run, which the worker merges into the job facts.
 *
 * @typedef {object} RunAttribution
 * @property {import('./agy-conflicts.mjs').ConflictFact[]} runConflicts - The K4 to K10 facts of the run.
 * @property {import('./agy-conflicts.mjs').DenialSource[]} denialSources - The source of each denial, in the order of `RunFacts.denials`.
 */

const delayMs = (marks) => {
  const from = Date.parse(marks?.userEvent ?? '');
  const to = Date.parse(marks?.firstStep ?? '');
  return Number.isFinite(from) && Number.isFinite(to) ? to - from : null;
};

/**
 * Attributes the symptoms and the denials of a finished run to the inheritance record of its preflight.
 *
 * The worker calls it after the drain and before the classification, and merges the result into
 * the job facts that the conflict slots read. A job without a preflight record or without run facts
 * gets no attribution.
 *
 * @param {import('./agy-events.mjs').RunFacts | null} facts - The facts of the run.
 * @param {PreflightResult | null} preflightResult - The preflight result of the job.
 * @param {object} request - The content of `request.json`.
 * @param {{supervision?: object | null, contextDir?: string | null}} [context] - The supervision facts and context folder.
 * @returns {RunAttribution} The run conflict facts and the denial sources.
 */
export const attributeRun = (facts, preflightResult, request, context = {}) => {
  const record = preflightResult?.record;
  if (!facts || !record) return { runConflicts: [], denialSources: [] };
  const root = request?.cwd ?? request?.workspaceRoot ?? null;
  const home = homeOf(process.env);
  const isOwnOutputRead = home && facts.conversationId && ['review-read-only', 'task-read-only'].includes(request?.profile)
    ? (target) => Boolean((root || SYSTEM_PORTS.path.isAbsolute(target))
      && isOwnOutputPath(home, facts.conversationId, resolveOutputReadPath(target, root ?? ''), SYSTEM_PORTS))
    : undefined;
  const attribution = {
    supervision: context.supervision ?? null,
    contextDir: context.contextDir ?? null,
    commandMode: preflightResult.commandMode,
    root,
    isOwnOutputRead,
    toolSteps: Array.isArray(facts.toolSteps) ? facts.toolSteps : [],
    firstStepDelayMs: delayMs(facts.marks),
    platform: process.platform,
  };
  return {
    runConflicts: conflicts.attribute(facts, record, request, attribution),
    denialSources: conflicts.denialSources(facts.denials ?? [], record, request?.profile, attribution),
  };
};
