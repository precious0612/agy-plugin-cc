// SPDX-License-Identifier: Apache-2.0
/** @file Checks the masking table: one fixture per pattern, the home-folder prefix, kept digests and idempotence over generated text. */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { redact } from '../plugins/agy/scripts/lib/redact.mjs';
import { forAll, randomString } from './generators.mjs';

const HOME = '/Users/fixture-user';

// WHY: each fixture is synthetic and has the documented shape of its kind; none is a live credential.
// The third value is the whole masked text of `before <fixture> after`: a cut PEM block masks to the end of the text.
const FIXTURES = Object.freeze([
  ['private_key', '-----BEGIN RSA PRIVATE KEY-----\nMIIEfixture\nbody==\n-----END RSA PRIVATE KEY-----', 'before [REDACTED:private_key] after'],
  ['private_key', '-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAfixture\n-----END OPENSSH PRIVATE KEY-----', 'before [REDACTED:private_key] after'],
  ['private_key', '-----BEGIN PRIVATE KEY-----\nMIIfixture cut before its end line', 'before [REDACTED:private_key]'],
  ['service_token', 'AKIAFIXTUREFIXTURE12', 'before [REDACTED:service_token] after'],
  ['service_token', 'ASIAFIXTUREFIXTURE34', 'before [REDACTED:service_token] after'],
  ['service_token', `ghp_${'F'.repeat(36)}`, 'before [REDACTED:service_token] after'],
  ['service_token', `gho_${'a1'.repeat(18)}`, 'before [REDACTED:service_token] after'],
  ['service_token', `ghs_${'b2'.repeat(18)}`, 'before [REDACTED:service_token] after'],
  ['service_token', `github_pat_${'C3_'.repeat(25)}`, 'before [REDACTED:service_token] after'],
  ['service_token', `glpat-${'F'.repeat(20)}`, 'before [REDACTED:service_token] after'],
  ['service_token', 'xoxb-1234567890-fixture-token', 'before [REDACTED:service_token] after'],
  ['service_token', 'xapp-1-A0FIXTURE-1234567890', 'before [REDACTED:service_token] after'],
  ['service_token', `123456789:${'F'.repeat(35)}`, 'before [REDACTED:service_token] after'],
  ['service_token', `AIza${'f'.repeat(35)}`, 'before [REDACTED:service_token] after'],
  ['service_token', 'ya29.fixtureAccessToken_1234', 'before [REDACTED:service_token] after'],
  ['web_token', 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJmaXh0dXJlIn0.c2lnbmF0dXJl', 'before [REDACTED:web_token] after'],
  ['authorization_header', 'Authorization: Bearer fixture.Token-123', 'before Authorization: Bearer [REDACTED:authorization_header] after'],
  ['authorization_header', 'Authorization: Basic Zml4dHVyZTpzZWNyZXQ=', 'before Authorization: Basic [REDACTED:authorization_header] after'],
  ['url_credential', 'https://fixture:pa55word@example.invalid/repo.git', 'before https://[REDACTED:url_credential]@example.invalid/repo.git after'],
  ['secret_assignment', 'DB_PASSWORD=fixture-password-1', 'before DB_PASSWORD=[REDACTED:secret_assignment] after'],
  ['secret_assignment', '"client_secret": "fixture-client-secret"', 'before "client_secret": "[REDACTED:secret_assignment]" after'],
  ['secret_assignment', 'api_key: fixtureApiKey99', 'before api_key: [REDACTED:secret_assignment] after'],
  ['secret_assignment', 'private_key=fixtureprivatekey', 'before private_key=[REDACTED:secret_assignment] after'],
  ['email_address', 'fixture.person+tag@example.invalid', 'before [REDACTED:email_address] after'],
  // Inside of a quoted text, where a program spells out line breaks and quotes.
  ['service_token', String.raw`"line\nghp_${'F'.repeat(36)}\n"`, String.raw`before "line\n[REDACTED:service_token]\n" after`],
  ['web_token', String.raw`"\teyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJmaXh0dXJlIn0.c2lnbmF0dXJl"`, String.raw`before "\t[REDACTED:web_token]" after`],
  ['secret_assignment', String.raw`"password = \"fixture-password-1\" is new"`, String.raw`before "password = \"[REDACTED:secret_assignment]\" is new" after`],
  ['secret_assignment', String.raw`{\"api_key\":\"fixtureApiKey99\"}`, String.raw`before {\"api_key\":\"[REDACTED:secret_assignment]\"} after`],
  ['secret_assignment', String.raw`password=fix\ture\pass`, 'before password=[REDACTED:secret_assignment] after'],
]);

// WHY: a PEM mask that keeps any line after BEGIN leaks the key body, so every later line counts as a secret part.
const secretPartsOf = (kind, secret) => (kind === 'private_key' ? secret.split('\n').slice(1) : [secret]);

test('every pattern fixture leaves exactly the masked text, with its label', () => {
  for (const [, secret, masked] of FIXTURES) assert.equal(redact(`before ${secret} after`, null), masked, secret);
});

test('the home-folder prefix becomes ~ only as a whole path prefix', () => {
  assert.equal(redact(`${HOME}/repo and ${HOME} and ${HOME}-other/x and /opt${HOME}`, HOME), `~/repo and ~ and ${HOME}-other/x and /opt${HOME}`);
  assert.equal(redact(`${HOME}/repo`, `${HOME}/`), '~/repo');
});

test('a missing, root or drive-only home prefix masks no path', () => {
  const text = '/repo/file and C:\\Users\\x';
  for (const home of [null, '', '/', 'C:\\', 'C:']) assert.equal(redact(text, home), text);
});

test('commit ids, digests and prose stay unmasked', () => {
  const text = `commit ${'0123456789abcdef'.repeat(2)}01234567 sha256 ${'ab'.repeat(32)} uses Bearer authentication and a token: short`;
  assert.equal(redact(text, HOME), text);
});

test('a generative mix of fixtures and noise is masked idempotently', () => {
  const noise = 'abcnXYZ019 _-.:=/@\n"\'\\';
  forAll(300, 6121, (random) => {
    const parts = Array.from({ length: 1 + Math.floor(random() * 5) }, () =>
      random() < 0.5 ? FIXTURES[Math.floor(random() * FIXTURES.length)][1] : randomString(random, noise, 40),
    );
    const home = random() < 0.5 ? HOME : null;
    const text = parts.join(random() < 0.5 ? ' ' : '\n') + (home ? ` ${HOME}/x` : '');
    const once = redact(text, home);
    assert.equal(redact(once, home), once);
    for (const [kind, secret] of FIXTURES) {
      if (!text.includes(` ${secret} `)) continue;
      for (const part of secretPartsOf(kind, secret)) assert.ok(!once.includes(part), `${kind} kept ${part}`);
    }
  });
});

test('a text of 9 MiB without separators masks in bounded time', () => {
  const big = `${'a.'.repeat(2 * 1024 * 1024)}@ password=${'b'.repeat(4 * 1024 * 1024)} ${'x_password_'.repeat(100_000)}`;
  const started = performance.now();
  const masked = redact(big, HOME);
  const elapsedMs = performance.now() - started;
  assert.equal(masked.split('password=[REDACTED:secret_assignment]').length, 2);
  assert.ok(elapsedMs < 10_000, `masking took ${Math.round(elapsedMs)} ms`);
});
