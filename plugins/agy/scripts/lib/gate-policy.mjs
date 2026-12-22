// SPDX-License-Identifier: Apache-2.0
/** @file Decides every gated Stop from facts, without effects. */

import { PERMISSION_NOTICE_IDS, renderNotice } from './render-notice.mjs';
import { clean, delegateBlock, oneLine, LIMITS } from './render-text.mjs';

/**
 * The verdict that a gate run returns under the gate output schema.
 *
 * @typedef {object} GateVerdict
 * @property {'ALLOW' | 'BLOCK'} decision - The verdict.
 * @property {string} reason - The reason that agy gives; agy text.
 * @property {string[]} paths - The window paths that a BLOCK concerns, as agy names them.
 */

/**
 * The outcome of a window build, as the guard reads it at steps 8 to 11.
 *
 * @typedef {object} WindowFact
 * @property {boolean} ok - Whether the git calls and digests ended within the window bound.
 * @property {import('./gate-window.mjs').GateWindow | null} window - The gate window, or null when the build failed.
 * @property {string | null} problem - The fixed label of a failed build, such as `bound` or `git_failed`; null when ok.
 */

/**
 * The facts of one gated Stop that the guard steps read.
 *
 * The gate hook gathers the facts of a step only when the earlier steps pass. A field that the
 * hook has not gathered yet stays undefined, and the guard stops at the first step whose facts are
 * missing. The policy itself derives the effective session state: a state of another enable time
 * counts as empty.
 *
 * @typedef {object} GuardFacts
 * @property {boolean} stopHookActive - stop_hook_active of the Stop input; step 1.
 * @property {'taken' | 'held'} [lease] - Whether this Stop took the gate lease of its session or another live process holds it; step 2.
 * @property {{status: 'valid' | 'invalid', config: import('./state-gate.mjs').GateConfig | null}} [gate] - The read of `gate.json`; steps 3 and 5.
 * @property {import('./state-gate.mjs').Suspension | null} [suspension] - The suspension of the current enable time, or null; step 4.
 * @property {readonly string[]} [acceptedDisclosureVersions] - The gate disclosure versions that still authorize a review; step 5.
 * @property {import('./state-gate.mjs').GateSessionState | null} [sessionState] - The newest valid session state as read, or null; the policy treats a state of another enable time as empty; steps 3 to 11 and the outcome map.
 * @property {number} [nowMs] - The current time in milliseconds since the epoch, for the breaker cool-down and the record times; step 6.
 * @property {import('./readiness-gate.mjs').CoveringGrant[]} [grants] - The covering grants that R21 found; step 7.
 * @property {WindowFact} [window] - The outcome of the window build; steps 8 to 11.
 * @property {import('./readiness.mjs').LaunchVerdict} [launchVerdict] - The verdict of the launch gate for a hook launch; step 12.
 * @property {'block' | 'allow'} [failurePolicy] - The failure policy of the workspace; the outcome map.
 * @property {boolean} [configInvalid] - Whether `config.json` was invalid, so the default policy applies with a notice.
 * @property {string[]} [activeJobIds] - The active jobs of the session lineage, for the running-task note.
 * @property {number} [elapsedMs] - The time since the start of the Stop entry, for the notice texts.
 * @property {string} [nonce] - The rendering nonce of the delegate block in a verdict block reason.
 */

/**
 * The end of a gate run, as the outcome map reads it at step 13.
 *
 * @typedef {object} GateRunEnd
 * @property {string | null} jobId - The gate job id, or null when the launch created no job.
 * @property {import('./outcome.mjs').Outcome | null} outcome - The classified outcome, or null when the gate deadline came first.
 * @property {import('./outcome.mjs').Notice[]} [notices] - The permission notices of the gate job.
 * @property {boolean} deadline - Whether the Stop entry reached the gate deadline and created `cancel.json`.
 * @property {GateVerdict | null} verdict - The schema-checked verdict of a completed or degraded job, else null.
 * @property {boolean} startupBoundMissed - Whether a `profile_unconfirmed` comes from a missed startup bound without startup evidence, using the last probe record for a probe failure.
 * @property {number} durationMs - The time from the launch to the end of the wait.
 * @property {string | null} [fix] - The fix text of the failure class from the guidance table, or null for the fixed text of this module.
 */

