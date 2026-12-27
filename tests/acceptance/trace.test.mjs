// SPDX-License-Identifier: Apache-2.0
/** @file Keeps the acceptance list and its tests in step: checks the list and names every case that still has no test. */

import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { REPO_ROOT } from '../helpers.mjs';
import { REQUIREMENTS, nameOf } from './requirements.mjs';

const FOLDER = join(REPO_ROOT, 'tests', 'acceptance');
const numbered = (letter, count) => Array.from({ length: count }, (_, index) => `${letter}${index + 1}`);
const ABILITIES = [...numbered('S', 5), ...numbered('A', 13), ...numbered('J', 6)];
const through = (first, last) => Array.from({ length: last - first + 1 }, (_, index) => first + index);
// WHY: only these lines of the task text state a behaviour of the plugin; the others are headings, working rules and the form of the final report.
const BEHAVIOUR_LINES = [
  17, 19, ...through(21, 26), ...through(28, 32), ...through(34, 38), ...through(40, 44), 46, ...through(48, 53),
  57, 59, 61, 63, 65, 67, 69, 71, 73, 75, 77, 79, 81, 83, 85, 87, 89, 91,
  93, 95, 97, ...through(99, 102), ...through(104, 110), ...through(112, 115), ...through(117, 121), ...through(123, 128),
  130, 132, ...through(134, 139), ...through(141, 143), 145, 147, 149, ...through(151, 153), ...through(155, 157),
  159, ...through(161, 167), ...through(169, 177), ...through(181, 186), ...through(190, 206),
];

const abilityOf = ({ id }) => id.split('-')[0];
const repeated = (values) => values.filter((value, index) => values.indexOf(value) !== index);

// WHY: only a test at the start of a line counts, so a comment that names a case cannot hide that its test is missing.
const REGISTRATION = /^test\(nameOf\((['"])([^'"]+)\1\)/gm;
const withoutBlockComments = (text) => text.split('/*').map((part, index) => (index === 0 ? part : part.slice(part.indexOf('*/') + 2))).join('');
const testedIdsIn = (text) => Array.from(withoutBlockComments(text).matchAll(REGISTRATION), (match) => match[2]);

const testedIds = readdirSync(FOLDER)
  // WHY: the cases that need a real confinement run in the CI job for it, not in the parallel suite.
  .filter((name) => name.endsWith('.test.mjs') || name.endsWith('.confine.mjs'))
  .flatMap((name) => testedIdsIn(readFileSync(join(FOLDER, name), 'utf8')));

test('Acceptance list: every case has an id, a step and a title of its own', () => {
  assert.deepEqual(repeated(REQUIREMENTS.map(({ id }) => id)), []);
  assert.deepEqual(repeated(REQUIREMENTS.map(({ title }) => title)), []);
  for (const { id, step, title } of REQUIREMENTS) {
    assert.match(id, /^[SAJ]\d{1,2}-\d{2}$/);
    assert.match(step, /^\d{1,2}\.\d$/, id);
    assert.ok(title.trim().length > 0, id);
  }
});

test('Acceptance list: every ability has a case that works and a case that is refused', () => {
  assert.deepEqual([...new Set(REQUIREMENTS.map(abilityOf))], ABILITIES);
  for (const ability of ABILITIES) {
    const kinds = new Set(REQUIREMENTS.filter((row) => abilityOf(row) === ability).map(({ kind }) => kind));
    assert.deepEqual([...kinds].sort(), ['positive', 'refusal'], ability);
  }
});

test('Acceptance list: every line of the task text that states a behaviour has a case', () => {
  const covered = new Set(REQUIREMENTS.flatMap(({ lines }) => lines));
  assert.deepEqual(BEHAVIOUR_LINES.filter((line) => !covered.has(line)), []);
  assert.deepEqual([...covered].filter((line) => !BEHAVIOUR_LINES.includes(line)), []);
  for (const row of REQUIREMENTS) assert.ok(row.lines.length > 0 || abilityOf(row).startsWith('J'), `${row.id} names neither a line nor a ruling`);
});

test('Acceptance list: the release has all five disturbances for each of its three cases', () => {
  const disturbances = [/tampered record/, /replaced object/, /active writer/, /dependency of another task/, /interrupted cleanup/];
  for (const situation of ['trusted records', 'independent evidence', 'no evidence']) {
    const titles = REQUIREMENTS.filter((row) => abilityOf(row) === 'J6' && row.title.startsWith(`${situation}: `)).map(({ title }) => title);
    for (const disturbance of disturbances) assert.equal(titles.filter((title) => disturbance.test(title)).length, 1, `${situation}, ${disturbance}`);
  }
});

test('Acceptance list: no case has two tests, and an unknown id is an error', () => {
  assert.ok(testedIds.length > 0, 'the search finds the tests of this folder');
  assert.deepEqual(repeated(testedIds), []);
  assert.throws(() => nameOf('A0-00'), RangeError);
});

test('Acceptance list: a case that only a comment names still counts as open', () => {
  assert.deepEqual(testedIdsIn("// test(nameOf('A1-01'))\n/*\ntest(nameOf('A1-02'));\n*/\nconst name = nameOf('A1-03');\n"), []);
  assert.deepEqual(testedIdsIn('test(nameOf("A1-01"), () => {});\ntest(nameOf(\'A1-02\'), { todo: true }, () => {});\n'), ['A1-01', 'A1-02']);
});

for (const { id } of REQUIREMENTS.filter((row) => !testedIds.includes(row.id))) test.todo(nameOf(id));
