// SPDX-License-Identifier: Apache-2.0
/** @file Builds a prepared task of the plugin: the text around the words of the caller, and the form of the answer. */

import { readFileSync } from 'node:fs';

const FOLDER = new URL('../../', import.meta.url);
const read = (path) => readFileSync(new URL(path, FOLDER), 'utf8');

// WHY: licence and provenance are for readers of the source and no part of a task.
const MARKER = /^<!-- .* -->\n/gm;
const PLACE = '{{WORDS_OF_THE_CALLER}}';
const NO_WORDS = 'Nothing in particular.';

/**
 * Builds the task and the form of its answer from a prepared one.
 *
 * @param {string} name - One of the names that the form of a request lists.
 * @param {string} words - What the caller wants to be looked at in particular, unchanged; it can be empty.
 * @returns {{text: string, outputSchema: string}} The whole text, and the form of the answer as JSON.
 */
export const preparedFrom = (name, words) => {
  const { $comment, ...schema } = JSON.parse(read('schemas/review-output.schema.json'));
  const template = read(`prompts/${name}.md`).replaceAll(MARKER, '');
  return { text: template.replace(PLACE, () => (words.trim() === '' ? NO_WORDS : words)), outputSchema: JSON.stringify(schema) };
};
