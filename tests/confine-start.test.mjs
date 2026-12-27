// SPDX-License-Identifier: Apache-2.0
/** @file Checks that a confined start hands over nothing that this process inherited open from its host. */

import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { closeSync, openSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { test } from 'node:test';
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

test('Confined start: a process without a free descriptor gets an error and stays alive', () => {
  const run = spawnSync('/bin/sh', ['-c', 'ulimit -n 64 && exec "$@"', 'sh', process.execPath, join(REPO_ROOT, 'tests', 'confine', 'exhausted.mjs')], { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  const ends = JSON.parse(run.stdout);
  assert.deepEqual([...new Set(ends)].sort(), ['EMFILE', 'ran'], run.stdout);
});

test('Confined start: the standard entries still arrive', () => {
  const line = { command: '/bin/sh', args: ['-c', 'echo out; echo err >&2'], cwd: '/', env: { PATH: '/usr/bin:/bin' }, filter: null };
  const run = spawnSync(process.execPath, [HOLDER, JSON.stringify(line)], { encoding: 'utf8' });
  assert.deepEqual([run.stdout, run.stderr, run.status], ['out\n', 'err\n', 0]);
});
