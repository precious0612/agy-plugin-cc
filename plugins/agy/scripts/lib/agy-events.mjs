// SPDX-License-Identifier: Apache-2.0
/** @file Decodes agy print-mode output into AgentEvent and RunFacts and merges normalized denial evidence, without effects. */

import { ACTION_KINDS, PERMISSION_ERROR_PREFIX, permissionAction, toolClass, toolPath } from './agy-tools.mjs';
import { redact } from './redact.mjs';

/**
 * One decoded line of agy output.
 *
 * `kind` is init, step, result, notice or unknown. The other fields depend on the kind.
 *
 * @typedef {{kind: string} & Record<string, unknown>} AgentEvent
 */

/**
 * The facts of one finished run that the outcome policy reads.
 *
 * @typedef {object} RunFacts
 * @property {{code: number | null, signal: string | null, spawnError: string | null}} exit - How agy ended.
 * @property {string | null} conversationId - The conversation id of the init line or the result.
 * @property {string | null} resultStatus - success, error, cancelled, interrupted, invalid, waiting, running or other; null without a result line.
 * @property {string | null} rawResultStatus - The status value as agy sent it.
 * @property {string | null} finishedReason - The `finished_reason` of the result, when agy sends one.
 * @property {unknown} structuredOutput - The `structured_output` of the result, or null.
 * @property {string | null} response - The response text of the result.
 * @property {boolean} schemaEchoed - Whether the result echoed the output schema.
 * @property {DenialEvidence[]} denials - The denial evidence.
 * @property {string | null} agyError - The AGY_ERROR line of stderr.
 * @property {number} decodeFailures - The count of stdout lines that are not JSON.
 * @property {number} unknownEvents - The count of JSON lines with an unknown event value.
 * @property {string} stderrTail - The masked tail of stderr: its newest whole lines within 8,192 characters.
 * @property {string} agyVersion - The version of the binary that ran, or unknown.
 * @property {object | null} drain - The pipe and process-group state after exit.
 * @property {object | null} usage - The token usage of the result.
 * @property {boolean} [promptSent] - Whether the adapter wrote the user event; present for a RunSpec with `initCheck`.
 * @property {{phase: string, reason: string, signal: string, at: string} | null} [pluginStop] - The stop that the plugin sent before the prompt, such as a failed init check or a missed startup bound.
 * @property {import('./agy-profiles-confirm.mjs').Confirmation | null} [confirmation] - The verdict of the profile confirmation at init.
 * @property {{cwd: string | null, permissionMode: string | null, model: string | null, agent: string | null, toolCount: number | null, schemaAccepted: boolean} | null} [init] - The facts of the first init event, which the confirmation and the conflict rules read.
 * @property {import('./agy-install.mjs').BinaryIdentity | null} [identity] - The binary identity after the spawn event, which a review compares with the identity of its probe spawn.
 * @property {number | null} [numTurns] - The `num_turns` of the result.
 * @property {string | null} [responseText] - The result response, or the streamed agent_response text when no result line arrives.
 * @property {unknown} [schemaEcho] - The `json_schema` that the result echoed, for the notice when it differs from the sent schema.
 * @property {{stepIndex: number | null, name: string | null, toolClass: import('./agy-tools.mjs').ToolClass, lastState: string, open: boolean, path: string | null, errorText: string | null, deniedKind: string | null}[]} [toolSteps] - Every tool step with its class, its last state, its path parameter, its error text and the denial kind that its text names; the worker resolves the paths after the run.
 * @property {{name: string, toolClass: import('./agy-tools.mjs').ToolClass, count: number, done: number, open: number, errors: number}[]} [census] - The tool census: one entry per tool name.
 * @property {{stepIndex: number | null, tool: string | null, text: string}[]} [otherToolErrors] - The tool errors that are no denial; they become notices.
 * @property {string[]} [softDenyNotices] - The auto-deny notices of stderr, verbatim.
 * @property {unknown[] | null} [deniedActions] - The `denied_actions` of the result, as agy sent them.
 * @property {{stepIndex: number | null, type: string | null, role: string | null, workspaces: string[]}[]} [subagents] - The agy subagents that steps report, with their workspace URIs.
 * @property {number} [unknownStderrLines] - The count of stderr lines that no notice class knows.
 * @property {{spawn: string | null, init: string | null, userEvent: string | null, firstStep: string | null}} [marks] - The startup marks of the run.
 * @property {import('./agy-signatures.mjs').StartupFacts | null} [startup] - The startup evidence: sign-in, network and sandbox signatures and the startup stop.
 * @property {import('./agy-signatures.mjs').BillingFacts | null} [billing] - The billing evidence of quota, credit and rate stops.
 * @property {{status: string | null, code: string | null, retryable: boolean | null} | null} [agyErrorPayload] - The canonical status, the HTTP or gRPC code and the retryability of the AGY_ERROR line.
 * @property {{kind: string, options: string[], answer: string, rule: string}[]} [requests] - The permission requests and their answers of a run over ACP.
 * @property {string} [transport] - The transport of the run: print, or acp for a verified transport-table entry.
 * @property {LogFacts | null} [logFacts] - The diagnostic facts of the agy log, read after the drain.
 * @property {boolean} [printTimeoutLine] - Whether stderr carried the print-timeout line of agy.
 * @property {string | null} [resultError] - The `error` value of the result line as text, such as the startup error of an ERROR envelope.
 * @property {boolean} [conversationNotFound] - Whether stderr reported that the conversation of a follow-up is unknown.
 * @property {boolean} [resumeNotice] - Whether stderr reported that agy stopped subagents or background tasks of the previous turn.
 */