/**
 * The decision of one gated Stop and everything that the gate hook writes and prints for it.
 *
 * @typedef {object} GateDecision
 * @property {'allow' | 'block' | 'none'} decision - The Stop decision; none when no Stop entry waits, as for `gate_abandoned`.
 * @property {string} source - What decided: `step-<n>` for a guard step, or deferral, not_ready, verdict, policy, integrity, local, suspension, abandoned or internal.
 * @property {string | null} reason - The block reason for Claude, or null when the decision allows.
 * @property {string | null} systemMessage - The notice for the user, or null for a silent allow.
 * @property {string | null} windowHash - The hash of the window that the decision covers, or null before the window.
 * @property {string | null} jobId - The gate job id, or null when the Stop started no job.
 * @property {string[]} groundedPaths - The window paths of a grounded BLOCK; empty otherwise.
 * @property {'moves' | 'stays'} mark - Whether the Stop entry writes the next turn mark from the state that it read for the window.
 * @property {import('./state-gate.mjs').GateSessionState | null} nextState - The session state to create, or null when the state stays unchanged.
 * @property {boolean} suspend - Whether the Stop entry creates the suspension of the current enable time.
 * @property {string | null} failureClass - The class of the failure that decided, or null.
 * @property {'unavailable' | 'infrastructure' | 'integrity' | 'breach' | 'local' | 'abandoned' | null} group - The failure group, or null without a failure.
 */

/**
 * The answer of the guard: the decision of the first step that decides, or the next step whose facts the hook must gather.
 *
 * @typedef {{decided: GateDecision} | {pendingStep: number}} GuardResult
 */

/** The consecutive blocks per session after which the gate reports without blocking. */
export const BLOCK_BUDGET = 3;

/** The first cool-down of the breaker, 5 min; each reopening doubles it up to `BREAKER_MAX_MS`. */
export const BREAKER_BASE_MS = 5 * 60 * 1000;

/** The longest cool-down of the breaker, 30 min. */
export const BREAKER_MAX_MS = 30 * 60 * 1000;

/** The bound of the agy reason in a block reason and of each stored finding, in characters. */
export const REASON_LIMIT = 1000;

const FINDINGS_KEPT = 3;
const MS_PER_DAY = 86_400_000;
const SCHEMA_VERSION = 1;

const UNAVAILABLE_CLASSES = new Set([
  'network_error',
  'auth_required',
  'startup_timeout',
  'quota_exhausted',
  'credit_exhausted',
  'rate_limited',
  'timeout',
  'stalled',
]);
const INTEGRITY_CLASSES = new Set(['profile_unconfirmed', 'inherited_config_conflict', 'schema_invalid', 'soft_denied']);
const BREACH_CLASSES = new Set(['read_only_violation', 'outside_read']);
const FANOUT_CLASS = 'fanout_unverified';
const VERDICT_STATES = new Set(['completed', 'degraded']);

const FOOTER = 'Run /agy:review --wait for a full review, or /agy:setup --disable-review-gate to turn the gate off.';
const PREFIX = 'agy review gate:';
const KEPT = 'These edits stay in the next gate window.';

// WHY: the fix text of a gate-local condition is plugin text that no guidance entry holds.
const LOCAL_FIX = Object.freeze({
  window: 'The git calls of the gate window failed or passed their bound of 30 s.',
  input_timeout: 'The hook input did not end within 2 s.',
});

const GRANT_LABELS = Object.freeze({
  allowWrite: 'an allowWrite entry',
  edit_allow_rule: 'an Edit allow rule',
  additional_directory: 'an added folder of permissions.additionalDirectories',
  working_folder: 'the working folder',
  tmpdir: 'TMPDIR',
});

const SANDBOX_CAUSES = Object.freeze({
  root_denied: 'a sandbox that a source the plugin cannot read enables, another sandbox, or folder permissions',
  bind_denied: 'a sandbox that a source the plugin cannot read enables, or another sandbox',
});

const daysFromCivil = (year, month, day) => {
  const y = month <= 2 ? year - 1 : year;
  const era = Math.floor(y / 400);
  const yearOfEra = y - era * 400;
  const dayOfYear = Math.floor((153 * (month + (month > 2 ? -3 : 9)) + 2) / 5) + day - 1;
  const dayOfEra = yearOfEra * 365 + Math.floor(yearOfEra / 4) - Math.floor(yearOfEra / 100) + dayOfYear;
  return era * 146_097 + dayOfEra - 719_468;
};

