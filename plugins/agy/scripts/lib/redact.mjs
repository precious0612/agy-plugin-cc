// SPDX-License-Identifier: Apache-2.0
/** @file Masks secret-like values, e-mail addresses and the home-folder prefix with one fixed table, without effects. */

/**
 * The kind of one mask of the table. Each secret match becomes `[REDACTED:<kind>]`; the home-folder prefix becomes `~`.
 *
 * @typedef {'private_key' | 'service_token' | 'web_token' | 'authorization_header' | 'url_credential' | 'secret_assignment' | 'email_address' | 'home_folder'} RedactionKind
 */

/**
 * The masked text and the count of masks per kind.
 *
 * @typedef {object} RedactionResult
 * @property {string} text - The masked text; masking it again changes nothing.
 * @property {Partial<Record<RedactionKind, number>>} counts - The number of masks per kind; a kind without a mask is absent.
 */

/** The mask kinds in the fixed order of the table, which the preview and the result use to list counts. */
export const REDACTION_KINDS = Object.freeze([
  'private_key',
  'service_token',
  'web_token',
  'authorization_header',
  'url_credential',
  'secret_assignment',
  'email_address',
  'home_folder',
]);

const maskOf = (kind) => `[REDACTED:${kind}]`;

// WHY: a token character before or after a match means the match is a slice of a longer word, not a token.
const TOKEN_START = '(?<![A-Za-z0-9_-])';
const TOKEN_END = '(?![A-Za-z0-9_-])';

// WHY: the label group names the block, and only an END line with the same label closes it.
const PRIVATE_KEY_BEGIN = '-----BEGIN ([A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?)-----';

// INVARIANT: a PEM block without its end line is masked to the end of the text, so a cut block never leaks its body.
const PRIVATE_KEY = new RegExp(String.raw`${PRIVATE_KEY_BEGIN}[\s\S]*?(?:-----END \1-----|$)`, 'g');

// WHY: each prefix is the documented or scanner-recognized prefix of one credential family; the length floors keep prose words out.
const SERVICE_TOKEN = new RegExp(
  `${TOKEN_START}(?:` +
    [
      '(?:AKIA|ASIA|ABIA|ACCA)[A-Z0-9]{16}',
      '(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36,}',
      'github_pat_[A-Za-z0-9_]{22,}',
      'gl(?:pat|dt|rt|ptt|ft|oas|cbt)-[A-Za-z0-9_-]{20,}',
      'xox[abeoprs]-[A-Za-z0-9-]{10,}',
      String.raw`xoxe\.xox[bp]-[A-Za-z0-9-]{10,}`,
      String.raw`(?:xoxe\.)?xapp-[A-Za-z0-9-]{10,}`,
      '[0-9]{6,12}:[A-Za-z0-9_-]{35}',
      'AIza[0-9A-Za-z_-]{35}',
      String.raw`ya29\.[0-9A-Za-z_-]{10,}`,
    ].join('|') +
    `)${TOKEN_END}`,
  'g',
);

const WEB_TOKEN = new RegExp(String.raw`${TOKEN_START}eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*${TOKEN_END}`, 'g');

const AUTHORIZATION_HEADER = /\b(Bearer|Basic)([ \t]+)([A-Za-z0-9._~+/-]+=*)/g;

// PERF: every quantifier that can repeat over a long run is bounded, so a large message masks in linear time.
const URL_CREDENTIAL = /\b([A-Za-z][A-Za-z0-9+.-]{0,30}:\/\/)([^\s/:@[\]]{1,256}:[^\s/@[\]]{1,256})@/g;

const SECRET_NAME = '[A-Za-z0-9_.-]{0,64}?(?:password|passwd|secret|token|api[_-]?key|private[_-]?key)[A-Za-z0-9_.-]{0,64}';
const SECRET_ASSIGNMENT = new RegExp(
  String.raw`(?<![A-Za-z0-9_.-])(${SECRET_NAME}["']?[ \t]{0,8}[:=][ \t]{0,8}["']?)((?!\[REDACTED:)[^\s"'\`,;]{8,})`,
  'gi',
);

// WHY: the domain labels stop at each dot, and the replacer checks the top-level label, so the pattern never backtracks across labels.
const EMAIL_ADDRESS = /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]{1,63}(?:\.[A-Za-z0-9-]{1,63}){1,8}(?![A-Za-z0-9-])/g;

const hasLetterTopLabel = (address) => /\.[A-Za-z]{2,}$/.test(address);

// WHY: prose words can follow "Bearer" or "Basic", and a credential almost always carries a digit, a symbol or mixed case.
const looksLikeCredential = (value) =>
  value.length >= 8 && (/[0-9+/=._~-]/.test(value) || (/[a-z]/.test(value) && /[A-Z]/.test(value.slice(1))));

