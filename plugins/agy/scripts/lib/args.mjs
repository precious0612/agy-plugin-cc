// SPDX-License-Identifier: Apache-2.0
// Adapted from a reference plugin under the Apache License 2.0; see NOTICE. Changed for the agy plugin.
/** @file Parses the command-line arguments of the companion into validated options, without effects. */

/**
 * The outcome of a parse: the parsed value, or a usage error with its message.
 *
 * @typedef {{ok: true, value: object} | {ok: false, error: {type: 'usage_error', message: string}}} ParseResult
 */

/**
 * The grammar of one argv or raw-argument form.
 *
 * `values` maps each value flag to its value rule: `text` accepts any value, the empty one included,
 * `path` accepts any non-empty value that does not start with a dash, `plain` and `ref` apply the
 * character rules, and an array lists the accepted values. `flags` lists the boolean flags.
 * `positionals` is the count of bare tokens the form accepts. `freeText` keeps the text after the
 * leading flags verbatim instead of rejecting it.
 *
 * @typedef {object} Grammar
 * @property {Record<string, 'text' | 'path' | 'plain' | 'ref' | string[]>} [values] - The value flags and their rules.
 * @property {string[]} [flags] - The boolean flags.
 * @property {number} [positionals] - The count of bare tokens the form accepts.
 * @property {boolean} [freeText] - Whether text after the leading flags is kept.
 */

// WHY: a value that starts with `/` can be rewritten by Git Bash path conversion, and `-` would hide a missing value.
const PLAIN_VALUE = /^[A-Za-z0-9._=:/-]+$/;
const REF_VALUE = /^[A-Za-z0-9._=:/~^-]+$/;

const usage = (message) => ({ ok: false, error: { type: 'usage_error', message } });
const success = (value) => ({ ok: true, value });

/**
 * Checks one flag value against its rule.
 *
 * @param {string} name - The flag name without dashes.
 * @param {string | undefined} value - The value token.
 * @param {'text' | 'path' | 'plain' | 'ref' | string[]} rule - The value rule.
 * @returns {string | undefined} The error message, or undefined when the value passes.
 */
const valueError = (name, value, rule) => {
  if (rule === 'text') return value === undefined ? `--${name} needs a value.` : undefined;
  if (value === undefined || value === '' || value.startsWith('-')) return `--${name} needs a value.`;
  if (rule === 'path') return undefined;
  if (Array.isArray(rule)) return rule.includes(value) ? undefined : `--${name} accepts ${rule.join(', ')}.`;
  const pattern = rule === 'ref' ? REF_VALUE : PLAIN_VALUE;
  if (value.startsWith('/') || !pattern.test(value)) return `--${name} has a value with characters that are not allowed.`;
  return undefined;
};

/**
 * Folds a token list into options and positionals under a grammar, one token at a time.
 *
 * @param {{text: string, index: number}[]} tokens - The tokens with their offsets.
 * @param {Grammar} grammar - The grammar.
 * @param {{options: object, positionals: string[]}} parsed - The options and positionals so far.
 * @param {number} at - The index of the next token.
 * @returns {ParseResult & {rest?: number}} The parse result; `rest` is the token index where free text starts.
 */
const consume = (tokens, grammar, parsed, at) => {
  const token = tokens[at];
  if (!token) return { ...success(parsed), rest: at };
  if (!token.text.startsWith('--')) {
    if (parsed.positionals.length < (grammar.positionals ?? 0)) {
      return consume(tokens, grammar, { ...parsed, positionals: [...parsed.positionals, token.text] }, at + 1);
    }
    return grammar.freeText ? { ...success(parsed), rest: at } : usage(`Unexpected argument: ${token.text}`);
  }
  const name = token.text.slice(2);
  if (Object.hasOwn(parsed.options, name)) return usage(`--${name} is given twice.`);
  if ((grammar.flags ?? []).includes(name)) {
    return consume(tokens, grammar, { ...parsed, options: { ...parsed.options, [name]: true } }, at + 1);
  }
  const rule = grammar.values?.[name];
  if (rule === undefined) return usage(`Unknown option: --${name}`);
  const value = tokens[at + 1]?.text;
  const problem = valueError(name, value, rule);
  if (problem) return usage(problem);
  return consume(tokens, grammar, { ...parsed, options: { ...parsed.options, [name]: value } }, at + 2);
};

const tokensOf = (text) => [...text.matchAll(/\S+/g)].map((match) => ({ text: match[0], index: match.index }));

/**
 * Parses the argv of a companion subcommand.
 *
 * Every value flag takes the next argv element as its value, so a value may hold spaces. A flag
 * given twice, an unknown flag and a surplus bare token are usage errors.
 *
 * @param {string[]} argv - The arguments after the subcommand name.
 * @param {Grammar} grammar - The grammar of the subcommand.
 * @returns {ParseResult} The options and positionals, or a usage error.
 */
export const parseArgv = (argv, grammar) => {
  const tokens = argv.map((text, index) => ({ text, index }));
  const result = consume(tokens, { ...grammar, freeText: false }, { options: {}, positionals: [] }, 0);
  return result.ok ? success(result.value) : result;
};

/**
 * Parses the raw slash-command arguments that arrive in `--args` or `--args-file`.
 *
 * The parser splits only the leading flags at whitespace. It treats no backslash or quote as special
 * and never re-splits the text after the leading flags. A grammar without `freeText` rejects that text.
 *
 * @param {string} text - The raw arguments exactly as the user typed them.
 * @param {Grammar} grammar - The grammar of the command.
 * @returns {ParseResult} The value `{options, positionals, text}`, where `text` is the verbatim free text, or a usage error.
 */
export const parseRawArguments = (text, grammar) => {
  const tokens = tokensOf(text);
  const result = consume(tokens, grammar, { options: {}, positionals: [] }, 0);
  if (!result.ok) return result;
  const start = tokens[result.rest]?.index;
  return success({ ...result.value, text: start === undefined ? '' : text.slice(start).trimEnd() });
};
