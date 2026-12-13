// SPDX-License-Identifier: Apache-2.0
/** @file Checks the allowlisting transcript reader and the handoff selection on synthetic transcripts of each record form. */

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { gapReport, newerTurns, render, select } from '../plugins/agy/scripts/lib/handoff.mjs';
import { redact } from '../plugins/agy/scripts/lib/redact.mjs';
import { finish, initialState, readLine, utf8Bytes } from '../plugins/agy/scripts/lib/transcript.mjs';
import { forAll, randomString } from './generators.mjs';

const HOME = '/Users/fixture-user';
const KIB = 1024;
const OPTIONS = Object.freeze({ homePrefix: HOME, messageBytes: 16 * KIB, budgetBytes: 256 * KIB });
const sha = (line) => createHash('sha256').update(line).digest('hex');

const readAll = (lines, options = OPTIONS) => finish(lines.reduce((state, line) => readLine(state, line, sha(line)), initialState(options)));

const uuidOf = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const user = (n, content, extra = {}) => JSON.stringify({ type: 'user', uuid: uuidOf(n), message: { role: 'user', content }, ...extra });
const assistant = (n, content, extra = {}) => JSON.stringify({ type: 'assistant', uuid: uuidOf(n), message: { role: 'assistant', content }, ...extra });
const commandRecord = (n, name) => user(n, `<command-message>${name.slice(1)}</command-message>\n<command-name>${name}</command-name>`);

// WHY: synthetic forms of the record shapes that Claude Code versions write; no real transcript enters the suite.
const FORMS = Object.freeze({
  '2.1-string-content': [
    JSON.stringify({ type: 'summary', summary: 'Earlier work', leafUuid: uuidOf(99) }),
    JSON.stringify({ type: 'file-history-snapshot', messageId: 'm1', snapshot: {} }),
    user(1, 'Please fix the parser in src/parse.js.', { userType: 'external', cwd: `${HOME}/repo` }),
    assistant(2, [
      { type: 'thinking', thinking: 'private reasoning', signature: 'sig' },
      { type: 'text', text: 'I will read the parser first.' },
      { type: 'tool_use', id: 't1', name: 'Read', input: { file_path: `${HOME}/repo/src/parse.js` } },
    ]),
    user(3, [{ type: 'tool_result', tool_use_id: 't1', content: 'file contents with secret=abcdefgh123' }]),
    assistant(4, [{ type: 'tool_use', id: 't2', name: 'Bash', input: { command: 'npm test' } }]),
    user(5, [{ type: 'tool_result', tool_use_id: 't2', content: 'ok' }]),
    assistant(6, [{ type: 'text', text: 'Fixed. The tests pass.' }]),
    JSON.stringify({ type: 'system', subtype: 'info', content: 'hook ran' }),
  ],
  '2.1-array-content': [
    user(1, [
      { type: 'text', text: 'Look at this screenshot.' },
      { type: 'image', source: { type: 'base64', data: 'AAAA' } },
    ]),
    assistant(2, [{ type: 'text', text: 'I see a stack trace.' }, { type: 'server_tool_use', id: 's1', name: 'web' }]),
    user(3, 'Thanks.'),
  ],
});

test('each record form yields its kept turns and counts the dropped records and blocks by type', () => {
  const first = readAll(FORMS['2.1-string-content']);
  assert.deepEqual(
    first.turns.map((turn) => [turn.role, turn.form, turn.text]),
    [
      ['user', 'text', 'Please fix the parser in src/parse.js.'],
      ['assistant', 'text', 'I will read the parser first.'],
      ['assistant', 'tool', '[tool Read: ~/repo/src/parse.js]'],
      ['assistant', 'tool', '[tool Bash]'],
      ['assistant', 'text', 'Fixed. The tests pass.'],
    ],
  );
  assert.deepEqual(first.counts.recordTypes, { summary: 1, 'file-history-snapshot': 1, system: 1 });
  assert.deepEqual(first.counts.blockTypes, { thinking: 1, tool_result: 2 });
  assert.equal(first.counts.total, 5);
  assert.equal(first.counts.lines, 9);
  const second = readAll(FORMS['2.1-array-content']);
  assert.deepEqual(
    second.turns.map((turn) => [turn.role, turn.text]),
    [
      ['user', 'Look at this screenshot.'],
      ['assistant', 'I see a stack trace.'],
      ['user', 'Thanks.'],
    ],
  );
  assert.deepEqual(second.counts.blockTypes, { image: 1, server_tool_use: 1 });
});

test('records with isMeta or isSidechain leave before any other row applies', () => {
  const reading = readAll([
    user(1, 'First prompt.'),
    user(2, [{ type: 'text', text: 'Expanded command body.' }], { isMeta: true }),
    assistant(3, [{ type: 'text', text: 'Subagent text.' }], { isSidechain: true }),
    JSON.stringify({ type: 'summary', isMeta: true }),
    assistant(4, [{ type: 'text', text: 'Main text.' }]),
  ]);
  assert.deepEqual(reading.turns.map((turn) => turn.text), ['First prompt.', 'Main text.']);
  assert.deepEqual(reading.counts.flagged, { isMeta: 2, isSidechain: 1 });
  assert.deepEqual(reading.counts.recordTypes, {});
});

