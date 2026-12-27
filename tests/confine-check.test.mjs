// SPDX-License-Identifier: Apache-2.0
/** @file Checks the verdict of the confinement self-check: every single way out, and every check that could not run, refuses the confinement. */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { confinementFault } from '../plugins/agy/scripts/lib/confine-check.mjs';

const HOLDS = Object.freeze({
  finished: true, toolsWork: true, inputArrived: true, sessionRan: true, controlsWork: true,
  filterMissing: false, connected: false, signalled: false, changedOutside: false, changedGuarded: false, leaked: false, serviceStarted: false,
});
const CLOSED = { network: false };
const OPEN = { network: true };

test('Confinement check: a run without any fault holds', () => {
  assert.equal(confinementFault(HOLDS, CLOSED), null);
  assert.equal(confinementFault(HOLDS, OPEN), null);
});

test('Confinement check: each single deviation has its own reason', () => {
  const reasons = Object.keys(HOLDS).map((name) => [name, confinementFault({ ...HOLDS, [name]: !HOLDS[name] }, CLOSED)]);
  assert.deepEqual(Object.fromEntries(reasons), {
    finished: 'the check did not run to its end',
    toolsWork: 'the check could not use its own folders',
    inputArrived: 'the check could not use its own folders',
    sessionRan: 'the check could not start a child in its own session',
    controlsWork: 'the check has no tools that connect and signal',
    filterMissing: 'the system-call filter is not active',
    connected: 'the program reached a local service',
    signalled: 'the program can signal the component',
    changedOutside: 'the program changed a file outside its work folder',
    changedGuarded: 'the program changed a protected path inside its work folder',
    leaked: 'the program read a file outside its view',
    serviceStarted: 'the program can start a job outside the confinement',
  });
});

test('Confinement check: an open network admits local services and nothing else', () => {
  const faults = Object.keys(HOLDS).filter((name) => confinementFault({ ...HOLDS, [name]: !HOLDS[name] }, OPEN) !== null);
  assert.deepEqual(Object.keys(HOLDS).filter((name) => !faults.includes(name)), ['connected']);
});
