// SPDX-License-Identifier: Apache-2.0
/** @file Decides readiness, placement and each launch from collected facts, without effects. */

import { guidance } from './guidance.mjs';
import { contains } from './readiness-gate.mjs';

/** The subcommands whose calls lead to job runs, so the launch gate checks them in full. */
export const LAUNCH_SUBCOMMANDS = Object.freeze(['review', 'adversarial-review', 'task-ticket', 'task', 'transfer']);

/**
 * Every fact that the readiness checks, the placement verdict and the launch gate read.
 *
 * The shell collects the facts before the call. A fact that the caller did not collect is null,
 * and a check over a null fact reports `not_run`. Names from configuration files and agy text in
 * these facts render inside the delegate block only.
 *
 * @typedef {object} ReadinessFacts
 * @property {string} platform - The operating system platform; `win32` marks native Windows.
 * @property {string} nodeVersion - The running Node.js version, which the entry guard already compared with the floor.
 * @property {string} now - The current time as an ISO 8601 string, for the Node.js support dates and the record ages.
 * @property {boolean} delegated - Whether the delegation marker is set, so the plugin stands down inside agy.
 * @property {import('./context.mjs').SandboxSignals} signals - The sandbox name signals of the call.
 * @property {import('./context.mjs').ProbeResult | null} rootProbe - The root-write probe, or null when the call writes no state.
 * @property {import('./context.mjs').ProbeResult | null} bindProbe - The loopback bind probe, or null when the call starts no agy process.
 * @property {boolean} hookLaunch - Whether a hook entry module started the call in process; no option and no variable sets it.
 * @property {import('./host-settings.mjs').HostSettingsView} settings - The listed keys of the readable Claude Code settings files.
 * @property {{subprocessEnvScrub: boolean, disableBackgroundTasks: boolean}} envPolicies - The host policies that the companion environment shows.
 * @property {string} dataFolder - The data folder as the `--state-root` argument spells it, for the printed exclusion entry.
 * @property {string} [stateRoot] - The `--state-root` argument, which the `root_denied` text names; the data folder plus `/state` when absent.
 * @property {import('./readiness-gate.mjs').FolderFacts} folders - The working folder, TMPDIR and the real paths of the settings folders, for the writable-root check and the data-folder check.
 * @property {{registered: boolean, roots: import('./launcher-registry.mjs').LauncherEntry[]}} launcher - Whether the running plugin root is registered, and every registered root.
 * @property {import('./agy-install.mjs').InstallationRecord | null} installation - The cached installation entry, or null when none exists.
 * @property {import('./agy-install.mjs').CandidateVerdict[]} candidates - The candidate verdicts; without a cache entry they hold only the name and file rules.
 * @property {import('./git.mjs').GitFacts | null} git - The installed git version and its missing protections, or null when no git was probed.
 * @property {import('./agy-conflicts.mjs').ConflictFact[] | null} conflicts - The K1, K2 and K3 facts of the inventory read.
 * @property {import('./agy-inventory.mjs').InheritanceRecord | null} inheritance - The inheritance record, for the summary, the route and workspace trust.
 * @property {string | null} billingRoute - The billing route label from the fixed list.
 * @property {import('./agy-install.mjs').SignInState | null} signIn - The sign-in state with its source and time.
 * @property {import('./agy-install.mjs').UsageView | null} usage - The quota view of `--usage`, already masked, or null without the flag.
 * @property {boolean | null} sessionStarted - Whether a start record of the calling session exists, which shows that the hooks ran.
 * @property {boolean | null} workspaceTrusted - Whether trustedWorkspaces holds the workspace root.
 * @property {{root: string, key: string, gitRoot: boolean, containsStateRoot: boolean} | null} workspace - The workspace of the call.
 * @property {import('./context.mjs').HostVersion | null} hostVersion - The advisory host version, or its absence with the reason.
 * @property {number | null} updaterLockAgeMs - The age of agy's updater lock, or null when no lock exists.
 * @property {{ok: boolean, entries: string[]} | null} rootAcl - The Windows ACL check of the state root, or null off native Windows.
 * @property {import('./readiness-gate.mjs').CoveringGrant[] | null} dataFolderGrants - The folders that sandboxed commands can write and that cover the data folder; null when the review-gate check did not run.
 * @property {import('./state-defaults.mjs').DefaultsView | null} defaults - The plugin defaults with their sources.
 * @property {{version: string, medianMs: number, maxMs: number, count: number}[]} probeDurations - The permissions probe durations of the newest 20 probes per agy version.
 * @property {{jobId: string, failureClass: string, at: string}[]} recentStops - The recent quota, credit and rate stops of the workspace.
 * @property {{egress: string[], catalogueVersion: string | null, stateRootBytes: number | null, conversationCount: number | null} | null} dataSection - The facts of the data section.
 */