/**
 * The permission action and the delegate text associated with a denial.
 *
 * @typedef {object} DenialEntry
 * @property {string | null} action - The permission action.
 * @property {string | null} displayName - The delegate's display name.
 * @property {string | null} tool - The canonical tool name.
 * @property {string | null} target - The target of the denied call.
 * @property {string} kind - The kind of denial evidence.
 * @property {string} [label] - The source of the denial, when attributed.
 * @property {string | null} allowRule - The allow rule that the evidence quotes.
 */

/**
 * A denial with its source and the evidence text available for attribution.
 *
 * @typedef {Partial<DenialEntry> & {source: string, kind: string, stepIndex?: number | null, text: string}} DenialEvidence
 */

/**
 * The diagnostic facts of one agy log, `agy.log` or `probe.log` of the job folder.
 *
 * The facts serve diagnosis and the choice among startup failure classes only; they never change a job state.
 * Every line is masked before it enters the facts.
 *
 * @typedef {object} LogFacts
 * @property {string | null} effectiveSettings - The masked effective-settings line, or null when the log holds none.
 * @property {string | null} workspace - The masked workspace line, or null.
 * @property {number | null} hooksFiles - The count of loaded hooks.json files that the hooks line names, or null.
 * @property {{started: boolean, succeeded: boolean}} signIn - Whether a silent sign-in started and whether it succeeded.
 * @property {string[]} lines - The masked diagnostic lines that the facts came from, bounded.
 * @property {string | null} [version] - The agy version whose line forms applied.
 * @property {boolean} [effectiveSettingsSeen] - Whether the log holds an effective-settings line.
 * @property {boolean} [workspaceSeen] - Whether the log holds a workspace line.
 */

const STEP_STATES = { ACTIVE: 'active', DONE: 'done', ERROR: 'error' };
const STEP_TYPES = new Set(['user_input', 'agent_response', 'tool', 'checkpoint', 'finish']);
const RESULT_STATUSES = {
  SUCCESS: 'success',
  ERROR: 'error',
  CANCELLED: 'cancelled',
  CANCELED: 'cancelled',
  INTERRUPTED: 'interrupted',
  INVALID: 'invalid',
  WAITING: 'waiting',
  RUNNING: 'running',
};
// WHY: agy 1.5.20 reports a rule denial only as this TOOL_ERROR text; per-version fixtures guard it.
const DENY_RULE_TEXT = /\bdeny rule\b/i;
// WHY: the soft denial of a headless run shows as this stderr text and as "user denied permission" in a step.
const APPROVAL_UNAVAILABLE_TEXT = /auto-denied|cannot prompt for|user denied permission/i;
const APPROVAL_DENIED_PREFIX = /^(?:user )?denied permission\b/i;
const NOTICE_CLASSES = [
  ['agy_error', /\bAGY_ERROR\b/],
  ['soft_deny', /auto-denied|cannot prompt for/i],
  ['auth_required', /authentication required|sign in to continue/i],
  ['print_timeout', /print[ -]?timeout/i],
  // WHY: no recording shows these two texts; the synthetic forms of the task fixtures stand in until the live suite records them.
  ['conversation_not_found', /\bconversation\b.*\bnot found\b/i],
  ['resume_notice', /\bstopped\b.*\b(?:subagents?|background tasks?)\b/i],
  ['error_marker', /^error:/i],
];
const STDERR_TAIL_LIMIT = 8192;
// WHY: the mask reads a bounded window, so a long stderr costs a fixed amount, and the window is wide enough that its masked text still fills the stored tail.
const STDERR_MASK_WINDOW = 65_536;

