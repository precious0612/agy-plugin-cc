// SPDX-License-Identifier: Apache-2.0
/** @file Attributes preflight findings, run symptoms and denials to named parts of the inheritance record, without effects. */

import { K4_PERMISSION_MODES, entryAtOrBelow } from './agy-profiles-task.mjs';
import { PROFILES } from './agy-profiles.mjs';
import { ACTION_KINDS, permissionAction } from './agy-tools.mjs';

/** The part labels that a conflict notice may show outside the delegate block. */
export const PART_LABELS = Object.freeze([
  'toolPermission',
  'modelProvider',
  'model',
  'CLI settings file',
  'permissions.ask',
  'hooks',
  'mcpServers',
  'rule files',
]);

/** The scope labels of a conflict part. */
export const SCOPE_LABELS = Object.freeze(['user', 'agy plugin', 'workspace', 'outside the inheritance record']);

/** The source labels of a denial. */
export const SOURCE_LABELS = Object.freeze([
  'profile',
  'user deny rule',
  'user ask rule',
  'other scope',
  'approval needed',
  'inherited conflict',
  'answer table',
]);

/** The documented hook events. */
export const HOOK_EVENTS = Object.freeze(['SessionStart', 'PreToolUse', 'PostToolUse', 'PreInvocation', 'PostInvocation', 'Stop']);

/**
 * The conflict signatures per agy version: the unknown-model text of K5 and the hook-error text of K7.
 *
 * A version without its own entry uses the newest older entry. The unknown-model text is the
 * documented error of the headless envelope. No recording pins a hook-error text, so K7 matches
 * nothing until the conflict canary records one.
 */
export const SIGNATURES = Object.freeze({
  '1.5.20': Object.freeze({ unknownModel: /is not recognized as a known model/i, hookError: null }),
});

/**
 * One inherited-configuration conflict fact.
 *
 * A fact names the part of the inherited configuration that a finding or a symptom points to. The
 * confidence is exact only when a saved value or a recorded signature ties the symptom to the part.
 * The labels come from the fixed lists of this module; every other value is untrusted text that the
 * renderer shows only inside the delegate block.
 *
 * @typedef {object} ConflictFact
 * @property {'K1' | 'K2' | 'K3' | 'K4' | 'K5' | 'K6' | 'K7' | 'K8' | 'K9' | 'K10'} id - The conflict id of the catalogue.
 * @property {string} part - One of `PART_LABELS`.
 * @property {string} scope - One of `SCOPE_LABELS`.
 * @property {string | null} fileLabel - The label of the file that holds the part, relative to HOME or to the workspace root; null for a part outside the inheritance record.
 * @property {'exact' | 'candidate'} confidence - Whether a saved value or a recorded signature ties the symptom to the part.
 * @property {'preflight' | 'startup' | 'init' | 'startup stop' | 'end signal' | 'denial' | 'schema' | 'after the run'} detection - Where the plugin found the fact.
 * @property {'inherited_config_conflict' | 'auth_required' | null} failureClass - The class that the refined rule assigns; null for a fact that only adds a notice (K9, K10).
 * @property {string | null} value - The fixed label of a documented enum value, such as `strict`, the hook event of K7 or the action kind of K8; null when no such value applies.
 * @property {string | null} missingKey - The environment key that K2 misses, `GEMINI_API_KEY`; null for every other fact.
 * @property {string | null} symptom - The fixed symptom id of a K10 fact, such as `slow_start` or `inherited_config_changed`; null for every other fact.
 * @property {string[]} names - Untrusted names from configuration files, such as the matched MCP server names of K6 or the hooks files of K7.
 */

/**
 * The source label of one denial of a run.
 *
 * A label changes no class. Only an `inherited conflict` label carries a K8 fact, which the refined
 * denial rules read.
 *
 * @typedef {object} DenialSource
 * @property {number} denial - The index of the denial in `RunFacts.denials`.
 * @property {string} label - One of `SOURCE_LABELS`.
 * @property {string | null} allowRule - The allow rule that the stderr notice of an `approval needed` denial names; untrusted text; null otherwise.
 * @property {ConflictFact | null} conflict - The K8 fact of an `inherited conflict` label; null for every other label.
 */

