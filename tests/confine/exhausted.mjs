// SPDX-License-Identifier: Apache-2.0
/** @file Stands in for a component that has almost no descriptor left: tries to start a program with each small rest and prints how each start ended. */

import { closeSync, openSync } from 'node:fs';
import process from 'node:process';
import { startConfined } from '../../plugins/agy/scripts/lib/confine-start.mjs';

const occupyAll = () => {
  const held = [];
  for (;;) {
    try {
      held.push(openSync('/dev/null', 'r'));
    } catch {
      return held;
    }
  }
};

const endOfStart = (filter) => {
  try {
    const { child } = startConfined({ command: '/bin/sh', args: ['-c', ':'], cwd: '/', env: {}, filter }, ['ignore', 'pipe', 'pipe']);
    return new Promise((done) => {
      child.once('error', (error) => done(error.code));
      child.once('close', () => done('ran'));
    });
  } catch (error) {
    return error.code ?? `no code: ${error.message}`;
  }
};

const LARGEST_REST = 24;
const ends = [];
for (const filter of [null, Buffer.from('filter')]) {
  for (let rest = 0; rest <= LARGEST_REST; rest += 1) {
    const held = occupyAll();
    for (const descriptor of held.slice(0, rest)) closeSync(descriptor);
    const end = endOfStart(filter);
    for (const descriptor of held.slice(rest)) closeSync(descriptor);
    ends.push(await end);
  }
}
process.stdout.write(JSON.stringify(ends));