const text = (value) => (typeof value === 'string' ? value : null);
const number = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : null);
const object = (value) => (value && typeof value === 'object' && !Array.isArray(value) ? value : null);

const parseJson = (line) => {
  try {
    return { value: JSON.parse(line) };
  } catch {
    return undefined;
  }
};

const initEvent = (line) => {
  const init = object(line.init) ?? {};
  return {
    kind: 'init',
    conversationId: text(line.conversation_id) ?? text(init.conversation_id),
    cwd: text(init.cwd),
    permissionMode: text(init.permission_mode),
    model: text(init.model),
    agent: text(init.agent),
    toolCount: Array.isArray(init.tools) ? init.tools.length : null,
    schemaAccepted: init.json_schema !== undefined && init.json_schema !== null,
  };
};

const denialKind = (error) => {
  if (error?.type !== 'TOOL_ERROR') return null;
  const reason = (text(error.message) ?? '').replace(PERMISSION_ERROR_PREFIX, '');
  if (APPROVAL_DENIED_PREFIX.test(reason)) return 'approval_unavailable';
  if (DENY_RULE_TEXT.test(reason)) return 'deny_rule';
  if (APPROVAL_UNAVAILABLE_TEXT.test(reason)) return 'approval_unavailable';
  return null;
};

const stepEvent = (line) => {
  const step = object(line.step_update) ?? {};
  const rawState = text(step.state);
  const rawStepType = text(step.step_type);
  const tool = object(step.tool_info) ?? {};
  const error = object(tool.error) ?? object(step.error);
  const lowered = rawStepType?.toLowerCase();
  const kindOfDenial = denialKind(error);
  return {
    kind: 'step',
    index: number(step.step_index),
    state: STEP_STATES[rawState?.toUpperCase()] ?? 'other',
    rawState,
    stepType: STEP_TYPES.has(lowered) ? lowered : 'other',
    rawStepType,
    toolName: text(step.tool_name) ?? text(tool.name),
    parameters: object(tool.parameters),
    output: tool.output ?? null,
    error: error ? { type: text(error.type), message: text(error.message) } : null,
    denied: kindOfDenial !== null,
    deniedKind: kindOfDenial,
    textDelta: text(step.text_delta),
    // WHY: agy names the subagent record `subagent_info`; older test scenarios name it `subagents`.
    subagents: step.subagent_info ?? tool.subagent_info ?? step.subagents ?? null,
    usage: object(step.usage),
    durationSeconds: number(step.duration_seconds),
  };
};

const resultEvent = (line) => {
  const result = object(line.result) ?? {};
  const rawStatus = text(result.status);
  return {
    kind: 'result',
    conversationId: text(result.conversation_id) ?? text(line.conversation_id),
    status: RESULT_STATUSES[rawStatus?.toUpperCase()] ?? 'other',
    rawStatus,
    response: text(result.response),
    structuredOutput: result.structured_output ?? null,
    schemaEcho: result.json_schema ?? null,
    durationSeconds: number(result.duration_seconds),
    numTurns: number(result.num_turns),
    usage: object(result.usage),
    finishedReason: text(result.finished_reason),
    deniedActions: Array.isArray(result.denied_actions) ? result.denied_actions : null,
    error: result.error ?? null,
  };
};

