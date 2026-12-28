// SPDX-License-Identifier: Apache-2.0
/** @file Checks that a listing of a project never claims more than it has seen, and that protected files are always found. */

import assert from 'node:assert/strict';
import { chmodSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { compareInventories, reportOn } from '../../plugins/agy/scripts/lib/inventory-rule.mjs';
import { takeInventory } from '../../plugins/agy/scripts/lib/inventory.mjs';
import { judge } from '../../plugins/agy/scripts/lib/judgments.mjs';
import { failing } from '../records-stage.mjs';
import { fill, git, projectOf, whileDisk } from '../view-stage.mjs';
import { nameOf } from './requirements.mjs';

const FILES = Object.freeze({ '.gitignore': '*.db\nlarge/\n', 'src/a.js': 'a', 'src/b.js': 'b', 'app.db': 'rows', 'large/model.onnx': 'weights', 'notes.txt': 'n', 'shut/inner/x': 'x' });

// Lets the disk close one folder, also for an administrator, who may read everything.
const closing = (folder, act) => whileDisk('opendirSync', (call, path) => (String(path).replace(/\/$/, '') === folder ? failing('EACCES')() : call()), act);

test(nameOf('A5-01'), async (t) => {
  const { root } = projectOf(t, FILES);
  const shut = await closing(join(root, 'shut'), () => takeInventory(root));
  assert.deepEqual([shut.coverage.unreadable, reportOn(shut.coverage).isWhole], [['shut/'], false]);
  for (const [before, after] of [[shut, shut], [await takeInventory(root), shut], [shut, await takeInventory(root)]]) {
    const { ordinary, protected: guarded } = compareInventories(before, after);
    assert.deepEqual([ordinary.verdict, ordinary.isWhole, ordinary.added, ordinary.removed, guarded.verdict, guarded.isWhole], ['unknown', false, [], [], 'unknown', false]);
  }
});

test(nameOf('A5-02'), async (t) => {
  const { root } = projectOf(t, FILES);
  const place = join(root, 'src/a.js');
  // Whole seconds, because a system can round a part of one.
  const write = (text) => {
    rmSync(place);
    writeFileSync(place, text);
    utimesSync(place, 1_700_000_000, 1_700_000_000);
    const { size, mtimeMs } = statSync(place);
    return { size, mtimeMs };
  };
  const first = write('a');
  const before = await takeInventory(root);
  assert.deepEqual(write('A'), first, 'size and time are equal');
  const { ordinary } = compareInventories(before, await takeInventory(root));
  assert.deepEqual([ordinary.verdict, ordinary.changed, ordinary.added, ordinary.removed], ['changed', ['src/a.js'], [], []]);
});

test(nameOf('A5-03'), async (t) => {
  const { root } = projectOf(t, FILES);
  // Two ordinary entries fill the whole listing, so everything else is beyond its limit.
  const list = () => takeInventory(root, { limits: { entries: 2 } });
  const before = await list();
  assert.equal(before.coverage.cut, 'entries');
  assert.deepEqual(Object.keys(before.protected).filter((path) => !path.startsWith('.git/')).sort(), ['app.db', 'large/model.onnx']);
  writeFileSync(join(root, 'app.db'), 'ROWS');
  rmSync(join(root, 'large/model.onnx'));
  fill(root, { 'large/new.sqlite': 'new' });
  const { protected: guarded, ordinary } = compareInventories(before, await list());
  assert.deepEqual([guarded.verdict, guarded.isWhole, guarded.changed, guarded.removed, guarded.added], ['changed', true, ['app.db'], ['large/model.onnx'], ['large/new.sqlite']]);
  assert.equal(ordinary.isWhole, false);
});

test(nameOf('A5-04'), async (t) => {
  const { root } = projectOf(t, { a: 'a', b: 'b', c: 'c' }, { isRepository: false });
  const listed = async (entries) => {
    const limits = { entries };
    return compareInventories(await takeInventory(root, { limits }), await takeInventory(root, { limits })).ordinary;
  };
  assert.deepEqual((await Promise.all([2, 3, 4].map(listed))).map(({ verdict, isWhole }) => [verdict, isWhole]), [['unknown', false], ['unchanged', true], ['unchanged', true]]);
  // One listing below the limit and one above it.
  const whole = await takeInventory(root, { limits: { entries: 3 } });
  fill(root, { d: 'd' });
  const cut = await takeInventory(root, { limits: { entries: 3 } });
  const { ordinary, protected: guarded } = compareInventories(whole, cut);
  // The new file can lie on either side of the limit, because a disk lists in any order. Only when it was met is it a find.
  const isMet = Object.hasOwn(cut.ordinary, 'd');
  assert.deepEqual([ordinary.verdict, ordinary.added, ordinary.removed, ordinary.isWhole, guarded.verdict], [isMet ? 'changed' : 'unknown', isMet ? ['d'] : [], [], false, 'unchanged']);
  const names = await takeInventory(root, { limits: { names: 3 } });
  assert.deepEqual(['ordinary', 'protected'].map((part) => compareInventories(names, names)[part].verdict), ['unknown', 'unknown']);
});

test(nameOf('A5-06'), async (t) => {
  const { root } = projectOf(t, FILES);
  const view = { digest: 'v', files: [], leftOut: [] };
  const facts = { execution: 'succeeded', writes: { isObserved: true, paths: [] }, saw: view, now: view };
  const before = await takeInventory(root);
  const accepted = async (after) => judge({ ...facts, guarded: compareInventories(before, after).protected }).acceptance;
  assert.deepEqual(await accepted(await takeInventory(root)), { state: 'open', reasons: [], doubts: [] });
  const denied = (call, path) => (String(path) === join(root, 'app.db') ? failing('EACCES')() : call());
  const closed = await whileDisk('openSync', denied, () => takeInventory(root));
  assert.deepEqual([closed.coverage.unreadable, await accepted(closed)], [['app.db'], { state: 'blocked', reasons: [], doubts: ['The check of the protected files is incomplete, so a change of one of them could have gone unnoticed.'] }]);
  assert.equal((await accepted(await takeInventory(root, { limits: { names: 3 } }))).state, 'blocked');
});

test(nameOf('A5-07'), async (t) => {
  const { root } = projectOf(t, { ...FILES, 'clients/miller-divorce/x': 'x' });
  const partly = await closing(join(root, 'clients/miller-divorce'), () => takeInventory(root, { limits: { entries: 3 } }));
  const report = reportOn(partly.coverage);
  assert.deepEqual([report.isWhole, report.unreadable.count, report.cut, report.seen], [false, 1, 'entries', partly.coverage.seen]);
  assert.match(report.unreadable.places[0], /^clients\/… \([0-9a-f]{8}\)$/);
  assert.ok(!JSON.stringify(report).includes('miller'));
  assert.deepEqual(report.unknown, [
    '1 places could not be read, so nobody knows what is in them.',
    'The project has more entries than are listed, so ordinary files beyond the limit are unknown. Protected files are not affected.',
    'Of the inner data of git only the settings and hooks are looked at.',
  ]);
});

test(nameOf('A5-08'), async (t) => {
  const { root } = projectOf(t, FILES, { isRepository: false });
  const before = await takeInventory(root);
  chmodSync(join(root, 'notes.txt'), 0o600);
  writeFileSync(join(root, 'app.db'), 'ROWS');
  const compared = compareInventories(before, await takeInventory(root));
  assert.deepEqual([compared.protected.changed, compared.ordinary.changed, compared.ordinary.isWhole], [['app.db'], ['notes.txt'], true]);
  const { git: repository, isWhole, unknown } = reportOn(before.coverage);
  assert.deepEqual([repository, isWhole, unknown], ['none', true, ['The project folder holds no repository, so nothing is known about its history.']]);
});

test(nameOf('J4-03'), async (t) => {
  const { root, env } = projectOf(t, { '.gitignore': '*\n', 'data/raw.txt': 'r', 'deep/a/customers.sqlite3': 'c', 'deep/readme.md': 'm', 'models/m.gguf': 'g' });
  assert.equal(git(root, ['ls-files', '--others', '--exclude-standard'], env), '', 'git ignores all of them');
  const { protected: guarded } = await takeInventory(root, { added: ['deep/readme.md'] });
  assert.deepEqual(Object.keys(guarded).filter((path) => !path.startsWith('.git/')).sort(), ['data/raw.txt', 'deep/a/customers.sqlite3', 'deep/readme.md', 'models/m.gguf']);
  assert.ok(Object.values(guarded).every(({ sha256 }) => /^[0-9a-f]{64}$/.test(sha256)));
});
