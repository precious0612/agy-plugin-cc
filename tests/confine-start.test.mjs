// SPDX-License-Identifier: Apache-2.0
/** @file Checks that a confined start hands over nothing that this process inherited open from its host. */

import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { closeSync, openSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { test } from 'node:test';
import { isInherited } from '../plugins/agy/scripts/lib/confine-start.mjs';
import { LEFT_OPEN, LOOK } from './confine/inherited.mjs';
import { REPO_ROOT, makeTempDir } from './helpers.mjs';

const HOLDER = join(REPO_ROOT, 'tests', 'confine', 'inherited.mjs');

const outputOf = (child) =>
  new Promise((done) => {
    const chunks = [];
    child.stdout.on('data', (chunk) => chunks.push(chunk));
    child.once('close', () => done(chunks.join('')));
  });

test('Confined start: a file that the host left open does not reach the program', async (t) => {
  const root = makeTempDir(t);
  const secret = join(root, 'secret');
  writeFileSync(secret, 'synthetic secret\n');
  const leaveOpen = (command, args) => {
    const file = openSync(secret, 'r');
    const stdio = ['ignore', 'pipe', 'inherit', ...Array(LEFT_OPEN - 3).fill('ignore'), file];
    const output = outputOf(spawn(command, args, { stdio, cwd: root }));
    closeSync(file);
    return output;
  };
  assert.equal(await leaveOpen('/bin/sh', ['-c', LOOK]), 'synthetic secret\nend\n', 'the descriptor is open in the process that the host starts');
  const line = { command: '/bin/sh', args: ['-c', LOOK], cwd: root, env: { PATH: '/usr/bin:/bin' }, filter: null };
  assert.equal(await leaveOpen(process.execPath, [HOLDER, JSON.stringify(line)]), 'end\n');
});

test('Confined start: the description of the kernel tells which descriptor a program inherits', () => {
  assert.equal(isInherited('pos:\t0\nflags:\t0100000\nmnt_id:\t29\nino:\t7\n'), true, 'a file for reading');
  assert.equal(isInherited('pos:\t0\nflags:\t02100000\nmnt_id:\t29\n'), false, 'the same file, closed at a start');
  assert.equal(isInherited('pos:\t0\nflags:\t02004002\nmnt_id:\t10\n'), false, 'a connection of Node.js');
  assert.equal(isInherited('pos:\t0\nflags:\t04002\n'), true, 'a connection of the host');
  for (const unknown of ['', 'pos:\t0\n', 'flags:\tnone\n']) assert.equal(isInherited(unknown), true, 'what nobody describes counts as inherited');
});

test('Confined start: a process without a free descriptor gets an error and stays alive', () => {
  // WHY: the limit must lie above every descriptor that the host of the tests left open.
  const run = spawnSync('/bin/sh', ['-c', 'ulimit -n 512 && exec "$@"', 'sh', process.execPath, join(REPO_ROOT, 'tests', 'confine', 'exhausted.mjs')], { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  const ends = JSON.parse(run.stdout);
  assert.deepEqual([...new Set(ends)].sort(), ['EMFILE', 'ran'], run.stdout);
});

test('Confined start: the standard entries still arrive', () => {
  const line = { command: '/bin/sh', args: ['-c', 'echo out; echo err >&2'], cwd: '/', env: { PATH: '/usr/bin:/bin' }, filter: null };
  const run = spawnSync(process.execPath, [HOLDER, JSON.stringify(line)], { encoding: 'utf8' });
  assert.deepEqual([run.stdout, run.stderr, run.status], ['out\n', 'err\n', 0]);
});
