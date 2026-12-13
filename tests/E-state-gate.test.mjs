// SPDX-License-Identifier: Apache-2.0
/** @file Checks the gate files of the state root: the trust checks of the reader, the writers, the numbered marks and states and the prune. */

import assert from 'node:assert/strict';
import { mkdirSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { emptyState } from '../plugins/agy/scripts/lib/gate-policy.mjs';
import {
  GATE_FILE_MAX_BYTES,
  createGateState,
  createMark,
  createSuspension,
  pruneSessionFiles,
  readConfig,
  readGate,
  readNewestMark,
  readNewestState,
  readSuspension,
  removeGate,
  writeConfig,
  writeGate,
} from '../plugins/agy/scripts/lib/state-gate.mjs';
import { makeTempDir } from './helpers.mjs';

const KEY = 'repo-0123456789abcdef';
const SESSION = '11111111-1111-4111-8111-111111111111';
const POSIX = process.platform !== 'win32';
const GATE = { schemaVersion: 1, enabledAt: '2026-12-01T00:00:00.000Z', disclosureVersion: '0123456789abcdef' };
const MARK = { schemaVersion: 1, head: 'a'.repeat(40), paths: [{ path: 'src/a.js', type: 'file', digest: 'f'.repeat(64) }], partial: false, at: '2026-12-01T00:00:00.000Z', writer: 'SessionStart' };

const stateRoot = (t) => {
  const root = join(makeTempDir(t), 'state');
  mkdirSync(join(root, 'workspaces', KEY), { recursive: true });
  return root;
};

const gatePath = (root) => join(root, 'workspaces', KEY, 'gate.json');

test('IT6 Gate files and trust: a linked, non-regular, oversized or invalid gate.json counts as off', { skip: !POSIX }, (t) => {
  const root = stateRoot(t);
  assert.deepEqual(readGate(root, KEY), { status: 'absent', value: null, problem: null });
  writeGate(root, KEY, GATE);
  assert.deepEqual(readGate(root, KEY), { status: 'valid', value: GATE, problem: null });
  const cases = [
    ['link', (fresh) => {
      writeFileSync(join(fresh, 'elsewhere.json'), JSON.stringify(GATE));
      symlinkSync(join(fresh, 'elsewhere.json'), gatePath(fresh));
    }],
    ['not_regular', (fresh) => mkdirSync(gatePath(fresh))],
    ['size', (fresh) => writeFileSync(gatePath(fresh), JSON.stringify({ ...GATE, pad: 'x'.repeat(GATE_FILE_MAX_BYTES) }))],
    ['parse', (fresh) => writeFileSync(gatePath(fresh), '{not json')],
    ['schema', (fresh) => writeFileSync(gatePath(fresh), JSON.stringify({ ...GATE, enabledAt: 'yesterday' }))],
    ['schema', (fresh) => writeFileSync(gatePath(fresh), JSON.stringify({ ...GATE, schemaVersion: 2 }))],
  ];
  for (const [problem, make] of cases) {
    const fresh = stateRoot(t);
    make(fresh);
    const read = readGate(fresh, KEY);
    assert.equal(read.status, 'invalid', problem);
    assert.equal(read.problem, problem);
    assert.equal(read.value, null);
  }
});

test('setup writes gate.json and config.json whole; a disable removes gate.json', (t) => {
  const root = stateRoot(t);
  writeGate(root, KEY, GATE);
  assert.equal(removeGate(root, KEY), true);
  assert.equal(removeGate(root, KEY), false);
  assert.equal(readConfig(root, KEY).status, 'absent');
  writeConfig(root, KEY, { schemaVersion: 1, failurePolicy: 'allow' });
  assert.deepEqual(readConfig(root, KEY).value, { schemaVersion: 1, failurePolicy: 'allow' });
  assert.throws(() => writeConfig(root, KEY, { schemaVersion: 1, failurePolicy: 'maybe' }), /schema/);
  writeFileSync(join(root, 'workspaces', KEY, 'config.json'), JSON.stringify({ schemaVersion: 1, failurePolicy: 'never' }));
  assert.equal(readConfig(root, KEY).status, 'invalid');
});

test('a suspension applies to its own enable time only and has one creator', (t) => {
  const root = stateRoot(t);
  const suspension = { schemaVersion: 1, enabledAt: GATE.enabledAt, jobId: 'gate-1', failureClass: 'outside_read', at: '2026-12-02T00:00:00.000Z' };
  assert.equal(createSuspension(root, KEY, suspension), true);
  assert.equal(createSuspension(root, KEY, suspension), false);
  assert.deepEqual(readSuspension(root, KEY, GATE.enabledAt).value, suspension);
  assert.equal(readSuspension(root, KEY, '2026-12-05T00:00:00.000Z').status, 'absent');
  assert.deepEqual(readdirSync(join(root, 'workspaces', KEY, 'gate')), [`suspended-${Date.parse(GATE.enabledAt)}.json`]);
});

test('IT6 Turn marks: accepted decisions create the next mark number; an invalid newest mark counts as none', (t) => {
  const root = stateRoot(t);
  assert.equal(readNewestMark(root, KEY, SESSION), null);
  assert.equal(createMark(root, KEY, SESSION, MARK), 1);
  assert.equal(createMark(root, KEY, SESSION, { ...MARK, writer: 'Stop' }), 2);
  assert.deepEqual(readNewestMark(root, KEY, SESSION), { number: 2, mark: { ...MARK, writer: 'Stop' } });
  writeFileSync(join(root, 'workspaces', KEY, 'gate', 'sessions', SESSION, 'marks', '3.json'), '{}');
  assert.equal(readNewestMark(root, KEY, SESSION), null);
  assert.throws(() => createMark(root, KEY, SESSION, { ...MARK, paths: [{ path: '', type: 'file', digest: null }] }), /schema/);
});

test('IT6 Gate lease: each state file has one writer; a taken number drops the update', (t) => {
  const root = stateRoot(t);
  const state = { ...emptyState(GATE.enabledAt), blockCount: 1, blockHashes: [{ hash: 'h', source: 'policy' }] };
  assert.equal(readNewestState(root, KEY, SESSION).number, 0);
  assert.equal(createGateState(root, KEY, SESSION, 1, state), true);
  assert.equal(createGateState(root, KEY, SESSION, 1, { ...state, blockCount: 2 }), false);
  assert.deepEqual(readNewestState(root, KEY, SESSION), { number: 1, read: { status: 'valid', value: state, problem: null } });
  writeFileSync(join(root, 'workspaces', KEY, 'gate', 'sessions', SESSION, 'states', '2.json'), JSON.stringify({ ...state, blockCount: 9 }));
  assert.equal(readNewestState(root, KEY, SESSION).read.status, 'invalid');
  assert.equal(readNewestState(root, KEY, SESSION).number, 2);
});

test('the Stop entry removes marks and states older than the newest two of each', (t) => {
  const root = stateRoot(t);
  [1, 2, 3, 4].forEach(() => createMark(root, KEY, SESSION, MARK));
  [1, 2, 3].forEach((number) => createGateState(root, KEY, SESSION, number, emptyState(GATE.enabledAt)));
  const removed = pruneSessionFiles(root, KEY, SESSION);
  assert.equal(removed.length, 3);
  assert.deepEqual(readdirSync(join(root, 'workspaces', KEY, 'gate', 'sessions', SESSION, 'marks')).sort(), ['3.json', '4.json']);
  assert.deepEqual(readdirSync(join(root, 'workspaces', KEY, 'gate', 'sessions', SESSION, 'states')).sort(), ['2.json', '3.json']);
});
