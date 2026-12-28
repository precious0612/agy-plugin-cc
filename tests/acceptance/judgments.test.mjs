// SPDX-License-Identifier: Apache-2.0
/** @file Checks that a result keeps its value while the user goes on working, that it says which files moved, and that only a proven write of the run rejects it. */

import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { ended, startedAndHeard } from '../endings-stage.mjs';
import { replying, served } from '../operations-stage.mjs';
import { nameOf } from './requirements.mjs';

const FILES = Object.freeze({ 'src/a.txt': 'a', 'src/b.txt': 'b', 'other/c.txt': 'c' });
const REVIEW = Object.freeze({ rights: { read: ['src/'] } });
const NONE = Object.freeze({ count: 0, first: [] });
const OPEN = Object.freeze({ state: 'open', reasons: [] });
// The stand-in answers only once the test has changed the project.
const WHEN_ALLOWED = "const { existsSync } = await import('node:fs'); while (!existsSync(process.env.FAKE_AGY_RECORD + '/go')) await new Promise((next) => setTimeout(next, 20));";

// Lets a review of `src/` run while somebody changes the project.
const reviewedDuring = async (t, change, response = "'done'") => {
  const place = served(t, { files: FILES, script: replying(response, WHEN_ALLOWED) });
  const task = await startedAndHeard(place, REVIEW);
  change((path) => join(place.project, path));
  writeFileSync(join(place.record, 'go'), '');
  const report = await place.call('wait', { task, seconds: 60 });
  assert.deepEqual([report.state, report.judgments.execution, report.judgments.violations, report.judgments.applicability], ['completed', 'succeeded', { state: 'none', paths: NONE }, null], 'wait does not look at the project');
  return { place, task, at: (path) => join(place.project, path), result: (part) => place.call('result', { task, ...part }) };
};
const isAboutFiles = (point) => /what agy was given|that agy was given/.test(point);

test(nameOf('J4-01'), async (t) => {
  const { at, result } = await reviewedDuring(t, (place) => { writeFileSync(place('other/c.txt'), 'C'); writeFileSync(place('other/new.txt'), 'n'); });
  const first = await result();
  const { version } = first.judgments.applicability;
  assert.match(version, /^[0-9a-f]{64}$/);
  assert.deepEqual([first.judgments.applicability, first.judgments.acceptance, first.openPoints.filter(isAboutFiles)], [{ state: 'current', version, stale: NONE }, OPEN, []]);
  // The user goes on after the end as well.
  rmSync(at('other/c.txt'));
  assert.deepEqual((await result()).judgments, first.judgments);
});

test(nameOf('J4-02'), async (t) => {
  const { place, task, at, result } = await reviewedDuring(t, (path) => writeFileSync(path('src/a.txt'), 'A'), "'x'.repeat(40_000)");
  const moved = await result();
  const { applicability, acceptance, ...others } = moved.judgments;
  assert.deepEqual([moved.state, others, acceptance, applicability.state, applicability.stale], ['completed', { execution: 'succeeded', violations: { state: 'none', paths: NONE } }, OPEN, 'recheck', { count: 1, first: ['src/a.txt'] }]);
  assert.deepEqual(moved.openPoints.filter(isAboutFiles), ['1 files that the task may read are not what agy was given any more. What the answer says about them needs a new look.']);
  assert.equal(moved.answer.whole.bytes, 40_000, 'the answer stays as it is');
  // The look belongs to the facts beside the answer, which come once.
  for (const report of [await result({ part: 2 }), await place.call('status', { task })]) assert.deepEqual([report.ok, report.judgments.applicability], [true, null]);
  // What counts is how the project is now: one more file, everything as it was, and nothing that anybody can tell.
  writeFileSync(at('src/new.txt'), 'n');
  assert.deepEqual((await result()).judgments.applicability.stale, { count: 2, first: ['src/a.txt', 'src/new.txt'] });
  rmSync(at('src/new.txt'));
  writeFileSync(at('src/a.txt'), 'a');
  assert.equal((await result()).judgments.applicability.state, 'current');
  const isUnseen = async (call) => {
    const unseen = await call('result', { task });
    assert.deepEqual([unseen.state, unseen.judgments.applicability.state, unseen.judgments.applicability.stale, unseen.openPoints.filter(isAboutFiles), unseen.answer.whole.bytes], ['completed', 'unknown', NONE, ['Whether the files that agy was given are still the same is not known.'], 40_000]);
  };
  // An earlier task opens no project to a server that does not serve it, or not with this right any more. What changed there is not told.
  writeFileSync(at('src/secret-name.txt'), 'n');
  const other = `${place.project}-other`;
  mkdirSync(other);
  await isUnseen(place.open({ situation: { workspaces: [other] } }));
  place.declare({ limits: { read: ['other/'] } });
  await isUnseen(place.open());
  place.declare();
  rmSync(at('src/secret-name.txt'));
  // Without the user's own rules of agy nobody knows what the task may see now.
  mkdirSync(join(place.home, '.gemini', 'antigravity-cli'), { recursive: true });
  writeFileSync(join(place.home, '.gemini', 'antigravity-cli', 'settings.json'), 'broken');
  await isUnseen(place.call);

  // Only `out` is open for a write of agy, so a change in its copy is a breach. The project itself did not change.
  const breaking = served(t, { files: FILES, script: replying("'done'", "writeFileSync('project/src/a.txt', 'X'); writeFileSync('project/more', 'm');") });
  const broken = await breaking.through(REVIEW);
  const WROTE = 'The run wrote outside of its right, so its result is rejected.';
  assert.deepEqual([broken.state, broken.judgments.execution, broken.judgments.violations, broken.judgments.acceptance], ['completed', 'succeeded', { state: 'proven', paths: { count: 2, first: ['more', 'src/a.txt'] } }, { state: 'rejected', reasons: [WROTE] }]);
  assert.ok(broken.openPoints.includes(WROTE));
  assert.deepEqual([(await breaking.call('result', { task: broken.task })).judgments.applicability.state, readFileSync(join(breaking.project, 'src/a.txt'), 'utf8')], ['current', 'a']);
});

test('nobody can judge a run whose end nobody saw, one that never began has nothing against it, and without an answer nothing can stop fitting', async (t) => {
  const judgedAfter = async (name) => {
    const { place, report } = await ended(t, name);
    writeFileSync(join(place.project, 'src/a.txt'), 'edited');
    const { answer, judgments, openPoints } = await place.call('result', { task: report.task });
    assert.deepEqual([answer, judgments.applicability, openPoints.filter(isAboutFiles)], [null, null, []], name);
    return [judgments.execution, judgments.violations.state, judgments.acceptance.state, judgments.acceptance.reasons.length];
  };
  assert.deepEqual([await judgedAfter('unknown'), await judgedAfter('refused'), await judgedAfter('failed')], [['unknown', 'unknown', 'blocked', 2], ['failed', 'none', 'open', 0], ['failed', 'none', 'open', 0]]);
});
