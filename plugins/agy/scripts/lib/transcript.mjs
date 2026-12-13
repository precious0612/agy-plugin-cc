// SPDX-License-Identifier: Apache-2.0
/** @file Turns Claude transcript lines into masked turns, counts and the end marker through an allowlist, without effects. */

import { redact } from './redact.mjs';

/**
 * The position of a kept turn: the uuid of its record, else its line number with the sha256 of the line.
 *
 * @typedef {{uuid: string} | {line: number, lineDigest: string}} TurnPosition
 */

/**
 * One kept turn of the transcript.
 *
 * @typedef {object} Turn
 * @property {'user' | 'assistant'} role - The speaker of the turn.
 * @property {'text' | 'tool'} form - Text of a user or assistant record, or one line for an assistant tool call.
 * @property {string} text - The masked text cut to the message cap with a truncation note, or the tool line `[tool <name>: <path>]` or `[tool <name>]`.
 * @property {number} bytes - The UTF-8 size of the rendered turn, which the budget counts.
 * @property {boolean} truncated - Whether the message cap cut the text.
 * @property {boolean} namesTransfer - Whether a user text turn names `/agy:transfer`, which makes it an end-marker candidate.
 * @property {TurnPosition} position - The position of the turn.
 * @property {number} seq - The 0-based order of the turn among the kept turns of the transcript.
 * @property {Partial<Record<import('./redact.mjs').RedactionKind, number>>} redactions - The masks per kind in this turn.
 */

/**
 * The fixed settings of one read.
 *
 * @typedef {object} ReaderOptions
 * @property {string | null} homePrefix - The home-folder prefix that the mask shows as `~`.
 * @property {number} messageBytes - The cap of one kept message, 16 KiB.
 * @property {number} budgetBytes - The handoff budget of rendered text, 256 KiB, which bounds the turns that the state keeps.
 */

/**
 * The counts that the reader keeps for the preview and the gap report.
 *
 * @typedef {object} ReaderCounts
 * @property {number} lines - The lines read.
 * @property {number} unreadable - The lines that are not one JSON object, a partial last line excluded.
 * @property {boolean} lag - Whether the last line was partial and failed to parse, which shows write lag.
 * @property {{isMeta: number, isSidechain: number}} flagged - The records dropped by flag before any other row applies.
 * @property {Record<string, number>} recordTypes - The records dropped by record type; a type that is no string counts as `unknown`.
 * @property {Record<string, number>} blockTypes - The content blocks dropped by block type, tool results and thinking blocks included; a type that is no string counts as `unknown`.
 * @property {number} total - The kept turns of the whole transcript before the end marker.
 * @property {number} evicted - The older turns before the end marker that left the state whole because the budget was full.
 * @property {Partial<Record<import('./redact.mjs').RedactionKind, number>>} redactions - The masks per kind over every kept turn of the read.
 */

/**
 * The state of one streaming read.
 *
 * The state holds at most the first user turn and the newest kept turns within the budget, so its
 * memory stays within the budget plus one record and the outline. The newest user text turn is
 * kept as a marker, so a long tail of turns after it cannot evict the end-marker decision.
 *
 * @typedef {object} ReaderState
 * @property {ReaderOptions} options - The fixed settings of the read.
 * @property {number} line - The number of the last line read.
 * @property {Turn | null} first - The first user text turn, which always stays.
 * @property {Queue<Turn>} window - The newest kept turns other than the first user turn, oldest first.
 * @property {number} windowBytes - The rendered size of the window.
 * @property {number} windowCount - The count of turns in the window.
 * @property {{seq: number, namesTransfer: boolean} | null} marker - The order of the newest user text turn and whether it names `/agy:transfer`.
 * @property {boolean} lastUnreadable - Whether the last line read failed to parse, which `finish` counts as write lag when that line can be partial; a blank line clears it, because a line break followed the failed line.
 * @property {Node<Pick<Turn, 'role' | 'position'>> | null} outline - The role and position of every kept turn, without text, newest first.
 * @property {number} kept - The count of kept turns, which is the length of the outline.
 * @property {ReaderCounts} counts - The counts so far.
 */

/**
 * One node of an immutable list; the list is the node and every node after it.
 *
 * @template T
 * @typedef {{value: T, rest: Node<T> | null}} Node
 */

/**
 * An immutable first-in first-out queue: `front` holds the oldest values in order, `back` the newest values in reverse.
 *
 * @template T
 * @typedef {{front: Node<T> | null, back: Node<T> | null}} Queue
 */

/**
 * What the reader found in the whole transcript.
 *
 * @typedef {object} TranscriptReading
 * @property {Turn[]} turns - The first user turn and the newest kept turns before the end marker, oldest first.
 * @property {Array<Pick<Turn, 'role' | 'position'>>} outline - The role and position of every kept turn before the end marker, for the count of newer turns.
 * @property {boolean} endMarkerFound - Whether the newest user turn names `/agy:transfer`, so the handoff ends before it.
 * @property {ReaderCounts} counts - The counts of the read.
 */

