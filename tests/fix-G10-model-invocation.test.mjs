// SPDX-License-Identifier: Apache-2.0
/** @file Checks which agy commands Claude can invoke through the Skill tool. */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { PLUGIN_ROOT } from './helpers.mjs';

const frontmatter = (name) => {
  const command = readFileSync(join(PLUGIN_ROOT, 'commands', `${name}.md`), 'utf8');
  const front = command.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  assert.ok(front, `${name} has frontmatter`);
  return front[1];
};

test('Claude can invoke rescue and setup through the Skill tool', () => {
  for (const name of ['rescue', 'setup']) {
    assert.doesNotMatch(frontmatter(name), /^(["']?)disable-model-invocation\1[ \t]*:/m, name);
  }
});

test('the other six commands require user invocation', () => {
  for (const name of ['adversarial-review', 'cancel', 'result', 'review', 'status', 'transfer']) {
    assert.match(frontmatter(name), /^disable-model-invocation: true$/m, name);
  }
});