/**
 * One readiness check with its result.
 *
 * @typedef {object} Check
 * @property {string} id - The check id, R1 to R21.
 * @property {'pass' | 'fail' | 'warn' | 'unknown' | 'not_run'} state - The result; `warn` never blocks, and an unknown sign-in never blocks.
 * @property {'everything' | 'agy_or_state' | 'state_writes' | 'launches' | 'reviews_tasks' | 'jobs' | 'ready' | 'gate_toggle' | 'never'} blocks - What a failure of the check blocks.
 * @property {string | null} guidance - The guidance id of the fix, or null for a check without a fix.
 * @property {Record<string, string | number>} params - The fixed labels and values that the fix text quotes.
 */

/**
 * The placement of one companion call relative to the Claude Code sandbox.
 *
 * @typedef {object} Placement
 * @property {'in_sandbox' | 'no_sandbox' | 'excluded' | 'unconfirmed' | 'hook' | 'root_denied' | 'bind_denied'} kind - The placement.
 * @property {number} rule - The rule of the placement order, 1 to 9, that decided.
 * @property {string[]} signals - The name signals and denied probes that decided, as fixed labels.
 * @property {string[]} unreadableSources - For `no_sandbox` outside native Windows, the settings sources that the plugin cannot read; empty otherwise.
 * @property {string | null} disclosure - The guidance id of the outside-the-sandbox disclosure, or null for a placement that stops the call.
 */

/**
 * The setup report that `render-setup.mjs` renders and `--json` prints.
 *
 * @typedef {object} ReadinessReport
 * @property {boolean} ready - Whether every blocking check passes; an unknown sign-in never blocks.
 * @property {Check[]} checks - The checks in their fixed order.
 * @property {Placement} placement - The placement of the setup call.
 * @property {string[]} nextSteps - The fix texts of the failing blocking checks, in check order.
 * @property {string[]} actionsTaken - The writes of the setup call; `report` returns it empty and the setup handler fills it.
 * @property {string | null} settingsBlock - The sandbox guidance block with the optional exclusion entry, or null on native Windows.
 * @property {string[]} notices - The fixed-label notices of the report, such as an exclusion entry in another form.
 * @property {ReadinessFacts} facts - The facts that the report read.
 */

/**
 * The decision of the launch gate for one call.
 *
 * @typedef {{ok: true, placement: Placement} | {ok: false, error: import('./handlers/cli-contract.mjs').CommandError & {reason?: string}, placement: Placement | null}} LaunchVerdict
 */

// WHY: the end-of-life dates of the Node.js release schedule; a line outside the table shows as unknown and never blocks.
const NODE_END_OF_LIFE = Object.freeze({
  18: '2025-04-30',
  19: '2023-06-01',
  20: '2026-04-30',
  21: '2024-06-01',
  22: '2027-04-30',
  23: '2025-06-01',
  24: '2028-04-30',
  25: '2026-06-01',
  26: '2029-04-30',
  27: '2030-04-30',
});
const HOST_FLOOR = '2.1.323';
const STOP_PLACEMENTS = Object.freeze(['in_sandbox', 'root_denied', 'bind_denied']);
// WHY: these subcommands start no agy run, so their retry text omits the line that names agy.
const NO_AGY_SUBCOMMANDS = Object.freeze(['cancel', 'task-ticket', 'reap']);
const SCOPE_PRECEDENCE = Object.freeze(['managed', 'local', 'project', 'user']);

const versionParts = (version) => (/^(\d+)\.(\d+)\.(\d+)/.exec(version ?? '') ?? []).slice(1).map(Number);
const below = (version, floor) => {
  const [a, b] = [versionParts(version), versionParts(floor)];
  const at = a.findIndex((part, index) => part !== b[index]);
  return at !== -1 && a[at] < b[at];
};

