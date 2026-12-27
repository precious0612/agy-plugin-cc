// SPDX-License-Identifier: Apache-2.0
/** @file Checks that what agy writes on stderr is masked line by line as it arrives, and as a whole before its stored tail is cut. */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { toFacts } from '../plugins/agy/scripts/lib/agy-events.mjs';
import { stderrMasker } from '../plugins/agy/scripts/lib/backend-print.mjs';
import { redact } from '../plugins/agy/scripts/lib/redact.mjs';
import { forAll, randomString } from './generators.mjs';

// WHY: each secret is synthetic and has the documented shape of its kind; none is a live credential.
const TOKEN = `ghp_${'F'.repeat(36)}`;
const MAIL = 'fixture.person@example.invalid';
const BEARER = 'fixtureBearer.Token-9876';
const KEY_BODY = 'MIIBOgIBAAJBAKfixtureKeyBodyLine0123456789abcdef';
const SECRETS = [TOKEN, MAIL, BEARER, KEY_BODY];

const STDERR_LINES = [
  `hook Stop: the hook failed with ${TOKEN}`,
  `AGY_ERROR {"status":"INTERNAL","code":500,"retryable":false,"message":"account ${MAIL}"}`,
  `jetski: request Authorization: Bearer ${BEARER}`,
  '-----BEGIN RSA PRIVATE KEY-----',
  KEY_BODY,
  '-----END RSA PRIVATE KEY-----',
  'jetski: no output produced, a tool required the write_file permission that headless mode cannot prompt for, so it was auto-denied',
];

const leaks = (text) => SECRETS.filter((secret) => text.includes(secret));

test('the stderr masker masks each line with the table and keeps a private key block masked across lines', () => {
  const mask = stderrMasker('/Users/fixture-user');
  const masked = STDERR_LINES.map(mask);
  assert.deepEqual(leaks(masked.join('\n')), []);
  assert.equal(masked[4], '[REDACTED:private_key]', 'a body line of an open key block is masked whole');
  assert.equal(masked[6], STDERR_LINES[6], 'a line without a secret stays');
  assert.equal(mask('logs in /Users/fixture-user/project'), 'logs in ~/project');
  assert.deepEqual(masked.map((line) => redact(line, '/Users/fixture-user').text), masked, 'a masked line masks to itself');
});

// WHY: a synthetic credential stands in for a real one, so a failing assertion prints no real secret.
const VALUE = 'Zq8x7Lm2Pp9wQe4RtY6u';
const STORED_TAIL = 8192;

// WHY: the last 8,192 characters of this text start at VALUE, which a cut before the mask would separate from its scheme; five long web tokens after it shrink under the mask.
const edgeText = () => {
  const jwt = `eyJhbGciOiJSUzI1NiJ9.eyJ${'a'.repeat(900)}.${'s'.repeat(300)}`;
  const after = Array.from({ length: 5 }, () => `E1213 rejected id token ${jwt}`).join('\n');
  const need = STORED_TAIL - VALUE.length - 1 - (after.length + 1);
  const lines = [...Array.from({ length: 60 }, (_, index) => `I1213 startup ${index} ${'x'.repeat(200)}`), `E1213 request header Authorization: Bearer ${VALUE}`, `${'f'.repeat(need)}\n${after}`];
  return lines.join('\n');
};

const tailOf = (stderr) => toFacts({ events: [], exit: { code: 3, signal: null }, decodeFailures: 0, stderrTail: stderr, agyVersion: '1.5.20', drain: null }).stderrTail;

test('GAP2#2: the stored stderr tail is masked before its cut and starts at a line start', () => {
  const stderr = edgeText();
  assert.ok(stderr.slice(-STORED_TAIL).startsWith(VALUE), 'the fixture puts the cut at the credential');
  const tail = tailOf(stderr);
  assert.ok(tail.length <= STORED_TAIL);
  assert.ok(!tail.includes(VALUE), 'no part of the credential survives the cut');
  assert.ok(!redact(tail, null).text.includes(VALUE), 'a later mask finds nothing left to mask');
  assert.match(tail, /\[REDACTED:web_token\]/);
  const maskedLines = new Set(redact(stderr, null).text.split('\n'));
  assert.ok(maskedLines.has(tail.split('\n')[0]), 'the tail starts with a whole line');
});

test('GAP2#2: at every cut alignment the stored tail holds no fragment of a token that a later mask cannot see', () => {
  forAll(120, 2_202, (random) => {
    const token = () => randomString(random, 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-', 175).padEnd(175, 'Q');
    const lines = Array.from({ length: 80 }, (_, index) => `I1213 call ${index} Authorization: Bearer ya29.${token()}`);
    const padding = ' '.repeat(Math.floor(random() * 264));
    const tail = tailOf(`${lines.join('\n')}\n${padding}\n`);
    const leaked = redact(tail, null).text.match(/[A-Za-z0-9_-]{30,}/g) ?? [];
    assert.deepEqual(leaked, [], `padding ${padding.length}`);
  });
});