const ROLE_PREFIX = Object.freeze({ user: 'User: ', assistant: 'Assistant: ' });
// WHY: the command record of a plugin slash command holds the command name after a tag or at the start of a typed line.
const TRANSFER_COMMAND = /(?:^|[^A-Za-z0-9_/:-])\/agy:transfer(?![A-Za-z0-9_:-])/;
const UUID_FORM = /^[A-Za-z0-9-]{1,128}$/;
// WHY: these input fields name the file of a tool call in the Claude Code tool set; any other input stays out of the handoff.
const PATH_FIELDS = Object.freeze(['file_path', 'notebook_path', 'path']);
const TOOL_NAME_CHARS = 100;
const TOOL_PATH_CHARS = 500;
const CONTROL = /[\u0000-\u001f\u007f-\u009f]+/g;

const charBytes = (code) => {
  if (code < 0x80) return 1;
  if (code < 0x800) return 2;
  return code < 0x10000 ? 3 : 4;
};

/**
 * Counts the UTF-8 bytes of a string without an encoder, as `Buffer.byteLength` does.
 *
 * @param {string} text - The text.
 * @returns {number} The UTF-8 size; a lone surrogate counts as the 3 bytes of its replacement character.
 */
export const utf8Bytes = (text) => {
  let bytes = 0;
  for (const char of text) {
    const code = char.codePointAt(0);
    bytes += charBytes(code);
  }
  return bytes;
};

/**
 * Cuts a text to a byte cap on a character boundary.
 *
 * @param {string} text - The text.
 * @param {number} cap - The cap in UTF-8 bytes.
 * @returns {{text: string, droppedBytes: number}} The kept prefix and the bytes it left out.
 */
const cutToBytes = (text, cap) => {
  const total = utf8Bytes(text);
  if (total <= cap) return { text, droppedBytes: 0 };
  let kept = 0;
  let end = 0;
  for (const char of text) {
    const size = charBytes(char.codePointAt(0));
    if (kept + size > cap) break;
    kept += size;
    end += char.length;
  }
  return { text: text.slice(0, end), droppedBytes: total - kept };
};

const addCounts = (base, extra) =>
  Object.entries(extra).reduce((sum, [kind, count]) => ({ ...sum, [kind]: (sum[kind] ?? 0) + count }), base);

// WHY: a type such as `constructor` or `__proto__` names an inherited member, so only an own entry is a count.
const countOf = (table, key) => (Object.hasOwn(table, key) ? table[key] : 0);

const bump = (table, key) => ({ ...table, [key]: countOf(table, key) + 1 });

// WHY: a parsed type can be any JSON value, and only a string names a type, so every other value counts as unknown.
const typeName = (value) => (typeof value === 'string' ? value : 'unknown');

const positionOf = (record, line, lineDigest) =>
  typeof record.uuid === 'string' && UUID_FORM.test(record.uuid) ? { uuid: record.uuid } : { line, lineDigest };

const renderedBytes = (role, text) => utf8Bytes(`${ROLE_PREFIX[role]}${text}\n`);

const textTurn = (options, role, raw) => {
  const masked = redact(raw, options.homePrefix);
  const cut = cutToBytes(masked.text, options.messageBytes);
  const text = cut.droppedBytes > 0 ? `${cut.text}\n[truncated: ${cut.droppedBytes} more bytes of this message]` : cut.text;
  return {
    role,
    form: 'text',
    text,
    bytes: renderedBytes(role, text),
    truncated: cut.droppedBytes > 0,
    namesTransfer: role === 'user' && TRANSFER_COMMAND.test(masked.text),
    redactions: masked.counts,
  };
};

/**
 * Turns one tool field into its masked single line, cut to a character limit with an ellipsis.
 *
 * The mask runs on the whole field before the cut, because a token or an address is only
 * recognized at its full length, so a cut first would leave the head of a secret unmasked. The
 * counts are those of the whole field, as for a text turn.
 *
 * @param {ReaderOptions} options - The settings of the read.
 * @param {string} value - The field value.
 * @param {number} limit - The most characters that the line keeps.
 * @returns {import('./redact.mjs').RedactionResult} The masked line and the masks of the whole field.
 */
const maskedLine = (options, value, limit) => {
  const masked = redact(value.replace(CONTROL, ' ').trim(), options.homePrefix);
  return { text: masked.text.length > limit ? `${masked.text.slice(0, limit)}…` : masked.text, counts: masked.counts };
};