/**
 * What the attribution reads beside the run facts, the record and the request.
 *
 * @typedef {object} AttributionContext
 * @property {{stop?: {trigger: string, phase: string} | null, earlyProcesses?: {identity?: {command: string}, command?: string}[]} | null} [supervision] - The startup stop of the run and the early ledger entries that lived when it began, for K6.
 * @property {string | null} [root] - The workspace root of the run, for the reads and writes that a profile allows.
 * @property {string | null} [contextDir] - The context folder of a review, whose reads the review profile allows too.
 * @property {(path: string) => boolean} [isOwnOutputRead] - Whether a read target lies in the run's own output folder.
 * @property {{stepIndex: number | null, path: string | null}[]} [toolSteps] - The tool steps of the run, for the target of a denial whose text names none.
 * @property {number | null} [firstStepDelayMs] - The delay from the user event to the first step, for the K10 slow-start notice.
 * @property {Record<string, {unknownModel: RegExp | null, hookError: RegExp | null}>} [signatures] - The signature table; `SIGNATURES` when absent.
 * @property {string | null} [commandMode] - The resolved command mode of the job.
 * @property {string} [platform] - The platform of the process census, such as `darwin` or `linux`, for the length at which it cuts command names; without it, K6 matches whole names only.
 */

const OUTSIDE = 'outside the inheritance record';
const CONFLICT_CLASS = 'inherited_config_conflict';
// WHY: a first step later than this after the user event points to a slow start that the run absorbed.
const SLOW_START_MS = 15_000;
const ACTION_PATTERN = new RegExp(`(?<![a-z_])(${ACTION_KINDS.join('|')})(?![a-z_])`);
const RULE_PATTERN = new RegExp(String.raw`(?<![a-z_])(?:${ACTION_KINDS.join('|')})\([^)\n]*\)`);

// WHY: these profiles let agy run these actions inside the workspace root, so an approval denial of one points to an inherited source.
const ALLOWED_INSIDE = Object.freeze({
  'review-read-only': Object.freeze(['read_file']),
  'task-read-only': Object.freeze(['read_file']),
  'task-write': Object.freeze(['read_file', 'write_file']),
  'transfer-seed': Object.freeze([]),
});

const conflictFact = (fields) => ({ fileLabel: null, value: null, missingKey: null, symptom: null, names: [], ...fields });
const partsOf = (record) => (Array.isArray(record?.parts) ? record.parts : []);
const textOf = (runFacts) => [runFacts.stderrTail, runFacts.agyError, runFacts.response].filter((item) => typeof item === 'string').join('\n');

/**
 * Finds the conflict signatures that apply to an agy version.
 *
 * @param {string} version - The agy version of the run.
 * @param {AttributionContext['signatures']} [table] - The signature table.
 * @returns {{unknownModel: RegExp | null, hookError: RegExp | null}} The signatures; null entries match nothing.
 */
export const signaturesFor = (version, table = SIGNATURES) => {
  const entry = entryAtOrBelow(table, version);
  return entry === null ? { unknownModel: null, hookError: null } : table[entry];
};

/**
 * Derives the conflict facts that refuse a job before any agy process.
 *
 * K1 is a saved toolPermission strict. K2 is a saved modelProvider gemini while the agy environment
 * lacks GEMINI_API_KEY; it ends with `auth_required` and names the key. K3 is an existing CLI
 * settings file that the reader could not read or parse, a linked file that the reader did not
 * follow included. A missing file yields no fact. Every profile refuses the same facts.
 *
 * @param {import('./agy-inventory.mjs').InheritanceRecord} record - The inheritance record of the job.
 * @param {string} profile - The permission profile of the run, such as `task-write`.
 * @returns {ConflictFact[]} The K1, K2 and K3 facts; empty when the job may run.
 */
export const preflight = (record, profile) => {
  const settings = record?.settings;
  if (!settings) return [];
  const saved = { part: 'toolPermission', scope: 'user', fileLabel: settings.fileLabel, confidence: 'exact', detection: 'preflight' };
  return [
    settings.readable && settings.toolPermission === 'strict' ? conflictFact({ ...saved, id: 'K1', failureClass: CONFLICT_CLASS, value: 'strict' }) : null,
    settings.readable && settings.modelProvider === 'gemini' && !record.environment?.geminiApiKey
      ? conflictFact({ ...saved, id: 'K2', part: 'modelProvider', failureClass: 'auth_required', value: 'gemini', missingKey: 'GEMINI_API_KEY' })
      : null,
    settings.present && !settings.readable ? conflictFact({ ...saved, id: 'K3', part: 'CLI settings file', failureClass: CONFLICT_CLASS }) : null,
  ].filter(Boolean);
};