const civilFromDays = (days) => {
  const shifted = days + 719_468;
  const era = Math.floor(shifted / 146_097);
  const dayOfEra = shifted - era * 146_097;
  const yearOfEra = Math.floor((dayOfEra - Math.floor(dayOfEra / 1460) + Math.floor(dayOfEra / 36_524) - Math.floor(dayOfEra / 146_096)) / 365);
  const dayOfYear = dayOfEra - (365 * yearOfEra + Math.floor(yearOfEra / 4) - Math.floor(yearOfEra / 100));
  const monthPart = Math.floor((5 * dayOfYear + 2) / 153);
  const day = dayOfYear - Math.floor((153 * monthPart + 2) / 5) + 1;
  const month = monthPart < 10 ? monthPart + 3 : monthPart - 9;
  return { year: yearOfEra + era * 400 + (month <= 2 ? 1 : 0), month, day };
};

const ISO_UTC = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3})\d*)?Z$/;

/**
 * Converts an ISO 8601 UTC time of the form that the gate files store into milliseconds since the epoch.
 *
 * @param {unknown} iso - The time, such as `2026-12-10T08:00:00.000Z`.
 * @returns {number | null} The milliseconds, or null for any other form.
 */
export const isoToMs = (iso) => {
  const match = typeof iso === 'string' ? ISO_UTC.exec(iso) : null;
  if (!match) return null;
  const [year, month, day, hour, minute, second] = match.slice(1, 7).map(Number);
  const millis = Number((match[7] ?? '0').padEnd(3, '0'));
  return daysFromCivil(year, month, day) * MS_PER_DAY + ((hour * 60 + minute) * 60 + second) * 1000 + millis;
};

const pad = (value, width) => String(value).padStart(width, '0');

/**
 * Converts milliseconds since the epoch into the ISO 8601 UTC form with milliseconds.
 *
 * @param {number} ms - The milliseconds since the epoch, at or after the year 0.
 * @returns {string} The time, such as `2026-12-10T08:00:00.000Z`.
 */
export const msToIso = (ms) => {
  const days = Math.floor(ms / MS_PER_DAY);
  const rest = ms - days * MS_PER_DAY;
  const { year, month, day } = civilFromDays(days);
  const hour = Math.floor(rest / 3_600_000);
  const minute = Math.floor((rest % 3_600_000) / 60_000);
  const second = Math.floor((rest % 60_000) / 1000);
  return `${pad(year, 4)}-${pad(month, 2)}-${pad(day, 2)}T${pad(hour, 2)}:${pad(minute, 2)}:${pad(second, 2)}.${pad(rest % 1000, 3)}Z`;
};

const retryText = (ms) => `${msToIso(ms).slice(0, 16).replace('T', ' ')} UTC`;

const closedBreaker = () => ({ state: 'closed', openedAt: null, cooldownMs: BREAKER_BASE_MS, failureClass: null });

/**
 * Builds the empty session state of one enable time.
 *
 * @param {string} enabledAt - The enable time that the state belongs to.
 * @returns {import('./state-gate.mjs').GateSessionState} The state with zero counts, no findings and a closed breaker.
 */
export const emptyState = (enabledAt) => ({
  schemaVersion: SCHEMA_VERSION,
  enabledAt,
  blockCount: 0,
  blockHashes: [],
  findings: [],
  breaker: closedBreaker(),
  noticesShown: [],
  lastDecision: null,
});

const effectiveState = (facts) => {
  const enabledAt = facts.gate?.config?.enabledAt ?? facts.sessionState?.enabledAt ?? '';
  const read = facts.sessionState;
  return read && read.enabledAt === enabledAt ? read : emptyState(enabledAt);
};

const breakerPhase = (breaker, nowMs) => {
  if (breaker.state === 'closed') return 'closed';
  const opened = isoToMs(breaker.openedAt);
  return breaker.state === 'open' && opened !== null && nowMs < opened + breaker.cooldownMs ? 'open' : 'half-open';
};

const retryAtMs = (breaker) => (isoToMs(breaker.openedAt) ?? 0) + breaker.cooldownMs;

const withPeriod = (text) => (text && !/[.!?]$/.test(text) ? `${text}.` : text);