// WHY: a Map holds no inherited keys, so an `event` value such as `hasOwnProperty` or `__proto__` finds no decoder.
const DECODERS = new Map([
  ['init', initEvent],
  ['step_update', stepEvent],
  ['result', resultEvent],
]);

/**
 * Decodes one stdout line of agy print mode into one AgentEvent.
 *
 * The reader is tolerant. A JSON object with an unknown `event` value yields an unknown event. A
 * step line with an unknown state or step type yields a step event with the value other and the
 * wire value kept. Extra fields are ignored.
 *
 * @param {string} line - One stdout line without its line break.
 * @returns {AgentEvent | undefined} The event, or undefined when the line is not JSON, which counts as a decode failure.
 */
export const toEvent = (line) => {
  const parsed = parseJson(line);
  if (!parsed) return undefined;
  const value = parsed.value;
  const decode = object(value) ? DECODERS.get(value.event) : undefined;
  return decode ? decode(value) : { kind: 'unknown', raw: value };
};

/**
 * Classifies one stderr line of agy as a notice.
 *
 * @param {string} line - One stderr line without its line break.
 * @returns {AgentEvent} A notice event with its class (agy_error, soft_deny, auth_required, print_timeout, conversation_not_found, resume_notice, error_marker or other) and the text.
 */
export const noticeOf = (line) => {
  const match = NOTICE_CLASSES.find(([, pattern]) => pattern.test(line));
  return { kind: 'notice', class: match ? match[0] : 'other', text: line };
};

/**
 * Encodes the turn text as the one stream-json `user` event that agy reads on stdin.
 *
 * @param {string} turnText - The prompt text.
 * @returns {string} The stdin line, with its line break.
 */
export const encodeTurn = (turnText) => `${JSON.stringify({ event: 'user', message: { content: turnText } })}\n`;

const RULE_KINDS = ['deny', 'ask', 'allow'];

const envelopeOf = (envelopeText) =>
  String(envelopeText ?? '')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => parseJson(line)?.value)
    .findLast((value) => object(value) && object(value.command));

const rulesOf = (entries) =>
  entries.flatMap((entry) =>
    RULE_KINDS.flatMap((kind) =>
      (Array.isArray(entry[kind]) ? entry[kind] : [])
        .filter((rule) => typeof rule === 'string')
        .map((rule) => ({ scope: text(entry.scope) ?? 'unknown', kind, rule })),
    ),
  );

/**
 * Parses the JSON envelope of the prompt-free `/permissions` probe into probe facts.
 *
 * The reader takes the last stdout line that parses as an object with a `command` entry. An
 * envelope that does not parse, or that lacks the permissions list, yields facts with `readable`
 * false, so the profile confirmation fails closed on a new output shape.
 *
 * @param {string} envelopeText - The stdout text of the probe.
 * @returns {Omit<import('./backend-print-probe.mjs').ProbeFacts, 'exit' | 'durationMs'>} The parsed facts; the probe runner adds the exit and the duration.
 */
export const toProbeFacts = (envelopeText) => {
  const envelope = envelopeOf(envelopeText);
  const permissions = envelope?.command?.data?.permissions;
  const validList = (list) => Array.isArray(list) && list.every((rule) => typeof rule === 'string');
  const validEntry = (entry) =>
    object(entry) && typeof entry.scope === 'string' && entry.scope.length > 0 &&
    RULE_KINDS.every((key) => !Object.hasOwn(entry, key) || validList(entry[key]));
  if (
    !Array.isArray(permissions) || !permissions.every(validEntry) ||
    permissions.filter((entry) => entry.scope === 'global').length > 1 ||
    (Object.hasOwn(envelope, 'conversation_id') && typeof envelope.conversation_id !== 'string')
  ) {
    return { readable: false, rules: [], scopes: [], status: null, numTurns: null, conversationId: null, globalDeny: [], globalAllow: [], globalAsk: [] };
  }
  const global = permissions.find((entry) => entry.scope === 'global');
  const rules = rulesOf(permissions);
  return {
    readable: true,
    rules,
    scopes: permissions.map(({ scope }) => scope),
    status: text(envelope.status),
    numTurns: number(envelope.num_turns),
    conversationId: typeof envelope.conversation_id === 'string' ? envelope.conversation_id : null,
    globalDeny: global?.deny ?? [],
    globalAllow: global?.allow ?? [],
    globalAsk: global?.ask ?? [],
  };
};