// MARK: - Run symptoms

const k4 = (runFacts, record) => {
  const reported = runFacts.confirmation?.savedPermission;
  const stoppedAtInit = runFacts.promptSent === false && runFacts.pluginStop?.reason === 'init_check';
  const modeMismatch = runFacts.confirmation?.problems?.some(({ fact }) => fact === 'init.permission_mode');
  if (!stoppedAtInit || !modeMismatch || !K4_PERMISSION_MODES.includes(reported)) return [];
  const exact = record.settings?.toolPermission === reported;
  return [
    conflictFact({
      id: 'K4',
      part: 'toolPermission',
      scope: exact ? 'user' : OUTSIDE,
      fileLabel: exact ? record.settings.fileLabel : null,
      confidence: exact ? 'exact' : 'candidate',
      detection: 'init',
      failureClass: CONFLICT_CLASS,
      value: reported,
    }),
  ];
};

const k5 = (runFacts, record, request, signatures) => {
  const savedModel = record.settings?.model;
  const exitFailed = (typeof runFacts.exit?.code === 'number' && runFacts.exit.code !== 0) || runFacts.resultStatus === 'error';
  const pattern = signatures.unknownModel;
  if (!pattern || !exitFailed || request?.model || typeof savedModel !== 'string' || savedModel === '' || !pattern.test(textOf(runFacts))) return [];
  return [
    conflictFact({
      id: 'K5',
      part: 'model',
      scope: 'user',
      fileLabel: record.settings.fileLabel,
      confidence: 'candidate',
      detection: 'startup',
      failureClass: CONFLICT_CLASS,
      names: [savedModel],
    }),
  ];
};

const baseName = (command) =>
  String(command ?? '')
    .split(/[\\/]/)
    .pop()
    .replace(/\.exe$/i, '');

const stdioServers = (record) =>
  partsOf(record)
    .filter((part) => part.part === 'mcpServers')
    .flatMap((part) =>
      (part.entries ?? []).filter((entry) => entry.transport === 'stdio' && entry.command).map((entry) => ({ ...entry, scope: part.scope, fileLabel: part.fileLabel })),
    );

const byScope = (items) =>
  items.reduce((groups, item) => {
    const group = groups.find(([scope]) => scope === item.scope);
    return group ? groups.map((entry) => (entry === group ? [entry[0], [...entry[1], item]] : entry)) : [...groups, [item.scope, [item]]];
  }, []);

// WHY: the census reads the accounting name of a process, which macOS cuts to 16 bytes and Linux to 15, so a name of that length can be the head of a longer executable name.
const CENSUS_NAME_BYTES = Object.freeze({ darwin: 16, linux: 15 });

/**
 * Tells whether the census name of a live process names the executable of a stdio server.
 *
 * A name equal to the base name matches. A name of the platform's census length also matches the
 * longer base name that it starts, because the census cut it there.
 *
 * @param {string} censusName - The base name of the census command.
 * @param {string} serverName - The base name of the stdio command of the server.
 * @param {number | undefined} cutBytes - The length in bytes at which the census of the platform cuts names; undefined where it cuts none.
 * @returns {boolean} True when the process can run the server.
 */
const runsServer = (censusName, serverName, cutBytes) =>
  censusName === serverName || (cutBytes !== undefined && Buffer.byteLength(censusName) === cutBytes && serverName.startsWith(censusName));

const k6 = (record, supervision, platform) => {
  const stop = supervision?.stop;
  if (stop?.trigger !== 'startup' || stop.phase !== 'after_prompt') return [];
  const live = [...new Set((supervision.earlyProcesses ?? []).map((entry) => baseName(entry?.identity?.command ?? entry?.command)).filter(Boolean))];
  const cutBytes = CENSUS_NAME_BYTES[platform];
  const matched = stdioServers(record).filter((server) => live.some((name) => runsServer(name, baseName(server.command), cutBytes)));
  return byScope(matched).map(([scope, servers]) =>
    conflictFact({
      id: 'K6',
      part: 'mcpServers',
      scope,
      fileLabel: servers[0].fileLabel,
      confidence: 'candidate',
      detection: 'startup stop',
      failureClass: CONFLICT_CLASS,
      names: servers.map((server) => server.name),
    }),
  );
};

