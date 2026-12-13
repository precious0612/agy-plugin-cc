// SPDX-License-Identifier: Apache-2.0
/** @file Checks that the test guard gives every test process a fresh temporary HOME, so no test reads the agy configuration of the person who runs the suite. */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readdirSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { relative, sep } from 'node:path';
import process from 'node:process';
import { test } from 'node:test';

const insideTemp = (path) => {
  const rest = relative(realpathSync(tmpdir()), realpathSync(path));
  return rest !== '' && !rest.startsWith(`..${sep}`) && rest !== '..';
};

test('Hermetic run: the guard sets HOME and USERPROFILE to one temporary folder that holds no agy configuration', () => {
  const home = process.env.HOME;
  assert.ok(home, 'HOME is set');
  assert.equal(process.env.USERPROFILE, home, 'USERPROFILE names the same folder');
  assert.ok(insideTemp(home), 'HOME lies inside the temporary folder of the test process');
  assert.ok(!readdirSync(home).includes('.gemini'), 'HOME holds no agy configuration folder');
});

test('Hermetic run: a child process that inherits the environment of a test sees the guard HOME', () => {
  const child = spawnSync(process.execPath, ['-e', 'process.stdout.write(require("node:os").homedir())'], { encoding: 'utf8' });
  assert.equal(child.status, 0, child.stderr);
  assert.equal(child.stdout, process.env.HOME);
});
