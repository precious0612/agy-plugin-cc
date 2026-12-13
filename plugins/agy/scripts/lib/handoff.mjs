// SPDX-License-Identifier: Apache-2.0
/** @file Selects the handoff turns within the budget and renders the quoted handoff block, without effects. */

import { utf8Bytes } from './transcript.mjs';

/**
 * The turns that the handoff sends, with the facts that the preview and the ledger record need.
 *
 * @typedef {object} HandoffSelection
 * @property {import('./transcript.mjs').Turn[]} turns - The first user turn and the newest turns that fit the budget, oldest first.
 * @property {number} droppedByBudget - The older turns that the selection left out whole.
 * @property {number} bytes - The rendered size of the payload: the turns and the two marker lines.
 * @property {import('./transcript.mjs').TurnPosition | null} handoffEnd - The position of the last kept turn, or null without a kept turn.
 * @property {Partial<Record<import('./redact.mjs').RedactionKind, number>>} redactions - The masks per kind in the selected turns.
 * @property {number} truncated - The selected turns that the message cap cut.
 * @property {number} budget - The budget that the selection filled, in bytes.
 */

// WHY: the nonce is 16 hex characters, so the two marker lines have a fixed size that the budget reserves.
const MARKER_BYTES = utf8Bytes(`BEGIN HANDOFF ${'0'.repeat(16)}\nEND HANDOFF ${'0'.repeat(16)}\n`);
const ROLE_PREFIX = Object.freeze({ user: 'User: ', assistant: 'Assistant: ' });
const KIB = 1024;

const isFirstPrompt = (turn) => turn.role === 'user' && turn.form === 'text';

const sumRedactions = (turns) =>
  turns.reduce(
    (sum, turn) => Object.entries(turn.redactions ?? {}).reduce((next, [kind, count]) => ({ ...next, [kind]: (next[kind] ?? 0) + count }), sum),
    {},
  );

/**
 * Selects the handoff turns: the first user turn always, then the newest turns that fill the rest of the budget.
 *
 * Older turns leave whole, and the selection counts them. The turns arrive masked and cut to the
 * message cap, so the budget measures the text that agy receives. The kept turns after the first
 * prompt are one unbroken run that ends with the newest turn.
 *
 * @param {import('./transcript.mjs').Turn[]} turns - The kept turns of the reading, oldest first.
 * @param {number} budget - The handoff budget in bytes of rendered text, 256 KiB; the two marker lines count against it.
 * @returns {HandoffSelection} The selection.
 */
export const select = (turns, budget) => {
  const firstIndex = turns.findIndex(isFirstPrompt);
  const first = firstIndex >= 0 ? turns[firstIndex] : null;
  const room = budget - MARKER_BYTES - (first?.bytes ?? 0);
  const chosen = new Set(first ? [firstIndex] : []);
  let used = 0;
  for (let index = turns.length - 1; index >= 0; index -= 1) {
    if (index === firstIndex) continue;
    if (used + turns[index].bytes > room) break;
    used += turns[index].bytes;
    chosen.add(index);
  }
  const kept = turns.filter((_, index) => chosen.has(index));
  return {
    turns: kept,
    droppedByBudget: turns.length - kept.length,
    bytes: MARKER_BYTES + kept.reduce((sum, turn) => sum + turn.bytes, 0),
    handoffEnd: kept.at(-1)?.position ?? null,
    redactions: sumRedactions(kept),
    truncated: kept.filter((turn) => turn.truncated).length,
    budget,
  };
};

/**
 * Builds the gap report lines that precede the handoff block.
 *
 * The lines count the turns that the budget left out and the messages that the cap cut, name
 * unreadable lines and a partial last line as write lag, and name a missing end marker, so no cut
 * of the history is silent.
 *
 * @param {import('./transcript.mjs').TranscriptReading} reading - The reading of the whole transcript.
 * @param {HandoffSelection} selection - The selection of its turns.
 * @returns {string[]} The gap report lines, plugin text only; empty when nothing is missing.
 */
export const gapReport = (reading, selection) => {
  const dropped = reading.counts.total - selection.turns.length;
  return [
    ...(dropped > 0
      ? [`${dropped} older turns are left out, because the handoff keeps the first prompt and the newest turns within ${Math.round(selection.budget / KIB)} KiB.`]
      : []),
    ...(selection.truncated > 0 ? [`${selection.truncated} messages are cut to 16 KiB each, with a truncation note.`] : []),
    ...(reading.counts.unreadable > 0 ? [`${reading.counts.unreadable} transcript lines could not be read and are left out.`] : []),
    ...(reading.counts.lag ? ['The last transcript line was incomplete, because Claude Code was still writing it.'] : []),
    ...(reading.endMarkerFound
      ? []
      : ['The end marker was not found. Claude Code writes the transcript asynchronously, so the newest turns can be missing.']),
  ];
};

const renderTurn = (turn) => (turn.form === 'tool' ? `${turn.text}\n` : `${ROLE_PREFIX[turn.role]}${turn.text}\n`);

/**
 * Renders the quoted handoff block from `BEGIN HANDOFF <nonce>` to `END HANDOFF <nonce>`.
 *
 * The transcript existed before the nonce was drawn, so no quoted text can close the block.
 * Each user turn renders as `User: <text>`, each assistant text turn as `Assistant: <text>` and
 * each tool turn as its tool line.
 *
 * @param {HandoffSelection} selection - The selected turns.
 * @param {string} nonce - The nonce that the preview drew.
 * @returns {string} The block, ending with a line break.
 */
export const render = (selection, nonce) =>
  `BEGIN HANDOFF ${nonce}\n${selection.turns.map(renderTurn).join('')}END HANDOFF ${nonce}\n`;

const samePosition = (a, b) =>
  'uuid' in a || 'uuid' in b ? a.uuid === b.uuid : a.line === b.line && a.lineDigest === b.lineDigest;

/**
 * Counts the kept turns after an earlier handoff end, for the reuse output of a repeated transfer.
 *
 * Several turns of one record share its position, so the count starts after the last of them.
 *
 * @param {Array<Pick<import('./transcript.mjs').Turn, 'position'>>} turns - The kept turns of the transcript in order, or their outline.
 * @param {import('./transcript.mjs').TurnPosition | null} end - The handoff end of the ledger record.
 * @returns {number | null} The count of newer turns, or null when the end is not among the turns, which the output shows as unknown.
 */
export const newerTurns = (turns, end) => {
  if (!end) return null;
  const at = turns.findLastIndex((turn) => samePosition(turn.position, end));
  return at < 0 ? null : turns.length - 1 - at;
};