/**
 * Lists the hooks files of the record whose entries define an event.
 *
 * @param {import('./agy-inventory.mjs').InheritanceRecord} record - The inheritance record.
 * @param {string} event - The hook event.
 * @returns {import('./agy-inventory.mjs').InheritedPart[]} The hooks parts with at least one entry for the event.
 */
export const hooksFilesFor = (record, event) => partsOf(record).filter((part) => part.part === 'hooks' && (part.counts?.[event] ?? 0) > 0);

const k7 = (runFacts, record, signatures) => {
  const pattern = signatures.hookError;
  const matched = pattern ? pattern.exec(textOf(runFacts)) : null;
  if (!matched) return [];
  const event = HOOK_EVENTS.find((name) => matched[0].includes(name)) ?? 'PreInvocation';
  const files = hooksFilesFor(record, event);
  const single = files.length === 1;
  return [
    conflictFact({
      id: 'K7',
      part: 'hooks',
      scope: files[0]?.scope ?? OUTSIDE,
      fileLabel: single ? files[0].fileLabel : null,
      confidence: single ? 'exact' : 'candidate',
      detection: 'end signal',
      failureClass: CONFLICT_CLASS,
      value: event,
      names: files.map((part) => part.fileLabel),
    }),
  ];
};

/**
 * Lists the rule files of every scope that the record names: global rules, workspace rules and the rule folders of enabled agy plugins.
 *
 * @param {import('./agy-inventory.mjs').InheritanceRecord} record - The inheritance record.
 * @returns {{parts: import('./agy-inventory.mjs').InheritedPart[], count: number}} The rule parts and the number of rule files that they hold.
 */
export const ruleFiles = (record) => {
  const parts = partsOf(record).filter(
    (part) => part.part === 'global rule' || part.part === 'workspace rule' || (part.part === 'agy plugin' && (part.counts?.rules ?? 0) > 0),
  );
  const count = parts.reduce((total, part) => total + (typeof part.bytes === 'number' ? 1 : (part.counts?.entries ?? part.counts?.rules ?? 0)), 0);
  return { parts, count };
};

const k10 = (runFacts, record, context) => {
  const notice = (symptom, fields) => conflictFact({ id: 'K10', confidence: 'candidate', detection: 'after the run', failureClass: null, symptom, ...fields });
  const large = partsOf(record).filter((part) => (part.part === 'global rule' || part.part === 'workspace rule') && part.truncated);
  const servers = stdioServers(record);
  const hookParts = partsOf(record).filter((part) => part.part === 'hooks');
  const loggedHooks = runFacts.logFacts?.hooksFiles;
  const delay = context.firstStepDelayMs ?? runFacts.firstStepDelayMs;
  return [
    large.length > 0
      ? notice('rule_file_large', { part: 'rule files', scope: large[0].scope, fileLabel: large[0].fileLabel, confidence: 'exact', names: large.map((part) => part.fileLabel) })
      : null,
    typeof delay === 'number' && delay > SLOW_START_MS && runFacts.resultStatus != null
      ? notice('slow_start', { part: 'mcpServers', scope: servers[0]?.scope ?? OUTSIDE, fileLabel: servers[0]?.fileLabel ?? null, names: servers.map((server) => server.name) })
      : null,
    runFacts.modeFallback === true ? notice('mode_fallback', { part: 'CLI settings file', scope: 'user', fileLabel: record.settings?.fileLabel ?? null }) : null,
    typeof loggedHooks === 'number' && loggedHooks !== hookParts.length
      ? notice('hooks_count_differs', { part: 'hooks', scope: hookParts[0]?.scope ?? OUTSIDE, names: hookParts.map((part) => part.fileLabel) })
      : null,
  ].filter(Boolean);
};