const toolTurn = (options, block) => {
  const input = block.input && typeof block.input === 'object' ? block.input : {};
  const rawPath = PATH_FIELDS.map((field) => input[field]).find((value) => typeof value === 'string' && value.length > 0);
  const name = maskedLine(options, typeof block.name === 'string' && block.name ? block.name : 'unknown', TOOL_NAME_CHARS);
  const path = rawPath === undefined ? null : maskedLine(options, rawPath, TOOL_PATH_CHARS);
  const text = path ? `[tool ${name.text}: ${path.text}]` : `[tool ${name.text}]`;
  return {
    role: 'assistant',
    form: 'tool',
    text,
    bytes: utf8Bytes(`${text}\n`),
    truncated: false,
    namesTransfer: false,
    redactions: addCounts(name.counts, path?.counts ?? {}),
  };
};

/**
 * Maps the content of one user record to its turns and its dropped block types.
 *
 * @param {ReaderOptions} options - The settings of the read.
 * @param {unknown} content - `message.content` of the record.
 * @returns {{turns: object[], dropped: string[]}} The turn drafts and the dropped block types.
 */
const userContent = (options, content) => {
  if (typeof content === 'string') return { turns: content.trim() ? [textTurn(options, 'user', content)] : [], dropped: [] };
  if (!Array.isArray(content)) return { turns: [], dropped: ['missing'] };
  const texts = content.filter((block) => block?.type === 'text' && typeof block.text === 'string' && block.text.trim());
  const dropped = content.filter((block) => !(block?.type === 'text' && typeof block.text === 'string')).map((block) => typeName(block?.type));
  const joined = texts.map((block) => block.text).join('\n');
  return { turns: joined ? [textTurn(options, 'user', joined)] : [], dropped };
};

/**
 * Maps the content of one assistant record to its turns, one per text block and one per tool call, and its dropped block types.
 *
 * @param {ReaderOptions} options - The settings of the read.
 * @param {unknown} content - `message.content` of the record.
 * @returns {{turns: object[], dropped: string[]}} The turn drafts and the dropped block types.
 */
const assistantContent = (options, content) => {
  if (typeof content === 'string') return { turns: content.trim() ? [textTurn(options, 'assistant', content)] : [], dropped: [] };
  if (!Array.isArray(content)) return { turns: [], dropped: ['missing'] };
  return content.reduce(
    (found, block) => {
      if (block?.type === 'text' && typeof block.text === 'string') {
        return block.text.trim() ? { ...found, turns: [...found.turns, textTurn(options, 'assistant', block.text)] } : found;
      }
      if (block?.type === 'tool_use') return { ...found, turns: [...found.turns, toolTurn(options, block)] };
      return { ...found, dropped: [...found.dropped, typeName(block?.type)] };
    },
    { turns: [], dropped: [] },
  );
};

const CONTENT_READERS = Object.freeze({ user: userContent, assistant: assistantContent });

