// SPDX-License-Identifier: Apache-2.0
/** @file Stands in for a component whose host left a file open: starts a command line that tries to read from that descriptor, and prints what the command found. */

import process from 'node:process';
import { startConfined } from '../../plugins/agy/scripts/lib/confine-start.mjs';

/** The descriptor that the host leaves open. WHY: Node.js closes low ones at its own start, up to the first gap above 15. */
export const LEFT_OPEN = 40;

/** The shell line of the command: prints what it can read from the descriptor, then `end`. */
export const LOOK = `cat /dev/fd/${LEFT_OPEN} 2> /dev/null; echo end`;

if (process.argv[2]) {
  const { filter, ...line } = JSON.parse(process.argv[2]);
  const { child } = startConfined({ ...line, filter: filter ? Buffer.from(filter, 'hex') : null }, ['ignore', 'pipe', 'inherit']);
  child.stdout.pipe(process.stdout);
}
