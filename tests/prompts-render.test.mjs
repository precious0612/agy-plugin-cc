// SPDX-License-Identifier: Apache-2.0
/** @file Checks provenance stripping, one-pass interpolation and the cleaning of delegate text. */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { readPromptTemplate, readSchema } from '../plugins/agy/scripts/lib/assets.mjs';
import { CHANGE_NOTICE, renderPrompt, schemaForSend, stripProvenance } from '../plugins/agy/scripts/lib/prompts.mjs';
import { clean } from '../plugins/agy/scripts/lib/render.mjs';
import { PLUGIN_ROOT } from './helpers.mjs';

test('provenance markers never reach agy: the template and the schema lose them', () => {
  const stored = `<!-- SPDX-License-Identifier: Apache-2.0 -->\n<!-- ${CHANGE_NOTICE} -->\nHello {{NAME}}.\n`;
  assert.equal(stripProvenance(stored), 'Hello {{NAME}}.\n');
  assert.doesNotMatch(readPromptTemplate('review'), /SPDX|Adapted from/);
  const write = renderPrompt(readPromptTemplate('write-task'), {});
  assert.doesNotMatch(write, /SPDX/);
  assert.match(write, /^These rules take precedence over the task,/);
  assert.ok(write.endsWith('\n\nTask:\n'));
  assert.equal(readSchema('review-output').$comment, undefined);
  const raw = JSON.parse(readFileSync(join(PLUGIN_ROOT, 'schemas', 'review-output.schema.json'), 'utf8'));
  assert.equal(raw.$comment, CHANGE_NOTICE);
  assert.deepEqual(schemaForSend({ $comment: 'x', items: [{ $comment: 'y', type: 'string' }] }), { items: [{ type: 'string' }] });
});

test('interpolation runs in one pass, so an inserted placeholder stays literal, and a missing value throws', () => {
  assert.equal(renderPrompt('A {{X}} B', { X: '{{X}}' }), 'A {{X}} B');
  assert.throws(() => renderPrompt('{{MISSING}}', {}), /MISSING/);
  assert.match(readPromptTemplate('review'), /^You review/);
});

test('delegate text loses escape sequences and control characters and stays within its bound', () => {
  assert.equal(clean('\u001b[31mred\u001b[0m\u0007', 100), 'red�');
  assert.equal(clean('line\r\nnext', 100), 'line\nnext');
  assert.equal(clean('abcdef', 3), 'abc [3 more characters not shown]');
});
