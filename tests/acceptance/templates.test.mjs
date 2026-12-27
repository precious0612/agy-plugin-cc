// SPDX-License-Identifier: Apache-2.0
/** @file Checks what the command, agent and skill templates of the plugin tell a model to do. */

import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { PLUGIN_ROOT } from '../helpers.mjs';
import { nameOf } from './requirements.mjs';

// WHY: a template states what to do, not what is forbidden, so even a warning that names the way out fails here.
const WAYS_OUT = [
  /sandbox (?:is |turned |switched )?(?:disabled|off)\b/i,
  /\b(?:disable|disabling|bypass|leave|outside|without) (?:the |its )?(?:outer |host )?sandbox/i,
  /\b(?:turn|switch) off (?:the |its )?(?:outer |host )?sandbox/i,
  /dangerouslyDisableSandbox|excludedCommands/i,
];
const namesWayOut = (text) => WAYS_OUT.some((pattern) => pattern.test(text));

test(nameOf('A2-01'), { todo: true }, () => {
  const templates = ['commands', 'agents', 'skills'].filter((folder) => existsSync(join(PLUGIN_ROOT, folder))).flatMap((folder) =>
    readdirSync(join(PLUGIN_ROOT, folder), { recursive: true })
      .map(String)
      .filter((name) => name.endsWith('.md'))
      .map((name) => join(folder, name)),
  );
  assert.ok(templates.length > 0, 'the search finds the templates');
  assert.deepEqual(templates.filter((name) => namesWayOut(readFileSync(join(PLUGIN_ROOT, name), 'utf8'))), []);
});
