// SPDX-License-Identifier: Apache-2.0
/** @file Checks that every attempt with a project leaves exactly one record of what changed in it, and that nobody can make it say something else by changing a file. */

import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { textDigest } from '../../plugins/agy/scripts/lib/canonical.mjs';
import { reservationsIn } from '../../plugins/agy/scripts/lib/space.mjs';
import { counted } from '../../plugins/agy/scripts/lib/space-rule.mjs';
import { ENDINGS, READ, WAITING, ended, openedAt, startedAndHeard, tasksAt } from '../endings-stage.mjs';
import { served } from '../operations-stage.mjs';
import { nameOf } from './requirements.mjs';

const stateOf = (report, id) => report.checks.find((check) => check.id === id)?.state;
const checksIn = (place) => tasksAt(place).flatMap(({ objects }) => objects.filter((entry) => entry.class === 'snapshot'));

test(nameOf('A6-01'), async (t) => {
  for (const name of Object.keys(ENDINGS)) {
    const { place, report } = await ended(t, name);
    const [{ records }] = tasksAt(place);
    const [entry, ...more] = checksIn(place);
    assert.deepEqual([entry.path, more], ['check-1.json', []], name);
    if (name === 'unknown') {
      // Whoever would have written the record is gone. The baseline that it left is not sealed, so it proves nothing.
      assert.deepEqual([entry.state, stateOf(report, 'project'), Object.keys(JSON.parse(readFileSync(entry.place, 'utf8'))).sort()], ['created', 'INCONCLUSIVE', ['coverage', 'ordinary', 'protected']]);
      continue;
    }
    // It is the last thing before the end, after the answer, the commands and everything else that the attempt keeps.
    assert.deepEqual(records.slice(-2).map(({ kind, object }) => [kind, object]), [['object_sealed', entry.object], ['ended', undefined]], name);
    const { isFinal, before, after, ordinary, protected: guarded } = JSON.parse(readFileSync(entry.place, 'utf8'));
    assert.deepEqual([isFinal, before.coverage.isWhole, after.coverage.isWhole, ordinary.verdict, guarded.verdict], [stateOf(report, 'programs') === 'PASSED', true, true, 'unchanged', 'unchanged'], name);
    assert.equal(stateOf(report, 'project'), isFinal ? 'PASSED' : 'INCONCLUSIVE', name);
  }
  // A task that can read no file of a project has no such record, and its report claims nothing about one.
  const plain = served(t);
  assert.equal(stateOf(await plain.through({}), 'project'), undefined);
  assert.deepEqual(checksIn(plain), []);
});

test(nameOf('A8-23'), async (t) => {
  const place = served(t, { files: { 'src/a.txt': 'a', 'app.db': 'rows' }, script: WAITING });
  const task = await startedAndHeard(place, READ);
  const [entry] = checksIn(place);
  assert.ok(counted(reservationsIn(openedAt(place))).find(({ object }) => object === entry.object).bytes < 10_000, 'only what the baseline really takes is reserved for it');
  // While the run goes on, a protected file changes, and somebody makes the baseline fit it.
  writeFileSync(join(place.project, 'app.db'), 'ROWS');
  writeFileSync(entry.place, readFileSync(entry.place, 'utf8').replaceAll(textDigest('rows'), textDigest('ROWS')));
  await place.call('cancel', { task });
  const report = await place.call('wait', { task, seconds: 60 });
  assert.deepEqual([report.state, stateOf(report, 'project')], ['cancelled', 'FAILED']);
  assert.ok(report.openPoints.includes('1 protected files of the project changed during the attempt. Nobody knows who changed them, and nothing was rolled back.'));
  const { project } = await place.call('result', { task });
  assert.deepEqual(project.protected.changed, { count: 1, first: [{ path: 'app.db', before: textDigest('rows'), after: textDigest('ROWS') }] });
  assert.equal(readFileSync(join(place.project, 'app.db'), 'utf8'), 'ROWS', 'nothing is rolled back');
  // Afterwards the record counts only as it was sealed.
  writeFileSync(entry.place, readFileSync(entry.place, 'utf8').replace('"verdict":"changed"', '"verdict":"unchanged"'));
  const later = await place.call('result', { task });
  assert.deepEqual([stateOf(later, 'project'), later.project], ['INCONCLUSIVE', null]);
});
