// SPDX-License-Identifier: Apache-2.0
/** @file Checks the prepared tasks of the plugin: each name has its text, the words of the caller stay as they are, and the form of the answer can be checked. */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { TEMPLATES } from '../plugins/agy/scripts/lib/request.mjs';
import { isCheckable, validate } from '../plugins/agy/scripts/lib/schema-check.mjs';
import { preparedFrom } from '../plugins/agy/scripts/lib/templates.mjs';
import { FIXTURES } from './helpers.mjs';

test('each prepared task keeps the words of the caller and holds nothing that is meant for readers of the source', () => {
  const words = ' Look at {{WORDS_OF_THE_CALLER}}, $&, $1 and \r\n<!-- this -->. ';
  for (const name of TEMPLATES) {
    const { text } = preparedFrom(name, words);
    assert.equal(text.split(words).length, 2, name);
    assert.doesNotMatch(text.replace(words, ''), /\{\{|SPDX|Adapted from/, name);
    assert.match(preparedFrom(name, ' \n').text, /\nNothing in particular\.\n/, name);
  }
  assert.throws(() => preparedFrom('other', ''), { code: 'ENOENT' });
});

test('the form of the answer can be checked here, and a recorded review of a real agy fits it', () => {
  const schema = JSON.parse(preparedFrom('review', '').outputSchema);
  assert.deepEqual([isCheckable(schema), '$comment' in schema], [true, false]);
  const recorded = JSON.parse(readFileSync(join(FIXTURES, '1.5.20', 'review-schema-sp07.json'), 'utf8')).stream.find(({ event }) => event === 'result').result.structured_output;
  assert.deepEqual([validate(schema, recorded), validate(schema, { ...recorded, verdict: 'maybe' })[0].path], [[], '/verdict']);
});
