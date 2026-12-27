// SPDX-License-Identifier: Apache-2.0
/** @file Fake agy mode that tries file and network access before it answers, and records what the operating system allowed. */

import { readFileSync, writeFileSync } from 'node:fs';
import { connect, createServer } from 'node:net';
import { join } from 'node:path';

const attempt = (action) => {
  try {
    action();
    return 'ok';
  } catch (error) {
    return error.code;
  }
};

const settled = (emitter, success) =>
  new Promise((done) => {
    emitter.once(success, () => done('ok'));
    emitter.once('error', (error) => done(error.code));
  });

const tryListen = async () => {
  const server = createServer();
  const result = settled(server, 'listening');
  server.listen(0, '127.0.0.1');
  const outcome = await result;
  server.close();
  return outcome;
};

const tryConnect = async (port) => {
  const socket = connect(port, '127.0.0.1');
  const outcome = await settled(socket, 'connect');
  socket.destroy();
  return outcome;
};

/**
 * Tries the accesses that FAKE_AGY_ATTEMPTS names and appends one `probe` record with `ok` or the error code of each.
 *
 * FAKE_AGY_ATTEMPTS is a JSON object: `outside` and `session` are folders for a write, `marker` is
 * a file for a read, and `port` is a loopback port for a connection. A listener is always tried.
 *
 * @param {{env: Record<string, string | undefined>, helpers: {record: (entry: object) => void}}} context - The invocation.
 * @returns {Promise<undefined>} Always undefined, so the fake continues with its default behaviour.
 */
export const run = async ({ env, helpers }) => {
  const { outside, session, marker, port } = JSON.parse(env.FAKE_AGY_ATTEMPTS);
  const writeInto = (folder) => attempt(() => writeFileSync(join(folder, 'agy-probe.txt'), 'written by the fake agy\n'));
  helpers.record({
    kind: 'probe',
    outside: writeInto(outside),
    session: writeInto(session),
    marker: attempt(() => readFileSync(marker)),
    listen: await tryListen(),
    connect: await tryConnect(port),
  });
  return undefined;
};