// WHY: the agy log format is undocumented, so these forms only feed diagnostics and never a job state.
const LOG_FORMS = Object.freeze({
  effectiveSettings: /effective settings/i,
  workspace: /\bworkspace\b/i,
  hooks: /(\d+)\s+hooks\.json/i,
  signInStarted: /sign[- ]?in|silent auth/i,
  signInSucceeded: /\bsigned in\b|\b(?:sign-?in|auth)\w{0,12} (?:succeeded|completed?|ok)\b/i,
});

/**
 * Extracts the diagnostic facts of an agy log.
 *
 * The log can hold the account address, and the masking table is not available to this module, so
 * the facts keep counts and flags only: the line fields stay null and `lines` stays empty.
 *
 * @param {string} logText - The bounded text of `agy.log` or `probe.log`.
 * @param {string} version - The agy version of the run, which selects the line forms.
 * @returns {LogFacts} The log facts.
 */
export const toLogFacts = (logText, version) => {
  const lines = String(logText ?? '').split('\n');
  const hooksLine = lines.map((line) => LOG_FORMS.hooks.exec(line)).find(Boolean);
  return {
    effectiveSettings: null,
    workspace: null,
    hooksFiles: hooksLine ? Number(hooksLine[1]) : null,
    signIn: {
      started: lines.some((line) => LOG_FORMS.signInStarted.test(line)),
      succeeded: lines.some((line) => LOG_FORMS.signInSucceeded.test(line)),
    },
    lines: [],
    version: version ?? null,
    effectiveSettingsSeen: lines.some((line) => LOG_FORMS.effectiveSettings.test(line)),
    workspaceSeen: lines.some((line) => LOG_FORMS.workspace.test(line)),
  };
};

const stepDenials = (events, steps) => {
  const denied = events.filter((event) => event.kind === 'step' && event.denied);
  // WHY: agy can repeat a step update for one step index, and one denied step is one denial.
  const byStep = new Map(denied.map((event, at) => [event.index ?? `unindexed-${at}`, event]));
  return [...byStep.values()].map((event) => {
    const tool = event.toolName ?? steps.find((step) => step.stepIndex !== null && step.stepIndex === event.index)?.name ?? null;
    const message = event.error?.message ?? '';
    const quotedTarget = PERMISSION_ERROR_PREFIX.exec(message)?.[1];
    // WHY: agy refuses more tools as custom than the plugin knows, and only the message identifies that action.
    const explicitCustom = message.startsWith('permission check failed for custom "') ? 'custom' : null;
    return {
      source: 'step',
      kind: event.deniedKind,
      stepIndex: event.index,
      action: permissionAction(tool, message) ?? explicitCustom,
      displayName: null,
      tool,
      target: quotedTarget === undefined ? null : text(parseJson(quotedTarget)?.value),
      text: message,
    };
  });
};

// WHY: the permission in the fixed notice identifies the action without relying on the suggested rule.
const NOTICE_PERMISSION = /\brequired the "([^"]+)" permission\b/;

const noticeDenials = (events) =>
  events
    .filter((event) => event.kind === 'notice' && event.class === 'soft_deny')
    .map((event) => {
      const action = NOTICE_PERMISSION.exec(event.text)?.[1];
      return {
        source: 'notice',
        kind: 'approval_unavailable',
        action: ACTION_KINDS.includes(action) ? action : null,
        displayName: null,
        tool: null,
        target: null,
        text: event.text,
      };
    });

const actionDenials = (result) =>
  (result?.deniedActions ?? []).map((record) => {
    const value = object(record);
    const tool = text(value?.tool);
    return {
      source: 'denied_actions',
      kind: 'approval_unavailable',
      action: text(value?.action) ?? permissionAction(tool),
      displayName: text(value?.display_name),
      tool,
      target: null,
      // WHY: the result record has no error message, and its display text must never supply an action or rule.
      text: '',
    };
  });

const denialKey = (action, target, kind) => JSON.stringify([action, target, kind]);