const parseObject = (line) => {
  try {
    const value = JSON.parse(line);
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
};

const cons = (value, rest) => Object.freeze({ value, rest });

const toArray = (node) => {
  const values = [];
  for (let at = node; at !== null; at = at.rest) values.push(at.value);
  return values;
};

const EMPTY_QUEUE = Object.freeze({ front: null, back: null });

const enqueue = (queue, value) => ({ front: queue.front, back: cons(value, queue.back) });

const reverseFrom = (node) => {
  let reversed = null;
  for (let at = node; at !== null; at = at.rest) reversed = cons(at.value, reversed);
  return reversed;
};

// PERF: the back list moves to the front once per value, so a dequeue costs amortized O(1) on a queue used once.
const dequeue = (queue) => {
  const front = queue.front ?? reverseFrom(queue.back);
  return { value: front.value, queue: { front: front.rest, back: queue.front ? queue.back : null } };
};

const queueValues = (queue) => [...toArray(queue.front), ...toArray(queue.back).reverse()];

/**
 * Evicts the oldest window turns until the window fits the budget that the first user turn leaves.
 *
 * The newest turn always stays, so a turn larger than the room still reaches the selection.
 *
 * @param {ReaderState} state - The state with the new turn appended.
 * @param {number} count - The count of turns in the window.
 * @returns {ReaderState} The state within the budget.
 */
const evictToBudget = (state, count) => {
  const room = state.options.budgetBytes - (state.first?.bytes ?? 0);
  let { window, windowBytes } = state;
  let left = count;
  while (windowBytes > room && left > 1) {
    const next = dequeue(window);
    window = next.queue;
    windowBytes -= next.value.bytes;
    left -= 1;
  }
  return { ...state, window, windowBytes, windowCount: left };
};

const keepTurn = (state, draft, position) => {
  const turn = Object.freeze({ ...draft, position, seq: state.kept });
  const counts = { ...state.counts, redactions: addCounts(state.counts.redactions, turn.redactions) };
  const outline = cons({ role: turn.role, position }, state.outline);
  const isUserText = turn.role === 'user' && turn.form === 'text';
  const marker = isUserText ? { seq: turn.seq, namesTransfer: turn.namesTransfer } : state.marker;
  const base = { ...state, marker, outline, kept: state.kept + 1, counts };
  if (isUserText && state.first === null) return evictToBudget({ ...base, first: turn }, state.windowCount);
  return evictToBudget({ ...base, window: enqueue(state.window, turn), windowBytes: state.windowBytes + turn.bytes }, state.windowCount + 1);
};

/**
 * Builds the empty state of one read.
 *
 * @param {ReaderOptions} options - The fixed settings of the read.
 * @returns {ReaderState} The empty state.
 */
export const initialState = (options) => ({
  options,
  line: 0,
  first: null,
  window: EMPTY_QUEUE,
  windowBytes: 0,
  windowCount: 0,
  marker: null,
  lastUnreadable: false,
  outline: null,
  kept: 0,
  counts: {
    lines: 0,
    unreadable: 0,
    lag: false,
    flagged: { isMeta: 0, isSidechain: 0 },
    recordTypes: {},
    blockTypes: {},
    total: 0,
    evicted: 0,
    redactions: {},
  },
});

/**
 * Applies the allowlist to one transcript line and returns the next state.
 *
 * The allowlist names fields, so every other field and every unknown record or block type is
 * dropped and counted. A record with `isMeta` or `isSidechain` set is dropped first. Account
 * records never become turns. A record without a uuid takes its line number and the digest
 * that the caller computed as its position, because a pure module computes no digest. A blank
 * line counts as read and as nothing else; it shows that the line before it was complete.
 *
 * @param {ReaderState} state - The state after the previous line.
 * @param {string} line - The line without its line break.
 * @param {string} lineDigest - The sha256 hex digest of the line, computed by the caller.
 * @returns {ReaderState} The next state.
 */
export const readLine = (state, line, lineDigest) => {
  const lineNumber = state.line + 1;
  const read = { ...state, line: lineNumber, lastUnreadable: false, counts: { ...state.counts, lines: state.counts.lines + 1 } };
  if (!line.trim()) return read;
  const record = parseObject(line);
  if (!record) return { ...read, lastUnreadable: true, counts: { ...read.counts, unreadable: read.counts.unreadable + 1 } };
  if (record.isMeta === true || record.isSidechain === true) {
    const flag = record.isMeta === true ? 'isMeta' : 'isSidechain';
    return { ...read, counts: { ...read.counts, flagged: bump(read.counts.flagged, flag) } };
  }
  const content = record.message && typeof record.message === 'object' ? record.message.content : undefined;
  const recordType = typeName(record.type);
  const mapped = Object.hasOwn(CONTENT_READERS, recordType) ? CONTENT_READERS[recordType](state.options, content) : null;
  if (!mapped) return { ...read, counts: { ...read.counts, recordTypes: bump(read.counts.recordTypes, recordType) } };
  const blockTypes = mapped.dropped.reduce((table, blockType) => bump(table, blockType), read.counts.blockTypes);
  const counted = { ...read, counts: { ...read.counts, blockTypes } };
  const position = positionOf(record, lineNumber, lineDigest);
  return mapped.turns.reduce((next, draft) => keepTurn(next, draft, position), counted);
};

/**
 * Ends a read: applies the end marker and returns the kept turns and the counts.
 *
 * Only the newest kept user turn can be the end marker, so an older mention of the command
 * never cuts the history. When it names `/agy:transfer`, that turn and every turn after it leave
 * the reading. A last line that failed to parse counts as write lag only when it can be partial:
 * the line splitter drops line breaks, so only the caller knows whether the source ends with
 * one. A complete last line that failed to parse stays an unreadable line.
 *
 * @param {ReaderState} state - The state after the last line.
 * @param {{lastLineComplete?: boolean}} [source] - What the caller knows of the source: `lastLineComplete` is true when the source ends with a line break; without it, the last line can be partial.
 * @returns {TranscriptReading} The reading.
 */
export const finish = (state, { lastLineComplete = false } = {}) => {
  const endMarkerFound = state.marker?.namesTransfer === true;
  const cut = endMarkerFound ? state.marker.seq : state.kept;
  const kept = [...(state.first ? [state.first] : []), ...queueValues(state.window)].filter((turn) => turn.seq < cut).sort((a, b) => a.seq - b.seq);
  const lag = state.lastUnreadable && !lastLineComplete;
  return {
    turns: kept,
    outline: toArray(state.outline).reverse().slice(0, cut),
    endMarkerFound,
    counts: {
      ...state.counts,
      unreadable: state.counts.unreadable - (lag ? 1 : 0),
      lag,
      total: cut,
      evicted: cut - kept.length,
    },
  };
};
