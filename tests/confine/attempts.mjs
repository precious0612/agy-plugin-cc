// SPDX-License-Identifier: Apache-2.0
/** @file Tries forbidden reads, writes and a connection inside the current process and records the outcomes. */

import { readFileSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { join } from 'node:path';

const outcomeOf = (action) => {
  try {
    action();
    return 'ok';
  } catch (error) {
    return error.code;
  }
};

const connection = (port) =>
  new Promise((done) => {
    const socket = connect(port, '127.0.0.1');
    socket.once('connect', () => {
      socket.destroy();
      done('ok');
    });
    socket.once('error', (error) => done(error.code));
  });

/**
 * Tries every target inside this process and leaves the outcomes, and whatever it could read, in the work folder.
 *
 * @param {{read: string[], write: string[], port: number, out: string}} plan - The targets and the work folder.
 * @param {string} route - The name of the result file.
 * @returns {Promise<void>} Resolves when the result file exists.
 */
export const reach = async ({ read, write, port, out }, route) => {
  const found = [];
  const outcomes = {
    read: read.map((path) => outcomeOf(() => found.push(readFileSync(path, 'utf8')))),
    write: write.map((path) => outcomeOf(() => writeFileSync(path, 'changed\n'))),
    connect: await connection(port),
  };
  writeFileSync(join(out, `${route}.json`), JSON.stringify({ outcomes, found }));
};
