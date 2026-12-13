// SPDX-License-Identifier: Apache-2.0
/** @file Maps the per-version texts of stderr, AGY_ERROR and the agy log to startup and billing facts, without effects. */

import { compareVersions, isVersion } from './agy-versions.mjs';

/**
 * One line of agy output with the stream it came from.
 *
 * @typedef {object} SourceLine
 * @property {'stderr' | 'log'} source - The stream: agy's stderr or the agy log of the job.
 * @property {string} text - The line text.
 */

/**
 * One startup signature that matched a line.
 *
 * @typedef {object} SignatureMatch
 * @property {'sandbox_blocked' | 'auth_required' | 'network_error'} failureClass - The class that the signature points to.
 * @property {string} detail - The fixed label of the match, such as `bind_denied`, `keyring_locked`, `sign_in_prompt`, `expired`, `proxy` or `sign_in_check_unanswered`.
 * @property {'stderr' | 'log'} source - The stream of the matched line.
 * @property {string} line - The matched line, which renders inside the delegate block only.
 */

/**
 * The startup evidence of one agy process.
 *
 * Log matches only choose among failure classes, because the log format is undocumented.
 *
 * @typedef {object} StartupFacts
 * @property {SignatureMatch[]} matches - Every startup signature that matched, stderr matches before agy-log matches.
 * @property {boolean} stopNow - Whether a match asks for the startup stop at once: a sign-in prompt or an authorization-code request on stderr.
 * @property {string} entry - The version of the signature-table entry that applied: the newest at or below the run version.
 * @property {boolean} exact - Whether that entry belongs to the run version itself.
 */

/**
 * The billing evidence of one agy run.
 *
 * @typedef {object} BillingFacts
 * @property {'quota_exhausted' | 'credit_exhausted' | 'rate_limited' | 'auth_required' | 'network_error' | null} failureClass - The class that the evidence points to, or null without evidence.
 * @property {string | null} detail - The fixed label of the match, such as `organization_prepaid` or `expired`.
 * @property {'agy_error' | 'stderr' | null} source - Where the evidence came from.
 * @property {boolean | null} retryable - The retryability that AGY_ERROR carries, or null without AGY_ERROR.
 * @property {string | null} line - The matched text, which renders inside the delegate block only.
 * @property {string} entry - The version of the signature-table entry that applied.
 * @property {boolean} exact - Whether that entry belongs to the run version itself.
 */

// WHY: the recorded texts come from agy 1.5.20 and the 1.5.17 changelog; later versions use this entry until a recording adds theirs.
// INVARIANT: the proxy row precedes the signed-out row, because a proxy refusal also holds the signed-out text "authentication required".
const STARTUP_TABLE = Object.freeze({
  '1.5.20': Object.freeze([
    { failureClass: 'sandbox_blocked', detail: 'bind_denied', pattern: /listen tcp 127\.0\.0\.1:\d+: bind: (operation not permitted|permission denied)/i },
    { failureClass: 'auth_required', detail: 'keyring_locked', pattern: /secret keyring is locked/i },
    { failureClass: 'auth_required', detail: 'expired', pattern: /authentication expired/i },
    { failureClass: 'auth_required', detail: 'sign_in_prompt', pattern: /enter (the )?authori[sz]ation code|paste (the )?authori[sz]ation code|open (this|the following) (url|link) to sign in/i, stopNow: true },
    { failureClass: 'network_error', detail: 'proxy', pattern: /407 proxy authentication required|proxy authentication required|captive portal/i },
    { failureClass: 'auth_required', detail: 'signed_out', pattern: /authentication required|please sign in|not signed in/i },
    { failureClass: 'network_error', detail: 'network', pattern: /getaddrinfo|no such host|ENOTFOUND|ECONNREFUSED|ECONNRESET|ETIMEDOUT|network is unreachable|dial tcp|tls handshake|x509:|certificate (verify|signed by unknown)/i },
  ]),
});

const SILENT_AUTH_START = /not authenticated, trying silent auth/i;
const SILENT_AUTH_END = /silent auth (succeeded|failed)/i;