// WHY: the reader reads managed-settings.json before its drop-ins in name order, which is the merge order of Claude Code, so within a scope the value read last wins.
const effectiveValue = (values) => SCOPE_PRECEDENCE.map((scope) => values.findLast((value) => value.scope === scope)).find(Boolean)?.value;

const sandboxEnabled = (settings) => effectiveValue(settings?.sandboxEnabled ?? []) === true;

/**
 * Builds the exclusion entry that setup prints, from the data folder as the `--state-root` argument spells it.
 *
 * @param {string} dataFolder - The data folder.
 * @returns {string} The entry text.
 */
export const exclusionEntry = (dataFolder) => `node "${dataFolder}/launcher/agy-launcher.mjs" *`;

const trustedScope = (value) => value.scope === 'user' || value.scope === 'managed';

const coveringEntry = (facts) => (facts.settings?.excludedCommands ?? []).some((value) => trustedScope(value) && value.value === exclusionEntry(facts.dataFolder));

const writableFolders = (facts) => {
  const settings = facts.settings ?? {};
  const listed = [...(settings.additionalDirectories ?? []), ...(settings.allowWrite ?? []), ...(settings.editAllowPaths ?? [])]
    .map((value) => value.value)
    .filter((value) => typeof value === 'string' && value);
  const resolved = (entry) => (entry ? [entry.path, entry.realPath] : []);
  const realPaths = facts.folders?.realPaths ?? {};
  return [...resolved(facts.folders?.workingFolder), ...resolved(facts.folders?.tmpdir), ...listed, ...listed.map((folder) => realPaths[folder])].filter(
    (folder) => typeof folder === 'string' && folder.length > 1,
  );
};

/**
 * Lists the registered plugin roots that lie in a folder that sandboxed commands can write.
 *
 * The folders compare as the data-folder check of R21 compares them: a trailing glob or
 * separator of a settings entry names the folder itself, and Windows paths compare without case.
 *
 * @param {ReadinessFacts} facts - The collected facts.
 * @returns {string[]} The root paths; empty when every root lies elsewhere.
 */
export const riskyRoots = (facts) => {
  const folders = writableFolders(facts);
  return (facts.launcher?.roots ?? []).map((entry) => entry.root).filter((root) => folders.some((folder) => contains(folder, root)));
};

const signalLabels = (signals) => [
  ...(signals?.sandboxRuntime ? ['SANDBOX_RUNTIME'] : []),
  ...(signals?.srtSshProxyCommand ? ['SRT_SSH_PROXY_COMMAND'] : []),
  ...(signals?.sandboxProxyLogin ? ['sandbox_proxy_login'] : []),
];
const probeLabels = (facts) => [...(facts.rootProbe?.ok === false ? ['root_write_denied'] : []), ...(facts.bindProbe?.ok === false ? ['bind_denied'] : [])];

const placed = (kind, rule, signals = [], unreadableSources = []) => ({
  kind,
  rule,
  signals,
  unreadableSources,
  disclosure: STOP_PLACEMENTS.includes(kind) ? null : `placement.${kind}`,
});

/**
 * Decides the placement of a call by the placement rules in their order; the first match decides.
 *
 * @param {ReadinessFacts} facts - The collected facts.
 * @returns {Placement} The placement.
 */
export const placement = (facts) => {
  if (facts.platform === 'win32') return placed('no_sandbox', 1);
  const names = signalLabels(facts.signals);
  if (names.length > 0) return placed('in_sandbox', 2, names);
  const denied = probeLabels(facts);
  if (denied.length > 0 && sandboxEnabled(facts.settings)) return placed('in_sandbox', 3, denied);
  if (facts.rootProbe?.ok === false) return placed('root_denied', 4, denied);
  if (facts.bindProbe?.ok === false) return placed('bind_denied', 5, denied);
  if (facts.hookLaunch === true) return placed('hook', 6);
  if (!sandboxEnabled(facts.settings)) return placed('no_sandbox', 7, [], [...(facts.settings?.unreadableSources ?? [])]);
  if (coveringEntry(facts)) return placed('excluded', 8);
  return placed('unconfirmed', 9);
};

const check = (id, state, blocks, guidanceId = null, params = {}) => ({ id, state, blocks, guidance: guidanceId, params });

