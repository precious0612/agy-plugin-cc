// SPDX-License-Identifier: Apache-2.0
/** @file Checks that the masked text of a log replaces the raw one and repeats nothing of the task, that no cut of it leaves part of a masked value readable, at the head cut and at the tail start, and the open key block scan. */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { closeSync, linkSync, openSync, readdirSync, symlinkSync, truncateSync, writeFileSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { openKeyBlock, redact } from '../plugins/agy/scripts/lib/redact.mjs';
import { takeLog, withoutTexts } from '../plugins/agy/scripts/lib/redact-logs.mjs';
import { forAll, randomString } from './generators.mjs';
import { makeTempDir } from './helpers.mjs';

const KIB = 1024;
const HEAD = 64 * KIB;
const TAIL = 64 * KIB;
const NOTE = /\[(\d+) bytes of the raw log are not kept\]\n/;
// WHY: synthetic values of the masked forms; their letters never occur in the filler lines.
const ADDRESS = 'probe.user@example.com';
const TOKEN = `ghp_${'Q'.repeat(40)}`;
const BODY_LINES = Array.from({ length: 30 }, (_, i) => `MIIBODY${String(i).padStart(2, '0')}${'A'.repeat(56)}`);
const BLOCK = `-----BEGIN RSA PRIVATE KEY-----\n${BODY_LINES.join('\n')}\n-----END RSA PRIVATE KEY-----\n`;
const END_OF_RUN = 'I1213 end of run\n';

const mask = (dir, homePrefix = null) => takeLog(join(dir, 'agy.log'), homePrefix);

const copyOf = (t, raw) => {
  const dir = makeTempDir(t);
  writeFileSync(join(dir, 'agy.log'), raw);
  const text = mask(dir);
  assert.deepEqual(readdirSync(dir), [], 'the raw log is gone');
  return text;
};

test('without a log, or with a link, another name of a file or a pipe in its place, there is no text and nothing is touched', (t) => {
  assert.equal(mask(makeTempDir(t)), null);
  const outside = join(makeTempDir(t), 'secret.txt');
  writeFileSync(outside, 'outside content');
  for (const plant of [symlinkSync, linkSync, (_, path) => assert.equal(spawnSync('mkfifo', [path]).status, 0)]) {
    const dir = makeTempDir(t);
    plant(outside, join(dir, 'agy.log'));
    assert.deepEqual([mask(dir), readdirSync(dir)], [null, ['agy.log']]);
  }
  const run = makeTempDir(t);
  writeFileSync(join(run, 'agy.log'), `settings: /Users/fixture-user/.gemini\naccount ${ADDRESS} signed in\n`);
  assert.equal(mask(run, '/Users/fixture-user'), 'settings: ~/.gemini\naccount [REDACTED:email_address] signed in\n');
});

test('no text of the task stands whole in a log, in none of the spellings of a program that quotes it', () => {
  const HOME = '/Users/fixture-user';
  const signs = 'abc xyz <>&"\\\t/{}äß中\u{1f600}\n';
  // As it is, in quotes, in quotes as Go writes them, and cut off after its beginning.
  const quoted = (text) => JSON.stringify(text);
  const spellings = [(text) => text, quoted, (text) => quoted(text).replaceAll('<', String.raw`\u003c`).replaceAll('>', String.raw`\u003e`).replaceAll('&', String.raw`\u0026`)];
  forAll(400, 4711, (random) => {
    const texts = Array.from({ length: 3 }, () => randomString(random, signs, 200).toWellFormed());
    const [spell, repeated] = [spellings[Math.floor(random() * spellings.length)], texts[Math.floor(random() * texts.length)]];
    if (!repeated.split('\n').some((line) => line.trim().length >= 8)) return;
    const own = ['I1 begin 0123456789', 'I1 0123456789 end'];
    const kept = withoutTexts([own[0], `I1 prompt=${spell(repeated)}`, own[1], ''].join('\n'), [...texts, null, undefined, ''], HOME);
    for (const one of spellings) assert.ok(!kept.includes(one(repeated.trim())), kept);
    for (const line of own) assert.ok(kept.includes(`${line}\n`), kept);
  });
  const log = `I1 start\nI1 text "Read ${HOME}/notes and tell me what is in them, please, all of i...\nI1 token [REDACTED:service_token] used\nI1 }\nI1 end`;
  const task = `Read ${HOME}/notes and tell me what is in them, please, all of it, in one sentence.\n{\n}\nUse ghp_${'Q'.repeat(40)}.`;
  assert.equal(withoutTexts(log.replaceAll(HOME, '~'), [task], HOME), 'I1 start\nI1 token [REDACTED:service_token] used\nI1 }\nI1 end\n[1 lines that repeat the task or the answer are not kept]\n');
  assert.equal(withoutTexts('I1 start\n', ['Say hello.', 'Hello!'], null), 'I1 start\n', 'a log that repeats nothing stays as it is');
});

test('a short answer takes only the lines that really repeat it, and a secret of the task stands in no line', () => {
  const NOTE_OF = (count) => `[${count} lines that repeat the task or the answer are not kept]\n`;
  const useful = 'I1 12:34:54 model=gemini-4\nI1 error 404: not now, unknown host\n';
  for (const answer of ['4', 'no', ' no\n', '<b>', '4\n}']) assert.equal(withoutTexts(useful, ['How many?', answer], null), useful, answer);
  assert.equal(withoutTexts(`${useful}no\nI1 answer "no"\n`, ['How many?', 'no'], null), `${useful}${NOTE_OF(2)}`);
  assert.equal(withoutTexts(`${useful}I1 {"text":"\\u003cb\\u003e"}\n4\n}\n`, ['<b>', '4\n}'], null), `${useful}${NOTE_OF(3)}`);
  // The mask knows both spellings now, and the line goes in any case.
  const context = `password = "hunter2hunter2" is the staging login\nhi:\nghp_${'Q'.repeat(40)} is the deploy token`;
  const raw = `I1 {"context":${JSON.stringify(context)}}\nI1 {"text":${JSON.stringify(context.split('\n').slice(1).join('\n'))}}\n`;
  assert.ok(!redact(raw, null).includes('hunter2') && !redact(raw, null).includes('QQQQ'), redact(raw, null));
  for (const log of [raw, redact(raw, null)]) assert.equal(withoutTexts(log, [context], null), NOTE_OF(2));
});

test('a long log and long texts are compared in bounded time', () => {
  const line = (index) => `line ${index} of a text that is as long as many lines are, ${'x'.repeat(40)}`;
  const text = Array.from({ length: 50_000 }, (_, index) => line(index)).join('\n');
  const log = Array.from({ length: 1000 }, (_, index) => `I1 ${index} ${'y'.repeat(100)}`).join('\n');
  const begun = performance.now();
  assert.equal(withoutTexts(log, [text, text, text], null), log);
  assert.ok(performance.now() - begun < 5000);
});

test('a log of any size is masked at once, and one beyond the limit keeps its beginning alone', (t) => {
  const dir = makeTempDir(t);
  const raw = join(dir, 'agy.log');
  writeFileSync(raw, `I1213 account ${ADDRESS}\n`);
  // The rest takes no space on the disk, which costs agy nothing and would keep a reader busy for a very long time.
  truncateSync(raw, 2 ** 42);
  const fd = openSync(raw, 'r+');
  writeSync(fd, `\n${BLOCK}${TOKEN}\n`, 2 ** 42 - 5000);
  closeSync(fd);
  const begun = Date.now();
  assert.equal(mask(dir), `I1213 account [REDACTED:email_address]\n[${2 ** 42 - 13 - 1 - ADDRESS.length - 1} bytes of the raw log are not kept]\n`);
  assert.ok(Date.now() - begun < 5000);
});

const filler = (bytes) => {
  const line = `I1213 ${'f'.repeat(73)}\n`;
  const whole = line.repeat(Math.floor(bytes / line.length));
  return `${whole}${'g'.repeat(bytes - whole.length)}`;
};

test('an address across byte 65,536 leaves no part of it in the copy, and the note and the tail stay', (t) => {
  const lead = `I1213 start\n${filler(HEAD - 12 - 12)}`;
  const raw = `${lead} ${ADDRESS} account\n${filler(200 * KIB)}\n${END_OF_RUN}`;
  assert.ok(raw.indexOf(ADDRESS) < HEAD && raw.indexOf(ADDRESS) + ADDRESS.length > HEAD);
  const copy = copyOf(t, raw);
  assert.ok(!copy.includes('probe.'), 'no part of the address');
  assert.match(copy, NOTE);
  assert.ok(copy.endsWith(END_OF_RUN));
  assert.ok(copy.startsWith('I1213 start\n'));
});

test('a token and a secret assignment across the tail start leave no part of them in the copy', (t) => {
  for (const value of [TOKEN, 'api_key=SECRETVALUE12345678', 'Authorization: Bearer abc.DEF-123_xyz']) {
    const tailLead = `${value} trailing words\n`;
    const before = `I1213 start\n${filler(300 * KIB)}\nI1213 `;
    const half = Math.floor(value.length / 2);
    const raw = `${before}${tailLead}${filler(TAIL + half - tailLead.length - 1 - END_OF_RUN.length)}\n${END_OF_RUN}`;
    const size = Buffer.byteLength(raw);
    const at = Buffer.byteLength(before);
    assert.equal(size - TAIL, at + half, value);
    const copy = copyOf(t, raw);
    for (const part of ['QQQQ', 'SECRETVALUE', 'abc.DEF']) assert.ok(!copy.includes(part), `${value}: ${part}`);
    assert.ok(copy.endsWith(END_OF_RUN));
  }
});

test('a key block across the tail start leaves no body line and no END line in the copy', (t) => {
  const before = `I1213 start\n${filler(300 * KIB)}\n`;
  const after = `${filler(TAIL - 1200)}\n${END_OF_RUN}`;
  const raw = `${before}${BLOCK}${after}`;
  const blockAt = Buffer.byteLength(before);
  const size = Buffer.byteLength(raw);
  assert.ok(blockAt < size - TAIL && blockAt + BLOCK.length > size - TAIL);
  const copy = copyOf(t, raw);
  assert.ok(!copy.includes('MIIBODY'), 'no body line');
  assert.ok(!copy.includes('-----END RSA PRIVATE KEY-----'));
  assert.match(copy, /\[REDACTED:private_key\]/);
  assert.ok(copy.endsWith(END_OF_RUN));
});

test('a long line of key-marker characters before a key block across the tail start still leaves no body line in the copy', (t) => {
  const run = 'ABCDEF0123456789- '.repeat(12 * KIB);
  const before = `I1213 start\n${run}\n${filler(100 * KIB)}\n`;
  const after = `${filler(TAIL - 1200)}\n${END_OF_RUN}`;
  const raw = `${before}${BLOCK}${after}`;
  const size = Buffer.byteLength(raw);
  assert.ok(Buffer.byteLength(before) < size - TAIL && Buffer.byteLength(before) + BLOCK.length > size - TAIL);
  const copy = copyOf(t, raw);
  assert.ok(!copy.includes('MIIBODY'), 'no body line');
  assert.ok(copy.endsWith(END_OF_RUN));
});

test('a key block without an END line that opens before the tail start leaves no body line in the copy', (t) => {
  const before = `I1213 start\n${filler(300 * KIB)}\n`;
  const open = `-----BEGIN OPENSSH PRIVATE KEY-----\n${BODY_LINES.join('\n')}\n`;
  const raw = `${before}${open}${filler(TAIL - 1200)}\n${END_OF_RUN}`;
  const size = Buffer.byteLength(raw);
  assert.ok(Buffer.byteLength(before) < size - TAIL);
  const copy = copyOf(t, raw);
  assert.ok(!copy.includes('MIIBODY'), 'no body line');
  assert.ok(!redact(raw, null).includes('MIIBODY'));
});

test('a key block across the head cut keeps the note and the whole tail, and no body line', (t) => {
  const raw = `I1213 start\n${filler(HEAD - 12 - 600)}\n${BLOCK}${filler(300 * KIB)}\n${END_OF_RUN}`;
  const copy = copyOf(t, raw);
  assert.ok(!copy.includes('MIIBODY'), 'no body line');
  assert.match(copy, NOTE);
  assert.match(copy, /\[REDACTED:private_key\]\n\[\d+ bytes of the raw log are not kept\]\n/);
  assert.ok(copy.endsWith(END_OF_RUN));
  assert.ok(Buffer.byteLength(copy) < 140 * KIB);
});

test('a key block that closes before the tail start leaves the tail unmasked up to a stray END line', (t) => {
  const before = `I1213 start\n${filler(300 * KIB)}\n`;
  const tailLines = 'I1213 line before the stray end\n-----END RSA PRIVATE KEY-----\nI1213 visible line\n';
  const raw = `${before}${BLOCK}${filler(TAIL + 2000)}\n${tailLines}${END_OF_RUN}`;
  const copy = copyOf(t, raw);
  assert.ok(!copy.includes('MIIBODY'));
  assert.ok(copy.endsWith(`${tailLines}${END_OF_RUN}`), 'no line of the tail is masked');
});

// WHY: each secret pairs with a part that its mask hides; the filler letters never form these parts.
const SECRETS = Object.freeze([
  [ADDRESS, 'probe.'],
  [TOKEN, 'QQQQ'],
  ['password=hunter2hunter2', 'hunter2'],
  [`AIza${'B'.repeat(35)}`, 'BBBB'],
]);

test('generated large logs give a copy that is the mask of the whole log cut on line boundaries', (t) => {
  const longestLine = 6 + 300 + 1 + TOKEN.length + 1 + 20 + 1;
  forAll(40, 6553, (random) => {
    const lines = [];
    let size = 0;
    const target = 130 * KIB + Math.floor(random() * 200 * KIB);
    while (size < target) {
      const plain = `I1213 ${randomString(random, 'fgh ', 300)}`;
      const line = random() < 0.08 ? `${plain} ${SECRETS[Math.floor(random() * SECRETS.length)][0]} ${randomString(random, 'fgh', 20)}` : plain;
      lines.push(line);
      size += Buffer.byteLength(line) + 1;
    }
    const raw = `${lines.join('\n')}\n`;
    const copy = copyOf(t, raw);
    const [head, tail] = copy.split(NOTE).filter((_, index) => index !== 1);
    const masked = redact(raw, null);
    assert.ok(masked.startsWith(head), 'the head is a prefix of the whole mask');
    assert.ok(masked.endsWith(tail), 'the tail is a suffix of the whole mask');
    assert.ok(head === '' || head.endsWith('\n'));
    for (const [secret, hidden] of SECRETS) assert.ok(!copy.includes(hidden), secret);
    const dropped = Number(copy.match(NOTE)[1]);
    const rawSize = Buffer.byteLength(raw);
    assert.ok(dropped >= rawSize - HEAD - TAIL, `${dropped} bytes left out`);
    assert.ok(dropped <= rawSize - HEAD - TAIL + 2 * longestLine, `${dropped} bytes left out`);
  });
});

const LABELS = Object.freeze(['RSA PRIVATE KEY', 'EC PRIVATE KEY', 'PRIVATE KEY', 'PGP PRIVATE KEY BLOCK']);
const SENTINEL = 'ZZSENTINELZZ';

test('generated texts: openKeyBlock names the block that the private-key row leaves open, also when the text comes in line-aligned parts', () => {
  forAll(400, 6554, (random) => {
    const pickLabel = () => LABELS[Math.floor(random() * LABELS.length)];
    const lineOf = () => {
      const draw = random();
      if (draw < 0.2) return `-----BEGIN ${pickLabel()}-----`;
      if (draw < 0.4) return `-----END ${pickLabel()}-----`;
      if (draw < 0.5) return `x -----END ${pickLabel()}----- y -----BEGIN ${pickLabel()}----- z`;
      return randomString(random, 'abcMII+/= ', 40);
    };
    const lines = Array.from({ length: Math.floor(random() * 14) }, lineOf);
    const text = lines.join('\n');
    const label = openKeyBlock(text, null);
    assert.equal(label !== null, !redact(`${text}\n${SENTINEL}`, null).includes(SENTINEL), text);
    if (label !== null) assert.ok(redact(`${text}\n-----END ${label}-----\n${SENTINEL}`, null).includes(SENTINEL), text);
    const parts = [];
    let start = 0;
    lines.forEach((line, index) => {
      if (random() < 0.4 || index === lines.length - 1) {
        parts.push(`${lines.slice(start, index + 1).join('\n')}${index === lines.length - 1 ? '' : '\n'}`);
        start = index + 1;
      }
    });
    assert.equal(parts.reduce((open, part) => openKeyBlock(part, open), null), label, text);
  });
});