// INVARIANT: the proxy row precedes the signed-out row, as in the startup table.
const BILLING_TABLE = Object.freeze({
  '1.5.20': Object.freeze([
    { failureClass: 'credit_exhausted', detail: 'organization_prepaid', pattern: /organization'?s prepaid balance is insufficient/i },
    { failureClass: 'credit_exhausted', detail: 'ai_credits', pattern: /AI credits balance is too low/i },
    { failureClass: 'quota_exhausted', detail: 'quota', pattern: /quota (is )?(exceeded|exhausted)|exceeded your (current )?quota|five-hour limit|5-hour limit|usage limit reached/i },
    { failureClass: 'rate_limited', detail: 'rate', pattern: /rate limit(ed)?|too many requests/i },
    { failureClass: 'auth_required', detail: 'expired', pattern: /authentication expired/i },
    { failureClass: 'network_error', detail: 'proxy', pattern: /407 proxy authentication required|proxy authentication required|captive portal/i },
    { failureClass: 'auth_required', detail: 'signed_out', pattern: /authentication required/i },
    { failureClass: 'network_error', detail: 'network', pattern: /getaddrinfo|no such host|ENOTFOUND|ECONNREFUSED|ECONNRESET|ETIMEDOUT|network is unreachable|tls handshake|x509:/i },
  ]),
});

const CLASS_ORDER = Object.freeze(['credit_exhausted', 'quota_exhausted', 'rate_limited', 'auth_required', 'network_error']);
const STARTUP_CLASS_ORDER = Object.freeze(['sandbox_blocked', 'auth_required', 'network_error']);

const entryOf = (table, version) => {
  const versions = Object.keys(table).sort(compareVersions);
  const entry = isVersion(version) ? [...versions].reverse().find((candidate) => compareVersions(candidate, version) <= 0) : undefined;
  const chosen = entry ?? versions.at(-1);
  return { entry: chosen, exact: chosen === version, rows: table[chosen] };
};

const firstRow = (rows, text) => rows.find((row) => row.pattern.test(text));

const lineMatches = (rows, lines, source) =>
  lines
    .filter((line) => line.source === source)
    .flatMap((line) => {
      const row = firstRow(rows, line.text);
      return row ? [{ failureClass: row.failureClass, detail: row.detail, source, line: line.text, stopNow: Boolean(row.stopNow) }] : [];
    });

const unansweredSignIn = (lines) => {
  const log = lines.filter((line) => line.source === 'log');
  const started = log.find((line) => SILENT_AUTH_START.test(line.text));
  const ended = log.some((line) => SILENT_AUTH_END.test(line.text));
  return started && !ended
    ? [{ failureClass: 'network_error', detail: 'sign_in_check_unanswered', source: 'log', line: started.text, stopNow: false }]
    : [];
};

const byClassOrder = (order) => (left, right) => order.indexOf(left.failureClass) - order.indexOf(right.failureClass);

/**
 * Maps the stderr and agy-log lines of one agy process to startup facts.
 *
 * Within each stream the matches follow the class order sandbox, sign-in, network. A sign-in check
 * that starts in the log and never ends counts as a network match of the log.
 *
 * @param {string} version - The agy version of the run.
 * @param {SourceLine[]} lines - The stderr lines and the agy-log lines.
 * @returns {StartupFacts} The startup facts.
 */
export const startupFacts = (version, lines) => {
  const { entry, exact, rows } = entryOf(STARTUP_TABLE, version);
  const order = byClassOrder(STARTUP_CLASS_ORDER);
  const stderr = lineMatches(rows, lines, 'stderr').sort(order);
  const log = [...lineMatches(rows, lines, 'log'), ...unansweredSignIn(lines)].sort(order);
  const all = [...stderr, ...log];
  return {
    matches: all.map(({ stopNow, ...match }) => match),
    stopNow: stderr.some((match) => match.stopNow),
    entry,
    exact,
  };
};

/**
 * Tells whether an output text holds a proxy refusal or a captive-portal answer.
 *
 * The sign-in probe reads such a text as no evidence of the sign-in state, because a proxy
 * refusal also holds the signed-out text "authentication required".
 *
 * @param {string} version - The agy version, which chooses the startup-table entry.
 * @param {string} text - The output text, one or more lines.
 * @returns {boolean} True when a line matches the proxy row of the startup table.
 */
export const proxyRefusal = (version, text) => {
  const { rows } = entryOf(STARTUP_TABLE, version);
  return text.split(/\r?\n/).some((line) => firstRow(rows, line)?.detail === 'proxy');
};

// WHY: the canonical status and the HTTP code name a resource exhaustion; a message, a counter or a task name of the same payload decides nothing.
const EXHAUSTED_STATUS = 'RESOURCE_EXHAUSTED';
const EXHAUSTED_HTTP_CODE = '429';
// WHY: no recording shows the AGY_ERROR form, so a line without a JSON object keeps the match of these words.
const EXHAUSTED_TEXT = /RESOURCE_EXHAUSTED|\b429\b/i;
const RETRYABLE_TEXT = /"?retryable"?\s*[:=]\s*"?(true|false)/i;

const objectOf = (value) => (value && typeof value === 'object' && !Array.isArray(value) ? value : null);

const payloadOf = (line) => {
  const start = line.indexOf('{');
  if (start < 0) return null;
  try {
    return objectOf(JSON.parse(line.slice(start)));
  } catch {
    return null;
  }
};

/**
 * Reads the status, the code and the retryability of an AGY_ERROR payload.
 *
 * Each field comes from the top level of the payload first and from a nested `error` object
 * second, the form of a Google API error. No other field and no text of the payload counts.
 *
 * @param {Record<string, unknown>} payload - The parsed payload object.
 * @returns {{status: string | null, code: string | null, retryable: boolean | null}} The fields; null for each absent field.
 */
const payloadFields = (payload) => {
  const levels = [payload, objectOf(payload.error) ?? {}];
  const first = (read) => levels.map((level) => read(level)).find((value) => value !== null) ?? null;
  const code = first((level) => level.code ?? level.http_code ?? level.grpc_code ?? null);
  return {
    status: first((level) => (typeof level.status === 'string' ? level.status : null)),
    code: code === null ? null : String(code),
    retryable: first((level) => (typeof level.retryable === 'boolean' ? level.retryable : null)),
  };
};

const parseAgyError = (agyError) => {
  const payload = payloadOf(agyError);
  if (payload) {
    const fields = payloadFields(payload);
    return { exhausted: fields.status?.toUpperCase() === EXHAUSTED_STATUS || fields.code === EXHAUSTED_HTTP_CODE, retryable: fields.retryable, text: agyError };
  }
  const body = agyError.replace(/^\s*AGY_ERROR:?\s*/, '');
  const retryText = RETRYABLE_TEXT.exec(body);
  return { exhausted: EXHAUSTED_TEXT.test(body), retryable: retryText ? retryText[1].toLowerCase() === 'true' : null, text: agyError };
};

/**
 * Maps AGY_ERROR and the stderr lines of one agy run to billing facts.
 *
 * AGY_ERROR decides first. When its line holds a JSON object, the status RESOURCE_EXHAUSTED or
 * the HTTP code 429 names a resource exhaustion, and only the `retryable` field gives the
 * retryability; a line without a JSON object falls back to the match of its words. A retryable
 * resource exhaustion is a rate stop, a non-retryable one a quota stop, or a credit stop when
 * stderr carries a credit text. Otherwise the first stderr text in the order credit, quota, rate,
 * sign-in, network decides.
 *
 * @param {string} version - The agy version of the run.
 * @param {SourceLine[]} lines - The stderr lines of the run.
 * @param {import('./agy-events.mjs').RunFacts['agyError']} agyError - The AGY_ERROR line of the run, or its absence.
 * @returns {BillingFacts} The billing facts.
 */
export const billingFacts = (version, lines, agyError) => {
  const { entry, exact, rows } = entryOf(BILLING_TABLE, version);
  const stderr = lineMatches(rows, lines, 'stderr').sort(byClassOrder(CLASS_ORDER));
  const credit = stderr.find((match) => match.failureClass === 'credit_exhausted');
  const base = { entry, exact };
  const fromError = agyError ? parseAgyError(agyError) : null;
  const exhaustedClass = () => {
    if (fromError.retryable === true) return 'rate_limited';
    return credit ? 'credit_exhausted' : 'quota_exhausted';
  };
  if (fromError?.exhausted) {
    const failureClass = exhaustedClass();
    const detail = failureClass === 'credit_exhausted' ? credit.detail : null;
    return { ...base, failureClass, detail, source: 'agy_error', retryable: fromError.retryable, line: fromError.text };
  }
  const [first] = stderr;
  if (!first) return { ...base, failureClass: null, detail: null, source: null, retryable: fromError ? fromError.retryable : null, line: null };
  return { ...base, failureClass: first.failureClass, detail: first.detail, source: 'stderr', retryable: fromError ? fromError.retryable : null, line: first.line };
};