const missingFact = (value) => value === null || value === undefined;
const passingCandidates = (facts) => (facts.candidates ?? []).filter((candidate) => candidate.verdict !== 'skipped');
const conflict = (facts, id) => (facts.conflicts ?? []).find((fact) => fact.id === id);

/**
 * Builds the parameters of the `sandbox_retry` text and the settings block for one call.
 *
 * @param {ReadinessFacts} facts - The collected facts.
 * @param {string} kind - The placement.
 * @param {string} subcommand - The subcommand of the call.
 * @returns {Record<string, string | number>} The parameters.
 */
export const retryParams = (facts, kind, subcommand) => {
  const risky = riskyRoots(facts);
  return {
    kind,
    stateRoot: facts.stateRoot ?? `${facts.dataFolder}/state`,
    dataFolder: facts.dataFolder,
    settingsFile: facts.settings?.userFile ?? '',
    startsAgy: NO_AGY_SUBCOMMANDS.includes(subcommand) ? 0 : 1,
    setup: subcommand === 'setup' ? 1 : 0,
    scrub: facts.envPolicies?.subprocessEnvScrub && facts.platform === 'linux' ? 1 : 0,
    entry: risky.length > 0 ? 'risk' : 'print',
    riskRoots: risky.join(', '),
  };
};