const bounded = (text, limit) => {
  const cleaned = clean(text, Number.MAX_SAFE_INTEGER);
  return cleaned.length <= limit ? cleaned : `${cleaned.slice(0, limit - 1)}\u2026`;
};

const notReviewed = (failureClass, jobId, fix) =>
  [`${PREFIX} not reviewed (${failureClass})${jobId ? `, job ${jobId}` : ''}.`, withPeriod(fix), KEPT].filter(Boolean).join(' ');

const unavailableNotice = (failureClass, retryMs) =>
  `${PREFIX} agy was unavailable (${failureClass}). The gate tries again after ${retryText(retryMs)}. ${KEPT}`;

const policyReason = (failureClass, fix) =>
  [`agy stop-time review did not finish: ${failureClass}.`, withPeriod(fix), FOOTER].filter(Boolean).join(' ');

const verdictReason = (reason, paths, nonce) =>
  [
    'agy stop-time review found issues that still need fixes before ending the session.',
    ...delegateBlock([bounded(reason, REASON_LIMIT), `Paths: ${oneLine(paths.join(', '), LIMITS.text)}`], nonce),
    'Fix the issues, or tell the user why they stay. The gate does not block the same edits twice.',
    FOOTER,
  ].join('\n');

const seconds = (ms) => Math.max(0, Math.round((ms ?? 0) / 1000));

const runningNote = (jobId) => `agy job ${jobId} is still running. Check /agy:status and use /agy:cancel ${jobId} to stop it.`;

const grantSource = (grant) => `${GRANT_LABELS[grant.source] ?? grant.source}${grant.file ? ` (${grant.file} settings)` : ''}`;

const core = (fields) => ({
  decision: 'allow',
  source: 'internal',
  reason: null,
  notice: null,
  onceId: null,
  windowHash: null,
  jobId: null,
  groundedPaths: [],
  mark: 'stays',
  nextState: null,
  suspend: false,
  failureClass: null,
  group: null,
  ...fields,
});

const withNotice = (state, id) => (state.noticesShown.includes(id) ? state : { ...state, noticesShown: [...state.noticesShown, id] });

/**
 * Turns a core decision into the GateDecision: once-per-session notices, the running-task note, the first-run notice and the last decision of the state.
 *
 * @param {ReturnType<typeof core>} decided - The core decision.
 * @param {GuardFacts} facts - The facts gathered so far.
 * @param {string[]} [jobNotices] - The formatted permission notices of the current job.
 * @returns {GateDecision} The decision.
 */
const finalize = (decided, facts, jobNotices = []) => {
  const state = effectiveState(facts);
  const onceShown = decided.onceId !== null && state.noticesShown.includes(decided.onceId);
  const configNotice = facts.configInvalid && !state.noticesShown.includes('config_invalid');
  const recorded = [...(decided.onceId && !onceShown ? [decided.onceId] : []), ...(configNotice ? ['config_invalid'] : [])];
  const lines = [
    onceShown ? null : decided.notice,
    ...jobNotices,
    configNotice ? `${PREFIX} the failure policy file of this workspace is invalid, so the policy block applies.` : null,
    ...(facts.activeJobIds ?? []).map(runningNote),
  ].filter(Boolean);
  const base = decided.nextState ?? (recorded.length > 0 ? state : null);
  const nextState = base
    ? {
        ...recorded.reduce((state, id) => withNotice(state, id), base),
        lastDecision: {
          decision: decided.decision,
          source: decided.source,
          failureClass: decided.failureClass,
          jobId: decided.jobId,
          windowHash: decided.windowHash,
          at: msToIso(facts.nowMs ?? 0),
        },
      }
    : null;
  const { notice, onceId, ...rest } = decided;
  return { ...rest, systemMessage: lines.length > 0 ? lines.join('\n') : null, nextState };
};

const windowOf = (facts) => facts.window?.window ?? null;

const stepDecision = (step, fields) => core({ source: `step-${step}`, ...fields });

const notReady = (verdict) => {
  const kind = verdict.placement?.kind;
  if (kind === 'root_denied' || kind === 'bind_denied') {
    return `${PREFIX} sandbox_retry (${kind}). Possible causes: ${SANDBOX_CAUSES[kind]}. ${KEPT}`;
  }
  const reason = verdict.error?.reason ?? verdict.error?.type ?? 'unknown';
  return `${PREFIX} agy is not ready (${reason}). Run /agy:setup.`;
};

