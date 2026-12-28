// SPDX-License-Identifier: Apache-2.0
/** @file Checks that everything different in a copy is named, and that its removal takes exactly the files that were copied and never reaches anything outside of the copy. */

import assert from 'node:assert/strict';
import { chmodSync, existsSync, linkSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import process from 'node:process';
import { test } from 'node:test';
import { textDigest } from '../plugins/agy/scripts/lib/canonical.mjs';
import { differencesIn, emptyCopy as removeFrom } from '../plugins/agy/scripts/lib/view-copy.mjs';
import { forAll } from './generators.mjs';
import { makeTempDir } from './helpers.mjs';
import { everythingIn, filesBelow, foldersBelow } from './view-stage.mjs';

const contentOf = (path) => `content of ${path}`;
const fill = (root, files) => {
  for (const path of files) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), contentOf(path));
  }
};
const emptyCopy = (target, paths) => removeFrom(target, paths.map((path) => ({ path, sha256: textDigest(contentOf(path)) })));

// A copy, and beside it a project with the same files, to which a link could lead.
const copied = (t, files) => {
  const base = makeTempDir(t);
  const [project, copy] = ['project', 'copy'].map((name) => join(base, name));
  for (const root of [project, copy]) {
    mkdirSync(root);
    fill(root, files);
  }
  return { base, project, copy };
};

test('each file that is not as it was copied is named once and in order, and an untouched copy has none', (t) => {
  const paths = ['a.txt', 'src/b.txt', 'src/deep/c.txt', 'z.sh'];
  const manifest = paths.map((path) => ({ path, sha256: textDigest(contentOf(path)), executable: path === 'z.sh' }));
  const changes = {
    'nothing': [() => {}, []],
    'other content of the same length': [({ copy }) => writeFileSync(join(copy, 'src/b.txt'), contentOf('src/B.txt')), ['src/b.txt']],
    'a right to be executed': [({ copy }) => { chmodSync(join(copy, 'a.txt'), 0o755); chmodSync(join(copy, 'z.sh'), 0o644); }, ['a.txt', 'z.sh']],
    'a missing folder': [({ copy }) => rmSync(join(copy, 'src'), { recursive: true }), ['src/b.txt', 'src/deep/c.txt']],
    'more files': [({ copy }) => fill(copy, ['new/x', 'src/.hidden']), ['new/x', 'src/.hidden']],
    'empty folders': [({ copy }) => mkdirSync(join(copy, 'src/new/deeper'), { recursive: true }), ['src/new/deeper/']],
    'what Finder writes': [({ copy }) => fill(copy, ['.DS_Store', 'src/.DS_Store']), []],
    'a link to the same content': [({ copy, project }) => { unlinkSync(join(copy, 'a.txt')); symlinkSync(join(project, 'a.txt'), join(copy, 'a.txt')); }, ['a.txt']],
    'a link to a folder': [({ copy, project }) => { rmSync(join(copy, 'src'), { recursive: true }); symlinkSync(join(project, 'src'), join(copy, 'src')); }, ['src', 'src/b.txt', 'src/deep/c.txt']],
    'a folder for a file': [({ copy }) => { unlinkSync(join(copy, 'a.txt')); fill(copy, ['a.txt/inner']); }, ['a.txt', 'a.txt/inner']],
    'no copy at all': [({ copy }) => rmSync(copy, { recursive: true }), null],
  };
  for (const [name, [change, expected]] of Object.entries(changes)) {
    const place = copied(t, paths);
    chmodSync(join(place.copy, 'z.sh'), 0o755);
    change(place);
    assert.deepEqual(differencesIn(place.copy, manifest), expected, name);
  }
});

test('the copied files go with the folders that are empty then, and what somebody added stays', (t) => {
  const files = ['a.txt', 'src/deep/b.txt', 'src/c d\n.txt', 'other/ä中.txt'];
  const { copy } = copied(t, files);
  fill(copy, ['src/new.txt', 'made/x']);
  emptyCopy(copy, files);
  assert.deepEqual([filesBelow(copy), foldersBelow(copy)], [['made/x', 'src/new.txt'], ['made', 'src']]);
  emptyCopy(copy, files);
  emptyCopy(copy, []);
  assert.deepEqual(filesBelow(copy), ['made/x', 'src/new.txt'], 'a second time takes nothing more');
  const whole = copied(t, files);
  emptyCopy(whole.copy, files);
  assert.deepEqual([existsSync(whole.copy), filesBelow(whole.copy), foldersBelow(whole.copy)], [true, [], []], 'the folder itself stays');
});