/**
 * Attributes the symptoms of a finished run to named parts of the inheritance record.
 *
 * It returns the K4 to K10 facts that the run shows: a K4 init value, a K5 unknown-model text with a
 * saved model and no model flag, a K6 startup stop with a matched MCP server, a K7 hook-error
 * signature, a K8 approval denial of an action that the profile allows, and the K10 notices. A fact
 * with candidate confidence names every part that fits the symptom. K9 needs the schema verdict of
 * the rule tables, so the notices of the outcome rules derive it.
 *
 * @param {import('./agy-events.mjs').RunFacts} runFacts - The facts of the run.
 * @param {import('./agy-inventory.mjs').InheritanceRecord} record - The inheritance record of the job.
 * @param {object} request - The content of `request.json`, for its model flag and permission profile.
 * @param {AttributionContext} [context] - The supervision facts, the roots, the tool steps, the first-step delay and the signature table.
 * @returns {ConflictFact[]} The run conflict facts; empty for a run without a conflict symptom.
 */
export const attribute = (runFacts, record, request, context = {}) => {
  if (!runFacts || !record) return [];
  const signatures = signaturesFor(runFacts.agyVersion, context.signatures ?? SIGNATURES);
  const sources = denialSources(runFacts.denials ?? [], record, request?.profile, context);
  const k8 = sources
    .map((source) => source.conflict)
    .filter(Boolean)
    .filter((fact, at, all) => all.findIndex((other) => other.value === fact.value) === at);
  return [
    ...k4(runFacts, record),
    ...k5(runFacts, record, request, signatures),
    ...k6(record, context.supervision, context.platform),
    ...k7(runFacts, record, signatures),
    ...k8,
    ...k10(runFacts, record, context),
  ];
};

// MARK: - Denial sources

const resolveLexically = (path, base) => {
  const unified = String(path).replaceAll('\\', '/');
  const absolute = unified.startsWith('/') || /^[A-Za-z]:\//.test(unified);
  const joined = absolute ? unified : `${String(base ?? '').replaceAll('\\', '/')}/${unified}`;
  const drive = /^[A-Za-z]:/.exec(joined)?.[0] ?? '';
  const segments = joined
    .slice(drive.length)
    .split('/')
    .reduce((kept, segment) => {
      if (segment === '' || segment === '.') return kept;
      return segment === '..' ? kept.slice(0, -1) : [...kept, segment];
    }, []);
  return `${drive}/${segments.join('/')}`;
};

const insideFolder = (path, folder) => {
  if (!folder) return false;
  const target = resolveLexically(path, folder);
  const root = resolveLexically(folder, '/');
  return target === root || target.startsWith(root.endsWith('/') ? root : `${root}/`);
};

/**
 * Names the known permission action for conflict attribution.
 *
 * @param {import('./agy-events.mjs').DenialEvidence} denial - The denial evidence.
 * @returns {string | null} The known action, or null when the evidence names none.
 */
export const actionKindOf = (denial) => {
  if (denial?.action != null) return ACTION_KINDS.includes(denial.action) ? denial.action : null;
  const source = denial?.source;
  let normalized = null;
  if (source !== 'notice') normalized = permissionAction(denial?.tool, source === 'step' ? denial.text : null);
  // WHY: older result records could put the whole delegate record, including the display name, in the evidence text.
  if (normalized !== null || source === 'denied_actions') return normalized;
  // WHY: legacy permission requests and stderr notices name the permission separately from a tool step.
  if (source === 'request' && ACTION_KINDS.includes(denial.tool)) return denial.tool;
  return ACTION_PATTERN.exec(denial?.text ?? '')?.[1] ?? null;
};

const targetOf = (denial, kind, context, readOnlyApproval) => {
  const named = kind ? new RegExp(String.raw`(?<![a-z_])${kind}\(([^)\n]*)\)`).exec(denial.text ?? '')?.[1] : undefined;
  if (named && named !== '*') return named;
  const step = (context.toolSteps ?? []).find((candidate) => candidate.stepIndex != null && candidate.stepIndex === denial.stepIndex);
  if (typeof step?.path === 'string') return step.path;
  return readOnlyApproval && typeof denial.target === 'string' && denial.target !== '*' ? denial.target : null;
};

const allows = (profile, kind, target, context) =>
  Boolean(kind && target && (ALLOWED_INSIDE[profile] ?? []).includes(kind)
    && (insideFolder(target, context.root) || insideFolder(target, context.contextDir) || (kind === 'read_file' && context.isOwnOutputRead?.(target))));