const CHECKS = Object.freeze({
  R1: (facts) => check('R1', 'pass', 'everything', 'R1', { version: facts.nodeVersion }),
  R2: (facts, where) =>
    where.kind === 'in_sandbox' || where.kind === 'bind_denied'
      ? check('R2', 'fail', 'agy_or_state', `sandbox_retry.${where.kind}`, { placement: where.kind })
      : check('R2', 'pass', 'agy_or_state', null, { placement: where.kind }),
  R3: (facts, where) =>
    STOP_PLACEMENTS.includes(where.kind)
      ? check('R3', 'not_run', 'never')
      : check('R3', 'pass', 'never', where.disclosure, { placement: where.kind, unreadable: where.unreadableSources.join(', ') }),
  R4: (facts, where) => {
    if (missingFact(facts.rootProbe)) return check('R4', 'not_run', 'state_writes');
    if (facts.rootProbe.ok) return check('R4', 'pass', 'state_writes');
    const id = where.kind === 'root_denied' ? 'sandbox_retry.root_denied' : 'sandbox_retry.in_sandbox';
    return check('R4', 'fail', 'state_writes', id, { code: facts.rootProbe.code ?? 'unknown' });
  },
  R5: (facts) => {
    if (passingCandidates(facts).length > 0) return check('R5', 'pass', 'launches');
    const ideOnly = (facts.candidates ?? []).some((candidate) => candidate.reason === 'ide_folder');
    return check('R5', 'fail', 'launches', ideOnly ? 'capability_missing.ide_launcher_only' : 'capability_missing.agy_not_found', { platform: facts.platform });
  },
  R6: (facts) => {
    const placedWindow = facts.installation?.window;
    if (!placedWindow) return check('R6', 'not_run', 'never');
    if (placedWindow.state !== 'below_minimum') return check('R6', 'pass', 'never', null, { version: placedWindow.version });
    return check('R6', 'warn', 'never', 'R6', {
      version: placedWindow.version,
      minimum: placedWindow.minimum,
      channel: facts.installation.channel,
    });
  },
  R7: (facts) => {
    if (!facts.git) return check('R7', 'not_run', 'never');
    const missing = facts.git.protections?.missing ?? [];
    const version = facts.git.gitVersion ?? 'unknown';
    return missing.length > 0 ? check('R7', 'warn', 'never', 'R7', { version, missing: missing.join(', ') }) : check('R7', 'pass', 'never', null, { version });
  },
  R8: (facts) => {
    if (missingFact(facts.conflicts)) return check('R8', 'not_run', 'reviews_tasks');
    const fact = conflict(facts, 'K3');
    return fact ? check('R8', 'fail', 'reviews_tasks', 'R8', { file: fact.fileLabel ?? '' }) : check('R8', 'pass', 'reviews_tasks');
  },
  R9: (facts) => {
    if (missingFact(facts.conflicts)) return check('R9', 'not_run', 'jobs');
    return conflict(facts, 'K1') ? check('R9', 'fail', 'jobs', 'R9', { value: 'strict' }) : check('R9', 'pass', 'jobs');
  },
  R10: (facts) => {
    if (missingFact(facts.conflicts)) return check('R10', 'not_run', 'jobs');
    if (!conflict(facts, 'K2')) return check('R10', 'pass', 'jobs');
    return check('R10', 'fail', 'jobs', 'auth_required.api_key', { key: 'GEMINI_API_KEY', scrub: facts.envPolicies?.subprocessEnvScrub ? 'yes' : 'no' });
  },
  R11: (facts) => {
    if (!facts.signIn) return check('R11', 'not_run', 'ready');
    const params = { state: facts.signIn.state, source: facts.signIn.source, at: facts.signIn.at ?? '', unverified: facts.signIn.unverified ? 'yes' : 'no' };
    if (facts.signIn.state === 'signed_out') return check('R11', 'fail', 'ready', 'auth_required.signed_out', params);
    return check('R11', facts.signIn.state === 'unknown' ? 'unknown' : 'pass', 'ready', null, params);
  },
  R12: (facts) => {
    if (missingFact(facts.sessionStarted)) return check('R12', 'not_run', 'gate_toggle');
    return facts.sessionStarted ? check('R12', 'pass', 'gate_toggle') : check('R12', 'fail', 'gate_toggle', 'R12');
  },
  R13: (facts) => {
    const flags = facts.installation?.helpFlags;
    if (!flags) return check('R13', 'not_run', 'never');
    const missing = [...(flags.inputFormat ? [] : ['--input-format']), ...(flags.outputFormat ? [] : ['--output-format'])];
    return missing.length > 0 ? check('R13', 'warn', 'never', 'R13', { flags: missing.join(' and ') }) : check('R13', 'pass', 'never');
  },
  R14: (facts) => {
    if (!facts.installation) return check('R14', 'not_run', 'never');
    return facts.installation.acpProtocolVersion === 1 ? check('R14', 'pass', 'never') : check('R14', 'warn', 'never', 'R14');
  },
  R15: (facts) => {
    if (missingFact(facts.workspaceTrusted)) return check('R15', 'not_run', 'never');
    return facts.workspaceTrusted ? check('R15', 'pass', 'never') : check('R15', 'warn', 'never', 'R15');
  },
  R16: (facts) => {
    if (!facts.hostVersion) return check('R16', 'not_run', 'never');
    const { version, reason } = facts.hostVersion;
    if (!version) return check('R16', 'unknown', 'never', 'R16', { reason: reason ?? 'unknown' });
    return below(version, HOST_FLOOR) ? check('R16', 'warn', 'never', 'R16', { version }) : check('R16', 'pass', 'never', null, { version });
  },
  R17: (facts) => {
    const line = versionParts(facts.nodeVersion)[0];
    const end = NODE_END_OF_LIFE[line];
    if (!end) return check('R17', 'unknown', 'never', null, { line: line ?? 'unknown' });
    return facts.now >= end ? check('R17', 'warn', 'never', 'R17', { line, end }) : check('R17', 'pass', 'never', null, { line, end });
  },
  R18: (facts) => {
    if (!missingFact(facts.updaterLockAgeMs)) return check('R18', 'warn', 'never', 'R18.updater_lock', { minutes: Math.floor(facts.updaterLockAgeMs / 60000) });
    return check('R18', facts.installation?.window ? 'pass' : 'not_run', 'never');
  },
  R19: (facts) => {
    if (facts.platform !== 'win32') return check('R19', 'pass', 'ready');
    if (!facts.rootAcl) return check('R19', 'not_run', 'ready');
    return facts.rootAcl.ok ? check('R19', 'pass', 'ready') : check('R19', 'fail', 'ready', 'R19', { entries: facts.rootAcl.entries.join(', ') });
  },
  R20: (facts) => {
    if (!facts.launcher) return check('R20', 'not_run', 'never');
    return facts.launcher.registered ? check('R20', 'pass', 'never') : check('R20', 'warn', 'never', 'R20');
  },
  R21: (facts) => {
    if (missingFact(facts.dataFolderGrants)) return check('R21', 'not_run', 'gate_toggle');
    if (facts.dataFolderGrants.length === 0) return check('R21', 'pass', 'gate_toggle');
    const label = (grant) => (grant.file ? `${grant.source} in ${grant.file}: ${grant.folder}` : `${grant.source}: ${grant.folder}`);
    return check('R21', 'fail', 'gate_toggle', 'R21', { sources: facts.dataFolderGrants.map(label).join('; ') });
  },
});

