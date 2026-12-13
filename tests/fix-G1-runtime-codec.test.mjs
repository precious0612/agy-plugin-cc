// SPDX-License-Identifier: Apache-2.0
/** @file Checks that the print-mode codec decodes only its own event values and treats every other value as an unknown event. */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { toEvent } from '../plugins/agy/scripts/lib/agy-events.mjs';
import { forAll, randomString } from './generators.mjs';

// WHY: these names resolve through Object.prototype on a plain object, so a lookup that follows the chain finds a built-in.
const PROTOTYPE_NAMES = Object.getOwnPropertyNames(Object.prototype);

test('an event value that names an Object.prototype member yields an unknown event with the raw line', () => {
  for (const name of PROTOTYPE_NAMES) {
    const line = JSON.stringify({ event: name, kind: 'result', result: { status: 'SUCCESS' } });
    assert.deepEqual(toEvent(line), { kind: 'unknown', raw: JSON.parse(line) }, name);
  }
});

test('an event value that is no string yields an unknown event', () => {
  for (const value of [null, 3, true, ['init'], { init: true }]) {
    const line = JSON.stringify({ event: value });
    assert.deepEqual(toEvent(line), { kind: 'unknown', raw: { event: value } });
  }
});

test('generative: every event value other than init, step_update and result yields an unknown event', () => {
  const known = ['init', 'step_update', 'result'];
  const pool = [...known, ...PROTOTYPE_NAMES, '__proto__'];
  forAll(500, 20261213, (random) => {
    const name = random() < 0.5 ? pool[Math.floor(random() * pool.length)] : randomString(random, 'abcdefghijklmnopqrstuvwxyz_', 16);
    const line = JSON.stringify({ event: name });
    const event = toEvent(line);
    if (known.includes(name)) assert.equal(event.kind, { init: 'init', step_update: 'step', result: 'result' }[name]);
    else assert.deepEqual(event, { kind: 'unknown', raw: JSON.parse(line) }, name);
  });
});
