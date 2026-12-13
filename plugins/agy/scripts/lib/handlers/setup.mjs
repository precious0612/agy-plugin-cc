// SPDX-License-Identifier: Apache-2.0
/** @file Handles the `setup` subcommand: collects the readiness facts, applies the setup flags and renders the setup report. */

import { lstatSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import process from 'node:process';
import { DELEGATION_MARKER } from '../agy-env.mjs';
import * as conflicts from '../agy-conflicts.mjs';
import { cachedInstallation, probe, resolve, signIn, usage } from '../agy-install.mjs';
import * as inventory from '../agy-inventory.mjs';
import { parseRawArguments } from '../args.mjs';
import { PLUGIN_ROOT } from '../assets.mjs';
import { hostVersion, probeBind, probeRoot } from '../context.mjs';
import * as disclosure from '../disclosure.mjs';
import { protectionsFor, gitVersion } from '../git.mjs';
import { guidance } from '../guidance.mjs';
import { baseFacts } from '../launch-gate.mjs';
import { isRegistered, keepLauncher, registeredRoots } from '../launcher-registry.mjs';
import * as readinessGate from '../readiness-gate.mjs';
import { launchGate, report as readinessReport } from '../readiness.mjs';
import * as redaction from '../redact.mjs';
import { renderSetup } from '../render-setup.mjs';
import * as setupGate from '../setup-gate.mjs';
import { checkRootAcl, probeFolder, readDefaults, writeDefault } from '../state-defaults.mjs';
import * as statePrune from '../state-prune.mjs';
import { readStartRecords } from '../state-sessions.mjs';
import { checkStateRootArgument, listJobs, openRoot, readRecord } from '../state.mjs';
import { workspaceKey } from '../workspace.mjs';
import { COMMON_VALUES, fail, nonce, rawArgumentsOf, report, sessionOf, usageError } from './cli-contract.mjs';

/** The argv grammar of `setup`. */
export const grammar = Object.freeze({ values: COMMON_VALUES, flags: ['json'] });

/** The grammar of the raw `/agy:setup` arguments. Both flags of a pair together are a usage error that the handler reports. */
export const rawGrammar = Object.freeze({
  values: { 'max-parallel': ['1', '2', '3'], 'review-gate-failure': ['block', 'allow'] },
  flags: [
    'enable-review-gate',
    'disable-review-gate',
    'enable-update-hold',
    'disable-update-hold',
    'enable-conversation-cleanup',
    'disable-conversation-cleanup',
    'usage',
    'json',
  ],
});

/** The raw setup flags that the review-gate package applies; the setup handler applies every other flag itself. */
export const GATE_FLAGS = Object.freeze(['enable-review-gate', 'disable-review-gate', 'review-gate-failure']);

const PAIRS = Object.freeze([
  ['enable-review-gate', 'disable-review-gate'],
  ['enable-update-hold', 'disable-update-hold'],
  ['enable-conversation-cleanup', 'disable-conversation-cleanup'],
]);

/**
 * The effects that setup reaches through other modules, replaceable in tests.
 *
 * @typedef {object} SetupDependencies
 * @property {() => Promise<import('../context.mjs').ProbeResult>} probeBind - The loopback bind probe.
 * @property {(scope: string, home: string, cwd: string) => {record: import('../agy-inventory.mjs').InheritanceRecord}} inventory - The inventory read.
 * @property {(record: import('../agy-inventory.mjs').InheritanceRecord, profile: string) => import('../agy-conflicts.mjs').ConflictFact[]} preflight - The K1 to K3 facts.
 * @property {(stateRoot: string, sessionId: string) => import('../state-sessions.mjs').StartRecord[]} readStarts - The start-record reader.
 * @property {(stateRoot: string, workspaceKey: string | null, now: number) => {removed: object[], skipped: object[]}} prune - The prune of every workspace.
 * @property {Function} applyGateFlags - The gate-flag writer of the review-gate package.
 * @property {Function} grantsOnDataFolder - The covering-grant check.
 * @property {(text: string, home: string | null) => {text: string}} redact - The masker of the quota view.
 * @property {() => string} catalogueVersion - The disclosure catalogue version.
 * @property {(id: string) => string} disclosureVersion - The version of one disclosure, such as the gate disclosure.
 * @property {(id: string, params: Record<string, string>) => string} disclosureText - The text of one disclosure with its parameters.
 * @property {(env: Record<string, string | undefined>) => string | null} gitVersion - The installed git version.
 * @property {{managedDir?: string | null, home?: string | null}} settingsOptions - The options of the settings reader.
 * @property {object} probeBounds - The bounds of the network probes.
 * @property {() => Date} clock - The clock.
 */

/** @type {SetupDependencies} */
const DEPENDENCIES = Object.freeze({
  probeBind,
  inventory: (scope, home, cwd) => inventory.inventory(scope, home, cwd),
  preflight: (record, profile) => conflicts.preflight(record, profile),
  readStarts: (stateRoot, sessionId) => readStartRecords(stateRoot, sessionId),
  prune: (stateRoot, key, now) => statePrune.prune(stateRoot, key, now),
  applyGateFlags: (flags, context) => setupGate.applyGateFlags(flags, context),
  grantsOnDataFolder: (view, folders, dataFolder) => readinessGate.grantsOnDataFolder(view, folders, dataFolder),
  redact: (text, home) => redaction.redact(text, home),
  catalogueVersion: () => disclosure.catalogueVersion(),
  disclosureVersion: (id) => disclosure.version(id),
  disclosureText: (id, params) => disclosure.text(id, params),
  gitVersion: (env) => gitVersion(env),
  settingsOptions: {},
  probeBounds: {},
  clock: () => new Date(),
});

const resolvedPath = (path) => {
  try {
    return { path, realPath: realpathSync(path) };
  } catch {
    return { path, realPath: null };
  }
};

/**
 * Counts the agy conversations that plugin jobs created and that the cleanup keeps: those of rescue and seed jobs.
 *
 * @param {string} stateRoot - The opened state root.
 * @returns {number} The count of distinct conversation ids.
 */
const keptConversations = (stateRoot) =>
  new Set(
    listJobs(stateRoot)
      .filter((job) => /^(?:task|seed)-/.test(job.id))
      .map((job) => readRecord(join(job.dir, 'result.json'))?.facts?.conversationId)
      .filter((id) => typeof id === 'string'),
  ).size;

// INVARIANT: an egress row of the catalogue reads `| job class | what the plugin sends | what agy can add | consent point | what stays local |`.
const EGRESS_CELLS = 5;

/**
 * Renders one egress row of the disclosure catalogue as one line of the data section.
 *
 * A row that does not split into its five cells renders as its catalogue text, so the line never
 * drops a disclosure.
 *
 * @param {import('../disclosure.mjs').DisclosureEntry} entry - An egress entry of the catalogue.
 * @returns {string} The job class, what the plugin sends, what agy can add and the consent point.
 */
const egressLine = (entry) => {
  const cells = entry.template.replace(/^\| | \|$/g, '').split(' | ');
  if (cells.length !== EGRESS_CELLS || cells[3] !== entry.consentPoint) return entry.template;
  const [jobClass, sent, added, consent] = cells;
  return `${jobClass}. Sent by the plugin: ${sent} Added by agy: ${added} Consent point: ${consent}.`;
};

// WHY: the size walk stops after this many entries, so a very large state root costs setup a bounded time; its size then shows as unknown.
const SIZE_WALK_ENTRIES = 100_000;

const lstatOrNull = (path) => {
  try {
    return lstatSync(path);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
};

const childNames = (dir) => {
  try {
    return readdirSync(dir);
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return [];
    throw error;
  }
};

/**
 * Sums the sizes of the plain files below a folder; the walk follows no link.
 *
 * An entry that a concurrent prune removes during the walk counts as absent.
 *
 * @param {string} dir - The folder.
 * @param {number} budget - The count of entries that the walk may still visit.
 * @returns {{bytes: number, entries: number} | null} The byte sum and the count of visited entries, or null when the folder holds more entries than the budget.
 * @throws {Error} When a folder or an entry cannot be read for another reason than its removal.
 */
const treeBytes = (dir, budget) =>
  childNames(dir).reduce(
    (sum, name) => {
      if (sum === null || sum.entries >= budget) return null;
      const path = join(dir, name);
      const stats = lstatOrNull(path);
      if (stats?.isDirectory()) {
        const inner = treeBytes(path, budget - sum.entries - 1);
        return inner && { bytes: sum.bytes + inner.bytes, entries: sum.entries + 1 + inner.entries };
      }
      return { bytes: sum.bytes + (stats?.isFile() ? stats.size : 0), entries: sum.entries + 1 };
    },
    { bytes: 0, entries: 0 },
  );

/**
 * Measures the state root as the sum of its plain files, without following a link.
 *
 * @param {string} stateRoot - The opened state root.
 * @returns {number | null} The size in bytes, or null when the walk passes its entry budget or meets an unreadable folder.
 */
const stateRootBytes = (stateRoot) => {
  try {
    return treeBytes(stateRoot, SIZE_WALK_ENTRIES)?.bytes ?? null;
  } catch {
    return null;
  }
};

const updaterLockAge = (home, now) => {
  if (!home) return null;
  try {
    return Math.max(0, now - statSync(join(home, '.gemini', 'antigravity-cli', 'updater', 'update.lock')).mtimeMs);
  } catch {
    return null;
  }
};

const billingRouteOf = (record, env) => {
  if (!record) return env.AGY_ADC_AUTH === 'true' ? 'Google Cloud ADC' : null;
  if (record.settings?.modelProvider === 'gemini') return 'API key';
  if (env.AGY_ADC_AUTH === 'true') return 'Google Cloud ADC';
  if (record.settings?.gcpPresent) return 'Google Cloud project sign-in, billing unverified';
  return record.settings?.useG1Credits ? 'plan quota then AI credits' : 'plan quota';
};

const GOOGLE_ROUTES = Object.freeze(['plan quota', 'plan quota then AI credits', 'Google Cloud project sign-in, billing unverified']);
const OUTSIDE = Object.freeze(['no_sandbox', 'excluded', 'unconfirmed']);
// WHY: the cut follows the mask, because a token or an address is only recognized at its full length, so a cut first leaves its head unmasked.
const QUOTA_VIEW_CHARS = 4096;

const configuredState = (route, at) => (route === 'API key' || route === 'Google Cloud ADC' ? { state: 'configured', source: 'route', at, unverified: route === 'Google Cloud ADC' } : null);

const pairError = (flags) => {
  const both = PAIRS.find(([on, off]) => flags[on] && flags[off]);
  return both ? usageError(`Pass --${both[0]} or --${both[1]}, not both.`) : null;
};

const parseFlags = (options, env) => {
  const raw = rawArgumentsOf(options, env);
  if (raw.error) return { error: raw.error };
  const parsed = parseRawArguments(raw.text, rawGrammar);
  if (!parsed.ok) return { error: parsed.error };
  const flags = parsed.value.options;
  const pair = pairError(flags);
  return pair ? { error: pair } : { flags };
};

const openStateRoot = (stateRoot) => {
  try {
    const opened = openRoot(stateRoot, { create: true });
    return opened.ok ? { ok: true, rootProbe: probeRoot(stateRoot) } : { ok: false, error: opened.error };
  } catch (error) {
    // WHY: a sandbox denies the creation of the root itself, which is the same denial as a failed write probe.
    return { ok: true, rootProbe: { ok: false, code: error.code ?? 'UNKNOWN' } };
  }
};

const DEFAULT_FLAGS = Object.freeze([
  ['max-parallel', 'max-parallel', Number, (value) => `Set the run budget max-parallel to ${value}.`],
  ['enable-update-hold', 'update-hold', () => true, () => 'Turned the update hold on.'],
  ['disable-update-hold', 'update-hold', () => false, () => 'Turned the update hold off.'],
  ['enable-conversation-cleanup', 'conversation-cleanup', () => true, () => 'Turned the conversation cleanup on.'],
  ['disable-conversation-cleanup', 'conversation-cleanup', () => false, () => 'Turned the conversation cleanup off.'],
]);

const writeDefaults = (stateRoot, flags) =>
  DEFAULT_FLAGS.filter(([flag]) => flags[flag] !== undefined).map(([flag, name, valueOf, label]) => label(writeDefault(stateRoot, name, valueOf(flags[flag])).value));

const signInFacts = async (installation, route, where, stateRoot, env, flags, deps, notices, at) => {
  const google = GOOGLE_ROUTES.includes(route) && installation && OUTSIDE.includes(where.kind);
  if (!google) return { signIn: configuredState(route, at), usage: null };
  const folder = probeFolder(stateRoot);
  try {
    const options = { env, cwd: folder.path, now: at, bounds: deps.probeBounds };
    const state = await signIn(installation, options);
    if (!flags.usage) return { signIn: state, usage: null };
    const view = await usage(installation, options);
    return { signIn: state, usage: { ...view, text: deps.redact(view.text, env.HOME ?? null).text.slice(0, QUOTA_VIEW_CHARS) } };
  } finally {
    folder.remove();
  }
};

const gateResult = async (flags, context, deps) => {
  const gateFlags = Object.fromEntries(GATE_FLAGS.filter((flag) => flags[flag] !== undefined).map((flag) => [flag, flags[flag]]));
  if (Object.keys(gateFlags).length === 0) return null;
  return deps.applyGateFlags(gateFlags, context);
};

const pruneLines = (stateRoot, now, deps) => {
  const pruned = deps.prune(stateRoot, null, now);
  return pruned.removed.length > 0 ? [`Pruned ${pruned.removed.length} expired records across every workspace.`] : [];
};

/**
 * Runs `setup` with replaceable effects: reports readiness, keeps the stable launcher and applies each setup flag of the raw arguments.
 *
 * Inside the Claude Code sandbox, and after a failed root-write or bind probe, setup stops with
 * `sandbox_retry` before any write or agy probe. Outside it keeps the stable launcher, probes agy,
 * runs the sign-in probe and the quota view for the Google sign-in route, writes the defaults files
 * of its flags, hands the gate flags to the review-gate package and prunes every workspace.
 *
 * @param {Record<string, string | boolean>} options - The parsed argv options.
 * @param {Record<string, string | undefined>} env - The environment of the call.
 * @param {Partial<SetupDependencies>} [overrides] - The effects that a test replaces.
 * @returns {Promise<number>} The exit status.
 */
export const runSetup = async (options, env, overrides = {}) => {
  const deps = { ...DEPENDENCIES, ...overrides };
  const parsed = parseFlags(options, env);
  const json = options.json === true || parsed.flags?.json === true;
  if (parsed.error) return fail(json, parsed.error);
  const { flags } = parsed;
  if (env[DELEGATION_MARKER]) return fail(json, { type: 'delegated_run', message: guidance('delegated_run').text });
  const checked = checkStateRootArgument(options['state-root'], PLUGIN_ROOT);
  if (!checked.ok) return fail(json, checked.error);

  const stateRoot = options['state-root'];
  const dataFolder = dirname(stateRoot);
  const now = deps.clock();
  const at = now.toISOString();
  const cwd = process.cwd();
  const workspace = workspaceKey(cwd);
  const base = { ...baseFacts(stateRoot, env, { cwd, now, settingsOptions: deps.settingsOptions }), delegated: false };
  const settings = base.settings;
  const named = launchGate('setup', base);
  if (!named.ok) return fail(json, named.error);
  const opened = openStateRoot(stateRoot);
  if (!opened.ok) return fail(json, opened.error);
  const probed = { ...base, rootProbe: opened.rootProbe, bindProbe: await deps.probeBind() };
  const gate = launchGate('setup', probed);
  if (!gate.ok) return fail(json, gate.error);

  const notices = [];
  keepLauncher(PLUGIN_ROOT, dataFolder);
  const actions = ['Kept the stable launcher and the entry of this plugin root.'];
  const candidates = resolve(env, process.platform, { versions: true });
  const selected = candidates.find((candidate) => candidate.verdict === 'selected');
  const probedInstallation = selected ? await probe(selected.candidate, { env, cwd: dataFolder, stateRoot, candidates, now: at }) : null;
  const cached = selected ? cachedInstallation(stateRoot, selected.candidate) : null;
  const installation = probedInstallation?.ok ? probedInstallation.record : cached;
  const home = env.HOME ?? env.USERPROFILE ?? '';
  const record = deps.inventory('setup', home, cwd).record ?? null;
  const conflictFacts = record ? deps.preflight(record, 'review-read-only') : null;
  const route = billingRouteOf(record, env);
  const where = gate.placement;
  const signInState = await signInFacts(installation, route, where, stateRoot, env, flags, deps, notices, at);
  if (flags.usage && !signInState.usage) notices.push('The quota view runs only for the Google sign-in route, outside the sandbox, with the masking available.');
  const sessionId = sessionOf(options.session, env);
  const starts = sessionId ? deps.readStarts(stateRoot, sessionId) : null;
  const host = hostVersion(stateRoot, sessionId, { readStarts: deps.readStarts });
  const grants = deps.grantsOnDataFolder(settings, base.folders, resolvedPath(dataFolder));
  const git = (() => {
    const version = deps.gitVersion(env);
    return version ? { gitVersion: version, protections: protectionsFor(version) } : null;
  })();
  const gitRoot = resolvedPath(join(workspace.root, '.git')).realPath !== null;
  const stateRootPath = resolvedPath(stateRoot);
  // WHY: the workspace root is a real path, while the argument can reach the state root through a link, so both forms of the state root count.
  const containsStateRoot = readinessGate.contains(workspace.root, stateRootPath.path) || readinessGate.contains(workspace.root, stateRootPath.realPath);
  const workspaceFacts = { root: workspace.root, key: workspace.key, gitRoot, containsStateRoot };

  actions.push(...writeDefaults(stateRoot, flags));
  const gateChange = await gateResult(
    flags,
    {
      stateRoot,
      workspace: { root: workspace.root, key: workspace.key },
      gitRoot,
      stateRootInside: workspaceFacts.containsStateRoot,
      sessionId,
      hooksActive: Array.isArray(starts) && starts.length > 0,
      grants: grants ?? [],
      disclosureVersion: deps.disclosureVersion('gate'),
      now: at,
    },
    deps,
  );
  if (gateChange?.usageError) return fail(json, gateChange.usageError);
  actions.push(...(gateChange?.actionsTaken ?? []));
  if (gateChange?.refusal) notices.push(`The review gate was not enabled: ${gateChange.refusal.reason}.`);
  actions.push(...pruneLines(stateRoot, now.getTime(), deps));

  const facts = {
    ...probed,
    launcher: { registered: isRegistered(dataFolder, PLUGIN_ROOT), roots: registeredRoots(dataFolder) },
    installation,
    candidates,
    git,
    conflicts: conflictFacts,
    inheritance: record,
    billingRoute: route,
    signIn: signInState.signIn,
    usage: signInState.usage,
    sessionStarted: Array.isArray(starts) ? starts.length > 0 : null,
    workspaceTrusted: record ? record.settings?.trustsCwd ?? null : null,
    workspace: workspaceFacts,
    hostVersion: host,
    updaterLockAgeMs: updaterLockAge(home, now.getTime()),
    rootAcl: process.platform === 'win32' ? checkRootAcl(stateRoot) : null,
    dataFolderGrants: grants,
    defaults: readDefaults(stateRoot),
    probeDurations: [],
    recentStops: [],
    dataSection: {
      egress: disclosure
        .entries()
        .filter((entry) => entry.kind === 'egress')
        .map((entry) => egressLine(entry)),
      catalogueVersion: deps.catalogueVersion(),
      stateRootBytes: stateRootBytes(stateRoot),
      conversationCount: keptConversations(stateRoot),
    },
  };
  const built = readinessReport(facts);
  const shown = gateChange?.disclosure
    ? deps.disclosureText('gate', { WORKSPACE_ROOT: gateChange.disclosure.workspaceRoot, POLICY: gateChange.disclosure.failurePolicy })
    : null;
  const result = { ...built, actionsTaken: actions, notices: [...built.notices, ...notices], ...(shown ? { gateDisclosure: shown } : {}) };
  return report(json, { ok: true, ...result }, `${renderSetup(result, nonce())}${shown ? `\n${shown}` : ''}`);
};

/**
 * Runs `setup`: reports readiness, keeps the stable launcher and applies each setup flag of the raw arguments.
 *
 * @param {Record<string, string | boolean>} options - The parsed argv options.
 * @param {Record<string, string | undefined>} env - The environment of the call.
 * @returns {Promise<number>} The exit status.
 */
export const run = (options, env) => runSetup(options, env);
