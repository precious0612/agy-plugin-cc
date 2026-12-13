// SPDX-License-Identifier: Apache-2.0
/** @file Checks the argument parser: companion argv, raw slash-command arguments, value rules and verbatim free text. */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseArgv, parseRawArguments } from '../plugins/agy/scripts/lib/args.mjs';
import { forAll, randomString } from './generators.mjs';

const REVIEW = { values: { base: 'ref', scope: ['auto', 'working-tree', 'branch'], model: 'plain' }, flags: ['wait', 'background'] };
const FREE = { values: { model: 'plain' }, flags: ['wait'], freeText: true };
const ARGV = { values: { 'state-root': 'path', args: 'text' }, flags: ['json'] };

test('argv parsing reads value flags, boolean flags and keeps empty and dash-led text values', () => {
  assert.deepEqual(parseArgv(['--state-root', '/data/agy-x/state', '--args', '--wait --base main', '--json'], ARGV), {
    ok: true,
    value: { options: { 'state-root': '/data/agy-x/state', args: '--wait --base main', json: true }, positionals: [] },
  });
  assert.equal(parseArgv(['--args', ''], ARGV).value.options.args, '');
});

test('argv parsing rejects unknown flags, repeated flags, missing values and stray tokens', () => {
  for (const argv of [['--nope'], ['--json', '--json'], ['--state-root'], ['--state-root', '--json'], ['stray']]) {
    const parsed = parseArgv(argv, ARGV);
    assert.equal(parsed.ok, false, argv.join(' '));
    assert.equal(parsed.error.type, 'usage_error');
  }
});

test('raw review arguments accept the review flags and reject other tokens', () => {
  assert.deepEqual(parseRawArguments('--wait --base origin/main~2 --scope branch', REVIEW).value.options, {
    wait: true,
    base: 'origin/main~2',
    scope: 'branch',
  });
  for (const raw of ['--scope staged', '--base /etc/passwd', '--base $(id)', '--model a;b', 'please review', '--wait --wait']) {
    assert.equal(parseRawArguments(raw, REVIEW).ok, false, raw);
  }
});

test('raw arguments keep the text after the leading flags verbatim, backslashes and quotes included', () => {
  const raw = '--wait  Fix the "quoted" C:\\path\\to\\file   and  keep   spacing';
  const parsed = parseRawArguments(raw, FREE);
  assert.equal(parsed.value.text, 'Fix the "quoted" C:\\path\\to\\file   and  keep   spacing');
  assert.equal(parseRawArguments('', FREE).value.text, '');
});

test('a positional slot takes one bare token before any free text', () => {
  const grammar = { flags: ['wait'], positionals: 1 };
  assert.deepEqual(parseRawArguments('review-abc --wait', grammar).value, { options: { wait: true }, positionals: ['review-abc'], text: '' });
  assert.equal(parseRawArguments('one two', grammar).ok, false);
});

test('raw parsing never throws, and free text is always a verbatim suffix of the input', () => {
  forAll(2000, 3, (random) => {
    const raw = randomString(random, ' -waitbsemodl\\"\'$/~^.:=xyz', 40);
    const parsed = parseRawArguments(raw, FREE);
    if (parsed.ok) assert.ok(raw.trimEnd().endsWith(parsed.value.text), JSON.stringify(raw));
    else assert.equal(parsed.error.type, 'usage_error');
  });
});
