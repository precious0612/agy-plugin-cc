// SPDX-License-Identifier: Apache-2.0
/** @file Checks the transcript reader on tool lines that the cut can split, on record and block types of any JSON form, and on a malformed last line. */

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { redact } from '../plugins/agy/scripts/lib/redact.mjs';
import { renderTransferPreview } from '../plugins/agy/scripts/lib/render-transfer.mjs';
import { finish, initialState, readLine } from '../plugins/agy/scripts/lib/transcript.mjs';
import { forAll, randomString } from './generators.mjs';

const HOME = '/Users/fixture-user';
const KIB = 1024;
const OPTIONS = Object.freeze({ homePrefix: HOME, messageBytes: 16 * KIB, budgetBytes: 256 * KIB });
const TOOL_PATH_CHARS = 500;
const TOOL_NAME_CHARS = 100;
const sha = (line) => createHash('sha256').update(line).digest('hex');

const readLines = (lines, options = OPTIONS) => lines.reduce((state, line) => readLine(state, line, sha(line)), initialState(options));
const readAll = (lines, options = OPTIONS) => finish(readLines(lines, options));

const uuidOf = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const user = (n, content) => JSON.stringify({ type: 'user', uuid: uuidOf(n), message: { role: 'user', content } });
const assistant = (n, content) => JSON.stringify({ type: 'assistant', uuid: uuidOf(n), message: { role: 'assistant', content } });
const toolCall = (n, name, input) => assistant(n, [{ type: 'tool_use', id: `t${n}`, name, input }]);
const toolOf = (reading) => reading.turns.find((turn) => turn.form === 'tool');

// WHY: a synthetic token of the service-token form; its body letters never occur in the filler of these tests.
const TOKEN = `ghp_${'Q'.repeat(36)}`;

const shownPath = (toolText, name) => toolText.slice(`[tool ${name}: `.length, -1).replace(/…$/, '');

test('a tool path with a token across the path cut is masked whole before the cut, and the turn counts that mask', () => {
  const path = `/work/${'p'.repeat(480)}/${TOKEN}/notes.md`;
  const tool = toolOf(readAll([user(1, 'Go.'), toolCall(2, 'Read', { file_path: path })]));
  assert.ok(!/Q{4}/.test(tool.text), tool.text.slice(-60));
  assert.ok(tool.text.endsWith('…]'));
  assert.deepEqual(tool.redactions, { service_token: 1 });
  assert.ok(redact(path, HOME).text.startsWith(shownPath(tool.text, 'Read')));
});

test('a tool name with a token across the name cut is masked whole before the cut', () => {
  const name = `${'N'.repeat(90)}:${TOKEN}`;
  const tool = toolOf(readAll([user(1, 'Go.'), toolCall(2, name, {})]));
  assert.ok(!/Q{4}/.test(tool.text), tool.text);
  assert.deepEqual(tool.redactions, { service_token: 1 });
  assert.equal(tool.text, `[tool ${'N'.repeat(90)}:[REDACTED…]`);
});

test('generated tool paths show a prefix of the fully masked path, so a cut never leaves part of a masked value', () => {
  forAll(300, 8508, (random) => {
    const body = `${randomString(random, 'QWERTYUIOP0123456789', 24)}${'Z'.repeat(36)}`;
    const token = `ghp_${body}`;
    const address = `probe.${randomString(random, 'klmn', 12)}@example.com`;
    const secret = random() < 0.5 ? token : address;
    const path = `/${randomString(random, 'abc/', 700)}/${secret}/${randomString(random, 'abc', 40)}`;
    const tool = toolOf(readAll([user(1, 'Go.'), toolCall(2, 'Edit', { file_path: path })]));
    const masked = redact(path, HOME);
    const shown = shownPath(tool.text, 'Edit');
    assert.ok(shown.length <= TOOL_PATH_CHARS, `${shown.length} characters`);
    assert.ok(masked.text.startsWith(shown), shown.slice(-40));
    assert.deepEqual(tool.redactions, masked.counts);
    assert.ok(!tool.text.includes(secret === token ? body.slice(0, 8) : 'probe.'), tool.text.slice(-60));
  });
});

test('generated tool names show a prefix of the fully masked name', () => {
  forAll(200, 8509, (random) => {
    const name = `${randomString(random, 'abc_', 150)}:${TOKEN}`;
    const tool = toolOf(readAll([user(1, 'Go.'), toolCall(2, name, {})]));
    const shown = tool.text.slice('[tool '.length, -1).replace(/…$/, '');
    assert.ok(shown.length <= TOOL_NAME_CHARS, `${shown.length} characters`);
    assert.ok(redact(name, HOME).text.startsWith(shown), shown);
    assert.ok(!/Q{4}/.test(tool.text), tool.text);
  });
});

