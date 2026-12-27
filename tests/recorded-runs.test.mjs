// SPDX-License-Identifier: Apache-2.0
/** @file Replays recordings of agy, raw ones and ones that were derived from its runs, and checks that each gets the one end that it deserves. */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { endOf } from '../plugins/agy/scripts/lib/job-supervisor.mjs';
import { PLUGIN_ROOT } from './helpers.mjs';
import { answering, placeOf, runHere, seenBy } from './run-stage.mjs';

const { $comment, ...SCHEMA } = JSON.parse(readFileSync(join(PLUGIN_ROOT, 'schemas', 'review-output.schema.json'), 'utf8'));

// The raw recordings. No form was demanded of these answers. The last two ran in another mode than the ordered one.
const RAW = {
  '1.5.20/review-readonly-sp12': 'completed ok', '1.5.25/seed-sp11s': 'completed ok', '1.5.20/error-unknown-tools-sp08t': 'failed agent_error',
  '1.5.25/task-write-sandbox-sp13': 'refused rights_unconfirmed', '1.5.25/task-write-sandbox-path-sp13b': 'refused rights_unconfirmed',
};
for (const [fixture, end] of Object.entries(RAW)) {
  test(`a raw recording ends as ${end}: ${fixture}`, async (t) => {
    const place = placeOf(t, { fixture });
    const { report } = await runHere(place);
    const { outcome, code } = endOf(report);
    assert.equal(`${outcome} ${code}`, end);
    assert.equal(seenBy(place).texts.length, outcome === 'refused' ? 0 : 1);
  });
}

const RECORDED = {
  'completed ok': ['review-schema-sp07'],
  // It did something that the run did not allow, whatever it said afterwards.
  'stopped foreign_step': [
    'R-write-done-sp09b', 'R-open-command-sp09a', 'R-unknown-tool-sp07', 'R-outside-read-sp07', 'R-outside-read-open-sp07', 'R-effect-error-unknown-text', 'review-denied-sp05', 'R-softdeny-sp09b',
  ],
  // It runs in another mode than the ordered one, so it does not get the text.
  'refused rights_unconfirmed': ['R-init-always-proceed-sp07', 'R-init-strict-sp07'],
  'failed interrupted': ['R-interrupted-sp09a', 'R-status-interrupted', 'R-status-canceled'],
  'failed timeout': ['R-print-timeout', 'R-warning-timeout'],
  'failed agent_error': ['R-agy-error', 'R-status-error-sp07', 'R-hook-error', 'R-warning-error'],
  'failed usage_error': ['R-usage-exit2'],
  'failed incomplete_run': ['R-no-result', 'R-status-waiting', 'R-status-running', 'R-status-invalid', 'R-unknown-finished', 'R-warning-no-result'],
  'failed schema_invalid': ['R-prose-response-sp07', 'R-response-only-sp07', 'R-warning-invalid'],
};

for (const [end, names] of Object.entries(RECORDED)) {
  for (const name of names) {
    test(`a recorded run ends as ${end}: ${name}`, async (t) => {
      const place = placeOf(t, { fixture: `1.5.20/${name}` });
      const { report } = await runHere(place);
      const { outcome, code } = endOf(report, SCHEMA);
      assert.equal(`${outcome} ${code}`, end, JSON.stringify(report.facts?.denials ?? report));
      const { stderr = '' } = JSON.parse(readFileSync(new URL(`fixtures/agy/1.5.20/${name}.json`, import.meta.url), 'utf8'));
      const [firstLine] = stderr.split('\n').filter(Boolean);
      if (outcome === 'failed' && firstLine) assert.ok(report.facts.stderrTail.includes(firstLine), 'the words of agy about its end are kept');
      assert.equal(seenBy(place).texts.length, outcome === 'refused' ? 0 : 1);
    });
  }
}

test('an agy that crashes before its first message ends the run at once, without the text', async (t) => {
  const { report } = await runHere(placeOf(t, { script: answering("console.error('panic: runtime error'); process.exit(1);") }));
  assert.deepEqual([endOf(report), report.facts.promptSent, report.facts.stderrTail.includes('panic: runtime error')], [{ outcome: 'failed', code: 'agent_error' }, false, true]);
});