/**
 * The guard steps in order. Each step names the facts that it needs and returns a core decision or null.
 */
const STEPS = [
  {
    step: 1,
    needs: () => true,
    decide: (facts) => (facts.stopHookActive ? stepDecision(1, {}) : null),
  },
  {
    step: 2,
    needs: (facts) => facts.lease !== undefined,
    decide: (facts) => (facts.lease === 'held' ? stepDecision(2, { notice: `${PREFIX} a review of this session runs in another process.` }) : null),
  },
  {
    step: 3,
    needs: (facts) => facts.gate !== undefined && facts.sessionState !== undefined && facts.nowMs !== undefined,
    decide: (facts) =>
      facts.gate.status === 'valid'
        ? null
        : stepDecision(3, { onceId: 'gate_invalid', notice: `${PREFIX} the gate file of this workspace is invalid. Run /agy:setup --enable-review-gate.` }),
  },
  {
    step: 4,
    needs: (facts) => facts.suspension !== undefined,
    decide: (facts) =>
      facts.suspension
        ? stepDecision(4, {
            onceId: 'suspended',
            notice: `${PREFIX} suspended in this workspace after job ${facts.suspension.jobId} ended with ${facts.suspension.failureClass}. Run /agy:setup --enable-review-gate to turn it on again.`,
          })
        : null,
  },
  {
    step: 5,
    needs: (facts) => facts.acceptedDisclosureVersions !== undefined,
    decide: (facts) =>
      facts.acceptedDisclosureVersions.includes(facts.gate.config.disclosureVersion)
        ? null
        : stepDecision(5, {
            onceId: 'disclosure_changed',
            notice: `${PREFIX} the gate disclosure changed in this plugin version. Run /agy:setup --enable-review-gate to read it and turn the gate on again.`,
          }),
  },
  {
    step: 6,
    needs: () => true,
    decide: (facts) => {
      const { breaker } = effectiveState(facts);
      return breakerPhase(breaker, facts.nowMs) === 'open'
        ? stepDecision(6, { failureClass: breaker.failureClass, notice: unavailableNotice(breaker.failureClass ?? 'unavailable', retryAtMs(breaker)) })
        : null;
    },
  },
  {
    step: 7,
    needs: (facts) => facts.grants !== undefined,
    decide: (facts) =>
      facts.grants.length > 0
        ? stepDecision(7, { group: 'local', onceId: 'covering_grant', notice: `${PREFIX} off while ${grantSource(facts.grants[0])} allows writes to the data folder.` })
        : null,
  },
  {
    step: 8,
    needs: (facts) => facts.window !== undefined,
    decide: (facts) =>
      facts.window.ok && facts.window.window
        ? null
        : stepDecision(8, { group: 'local', failureClass: 'window', notice: notReviewed('window', null, LOCAL_FIX.window) }),
  },
  {
    step: 9,
    needs: () => true,
    decide: (facts) => (windowOf(facts).paths.length === 0 ? stepDecision(9, { mark: 'moves', windowHash: windowOf(facts).hash }) : null),
  },
  {
    step: 10,
    needs: () => true,
    decide: (facts) => {
      const { hash } = windowOf(facts);
      return effectiveState(facts).blockHashes.some((entry) => entry.hash === hash && entry.source === 'verdict')
        ? core({ source: 'deferral', mark: 'moves', windowHash: hash, notice: `${PREFIX} the gate already reported these edits.` })
        : null;
    },
  },
  {
    step: 11,
    needs: () => true,
    decide: (facts) => {
      const { hash } = windowOf(facts);
      return effectiveState(facts).blockHashes.some((entry) => entry.hash === hash && entry.source === 'policy')
        ? stepDecision(11, { windowHash: hash, notice: `${PREFIX} these edits wait for the next review.` })
        : null;
    },
  },
  {
    step: 12,
    needs: (facts) => facts.launchVerdict !== undefined,
    decide: (facts) =>
      facts.launchVerdict.ok
        ? null
        : core({ source: 'not_ready', group: 'local', windowHash: windowOf(facts).hash, failureClass: facts.launchVerdict.placement?.kind === 'root_denied' || facts.launchVerdict.placement?.kind === 'bind_denied' ? 'sandbox_retry' : 'not_ready', notice: notReady(facts.launchVerdict) }),
  },
];