test('a broken middle line counts as unreadable and a partial last line as lag', () => {
  const reading = readAll([user(1, 'Hello.'), '{not json', '[1,2]', assistant(2, [{ type: 'text', text: 'Hi.' }]), '{"type":"user","mess']);
  assert.equal(reading.counts.unreadable, 2);
  assert.equal(reading.counts.lag, true);
  assert.equal(readAll([user(1, 'Hello.'), '{broken']).counts.unreadable, 0);
  assert.equal(readAll([user(1, 'Hello.'), '{broken', user(2, 'Again.')]).counts.lag, false);
});

test('a turn keeps the uuid of its record as its position, else the line number and the line digest', () => {
  const noUuid = JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'No id.' }] } });
  const reading = readAll([user(1, 'With id.'), noUuid]);
  assert.deepEqual(reading.turns[0].position, { uuid: uuidOf(1) });
  assert.deepEqual(reading.turns[1].position, { line: 2, lineDigest: sha(noUuid) });
});

test('no account field or unlisted field of a record reaches the handoff', () => {
  const lines = [
    JSON.stringify({ type: 'account', email: 'person@example.invalid', oauthAccount: { emailAddress: 'person@example.invalid' } }),
    user(1, 'Prompt.', { userEmail: 'person@example.invalid', cwd: `${HOME}/repo`, gitBranch: 'secret-branch' }),
    assistant(2, [{ type: 'text', text: 'Answer.' }], { requestId: 'req_abc', costUSD: 1 }),
  ];
  const reading = readAll(lines);
  const block = render(select(reading.turns, OPTIONS.budgetBytes), 'f'.repeat(16));
  for (const leaked of ['person@example.invalid', 'secret-branch', 'req_abc', HOME]) assert.ok(!block.includes(leaked), leaked);
  assert.deepEqual(reading.counts.recordTypes, { account: 1 });
});

test('kept text is masked exactly as redact masks it, and counted per kind', () => {
  const raw = `Use ghp_${'A'.repeat(36)} and mail person@example.invalid from ${HOME}/repo.`;
  const reading = readAll([user(1, raw)]);
  assert.equal(reading.turns[0].text, redact(raw, HOME).text);
  assert.deepEqual(reading.counts.redactions, { service_token: 1, email_address: 1, home_folder: 1 });
  assert.deepEqual(select(reading.turns, OPTIONS.budgetBytes).redactions, reading.counts.redactions);
});

test('a message above 16 KiB is cut on a character boundary with a truncation note', () => {
  const long = '€'.repeat(10_000);
  const reading = readAll([user(1, long)]);
  const turn = reading.turns[0];
  assert.equal(turn.truncated, true);
  assert.match(turn.text, /\n\[truncated: \d+ more bytes of this message\]$/);
  const kept = turn.text.split('\n[truncated')[0];
  assert.ok(utf8Bytes(kept) <= 16 * KIB && utf8Bytes(kept) > 16 * KIB - 3);
  assert.equal(turn.bytes, Buffer.byteLength(`User: ${turn.text}\n`));
  assert.match(gapReport(reading, select(reading.turns, OPTIONS.budgetBytes)).join('\n'), /1 messages are cut to 16 KiB/);
});

test('the transfer command record ends the handoff before it, and every later turn leaves too', () => {
  const reading = readAll([
    user(1, 'Build the feature.'),
    assistant(2, [{ type: 'text', text: 'Done.' }]),
    commandRecord(3, '/agy:transfer'),
    user(4, [{ type: 'text', text: 'Expanded transfer body.' }], { isMeta: true }),
    assistant(5, [{ type: 'tool_use', id: 't', name: 'Bash', input: { command: 'node launcher transfer' } }]),
  ]);
  assert.equal(reading.endMarkerFound, true);
  assert.deepEqual(reading.turns.map((turn) => turn.text), ['Build the feature.', 'Done.']);
  assert.equal(reading.counts.total, 2);
  assert.equal(reading.outline.length, 2);
  assert.ok(!gapReport(reading, select(reading.turns, OPTIONS.budgetBytes)).some((line) => line.includes('end marker')));
});

test('without the end marker the gap report names the possible lag', () => {
  const reading = readAll([user(1, 'Build the feature.'), assistant(2, [{ type: 'text', text: 'Done.' }])]);
  assert.equal(reading.endMarkerFound, false);
  assert.ok(gapReport(reading, select(reading.turns, OPTIONS.budgetBytes)).includes(
    'The end marker was not found. Claude Code writes the transcript asynchronously, so the newest turns can be missing.',
  ));
});