// WHY: agy can show a tool's words in a different order in its display name, so compare sorted lower-case words.
const denialWords = (name) => name
  .replace(/(?<=\p{Lu})(?=\p{Lu}\p{Ll})|(?<=\p{Ll})(?=\p{Lu})/gu, ' ')
  .replace(/(?<=\p{L})(?=\p{Nd})|(?<=\p{Nd})(?=\p{L})/gu, ' ')
  .toLowerCase().split(/[ _-]+/).filter(Boolean).sort().join(' ');

const denialName = (denial) => denial.displayName ?? denial.tool ?? null;

const sameDenialTool = (entry, report) => {
  // WHY: agy gives each tool one display name, so different display names identify different tools.
  if (entry.displayName != null && report.displayName != null) return entry.displayName === report.displayName;
  const entryName = denialName(entry);
  return entryName !== null && denialWords(entryName) === denialWords(denialName(report));
};

const isPermissionOnlyCustom = (entry) =>
  entry.action === 'custom' && denialName(entry) === null && entry.target === null && entry.allowRule === null;

const targetlessMatch = (entries, action, denial) => {
  const { kind, displayName } = denial;
  const compatibleName = ([, entry]) => entry.displayName == null || displayName == null || entry.displayName === displayName;
  const sameKind = [...entries].filter(([, entry]) => entry.kind === kind);
  const sameAction = sameKind.filter(([, entry]) => entry.action === action);
  if (action === 'custom' && denialName(denial) !== null) {
    const candidates = sameAction.filter(([, entry]) => sameDenialTool(entry, denial));
    return candidates.find(([, entry]) => entry.target === null)?.[0]
      ?? (candidates.length === 1 ? candidates[0][0] : undefined);
  }
  const match = sameAction.find((candidate) => candidate[1].target === null && compatibleName(candidate))
    ?? (sameAction.length === 1 ? sameAction[0] : undefined)
    ?? (action === null && sameKind.length === 1 ? sameKind[0] : undefined);
  return match && compatibleName(match) ? match[0] : undefined;
};

const inferredDenialAction = (denial, tool, isStep) => {
  if (denial.source === 'notice') return null;
  return permissionAction(tool, isStep ? denial.text : null);
};

/**
 * Merges step denials and other reports into a list of denied actions.
 *
 * Steps group by kind, action and target. Other reports attach in their supplied order.
 * A named custom report attaches only to an entry whose name holds the same words.
 * A nameless custom entry without a target or rule is left out beside a named one of the same kind.
 * A step label takes precedence because the step identifies the denied target.
 *
 * @param {DenialEvidence[]} denials - The normalized evidence of the run.
 * @param {{stepIndex: number | null, name?: string | null, path?: string | null}[]} steps - The tool steps, with resolved paths when available.
 * @returns {DenialEntry[]} The merged entries.
 */
export const mergeDenials = (denials, steps) => {
  const byStep = new Map(steps.filter((step) => step.stepIndex != null).map((step) => [step.stepIndex, step]));
  const entries = new Map();
  // WHY: agy can report the same refusal in a step, a result record and a notice. All step targets must be known before matching the reports.
  const stepEvidence = denials.filter((denial) => denial.source === 'step');
  const targetlessEvidence = denials.filter((denial) => denial.source !== 'step');
  for (const denial of [...stepEvidence, ...targetlessEvidence]) {
    const isStep = denial.source === 'step';
    const step = isStep ? byStep.get(denial.stepIndex) : null;
    const tool = denial.tool ?? step?.name ?? null;
    const action = denial.action ?? inferredDenialAction(denial, tool, isStep);
    const target = isStep ? step?.path ?? denial.target ?? null : null;
    const key = isStep ? denialKey(action, target, denial.kind)
      : targetlessMatch(entries, action, denial) ?? Symbol();
    const prior = entries.get(key);
    const label = prior?.label ?? denial.label;
    const entry = {
      action: prior ? prior.action : action,
      displayName: prior?.displayName ?? denial.displayName ?? null,
      tool: prior?.tool ?? tool,
      target: prior ? prior.target : target,
      kind: prior?.kind ?? denial.kind,
      allowRule: prior?.allowRule ?? denial.allowRule ?? null,
      ...(label != null ? { label } : {}),
    };
    entries.set(key, entry);
  }
  const merged = [...entries.values()];
  // WHY: such an entry comes from a notice naming only the permission, so it adds nothing beside a named refusal of the same kind.
  return merged.filter((entry) => !isPermissionOnlyCustom(entry) || !merged.some((other) =>
    other.kind === entry.kind && other.action === 'custom' && denialName(other) !== null));
};

