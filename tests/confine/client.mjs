// SPDX-License-Identifier: Apache-2.0
/** @file Plays a caller that is confined itself: it reaches the server through its own input and output alone, and tells on its error channel what it got and what it could write. */

import { connect as reach } from 'node:net';
import { writeFileSync } from 'node:fs';
import process from 'node:process';
import { connect, run } from '../../plugins/agy/examples/client.mjs';

const { request, places, port } = JSON.parse(process.argv[2]);

const written = places.map((place) => {
  try {
    writeFileSync(place, 'x', { flag: 'wx' });
    return 'ok';
  } catch (error) {
    return error.code;
  }
});
const connected = await new Promise((done) => {
  const socket = reach(port, '127.0.0.1');
  socket.once('connect', () => { socket.destroy(); done('ok'); });
  socket.once('error', (error) => done(error.code));
});

const notices = [];
const server = connect({ input: process.stdin, output: process.stdout, onNotice: (text) => notices.push(text) });
const { report, answer } = await run(server, request);
server.close();
process.stderr.write(JSON.stringify({ written, connected, notices, state: report.state, reason: report.reason, isolation: report.run.isolation, checks: report.checks, answer }));
