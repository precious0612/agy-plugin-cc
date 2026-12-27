// SPDX-License-Identifier: Apache-2.0
/** @file Reads what an attempt left, only while it still is what was sealed, and hands out the answer of agy in ordered parts. */

import { dirname, join } from 'node:path';
import { textDigest } from './canonical.mjs';
import { fingerprintOf } from './measure.mjs';
import { LIMITS } from './space-rule.mjs';
import { readChecked } from './state.mjs';
import { areaFolder } from './task-objects.mjs';

/** The most bytes of one part of an answer. */
export const PART_BYTES = 32 * 1024;

/**
 * Names the file in which an attempt leaves its answer, inside the records of its task.
 *
 * @param {number} attempt - The attempt.
 * @returns {string} The name.
 */
export const answerFileOf = (attempt) => `answer-${attempt}.json`;

/**
 * Names the file in which an attempt leaves what became of its commands, inside the records of its task.
 *
 * @param {number} attempt - The attempt.
 * @returns {string} The name.
 */
export const commandsFileOf = (attempt) => `commands-${attempt}.json`;

/**
 * Names the folder in which an attempt runs, inside the material of its task.
 *
 * @param {number} attempt - The attempt.
 * @returns {string} The name.
 */
export const runFolderOf = (attempt) => `run-${attempt}`;

/**
 * What an attempt left: how it ended, what agy was given, and the report of the run.
 *
 * @typedef {{version: 1, end: {outcome: string, code: string}, given: object | null, report: {state: string, code?: string, reason?: string, remedy?: string, facts?: import('./agy-events.mjs').RunFacts}}} Left
 */

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isLeft = (value) => isObject(value) && value.version === 1 && isObject(value.end) && isObject(value.report) && typeof value.report.state === 'string' && (value.report.state !== 'ran' || isObject(value.report.facts));

const isUnchanged = (path, { sealed }) => {
  try {
    return fingerprintOf(path).digest === sealed.digest;
  } catch {
    return false;
  }
};

const sealedIn = (state, view, name, validate) => {
  const entry = view.objects.find(({ area, path }) => area === 'state' && path === name);
  if (entry?.state !== 'sealed') return { status: 'missing', content: null };
  const path = join(areaFolder(state, view.key, 'state'), entry.path);
  const read = isUnchanged(path, entry) ? readChecked(path, { maxBytes: LIMITS.task.bytes, validate }) : null;
  return read?.status === 'valid' ? { status: 'valid', content: read.value } : { status: 'changed', content: null };
};

/**
 * Reads what an attempt left.
 *
 * @param {import('./state-root.mjs').OpenState} state - The open state.
 * @param {import('./task-records.mjs').TaskView} view - What the records of the task say.
 * @param {number} attempt - The attempt.
 * @returns {({status: 'valid', content: Left} | {status: 'missing' | 'changed', content: null}) & {commands: import('./command-batch.mjs').CommandResult[] | null}} The content; or that there is none yet, or that it is not what was sealed. And what became of the commands, or null when nothing says it.
 */
export const leftBy = (state, view, attempt) => ({
  ...sealedIn(state, view, answerFileOf(attempt), isLeft),
  commands: sealedIn(state, view, commandsFileOf(attempt), Array.isArray).content,
});

const literally = (text) => text.replaceAll(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);
// WHY: agy also writes a place as an address, in which a space and many letters look different.
const inBothSpellings = (path) => `(?:${[path, encodeURI(path)].map(literally).join('|')})`;

/**
 * Builds what shows the places of the private copies as places of the project.
 *
 * WHY: agy and the commands know their files by where the plugin put them. Those names lead nowhere for the reader, and they show how the plugin keeps its data.
 *
 * @param {import('./state-root.mjs').OpenState} state - The open state.
 * @param {string} key - The key of the task.
 * @returns {(text: string) => string} Changes a text that agy wrote.
 */
export const placesShown = (state, key) => {
  const copy = new RegExp(String.raw`(?:file://)?${inBothSpellings(areaFolder(state, key, 'work'))}/(?:run-\d+/files(?:/project)?|commands-\d+/project)(/|(?![\w.-]))`, 'g');
  const data = new RegExp(String.raw`${inBothSpellings(dirname(state.folder))}(?:/[\w./-]*)?`, 'g');
  return (text) => text.replaceAll(copy, (_, slash) => (slash === '/' ? '' : '.')).replaceAll(data, '<plugin data>');
};

/**
 * Takes the answer of agy out of what an attempt left.
 *
 * @param {Left} left - What the attempt left.
 * @param {(text: string) => string} shown - Changes the places in it.
 * @returns {{format: 'json' | 'text', text: string} | null} The answer, in the form that was asked for; null when agy gave none.
 */
export const answerIn = ({ given, report }, shown) => {
  const { structuredOutput = null, response = null, responseText = null } = report.facts ?? {};
  if (given?.outputSchema && structuredOutput !== null) return { format: 'json', text: shown(JSON.stringify(structuredOutput)) };
  const text = response ?? responseText ?? '';
  return text.trim() === '' ? null : { format: 'text', text: shown(text) };
};

// Finds where the parts begin. No part begins inside a character.
const cutsIn = (bytes) => {
  const isInside = (at) => at < bytes.length && (bytes[at] & 0xc0) === 0x80;
  const cuts = [0];
  while (bytes.length - cuts.at(-1) > PART_BYTES) {
    let next = cuts.at(-1) + PART_BYTES;
    while (isInside(next)) next -= 1;
    cuts.push(next);
  }
  return cuts;
};

/**
 * Cuts one part out of a text.
 *
 * @param {string} text - The whole text.
 * @param {number} number - The number of the part, from 1 on.
 * @returns {{whole: {bytes: number, sha256: string, parts: number}, part: {number: number, bytes: number, sha256: string, text: string}} | null} The part with what proves that all parts together are the whole; null for a number beyond the last part.
 */
export const partOf = (text, number) => {
  const bytes = Buffer.from(text);
  const cuts = cutsIn(bytes);
  if (number > cuts.length) return null;
  const piece = bytes.subarray(cuts[number - 1], cuts[number] ?? bytes.length);
  return {
    whole: { bytes: bytes.length, sha256: textDigest(bytes), parts: cuts.length },
    part: { number, bytes: piece.length, sha256: textDigest(piece), text: piece.toString('utf8') },
  };
};