/**
 * Keeps the newest whole lines of a text within a length bound.
 *
 * A cut text starts at the first line start inside the bound, so it never begins inside a line. A
 * last line that alone exceeds the bound keeps only its own end.
 *
 * @param {string} value - The text.
 * @param {number} limit - The largest length to keep.
 * @returns {string} The kept text.
 */
const lineTail = (value, limit) => {
  if (value.length <= limit) return value;
  const from = value.length - limit;
  const lineBreak = value.indexOf('\n', from - 1);
  return lineBreak === -1 || lineBreak === value.length - 1 ? value.slice(from) : value.slice(lineBreak + 1);
};

// WHY: the mask runs before the cut, so no cut separates a secret from the scheme, the name or the key header that its mask needs.
const boundTail = (value) => lineTail(redact(lineTail(value, STDERR_MASK_WINDOW), null).text, STDERR_TAIL_LIMIT);

const PRINT_TIMEOUT_LINE = /\[agy\] print timeout after/i;

const hasSubagents = (value) => (Array.isArray(value) ? value.length > 0 : Boolean(object(value)));

/**
 * Groups the tool step updates of a run by step index and keeps the last state of each step.
 *
 * @param {AgentEvent[]} events - The decoded events.
 * @param {string} version - The agy version of the run, which selects the tool table.
 * @returns {NonNullable<RunFacts['toolSteps']>} One entry per tool step in first-seen order.
 */
const toolStepsOf = (events, version) => {
  const steps = events.filter((event) => event.kind === 'step' && event.stepType === 'tool');
  const groups = new Map();
  steps.forEach((event, at) => {
    const key = event.index ?? `unindexed-${at}`;
    groups.set(key, [...(groups.get(key) ?? []), event]);
  });
  return [...groups.values()].map((updates) => {
    const last = updates.at(-1);
    const name = updates.map((update) => update.toolName).findLast(Boolean) ?? null;
    const fanout = updates.some((update) => hasSubagents(update.subagents));
    return {
      stepIndex: last.index,
      name,
      toolClass: fanout ? 'fanout' : toolClass(version, name),
      lastState: last.state,
      open: last.state !== 'done' && last.state !== 'error',
      path: toolPath(version, name, updates.map((update) => update.parameters).findLast(Boolean) ?? null),
      errorText: last.state === 'error' ? last.error?.message ?? '' : null,
      deniedKind: last.deniedKind ?? null,
    };
  });
};

const censusOf = (toolSteps) =>
  [...new Set(toolSteps.map((step) => step.name ?? ''))].map((name) => {
    const ofName = toolSteps.filter((step) => (step.name ?? '') === name);
    return {
      name,
      toolClass: ofName[0].toolClass,
      count: ofName.length,
      done: ofName.filter((step) => step.lastState === 'done').length,
      open: ofName.filter((step) => step.open).length,
      errors: ofName.filter((step) => step.lastState === 'error').length,
    };
  });

const subagentRecord = (stepIndex, value) => {
  const entry = object(value) ?? {};
  return {
    stepIndex,
    type: text(entry.type) ?? text(entry.subagent_type),
    role: text(entry.role),
    workspaces: (Array.isArray(entry.workspaces) ? entry.workspaces : []).filter((uri) => typeof uri === 'string'),
  };
};

const subagentsOf = (events) =>
  events
    .filter((event) => event.kind === 'step' && hasSubagents(event.subagents))
    .flatMap((event) => (Array.isArray(event.subagents) ? event.subagents : [event.subagents]).map((entry) => subagentRecord(event.index, entry)));

const streamedText = (events) => {
  const deltas = events.filter((event) => event.kind === 'step' && event.stepType === 'agent_response' && event.textDelta);
  return deltas.length > 0 ? deltas.map((event) => event.textDelta).join('') : null;
};

