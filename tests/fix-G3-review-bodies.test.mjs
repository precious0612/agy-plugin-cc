// SPDX-License-Identifier: Apache-2.0
/** @file Checks that every command body that puts the raw arguments in single quotes stops on a single quote before it runs a line. */

import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { PLUGIN_ROOT } from './helpers.mjs';

const COMMANDS = join(PLUGIN_ROOT, 'commands');
const QUOTE_STOP = /^- If the raw arguments contain a single quote, run no line\. Tell the user that .+ single quote.*, and stop\.$/m;

const body = (name) => readFileSync(join(COMMANDS, `${name}.md`), 'utf8');
const names = () => readdirSync(COMMANDS).filter((file) => file.endsWith('.md')).map((file) => file.slice(0, -'.md'.length));

test('every body that passes the raw arguments in single quotes carries the single-quote stop', () => {
  // WHY: a single quote in the raw arguments closes the quoted value, so the shell would parse the rest of the text as commands.
  const quoting = names().filter((name) => body(name).includes("'$ARGUMENTS'"));
  assert.deepEqual(quoting.sort(), ['cancel', 'result', 'review', 'setup', 'status']);
  for (const name of quoting) assert.match(body(name), QUOTE_STOP, `${name} stops on a single quote`);
});

test('the review and setup bodies name what takes no single quote without claiming that git refs never hold one', () => {
  assert.match(body('review'), /^- If the raw arguments contain a single quote, run no line\. Tell the user that this command cannot pass a single quote in its flags or refs, and stop\.$/m);
  assert.match(body('setup'), /^- If the raw arguments contain a single quote, run no line\. Tell the user that the setup flags never contain a single quote, and stop\.$/m);
});
