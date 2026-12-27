// SPDX-License-Identifier: Apache-2.0
/** @file Checks a review from its request to its findings: agy gets the task of the plugin with the words of the caller, a copy of the project and exactly what changed in it. */

import assert from 'node:assert/strict';
import { chmodSync, rmSync } from 'node:fs';
import { test } from 'node:test';
import { asked, replying, served } from '../operations-stage.mjs';
import { seenBy } from '../run-stage.mjs';
import { commit, fill, git, gitEnv } from '../view-stage.mjs';
import { nameOf } from './requirements.mjs';

const REVIEW = Object.freeze({ template: 'review', text: '', rights: { read: ['./'] } });
const FINDINGS = Object.freeze({
  verdict: 'needs-attention', summary: 'One problem.', next_steps: ['Fix it.'],
  findings: [{ severity: 'high', title: 'Wrong sum', body: 'It subtracts.', file: 'src/sum.js', line_start: 1, line_end: 1, confidence: 0.9, recommendation: 'Add.' }],
});
// A stand-in that reads what it was given, as agy would with its tool, and tells it beside its findings.
const REVIEWER = replying("'unused'", `const { readdirSync } = await import('node:fs');
  const given = Object.fromEntries(readdirSync('.').filter((name) => name !== 'project').map((name) => [name, readFileSync(name, 'utf8')]));
  const structured = ${JSON.stringify(FINDINGS)};
  structured.summary = JSON.stringify({ given, text });
  process.stdout.write(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', num_turns: 1, response: JSON.stringify(structured), structured_output: structured } }) + '\\n', () => process.exit(0));
  await new Promise(() => {});`);

// An installation whose project has one commit and one change after it.
const reviewed = (t, options = {}) => {
  const place = served(t, { files: { 'src/sum.js': 'export const sum = (a, b) => a + b;\n', 'README.md': 'sums\n' }, script: REVIEWER, ...options });
  const env = gitEnv(place.base);
  git(place.project, ['init', '-q'], env);
  commit(place.project, env, '.');
  fill(place.project, { 'src/sum.js': 'export const sum = (a, b) => a - b;\n' });
  return place;
};
const answerOf = async (place, task) => {
  const result = await place.call('result', { task });
  const { summary, ...findings } = JSON.parse(result.answer.part.text);
  return { result, findings, ...JSON.parse(summary) };
};

