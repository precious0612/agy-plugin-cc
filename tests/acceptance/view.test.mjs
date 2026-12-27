// SPDX-License-Identifier: Apache-2.0
/** @file Checks which files of a project a task gets to see. */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { textDigest } from '../../plugins/agy/scripts/lib/canonical.mjs';
import { takeView } from '../../plugins/agy/scripts/lib/project-view.mjs';
import { everythingIn, fill, projectOf } from '../view-stage.mjs';
import { nameOf } from './requirements.mjs';

test(nameOf('A4-04'), async (t) => {
  const { base, root, target, env } = projectOf(t, {
    '.gitignore': 'dist/\n*.log\n',
    'README.md': 'read me',
    'src/main.js': 'main',
    'src/deep/数据 é.txt': 'text',
    'src/run.sh': { run: 'run' },
    'src/to-secret': { link: '../../outside/secret.txt' },
    'src/to-folder': { link: '../../outside' },
    'src/to-readme': { link: '../README.md' },
    'src/.env': 'TOKEN=1',
    'src/keys/id_ed25519': 'key',
    'src/sub/.git/config': 'nested',
    'src/build.log': 'log',
    'dist/bundle.js': 'bundle',
    'private/plan.md': 'private',
    '.agents/hooks.json': '{}',
  });
  fill(join(base, 'outside'), { 'secret.txt': 'secret' });
  const before = everythingIn(root);
  const read = ['README.md', 'src/', '.agents/', 'dist/'];
  const view = await takeView(root, { read, named: read, extensions: false }, { target, env });
  assert.equal(view.ok, true, view.reason);
  const expected = { 'README.md': 'read me', 'dist/bundle.js': 'bundle', 'src/deep/数据 é.txt': 'text', 'src/main.js': 'main', 'src/run.sh': 'run' };
  assert.deepEqual(view.manifest.files.map(({ path, bytes, sha256, executable }) => [path, bytes, sha256, executable]), Object.entries(expected).map(([path, text]) => [path, Buffer.byteLength(text), textDigest(text), path.endsWith('.sh')]));
  const found = everythingIn(target).filter((line) => !/ 16832 /.test(line)).map((line) => line.split(/ 33\d+ /)[0]);
  assert.deepEqual(found, Object.keys(expected), 'nothing but the files of the manifest');
  for (const [path, text] of Object.entries(expected)) assert.equal(readFileSync(join(target, path), 'utf8'), text, path);
  assert.deepEqual(view.manifest.leftOut, [
    { path: '.agents/', reason: 'extension' }, { path: 'src/.env', reason: 'secret' }, { path: 'src/build.log', reason: 'ignored' }, { path: 'src/keys/id_ed25519', reason: 'secret' },
    { path: 'src/sub/.git/', reason: 'git' }, { path: 'src/to-folder', reason: 'link' }, { path: 'src/to-readme', reason: 'link' }, { path: 'src/to-secret', reason: 'link' },
  ]);
  assert.deepEqual(everythingIn(root), before, 'the project is as it was');
  // A right that names a link, or leads through one, opens nothing behind it.
  for (const entry of ['src/to-folder/', 'src/to-folder/secret.txt']) assert.equal((await takeView(root, { read: [entry], named: [entry], extensions: false }, { target: null, env })).code, 'view_unavailable', entry);
});