const readOnlyProfile = (profile) => profile === 'review-read-only' || profile === 'task-read-only';

const fixedDenyKinds = (profile, commandMode) => {
  const part = Object.hasOwn(PROFILES, profile) ? PROFILES[profile] : null;
  if (!part) return new Set();
  const deny = part.overlay({ allow: [], ask: [], deny: [] }, { commandMode })?.permissions.deny ?? [];
  return new Set(deny.map((rule) => /^([a-z_]+)\(\*\)$/.exec(rule)?.[1]).filter(Boolean));
};

const k8Fact = (record, kind, readOnly = false) => {
  // WHY: the read-only overlay replaced the user's asks, so they cannot explain an approval request.
  const ask = readOnly ? {} : record.settings?.permissions?.ask ?? {};
  const exact = (ask.targetsAll ?? []).includes(kind);
  const saved = exact || (ask.kinds?.[kind] ?? 0) > 0;
  return conflictFact({
    id: 'K8',
    part: 'permissions.ask',
    scope: saved ? 'user' : OUTSIDE,
    fileLabel: saved ? (record.settings?.fileLabel ?? null) : null,
    confidence: exact ? 'exact' : 'candidate',
    detection: 'denial',
    failureClass: CONFLICT_CLASS,
    value: kind,
  });
};

const denyLabel = (kind, record, readOnly) => {
  if (!kind) return 'other scope';
  const deny = (record.settings?.permissions?.deny?.kinds?.[kind] ?? 0) > 0;
  if (!readOnly) return deny ? 'user deny rule' : 'other scope';
  const ask = (record.settings?.permissions?.ask?.kinds?.[kind] ?? 0) > 0;
  if (deny === ask) return 'other scope';
  return deny ? 'user deny rule' : 'user ask rule';
};

/**
 * Labels every denial of a run with its source.
 *
 * Fixed denies take precedence over the saved settings. When the read-only overlay converts asks
 * into denies, the source is ambiguous if both lists mention the kind. Only approval denials of
 * actions allowed by the profile can point to K8. Rejected requests keep their answer-table rules.
 *
 * @param {import('./agy-events.mjs').RunFacts['denials']} denials - The denial evidence of the run.
 * @param {import('./agy-inventory.mjs').InheritanceRecord} record - The inheritance record of the job.
 * @param {string} profile - The permission profile of the run.
 * @param {AttributionContext} [context] - The workspace root, the context folder and the tool steps, for the targets that the profile allows.
 * @returns {DenialSource[]} One source per denial, in the order of `denials`.
 */
export const denialSources = (denials, record, profile, context = {}) => {
  const readOnly = readOnlyProfile(profile);
  const fixed = fixedDenyKinds(profile, context.commandMode);
  const seen = (denials ?? []).map((denial, index) => {
    const kind = actionKindOf(denial);
    const requested = denial.kind === 'request_rejected';
    const approval = denial.kind === 'approval_unavailable';
    const target = approval || requested ? targetOf(denial, kind, context, readOnly && approval) : null;
    return { denial, index, kind, approval, requested, target, inside: allows(profile, kind, target, context) };
  });
  // WHY: for write jobs and rejected requests, a targetless report can accompany the denial of an allowed path.
  const insideKinds = new Set(seen.filter((item) => item.inside).map((item) => item.kind));
  return seen.map(({ denial, index, kind, approval, requested, target, inside }) => {
    const source = (label, fields = {}) => ({ denial: index, label, allowRule: null, conflict: null, ...fields });
    const legacyConflict = inside || (target === null && insideKinds.has(kind));
    if (requested) return legacyConflict ? source('inherited conflict', { conflict: k8Fact(record, kind) }) : source('answer table');
    if (fixed.has(kind)) return source('profile');
    if (!approval) return source(denyLabel(kind, record, readOnly));
    if (readOnly ? inside : legacyConflict) {
      return source('inherited conflict', { conflict: k8Fact(record, kind, readOnly) });
    }
    const allowRule = denial.source === 'notice' && !readOnly && kind && kind !== 'custom' ? RULE_PATTERN.exec(denial.text ?? '')?.[0] ?? null : null;
    return source('approval needed', { allowRule });
  });
};