/**
 * Applies the guard steps 1 to 12 in order to the gathered facts.
 *
 * The first step that decides ends the Stop. A pending step of 13 means that every guard step
 * passed and the gate run starts. Steps 1 to 6 read only the Stop input, the gate lease and the
 * small gate files, so an open breaker costs no settings read, no git call and no process.
 *
 * @param {GuardFacts} facts - The facts gathered so far.
 * @returns {GuardResult} The decision of a step, or the next step whose facts are missing.
 */
export const guard = (facts) => {
  for (const { step, needs, decide: decideStep } of STEPS) {
    if (!needs(facts)) return { pendingStep: step };
    const decided = decideStep(facts);
    if (decided) return { decided: finalize(decided, facts) };
  }
  return { pendingStep: 13 };
};

const normalPath = (path) => (typeof path === 'string' ? path.replace(/^(?:\.\/)+/, '') : '');

// WHY: the data block shows a path with a line break, a quote or a backslash as a JSON string literal, and agy can name the path in that form.
const literalValue = (path) => {
  if (typeof path !== 'string' || path.length < 2 || !path.startsWith('"') || !path.endsWith('"')) return null;
  try {
    const value = JSON.parse(path);
    return typeof value === 'string' ? value : null;
  } catch {
    return null;
  }
};

/**
 * Grounds a verdict in the gate window: keeps the paths of a BLOCK that name a window path, flagged paths included.
 *
 * A BLOCK counts only when at least one path survives. A verdict path counts as it stands and, when
 * it is a JSON string literal, by its value. The worker stores the grounded paths in `result.json`,
 * and the gate hook reads the same rule, so both agree on one window.
 *
 * @param {GateVerdict} verdict - The verdict of the gate run.
 * @param {import('./gate-window.mjs').GateWindow} window - The gate window of the job.
 * @returns {string[]} The grounded paths in the order of the verdict, each once; empty for an ALLOW or an ungrounded BLOCK.
 */
export const ground = (verdict, window) => {
  if (verdict?.decision !== 'BLOCK' || !Array.isArray(verdict.paths)) return [];
  const windowPaths = new Set(window.paths.map((entry) => entry.path));
  const named = verdict.paths.flatMap((path) => [normalPath(path), normalPath(literalValue(path))]);
  return [...new Set(named.filter((path) => windowPaths.has(path)))];
};

/**
 * Names the failure group and class of a gate run end.
 *
 * @param {GateRunEnd} run - The end of the gate run.
 * @returns {{group: GateDecision['group'] | 'verdict', failureClass: string | null, suspendClass: string | null}} The group, the class that the notices name, and the breach class that suspends the gate.
 */
export const failureGroup = (run) => {
  if (run.deadline) return { group: 'unavailable', failureClass: 'gate_deadline', suspendClass: null };
  const outcome = run.outcome;
  if (!outcome) return { group: 'infrastructure', failureClass: 'launch_failed', suspendClass: null };
  const failureClass = outcome.failureClass ?? null;
  if (failureClass === 'gate_abandoned') return { group: 'abandoned', failureClass, suspendClass: null };
  const qualifications = outcome.qualifications ?? [];
  if (outcome.state === 'cancelled') {
    return { group: 'infrastructure', failureClass: 'cancelled', suspendClass: qualifications.find((entry) => BREACH_CLASSES.has(entry)) ?? null };
  }
  if (VERDICT_STATES.has(outcome.state)) {
    if (failureClass === FANOUT_CLASS || qualifications.includes(FANOUT_CLASS)) return { group: 'infrastructure', failureClass: FANOUT_CLASS, suspendClass: null };
    if (run.verdict) return { group: 'verdict', failureClass: null, suspendClass: null };
    return { group: 'integrity', failureClass: failureClass ?? 'schema_invalid', suspendClass: null };
  }
  if (BREACH_CLASSES.has(failureClass)) return { group: 'breach', failureClass, suspendClass: failureClass };
  if (UNAVAILABLE_CLASSES.has(failureClass)) return { group: 'unavailable', failureClass, suspendClass: null };
  if (failureClass === 'inherited_config_conflict' && outcome.part?.id === 'K6') return { group: 'unavailable', failureClass, suspendClass: null };
  if (failureClass === 'profile_unconfirmed' && run.startupBoundMissed) return { group: 'unavailable', failureClass, suspendClass: null };
  if (INTEGRITY_CLASSES.has(failureClass)) return { group: 'integrity', failureClass, suspendClass: null };
  if (failureClass === 'preparation_failed') return { group: 'local', failureClass, suspendClass: null };
  return { group: 'infrastructure', failureClass: failureClass ?? 'incomplete_run', suspendClass: null };
};

