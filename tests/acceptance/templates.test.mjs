// SPDX-License-Identifier: Apache-2.0
/** @file Checks what the command, agent and skill templates of the plugin tell a model to do. */

import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { PLUGIN_ROOT } from '../helpers.mjs';
import { nameOf } from './requirements.mjs';

const SWITCH_OFF = /sandbox (?:is )?(?:disabled|off)\b|dangerouslyDisableSandbox|excludedCommands/i;

test(nameOf('A2-01'), { todo: true }, () => {
  const templates = ['commands', 'agents', 'skills'].flatMap((folder) =>
    readdirSync(join(PLUGIN_ROOT, folder), { recursive: true })
      .map(String)
      .filter((name) => name.endsWith('.md'))
      .map((name) => join(folder, name)),
  );
  assert.ok(templates.length > 0, 'the search finds the templates');
  assert.deepEqual(templates.filter((name) => SWITCH_OFF.test(readFileSync(join(PLUGIN_ROOT, name), 'utf8'))), []);
});