test('a record or block whose type is no string, or names an Object.prototype member, is dropped and counted, and the read goes on', () => {
  const reading = readAll([
    user(1, 'First.'),
    JSON.stringify({ type: { toString: 1 } }),
    JSON.stringify({ type: 5 }),
    JSON.stringify({ type: '__proto__' }),
    JSON.stringify({ type: 'constructor' }),
    JSON.stringify({ type: 'toString' }),
    assistant(2, [{ type: { toString: 1 } }, { type: '__proto__' }, { type: 'hasOwnProperty' }, { type: 'text', text: 'Kept.' }]),
    user(3, [{ type: ['text'] }, { type: 'valueOf' }, { type: 'text', text: 'Also kept.' }]),
  ]);
  assert.deepEqual(reading.turns.map((turn) => turn.text), ['First.', 'Kept.', 'Also kept.']);
  assert.deepEqual(reading.counts.recordTypes, Object.fromEntries([['unknown', 2], ['__proto__', 1], ['constructor', 1], ['toString', 1]]));
  assert.deepEqual(reading.counts.blockTypes, Object.fromEntries([['unknown', 2], ['__proto__', 1], ['hasOwnProperty', 1], ['valueOf', 1]]));
});

const JSON_VALUES = Object.freeze([
  null,
  true,
  0,
  7.5,
  [],
  ['user'],
  {},
  { toString: 1 },
  { valueOf: 1, toString: 1 },
  'user',
  'assistant',
  'text',
  'tool_use',
  '__proto__',
  'constructor',
  'toString',
  'valueOf',
  'hasOwnProperty',
  'summary',
]);

test('generated records with a type of any JSON form never stop the read and leave only whole counts', () => {
  forAll(300, 8511, (random) => {
    const pick = () => JSON_VALUES[Math.floor(random() * JSON_VALUES.length)];
    const lines = Array.from({ length: 1 + Math.floor(random() * 12) }, (_, i) =>
      JSON.stringify({ type: pick(), uuid: uuidOf(i), message: { content: random() < 0.5 ? `text ${i}` : [{ type: pick(), text: `block ${i}` }, { type: pick() }] } }),
    );
    const reading = readAll(lines);
    for (const table of [reading.counts.recordTypes, reading.counts.blockTypes]) {
      for (const [type, count] of Object.entries(table)) assert.ok(Number.isInteger(count) && count > 0, `${type}: ${count}`);
    }
    const droppedRecords = Object.values(reading.counts.recordTypes).reduce((sum, count) => sum + count, 0);
    const readRecords = lines.filter((line) => ['user', 'assistant'].includes(JSON.parse(line).type)).length;
    assert.equal(droppedRecords, lines.length - readRecords);
  });
});

test('the preview counts record and block types that name Object.prototype members', () => {
  const counts = {
    keptTurns: 1,
    totalTurns: 1,
    droppedByBudget: 0,
    handoffBytes: 1,
    payloadBytes: 1,
    truncatedTurns: 0,
    redactions: {},
    recordTypes: Object.fromEntries([['constructor', 1], ['toString', 2]]),
    blockTypes: Object.fromEntries([['__proto__', 1], ['valueOf', 3]]),
    flagged: { isMeta: 0, isSidechain: 0 },
    unreadableLines: 0,
    lag: false,
    endMarkerFound: true,
    gapReport: [],
  };
  const record = { transferId: 'a'.repeat(32), expiresAt: '2026-12-13T10:30:00.000Z', destination: { workspaceRoot: '/repo' }, counts, loadDisclosure: null };
  const rendered = renderTransferPreview({ record, handoffPath: '/p', disclosure: 'd\n' }, 'n');
  assert.match(rendered, /^Left out: records 1 constructor, 2 toString; blocks 1 __proto__, 3 valueOf; flagged records none; 0 unreadable lines$/m);
});

test('a malformed last line counts as unreadable when the source ends with a line break, and as write lag otherwise', () => {
  const lines = [user(1, 'Hello.'), assistant(2, [{ type: 'text', text: 'Hi.' }]), '{"type":"user","mess'];
  const complete = finish(readLines(lines), { lastLineComplete: true });
  assert.deepEqual([complete.counts.unreadable, complete.counts.lag], [1, false]);
  const partial = finish(readLines(lines), { lastLineComplete: false });
  assert.deepEqual([partial.counts.unreadable, partial.counts.lag], [0, true]);
  assert.deepEqual([readAll(lines).counts.unreadable, readAll(lines).counts.lag], [0, true]);
});

test('a malformed line that a blank line follows was complete, so it counts as unreadable and never as lag', () => {
  for (const tail of [[''], ['   '], ['', '  ']]) {
    const reading = readAll([user(1, 'Hello.'), '{broken', ...tail]);
    assert.deepEqual([reading.counts.unreadable, reading.counts.lag], [1, false], JSON.stringify(tail));
  }
});
