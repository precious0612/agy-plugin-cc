// SPDX-License-Identifier: Apache-2.0
/** @file Checks that the checked record readers of the gate files, the job records and the state root marker refuse a FIFO at once and follow no link. */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { PLUGIN_ROOT, makeTempDir } from './helpers.mjs';

const POSIX = process.platform !== 'win32';
const LIB = join(PLUGIN_ROOT, 'scripts', 'lib');
// WHY: a blocking open stalls the whole process, so each read runs in a child that the test can stop.
const CHILD_BOUND_MS = 10_000;

/**
 * Runs one module call in a child process and returns its JSON result, or the signal that stopped it.
 */
const readInChild = (module, call) => {
  const source = `const lib = await import(${JSON.stringify(pathToFileURL(join(LIB, module)).href)}); process.stdout.write(JSON.stringify(${call}));`;
  const run = spawnSync(process.execPath, ['--input-type=module', '-e', source], { encoding: 'utf8', timeout: CHILD_BOUND_MS, killSignal: 'SIGKILL' });
  return { signal: run.signal, status: run.status, value: run.stdout ? JSON.parse(run.stdout) : null, stderr: run.stderr };
};

const fifoAt = (path) => {
  const made = spawnSync('mkfifo', [path]);
  assert.equal(made.status, 0, 'mkfifo creates the FIFO');
};

test('L2-filesystem-security#6: a FIFO in place of gate.json reads as not_regular without waiting for a writer', { skip: !POSIX }, (t) => {
  const root = join(makeTempDir(t), 'state');
  const key = 'repo-0123456789abcdef';
  mkdirSync(join(root, 'workspaces', key), { recursive: true });
  fifoAt(join(root, 'workspaces', key, 'gate.json'));
  const read = readInChild('state-gate.mjs', `lib.readGate(${JSON.stringify(root)}, ${JSON.stringify(key)})`);
  assert.equal(read.signal, null, 'the read ended on its own');
  assert.deepEqual(read.value, { status: 'invalid', value: null, problem: 'not_regular' });
  writeFileSync(join(root, 'workspaces', key, 'config.json'), JSON.stringify({ schemaVersion: 1, failurePolicy: 'allow' }));
  const config = readInChild('state-gate.mjs', `lib.readConfig(${JSON.stringify(root)}, ${JSON.stringify(key)})`);
  assert.deepEqual(config.value, { status: 'valid', value: { schemaVersion: 1, failurePolicy: 'allow' }, problem: null }, 'a regular file still reads');
});

test('L2-filesystem-security#4: the state root check reads its marker without following a link', { skip: !POSIX }, (t) => {
  const base = makeTempDir(t);
  const root = join(base, 'state');
  const opened = readInChild('state.mjs', `lib.openRoot(${JSON.stringify(root)}, { create: true })`);
  assert.deepEqual(opened.value, { ok: true, root });
  const outside = join(base, 'outside-marker.json');
  renameSync(join(root, 'root.json'), outside);
  symlinkSync(outside, join(root, 'root.json'));
  const linked = readInChild('state.mjs', `lib.openRoot(${JSON.stringify(root)}, { create: false })`);
  assert.equal(linked.value.ok, false, 'a linked marker does not identify the state root');
  assert.equal(linked.value.error.type, 'invalid_state_root');
});

test('L2-filesystem-security#6: a FIFO in place of a job record reads as not_regular without waiting for a writer', { skip: !POSIX }, (t) => {
  const dir = join(makeTempDir(t), 'job');
  mkdirSync(dir);
  fifoAt(join(dir, 'result.json'));
  writeFileSync(join(dir, 'state.json'), JSON.stringify({ state: 'running' }));
  const result = readInChild('state.mjs', `lib.readChecked(${JSON.stringify(join(dir, 'result.json'))}, { maxBytes: 1024 })`);
  assert.equal(result.signal, null, 'the read ended on its own');
  assert.deepEqual(result.value, { status: 'invalid', value: null, problem: 'not_regular' });
  const files = readInChild('state.mjs', `lib.readJobFiles(${JSON.stringify(dir)}, 'task-1')`);
  assert.equal(files.signal, null);
  assert.deepEqual([files.value.state, files.value.unreadable], [{ state: 'running' }, ['result.json']]);
});