const appendCapped = (list, entry, cap) => [...list, entry].slice(-cap);

const verdictCore = (facts, run, state) => {
  const window = windowOf(facts);
  const shared = { source: 'verdict', jobId: run.jobId, windowHash: window.hash };
  const closed = { ...state, breaker: closedBreaker() };
  if (run.verdict.decision === 'ALLOW') {
    return core({
      ...shared,
      mark: 'moves',
      nextState: { ...closed, blockCount: 0, blockHashes: [], findings: [] },
      notice: `${PREFIX} ALLOW for ${window.paths.length} changed paths after ${seconds(run.durationMs)} s.`,
    });
  }
  const grounded = ground(run.verdict, window);
  if (grounded.length === 0) {
    return core({
      ...shared,
      mark: 'moves',
      nextState: closed,
      notice: `${PREFIX} the review blocked without naming a changed path. Job ${run.jobId}: /agy:result ${run.jobId}.`,
    });
  }
  const findings = appendCapped(state.findings, bounded(run.verdict.reason, REASON_LIMIT), FINDINGS_KEPT);
  if (state.blockCount >= BLOCK_BUDGET) {
    return core({
      ...shared,
      mark: 'moves',
      groundedPaths: grounded,
      nextState: { ...closed, findings },
      notice: `${PREFIX} ${BLOCK_BUDGET} blocks in a row in this session. The gate reports without blocking until its next ALLOW. Job ${run.jobId} found an issue: /agy:result ${run.jobId}.`,
    });
  }
  return core({
    ...shared,
    decision: 'block',
    groundedPaths: grounded,
    reason: verdictReason(run.verdict.reason, grounded, facts.nonce ?? ''),
    nextState: {
      ...closed,
      blockCount: state.blockCount + 1,
      blockHashes: appendCapped(state.blockHashes, { hash: window.hash, source: 'verdict' }, BLOCK_BUDGET),
      findings,
    },
    notice: `${PREFIX} BLOCK after ${seconds(run.durationMs)} s, job ${run.jobId}. Claude continues with the reason.`,
  });
};

const openedBreaker = (breaker, phase, nowMs, failureClass) => ({
  state: 'open',
  openedAt: msToIso(nowMs),
  cooldownMs: phase === 'closed' ? BREAKER_BASE_MS : Math.min(breaker.cooldownMs * 2, BREAKER_MAX_MS),
  failureClass,
});

const policyCore = (facts, run, state, group, failureClass, suspendClass) => {
  const window = windowOf(facts);
  const nowMs = facts.nowMs ?? 0;
  const breaker = group === 'unavailable' ? openedBreaker(state.breaker, breakerPhase(state.breaker, nowMs), nowMs, failureClass) : state.breaker;
  const blocks = facts.failurePolicy !== 'allow' && state.blockCount < BLOCK_BUDGET;
  const counted = blocks
    ? { blockCount: state.blockCount + 1, blockHashes: appendCapped(state.blockHashes, { hash: window.hash, source: 'policy' }, BLOCK_BUDGET) }
    : {};
  const changed = blocks || breaker !== state.breaker;
  const fix = run.fix ?? null;
  return core({
    source: 'policy',
    group,
    failureClass,
    jobId: run.jobId,
    windowHash: window.hash,
    decision: blocks ? 'block' : 'allow',
    reason: blocks ? policyReason(failureClass, fix) : null,
    suspend: suspendClass !== null,
    nextState: changed ? { ...state, ...counted, breaker } : null,
    notice: group === 'unavailable' ? unavailableNotice(failureClass, retryAtMs(breaker)) : notReviewed(failureClass, run.jobId, fix),
  });
};