/** The check ids in their fixed order. */
export const CHECK_IDS = Object.freeze(Object.keys(CHECKS));

/**
 * Evaluates one readiness check, so setup, the launch gate and the worker preflight share one function per check.
 *
 * @param {string} id - The check id, R1 to R21.
 * @param {ReadinessFacts} facts - The collected facts.
 * @returns {Check} The check result.
 */
export const evaluate = (id, facts) => CHECKS[id](facts, placement(facts));

// WHY: a failed gate-toggle check refuses only the gate flags, so it adds a next step but leaves `ready` alone.
const blocksReady = (result) => result.state === 'fail' && result.blocks !== 'never' && result.blocks !== 'gate_toggle';

const textOf = (result, facts, where) => {
  const params = result.guidance.startsWith('sandbox_retry.') ? retryParams(facts, where.kind, 'setup') : result.params;
  return guidance(result.guidance, params).text;
};

const reportNotices = (facts) => {
  const printed = exclusionEntry(facts.dataFolder);
  const otherForms = (facts.settings?.excludedCommands ?? []).filter(
    (value) => typeof value.value === 'string' && value.value.includes('agy-launcher.mjs') && !(trustedScope(value) && value.value === printed),
  );
  const risky = riskyRoots(facts);
  return [
    ...otherForms.map((value) => `An exclusion entry for the stable launcher in the ${value.scope} settings has another form or scope, so it does not cover /agy calls.`),
    ...(risky.length > 0 ? [`A registered plugin root lies in a folder that sandboxed commands can write: ${risky.join(', ')}.`] : []),
  ];
};

/**
 * Builds the setup report from the facts: the checks R1 to R21, the placement, the ready verdict, the next steps and the settings block.
 *
 * Setup, the launch gate and the worker preflight read the same check functions, so a check
 * never passes in setup and fails at launch on the same facts. A failed check of the review-gate
 * toggle adds its fix to the next steps but leaves `ready` alone.
 *
 * @param {ReadinessFacts} facts - The collected facts.
 * @returns {ReadinessReport} The report.
 */
export const report = (facts) => {
  const where = placement(facts);
  const checks = CHECK_IDS.map((id) => CHECKS[id](facts, where));
  return {
    ready: !checks.some(blocksReady),
    checks,
    placement: where,
    nextSteps: checks.filter((result) => result.state === 'fail' && result.guidance).map((result) => textOf(result, facts, where)),
    actionsTaken: [],
    settingsBlock: facts.platform === 'win32' ? null : guidance('sandbox.block', retryParams(facts, where.kind, 'setup')).text,
    notices: reportNotices(facts),
    facts,
  };
};

const refusal = (type, message, reason, where) => ({ ok: false, error: { type, message, ...(reason ? { reason } : {}) }, placement: where });

/**
 * Decides one call before any job folder, ticket or agy process exists.
 *
 * The checks run in a fixed order and the first failure decides: the delegation marker, the
 * placement, then for a launch subcommand the agy candidate. An agy version below the supported
 * minimum refuses nothing; setup names it in a warning. Calls that start no job, such as cancel
 * and the internal reap, meet only the placement.
 *
 * @param {string} subcommand - The companion subcommand of the call.
 * @param {ReadinessFacts} facts - The collected facts.
 * @returns {LaunchVerdict} The verdict.
 */
export const launchGate = (subcommand, facts) => {
  const launches = LAUNCH_SUBCOMMANDS.includes(subcommand);
  if ((launches || subcommand === 'setup') && facts.delegated) return refusal('delegated_run', guidance('delegated_run').text, null, null);
  const where = placement(facts);
  if (STOP_PLACEMENTS.includes(where.kind)) {
    return refusal('sandbox_retry', guidance(`sandbox_retry.${where.kind}`, retryParams(facts, where.kind, subcommand)).text, where.kind, where);
  }
  if (!launches) return { ok: true, placement: where };
  const candidate = CHECKS.R5(facts, where);
  if (candidate.state === 'fail') return refusal('capability_missing', guidance(candidate.guidance, candidate.params).text, candidate.guidance.split('.')[1], where);
  return { ok: true, placement: where };
};