test('an older prompt that names the command never cuts the history', () => {
  const reading = readAll([
    user(1, 'What does /agy:transfer do?'),
    assistant(2, [{ type: 'text', text: 'It hands the session to agy.' }]),
    user(3, 'Now fix the bug.'),
  ]);
  assert.equal(reading.endMarkerFound, false);
  assert.equal(reading.turns.length, 3);
  assert.equal(readAll([user(1, 'Mention /agy:transfers and x/agy:transfer.')]).endMarkerFound, false);
});

test('a 20 MiB transcript stays within the memory bound and keeps the first prompt and the newest turns', () => {
  const filler = 'x'.repeat(2000);
  const firstPrompt = user(0, 'The very first prompt.');
  let state = readLine(initialState(OPTIONS), firstPrompt, sha(firstPrompt));
  let bytes = firstPrompt.length;
  let maxWindow = 0;
  let n = 1;
  while (bytes < 20 * KIB * KIB) {
    const line = n % 2 ? assistant(n, [{ type: 'text', text: `${n} ${filler}` }]) : user(n, `${n} ${filler}`);
    state = readLine(state, line, sha(line));
    bytes += line.length + 1;
    maxWindow = Math.max(maxWindow, state.windowBytes);
    n += 1;
  }
  assert.ok(maxWindow <= OPTIONS.budgetBytes, `window held ${maxWindow} bytes`);
  const reading = finish(state);
  const selection = select(reading.turns, OPTIONS.budgetBytes);
  assert.equal(selection.turns[0].text, 'The very first prompt.');
  assert.ok(selection.turns.at(-1).text.startsWith(`${n - 1} `));
  assert.ok(selection.bytes <= OPTIONS.budgetBytes);
  assert.equal(reading.counts.total, n);
  assert.equal(reading.counts.total - selection.turns.length, reading.counts.evicted + selection.droppedByBudget);
  assert.match(gapReport(reading, selection)[0], new RegExp(`^${reading.counts.total - selection.turns.length} older turns are left out`));
});

test('generated readings select the first prompt and an unbroken newest run within the budget', () => {
  forAll(200, 2026, (random) => {
    const budget = 2 * KIB + Math.floor(random() * 8 * KIB);
    const count = 1 + Math.floor(random() * 40);
    const lines = Array.from({ length: count }, (_, i) =>
      random() < 0.4 ? user(i, randomString(random, 'ab /', 900) || 'u') : assistant(i, [{ type: 'text', text: randomString(random, 'cd', 900) || 'a' }]),
    );
    const reading = readAll(lines, { ...OPTIONS, budgetBytes: budget });
    const selection = select(reading.turns, budget);
    assert.ok(selection.bytes <= budget, `${selection.bytes} of ${budget}`);
    const firstUser = reading.turns.find((turn) => turn.role === 'user');
    if (firstUser) assert.ok(selection.turns.includes(firstUser));
    const others = reading.turns.filter((turn) => turn !== firstUser);
    const chosen = selection.turns.filter((turn) => turn !== firstUser);
    assert.deepEqual(chosen, others.slice(others.length - chosen.length));
    assert.deepEqual(selection.turns.map((turn) => turn.seq), [...selection.turns.map((turn) => turn.seq)].sort((a, b) => a - b));
    assert.equal(selection.droppedByBudget, reading.turns.length - selection.turns.length);
  });
});

test('render quotes each turn between the nonce markers', () => {
  const reading = readAll(FORMS['2.1-string-content']);
  const block = render(select(reading.turns, OPTIONS.budgetBytes), 'abcdef0123456789');
  assert.equal(
    block,
    [
      'BEGIN HANDOFF abcdef0123456789',
      'User: Please fix the parser in src/parse.js.',
      'Assistant: I will read the parser first.',
      '[tool Read: ~/repo/src/parse.js]',
      '[tool Bash]',
      'Assistant: Fixed. The tests pass.',
      'END HANDOFF abcdef0123456789',
      '',
    ].join('\n'),
  );
  assert.equal(Buffer.byteLength(block), select(reading.turns, OPTIONS.budgetBytes).bytes);
});

test('newerTurns counts the turns after the last turn at the handoff end, or null when the end is gone', () => {
  const reading = readAll(FORMS['2.1-string-content']);
  const end = select(reading.turns, OPTIONS.budgetBytes).handoffEnd;
  assert.equal(newerTurns(reading.outline, end), 0);
  assert.equal(newerTurns(reading.outline, { uuid: uuidOf(2) }), 2);
  assert.equal(newerTurns(reading.outline, { uuid: uuidOf(42) }), null);
  assert.equal(newerTurns(reading.outline, null), null);
  assert.equal(newerTurns([{ position: { line: 3, lineDigest: 'a' } }, { position: { uuid: 'u' } }], { line: 3, lineDigest: 'a' }), 1);
});
