// SPDX-License-Identifier: Apache-2.0
/** @file Checks readiness check R21: the folders that sandboxed commands can write and that cover the data folder. */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ACTIVE, contains, grantsOnDataFolder } from '../plugins/agy/scripts/lib/readiness-gate.mjs';
import { forAll, randomString } from './generators.mjs';

const DATA = { path: '/home/u/.claude/plugins/data/agy-market', realPath: '/data/u/.claude/plugins/data/agy-market' };

const view = (fields = {}) => ({ allowWrite: [], additionalDirectories: [], editAllowPaths: [], ...fields });

const folders = (fields = {}) => ({ workingFolder: { path: '/work/repo', realPath: '/work/repo' }, tmpdir: { path: '/tmp', realPath: '/private/tmp' }, realPaths: {}, ...fields });

test('R21: a folder that sandboxed commands can write covers the data folder, by path or real path', () => {
  assert.equal(ACTIVE, true);
  assert.deepEqual(grantsOnDataFolder(view(), folders(), DATA), []);
  assert.deepEqual(grantsOnDataFolder(view({ allowWrite: [{ scope: 'user', value: '/home/u/.claude' }] }), folders(), DATA), [
    { source: 'allowWrite', file: 'user', folder: '/home/u/.claude' },
  ]);
  assert.deepEqual(grantsOnDataFolder(view({ editAllowPaths: [{ scope: 'project', value: '/home/u/**' }] }), folders(), DATA), [
    { source: 'edit_allow_rule', file: 'project', folder: '/home/u/**' },
  ]);
  const byReal = view({ additionalDirectories: [{ scope: 'local', value: '~/linked' }] });
  assert.deepEqual(grantsOnDataFolder(byReal, folders({ realPaths: { '~/linked': '/data/u' } }), DATA), [{ source: 'additional_directory', file: 'local', folder: '~/linked' }]);
  assert.deepEqual(grantsOnDataFolder(view(), folders({ workingFolder: { path: '/home/u', realPath: '/data/u' } }), DATA), [{ source: 'working_folder', file: null, folder: '/home/u' }]);
  assert.deepEqual(grantsOnDataFolder(view(), folders({ tmpdir: { path: '/data', realPath: '/data' } }), DATA), [{ source: 'tmpdir', file: null, folder: '/data' }]);
  assert.deepEqual(grantsOnDataFolder(view({ allowWrite: [{ scope: 'user', value: '/home/u/.claude/plugins/data/agy-mark' }] }), folders(), DATA), []);
  assert.deepEqual(grantsOnDataFolder(view({ allowWrite: [{ scope: 'user', value: 'C:\\Users\\U' }] }), folders(), { path: 'c:/users/u/data', realPath: null }), [
    { source: 'allowWrite', file: 'user', folder: 'C:\\Users\\U' },
  ]);
});

test('contains: whole segments, trailing globs and separators, Windows separators and case', () => {
  const root = 'C:\\Users\\me';
  assert.equal(contains(root, 'C:\\Users\\me\\.claude\\plugins\\data\\agy-inline/state'), true, 'the --state-root form of CLAUDE_PLUGIN_DATA');
  assert.equal(contains(root, 'C:/Users/me/.claude/plugins/data/agy-inline/state'), true);
  assert.equal(contains('c:\\users\\ME\\', 'C:\\Users\\me'), true);
  assert.equal(contains(root, 'C:\\Users\\me2\\.claude'), false);
  assert.equal(contains('\\\\server\\share', '\\\\Server\\Share\\x'), true);
  assert.equal(contains('/home/u/dev/**', '/home/u/dev/agy'), true);
  assert.equal(contains('/home/u/dev/*', '/home/u/dev'), true);
  assert.equal(contains('/home/u/dev/', '/home/u/dev/agy'), true);
  assert.equal(contains('/home/u/dev', '/home/u/devx/agy'), false);
  assert.equal(contains('/', '/anything'), true);
  assert.deepEqual([contains(null, '/x'), contains('/x', null)], [false, false]);
});

test('contains: generative; Windows paths match by segments whatever their separators and case', () => {
  forAll(300, 2102, (random) => {
    const segments = Array.from({ length: 1 + Math.floor(random() * 4) }, () => randomString(random, 'abAB', 3) || 'a');
    const spell = (parts) => parts.map((part) => (random() < 0.5 ? part.toUpperCase() : part.toLowerCase())).join(random() < 0.5 ? '\\' : '/');
    const cut = Math.floor(random() * (segments.length + 1));
    const sibling = random() < 0.3;
    const folderParts = sibling ? [...segments.slice(0, cut), 'zz'] : segments.slice(0, cut);
    assert.equal(contains(`C:\\${spell(folderParts)}`, `c:/${spell(segments)}`), !sibling, `${folderParts.join('/')} over ${segments.join('/')}`);
  });
});

test('R21: generative; a grant appears exactly when its folder is the data folder or one of its ancestors', () => {
  forAll(300, 2101, (random) => {
    const segments = Array.from({ length: 1 + Math.floor(random() * 4) }, () => randomString(random, 'abc', 3) || 'a');
    const data = `/${segments.join('/')}`;
    const cut = Math.floor(random() * (segments.length + 2));
    const folder = cut <= segments.length ? `/${segments.slice(0, cut).join('/')}` : `${data}-sibling`;
    const grants = grantsOnDataFolder(view({ allowWrite: [{ scope: 'user', value: folder }] }), folders({ workingFolder: { path: '/zz', realPath: '/zz' }, tmpdir: null }), { path: data, realPath: data });
    const covers = data === folder || data.startsWith(folder === '/' ? '/' : `${folder}/`);
    assert.equal(grants.length, covers ? 1 : 0, `${folder} over ${data}`);
  });
});