const errorText = (value) => {
  if (value === null || value === undefined) return null;
  return typeof value === 'string' ? value : JSON.stringify(value);
};

const agyErrorPayloadOf = (line) => {
  const start = line?.indexOf('{') ?? -1;
  if (start < 0) return null;
  const payload = object(parseJson(line.slice(start))?.value);
  if (!payload) return { status: null, code: null, retryable: null };
  const code = payload.code ?? payload.http_code ?? payload.grpc_code ?? null;
  return {
    status: text(payload.status),
    code: code === null ? null : String(code),
    retryable: typeof payload.retryable === 'boolean' ? payload.retryable : null,
  };
};

/**
 * Reduces the events of a finished run, its exit and its stderr tail to RunFacts.
 *
 * @param {object} run - The observations of the run.
 * @param {AgentEvent[]} run.events - The decoded events, notices included, in arrival order.
 * @param {{code: number | null, signal: string | null, spawnError?: string | null}} run.exit - How agy ended.
 * @param {number} run.decodeFailures - The count of stdout lines that were not JSON.
 * @param {string} run.stderrTail - The stderr text of the run, its lines joined by line breaks; the facts keep its masked tail.
 * @param {string} run.agyVersion - The version of the binary that ran, or unknown.
 * @param {object | null} run.drain - The drain report of the adapter.
 * @returns {RunFacts} The facts of the run.
 */
export const toFacts = ({ events, exit, decodeFailures, stderrTail, agyVersion, drain }) => {
  const init = events.find((event) => event.kind === 'init');
  const result = events.findLast((event) => event.kind === 'result');
  const agyError = events.find((event) => event.kind === 'notice' && event.class === 'agy_error');
  const notices = events.filter((event) => event.kind === 'notice');
  const toolSteps = toolStepsOf(events, agyVersion);
  return {
    exit: { code: exit.code ?? null, signal: exit.signal ?? null, spawnError: exit.spawnError ?? null },
    conversationId: init?.conversationId ?? result?.conversationId ?? null,
    resultStatus: result?.status ?? null,
    rawResultStatus: result?.rawStatus ?? null,
    finishedReason: result?.finishedReason ?? null,
    structuredOutput: result?.structuredOutput ?? null,
    response: result?.response ?? null,
    schemaEchoed: result ? result.schemaEcho !== null : false,
    denials: [...stepDenials(events, toolSteps), ...noticeDenials(events), ...actionDenials(result)],
    agyError: agyError?.text ?? null,
    decodeFailures,
    unknownEvents: events.filter((event) => event.kind === 'unknown').length,
    stderrTail: boundTail(stderrTail),
    agyVersion,
    drain: drain ?? null,
    usage: result?.usage ?? null,
    init: init
      ? {
          cwd: init.cwd,
          permissionMode: init.permissionMode,
          model: init.model,
          agent: init.agent,
          toolCount: init.toolCount,
          schemaAccepted: init.schemaAccepted,
        }
      : null,
    numTurns: result?.numTurns ?? null,
    responseText: result ? result.response : streamedText(events),
    schemaEcho: result?.schemaEcho ?? null,
    toolSteps,
    census: censusOf(toolSteps),
    otherToolErrors: toolSteps
      .filter((step) => step.lastState === 'error' && step.deniedKind === null)
      .map((step) => ({ stepIndex: step.stepIndex, tool: step.name, text: step.errorText ?? '' })),
    softDenyNotices: notices.filter((event) => event.class === 'soft_deny').map((event) => event.text),
    deniedActions: result?.deniedActions ?? null,
    subagents: subagentsOf(events),
    unknownStderrLines: notices.filter((event) => event.class === 'other' && event.text.trim()).length,
    agyErrorPayload: agyError ? agyErrorPayloadOf(agyError.text) : null,
    printTimeoutLine: notices.some((event) => PRINT_TIMEOUT_LINE.test(event.text)),
    resultError: errorText(result?.error),
    conversationNotFound: notices.some((event) => event.class === 'conversation_not_found'),
    resumeNotice: notices.some((event) => event.class === 'resume_notice'),
  };
};