test('a file that no longer holds what was copied stays, whatever its size and name', (t) => {
  const files = ['a.txt', 'src/b.txt', 'src/c.txt'];
  const { copy } = copied(t, files);
  writeFileSync(join(copy, 'a.txt'), contentOf('a.tXt'));
  writeFileSync(join(copy, 'src/b.txt'), '');
  emptyCopy(copy, files);
  assert.deepEqual(filesBelow(copy), ['a.txt', 'src/b.txt']);
  // A copy that nobody ever got goes as a whole, half written files included.
  removeFrom(copy, files.map((path) => ({ path })));
  assert.deepEqual([filesBelow(copy), foldersBelow(copy)], [[], []]);
});

test('no link leads the removal out of the copy, wherever it stands', (t) => {
  const files = ['a.txt', 'src/b.txt', 'src/deep/c.txt'];
  const plants = {
    'a link for a folder': ({ copy, project }) => { renameSync(join(copy, 'src'), join(copy, 'gone')); symlinkSync(join(project, 'src'), join(copy, 'src')); },
    'a link for an inner folder': ({ copy, project }) => { rmSync(join(copy, 'src/deep'), { recursive: true }); symlinkSync(join(project, 'src/deep'), join(copy, 'src/deep')); },
    'a link for a file': ({ copy, project }) => { unlinkSync(join(copy, 'a.txt')); symlinkSync(join(project, 'a.txt'), join(copy, 'a.txt')); },
    'a second name of a file': ({ copy, project }) => { unlinkSync(join(copy, 'a.txt')); linkSync(join(project, 'a.txt'), join(copy, 'a.txt')); },
    'a link for the copy itself': ({ copy, project }) => { renameSync(copy, `${copy}-old`); symlinkSync(project, copy); },
    'a folder for a file': ({ copy }) => { unlinkSync(join(copy, 'a.txt')); fill(copy, ['a.txt/inner']); },
    'a file for a folder': ({ copy }) => { rmSync(join(copy, 'src'), { recursive: true }); writeFileSync(join(copy, 'src'), 'file'); },
    'nothing at all': ({ copy }) => rmSync(copy, { recursive: true }),
  };
  for (const [name, plant] of Object.entries(plants)) {
    const place = copied(t, files);
    plant(place);
    const before = files.map((path) => readFileSync(join(place.project, path), 'utf8'));
    emptyCopy(place.copy, files);
    assert.deepEqual([filesBelow(place.project), files.map((path) => readFileSync(join(place.project, path), 'utf8'))], [[...files].sort(), before], name);
  }
  const { copy } = copied(t, files);
  plants['a folder for a file']({ copy });
  emptyCopy(copy, files);
  assert.deepEqual(filesBelow(copy), ['a.txt/inner'], 'the others go, whatever one of them has become');
});

test('what the disk does not give free stays, and the rest goes', { skip: process.getuid() === 0 && 'nothing is closed to the super user' }, (t) => {
  const files = ['a.txt', 'closed/b.txt', 'src/c.txt'];
  const { copy } = copied(t, files);
  chmodSync(join(copy, 'closed'), 0o500);
  emptyCopy(copy, files);
  assert.deepEqual(filesBelow(copy), ['closed/b.txt']);
  chmodSync(join(copy, 'closed'), 0);
  assert.doesNotThrow(() => emptyCopy(copy, files));
  chmodSync(join(copy, 'closed'), 0o700);
});

test('generated copies, changed in any way: the project beside them never changes, and only copied places are free afterwards', (t) => {
  const names = ['a', 'b', 'c'];
  forAll(150, 6101, (random) => {
    const pick = (list) => list[Math.floor(random() * list.length)];
    const files = Array.from(new Set(Array.from({ length: 6 }, () => [pick(names), pick(names), `${pick(names)}.txt`].slice(Math.floor(random() * 3)).join('/'))));
    const place = copied(t, files);
    const folders = foldersBelow(place.copy);
    for (let count = 0; count < 3; count += 1) {
      const path = join(place.copy, pick([...folders, ...files]));
      if (statSync(dirname(path), { throwIfNoEntry: false })?.isDirectory() !== true) continue;
      rmSync(path, { recursive: true, force: true });
      if (random() < 0.6) symlinkSync(join(place.project, pick([...folders, ...files, '.'])), path);
      else if (random() < 0.5) fill(path, ['added']);
    }
    const [before, project] = [filesBelow(place.copy), everythingIn(place.project)];
    emptyCopy(place.copy, files);
    assert.deepEqual(everythingIn(place.project), project);
    assert.deepEqual(filesBelow(place.copy), before.filter((path) => !files.includes(path)));
  });
});