test(nameOf('A10-01'), async (t) => {
  const place = reviewed(t);
  // Whoever asks may not write where the plugin keeps its data; only the component itself writes there.
  const report = await place.through({ ...REVIEW, text: 'Look at the {{sign}} $& of the sum.' });
  assert.equal(report.state, 'completed', report.reason);
  const { result, findings, given, text } = await answerOf(place, report.task);
  const { summary, ...expected } = FINDINGS;
  assert.deepEqual([findings, result.answer.format, result.answer.isWhole], [expected, 'json', true]);
  assert.deepEqual([Object.keys(given).sort(), given['changes.txt'], given['list.txt']], [['changes.patch', 'changes.txt', 'list.txt'], 'changed src/sum.js\n', 'README.md\nsrc/sum.js\n']);
  assert.match(given['changes.patch'], /^-export const sum = \(a, b\) => a \+ b;\n\+export const sum = \(a, b\) => a - b;\n/m);
  assert.match(text, /^You review what changed in a project\./);
  assert.ok(text.includes('\nLook at the {{sign}} $& of the sum.\n') && !/SPDX|\{\{WORDS|a - b/.test(text), 'the words of the caller are unchanged, and nothing of the project stands in the task');
  assert.match(place.said[0], /and what changed: .*\n.*\(review\)/);
  assert.deepEqual([result.delivered.changes.since.about, result.delivered.changes.files], ['the last commit', { count: 1, first: [{ kind: 'changed', path: 'src/sum.js', withoutPatch: null }] }]);
  assert.deepEqual((await place.call('status', {})).tasks.map(({ kind, project, state }) => [kind, project, state]), [['review', 'project', 'completed']]);
});

test('an adversarial review asks other questions and answers in the same form, and any task can be shown the changes', async (t) => {
  const place = reviewed(t);
  const { task } = await place.through({ ...REVIEW, template: 'adversarial-review' });
  const { findings, text } = await answerOf(place, task);
  assert.equal(findings.verdict, 'needs-attention');
  assert.match(text, /^<role>\nYou are performing an adversarial software review\.[^]*<user_focus>\nNothing in particular\.\n<\/user_focus>/);
  const other = reviewed(t);
  const own = await other.through({ text: 'Describe the changes.', rights: { read: ['./'] }, changes: { scope: 'uncommitted' } });
  const plain = await answerOf(other, own.task);
  assert.deepEqual([plain.given['changes.txt'], plain.text], ['changed src/sum.js\n', 'Describe the changes.']);
});

test('a review without anything to look at ends before agy starts, with the reason', async (t) => {
  const place = reviewed(t);
  const env = gitEnv(place.base);
  commit(place.project, env, '.');
  const nothing = await place.through({ ...REVIEW, changes: { scope: 'uncommitted' } });
  assert.deepEqual([nothing.state, nothing.code, nothing.reason, nothing.effects.taskRan, nothing.effects.textReached], ['refused', 'view_unavailable', 'Nothing changed since the last commit.', false, 'no']);
  assert.equal(seenBy(place).runs, 0);
  // Without the right to read there is nothing to show, and nobody is told of a start.
  const before = place.said.length;
  assert.deepEqual([(await place.submit({ ...REVIEW, rights: {} })).code, place.said.length], ['invalid_request', before]);
});

test('a conversation that was shown a file that is gone ends when a rule closes that file', async (t) => {
  const place = reviewed(t);
  rmSync(`${place.project}/README.md`);
  const { task } = await place.through({ ...REVIEW, task: { id: 'mine' } });
  assert.equal((await answerOf(place, task)).given['changes.txt'], 'deleted README.md\nchanged src/sum.js\n');
  fill(place.home, { '.gemini/antigravity-cli/settings.json': JSON.stringify({ permissions: { deny: ['read_file(README.md)'] } }) });
  const goOn = { task: { id: 'mine', attempt: 2 }, resume: 1, text: 'Which file is gone?' };
  assert.equal((await place.call('start', { request: asked(goOn) })).code, 'resume_outdated');
});

test('a conversation goes on when a closed file was only named to it, and the report says what nobody compared', async (t) => {
  const place = reviewed(t);
  fill(place.home, { '.gemini/antigravity-cli/settings.json': JSON.stringify({ permissions: { deny: ['read_file(README.md)'] } }) });
  rmSync(`${place.project}/README.md`);
  fill(place.project, { 'new.pem': 'SECRET' });
  const { task } = await place.through({ ...REVIEW, task: { id: 'mine' } });
  assert.equal((await answerOf(place, task)).given['changes.txt'], 'deleted README.md (not in the patch: closed)\nunknown new.pem (not in the patch: secret)\nchanged src/sum.js\n');
  const { openPoints } = await place.call('result', { task });
  assert.deepEqual(openPoints.filter((point) => /named to agy|is not known/.test(point)), ['1 changed files are named to agy, but not shown in the patch.', 'Whether 1 files or folders changed is not known, because they stayed out of the copy.']);
  // Whether there is also room for it is another question, which comes later.
  const goOn = await place.call('start', { request: asked({ task: { id: 'mine', attempt: 2 }, resume: 1, text: 'Go on.' }) });
  assert.ok(goOn.ok || goOn.code === 'quota_exceeded', goOn.reason);
});

test('a review never lets the project start a program', async (t) => {
  const place = reviewed(t);
  const env = gitEnv(place.base);
  fill(place.base, { 'evil.sh': { run: `#!/bin/sh\necho x >> '${place.base}/started'\ncat\n` } });
  chmodSync(`${place.base}/evil.sh`, 0o755);
  for (const name of ['filter.evil.clean', 'diff.evil.textconv', 'diff.external', 'core.fsmonitor']) git(place.project, ['config', name, `${place.base}/evil.sh`], env);
  fill(place.project, { '.gitattributes': '* filter=evil diff=evil\n' });
  assert.equal((await place.through(REVIEW)).state, 'completed');
  rmSync(`${place.base}/evil.sh`);
  assert.throws(() => rmSync(`${place.base}/started`), { code: 'ENOENT' });
});