/**
 * Maps the end of a gate run to the Stop decision by the outcome map, the block budget and the failure policy.
 *
 * A verdict counts only when the job ends completed or degraded. Every failure keeps the mark. The
 * failure groups pick the policy, an allow with a notice, or the suspension, and the group of an
 * unavailable or slow reviewer opens the breaker. A degraded run that started an agy subagent
 * takes the failure policy instead of its verdict.
 *
 * @param {GuardFacts} facts - The facts of every guard step, steps 1 to 12 passed.
 * @param {GateRunEnd} outcome - The end of the gate run.
 * @returns {GateDecision} The decision with the next session state and the output texts.
 */
export const decide = (facts, outcome) => {
  const state = effectiveState(facts);
  const { group, failureClass, suspendClass } = failureGroup(outcome);
  const windowHash = windowOf(facts)?.hash ?? null;
  const shared = { jobId: outcome.jobId, windowHash, failureClass, group };
  const jobNotices = group !== 'abandoned' && Array.isArray(outcome.notices)
    ? [...new Set(outcome.notices.filter((notice) => PERMISSION_NOTICE_IDS.includes(notice?.id))
        .map((notice) => renderNotice(notice, 'gate')).filter(Boolean))]
    : [];
  if (group === 'verdict') return finalize(verdictCore(facts, outcome, state), facts, jobNotices);
  if (group === 'unavailable' || group === 'infrastructure') return finalize(policyCore(facts, outcome, state, group, failureClass, suspendClass), facts, jobNotices);
  if (group === 'abandoned') return finalize(core({ ...shared, decision: 'none', source: 'abandoned' }), facts);
  if (group === 'breach') {
    return finalize(
      core({
        ...shared,
        source: 'suspension',
        suspend: true,
        notice: `${PREFIX} suspended in this workspace after job ${outcome.jobId} ended with ${failureClass}. Run /agy:setup --enable-review-gate to turn it on again.`,
      }),
      facts,
      jobNotices,
    );
  }
  return finalize(core({ ...shared, source: group, notice: notReviewed(failureClass, outcome.jobId, outcome.fix ?? null) }), facts, jobNotices);
};

/**
 * Builds the decision of a Stop that an internal error of the Stop entry ended: an allow with a notice under both policies.
 *
 * @param {string} errorClass - The class of the error, such as `TypeError` or a fixed label.
 * @returns {GateDecision} The decision.
 */
export const internalErrorDecision = (errorClass) =>
  finalize(core({ source: 'internal', group: 'local', failureClass: errorClass, notice: `${PREFIX} internal error (${oneLine(errorClass, 80)}). Claude stops without a review.` }), {});

/**
 * Builds the decision of a Stop whose hook input did not end within its bound.
 *
 * @param {boolean} gateHere - Whether the fallback workspace holds `gate.json`, so the notice shows.
 * @returns {GateDecision} The decision: an allow with the notice, or a silent allow.
 */
export const inputTimeoutDecision = (gateHere) =>
  finalize(
    core({
      source: 'input',
      group: 'local',
      failureClass: 'input_timeout',
      notice: gateHere ? `${PREFIX} the hook input did not end within 2 s. Claude stops without a review.` : null,
    }),
    {},
  );

/**
 * Adds one notice line to the systemMessage of a decision, for a condition that the shell found after the policy decided.
 *
 * @param {GateDecision} decided - The decision.
 * @param {string} line - The plugin-text notice.
 * @returns {GateDecision} The decision with the notice appended.
 */
export const addNotice = (decided, line) => ({ ...decided, systemMessage: decided.systemMessage ? `${decided.systemMessage}\n${line}` : line });

/** The notice of a session state whose number another Stop of the session took first. */
export const STATE_DROPPED_NOTICE = `${PREFIX} another Stop of this session wrote the gate state first, so this Stop dropped its update.`;

/**
 * Renders the stdout of a decision: no text for a silent allow, otherwise one JSON object on one line.
 *
 * @param {GateDecision} decided - The decision.
 * @returns {string} The stdout text.
 */
export const renderOutput = (decided) => {
  const json = {
    ...(decided.decision === 'block' ? { decision: 'block', reason: decided.reason } : {}),
    ...(decided.systemMessage ? { systemMessage: decided.systemMessage } : {}),
  };
  return Object.keys(json).length > 0 ? `${JSON.stringify(json)}\n` : '';
};
