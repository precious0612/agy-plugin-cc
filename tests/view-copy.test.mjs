// SPDX-License-Identifier: Apache-2.0
/** @file Checks that the private copy of a view holds exactly the files that were taken into it, under exactly their names. */

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { takeView } from '../plugins/agy/scripts/lib/project-view.mjs';
import { CopyError, copyInto } from '../plugins/agy/scripts/lib/view-copy.mjs';
import { seeded } from './generators.mjs';
import { failing } from './records-stage.mjs';
import { ALL, filesBelow, foldersBelow, foldersOf, projectOf, whileDisk } from './view-stage.mjs';

const put = (copy, path, text = path) => {
  const file = copy.begin(path);
  file.write(Buffer.from(text));
  file.finish(false);
  file.close();
};

test('after any sequence the folder holds the files that are left, and no other file or folder', (t) => {
  const random = seeded(77);
  const pick = (list) => list[Math.floor(random() * list.length)];
  for (let run = 0; run < 20; run += 1) {
    const { target } = projectOf(t, {}, { isRepository: false });
    const copy = copyInto(target);
    const there = new Set();
    for (let step = 0; step < 60; step += 1) {
      const path = `${pick(['', 'a/', 'a/b/', 'a/b/c/', 'd/'])}${pick(['x', 'y', 'z'])}`;
      if (random() < 0.5 && !there.has(path)) {
        put(copy, path);
        there.add(path);
      } else {
        // Removing what is not there changes nothing.
        copy.discard(path);
        there.delete(path);
      }
      const expected = Array.from(there).sort();
      assert.deepEqual([filesBelow(target), foldersBelow(target)], [expected, foldersOf(expected)], `${run} ${step}`);
    }
    for (const path of there) assert.equal(readFileSync(join(target, path), 'utf8'), path);
  }
});

const isTwin = (error) => error instanceof CopyError && error.cause.code === 'EEXIST';

test('a file never takes the place of another one, and every opened file is closed again', async (t) => {
  const { target } = projectOf(t, {}, { isRepository: false });
  const copy = copyInto(target);
  put(copy, 'Dir/a');
  if (existsSync(join(target, 'DIR'))) assert.throws(() => copy.begin('Dir/A'), isTwin);
  writeFileSync(join(target, 'Dir/other'), 'other');
  assert.throws(() => copy.begin('Dir/other'), isTwin);
  assert.deepEqual([readFileSync(join(target, 'Dir/a'), 'utf8'), readFileSync(join(target, 'Dir/other'), 'utf8')], ['Dir/a', 'other']);

  const project = projectOf(t, { a: 'a', b: 'b', 'c/d': 'd' }, { isRepository: false });
  const open = new Set();
  const opening = (call) => {
    const fd = call();
    open.add(fd);
    return fd;
  };
  const closing = (call, fd) => {
    open.delete(fd);
    return call();
  };
  const take = () => whileDisk('openSync', opening, () => whileDisk('closeSync', closing, () => takeView(project.root, ALL, { target: project.target, env: project.env })));
  assert.deepEqual([(await whileDisk('writeFileSync', failing('ENOSPC'), take)).ok, open.size], [false, 0]);
  rmSync(project.target, { recursive: true });
  mkdirSync(project.target);
  assert.deepEqual([(await take()).ok, open.size], [true, 0]);
});

test('two folders whose names the disk takes for one are an error and never share a place', async (t) => {
  const { target } = projectOf(t, {}, { isRepository: false });
  const copy = copyInto(target);
  put(copy, 'Dir/a');
  if (existsSync(join(target, 'DIR'))) assert.throws(() => copy.begin('dir/b'), isTwin);
  // WHY: some disks keep both names apart, so the answer of one that does not is imitated.
  else await assert.rejects(whileDisk('mkdirSync', failing('EEXIST'), async () => copy.begin('dir/b')), isTwin);
  assert.deepEqual(filesBelow(target), ['Dir/a']);
  // Once the first folder is gone, its place is free for the other spelling.
  copy.discard('Dir/a');
  put(copy, 'dir/b');
  assert.deepEqual([filesBelow(target), foldersBelow(target)], [['dir/b'], ['dir']]);
  // A folder can take the place of a file, and a file that of a folder.
  copy.discard('dir/b');
  put(copy, 'dir');
  copy.discard('dir');
  put(copy, 'dir/c');
  assert.deepEqual(filesBelow(target), ['dir/c']);
});