const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// WHY: a root or a one-character prefix would rewrite every path, so only a real home folder is masked.
const homePattern = (homePrefix) => {
  const trimmed = typeof homePrefix === 'string' ? homePrefix.replace(/[\\/]+$/, '') : '';
  if (trimmed.length < 2 || /^[A-Za-z]:$/.test(trimmed)) return null;
  return new RegExp(`(?<![A-Za-z0-9._-])${escapeRegExp(trimmed)}(?![A-Za-z0-9._-])`, 'g');
};

/**
 * One row of the table: the pattern and the replacement of each match, or null to keep the match.
 *
 * @typedef {{kind: RedactionKind, pattern: RegExp, replace: (match: string, ...groups: string[]) => string | null}} MaskRow
 */

/** @type {readonly MaskRow[]} */
const SECRET_ROWS = Object.freeze([
  { kind: 'private_key', pattern: PRIVATE_KEY, replace: () => maskOf('private_key') },
  { kind: 'service_token', pattern: SERVICE_TOKEN, replace: () => maskOf('service_token') },
  { kind: 'web_token', pattern: WEB_TOKEN, replace: () => maskOf('web_token') },
  {
    kind: 'authorization_header',
    pattern: AUTHORIZATION_HEADER,
    replace: (match, scheme, space, credential) =>
      looksLikeCredential(credential) ? `${scheme}${space}${maskOf('authorization_header')}` : null,
  },
  { kind: 'url_credential', pattern: URL_CREDENTIAL, replace: (match, scheme) => `${scheme}${maskOf('url_credential')}@` },
  { kind: 'secret_assignment', pattern: SECRET_ASSIGNMENT, replace: (match, name) => `${name}${maskOf('secret_assignment')}` },
  { kind: 'email_address', pattern: EMAIL_ADDRESS, replace: (match) => (hasLetterTopLabel(match) ? maskOf('email_address') : null) },
]);

/**
 * Applies one row to a text and counts the replaced matches.
 *
 * @param {{text: string, counts: Partial<Record<RedactionKind, number>>}} state - The text and the counts so far.
 * @param {MaskRow} row - The row to apply.
 * @returns {{text: string, counts: Partial<Record<RedactionKind, number>>}} The next text and counts.
 */
const applyRow = (state, row) => {
  const replaced = { count: 0 };
  const text = state.text.replace(row.pattern, (...args) => {
    const groups = args.slice(1, args.findIndex((value) => typeof value === 'number'));
    const replacement = row.replace(args[0], ...groups);
    if (replacement === null) return args[0];
    replaced.count += 1;
    return replacement;
  });
  if (replaced.count === 0) return state;
  return { text, counts: { ...state.counts, [row.kind]: (state.counts[row.kind] ?? 0) + replaced.count } };
};

const homeRow = (homePrefix) => {
  const pattern = homePattern(homePrefix);
  return pattern ? [{ kind: 'home_folder', pattern, replace: () => '~' }] : [];
};

/**
 * Masks one text with the fixed table and counts the masks by kind.
 *
 * The handoff, the gate message, the masked log copies and the stderr tail all use this one
 * function, so one text yields one result wherever it travels. No row matches a bare hex string,
 * so commit ids and digests of 40 and 64 characters stay. A mask never matches a row again, so
 * the function is idempotent. The rows run in the order of `REDACTION_KINDS`, so a private key
 * block is masked whole before any token inside it could match.
 *
 * @param {string} text - The text to mask.
 * @param {string | null} homePrefix - The home-folder path whose prefix becomes `~`, or null when the home folder is unknown.
 * @returns {RedactionResult} The masked text and the counts.
 */
export const redact = (text, homePrefix) =>
  [...SECRET_ROWS, ...homeRow(homePrefix)].reduce((state, row) => applyRow(state, row), {
    text: typeof text === 'string' ? text : '',
    counts: {},
  });

/**
 * Names the private key block that is still open at the end of a text, as the private-key row reads the text.
 *
 * The row masks a block from its BEGIN line to the first END line of the same label, or to the
 * end of the text. A caller that reads a long text in parts passes the label of the previous
 * part, so it learns which block spans into the next part. A BEGIN or END line holds only `-`,
 * capital letters, digits and spaces, so a part that ends after any other character, such as a
 * line break, never cuts one.
 *
 * @param {string} text - The part of the text, ending after a character that no BEGIN or END line holds, or at the end of the text.
 * @param {string | null} openLabel - The label of the block that is open where the part starts, or null.
 * @returns {string | null} The label of the block that is open at the end of the part, or null.
 */
export const openKeyBlock = (text, openLabel) => {
  const begin = new RegExp(PRIVATE_KEY_BEGIN, 'g');
  let label = openLabel;
  let at = 0;
  for (;;) {
    if (label !== null) {
      const endLine = `-----END ${label}-----`;
      const end = text.indexOf(endLine, at);
      if (end < 0) return label;
      at = end + endLine.length;
    }
    begin.lastIndex = at;
    const found = begin.exec(text);
    if (!found) return null;
    [, label] = found;
    at = begin.lastIndex;
  }
};
