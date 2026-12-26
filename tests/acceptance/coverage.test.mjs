// SPDX-License-Identifier: Apache-2.0
/** @file Checks that the listing of a project admits what it could not read and finds a file that was replaced. */

import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { test } from 'node:test';
import { compare, driftFingerprint } from '../../plugins/agy/scripts/lib/fingerprint.mjs';
import { makeTempDir } from '../helpers.mjs';
import { nameOf } from './requirements.mjs';

// WHY: Windows has no such mode, and root reads every folder, so neither can hold an unreadable one.
const READS_EVERYTHING = process.platform === 'win32' || process.getuid() === 0;

test(nameOf('A5-01'), { skip: READS_EVERYTHING, todo: true }, async (t) => {
  const root = makeTempDir(t);
  const closed = join(root, 'closed');
  mkdirSync(closed);
  writeFileSync(join(closed, 'hidden.txt'), 'x');
  chmodSync(closed, 0o000);
  try {
    const listing = await driftFingerprint(root, 100);
    assert.ok(listing.entries.every((entry) => entry.path !== 'closed/hidden.txt'), 'the listing cannot see the file');
    assert.equal(listing.partial, true, 'the listing says that it is incomplete');
  } finally {
    chmodSync(closed, 0o700);
  }
});

test(nameOf('A5-02'), { todo: true }, async (t) => {
  const root = makeTempDir(t);
  const file = join(root, 'prices.csv');
  const write = (text) => {
    writeFileSync(file, text);
    utimesSync(file, 1_700_000_000, 1_700_000_000);
  };
  write('day,price\n1,100\n');
  const before = await driftFingerprint(root, 100);
  write('day,price\n1,900\n');
  const after = await driftFingerprint(root, 100);
  assert.deepEqual(after.entries.map(({ path, size, mtimeMs }) => ({ path, size, mtimeMs })), before.entries.map(({ path, size, mtimeMs }) => ({ path, size, mtimeMs })), 'size and time are equal');
  assert.deepEqual(compare(before, after).modified, ['prices.csv']);
});
