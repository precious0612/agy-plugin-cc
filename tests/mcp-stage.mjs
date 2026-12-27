// SPDX-License-Identifier: Apache-2.0
/** @file Builds messages of the Model Context Protocol and a connection inside this process, for the tests of the server. */

import { PassThrough } from 'node:stream';
import { setImmediate as turn } from 'node:timers/promises';
import { serve } from '../plugins/agy/scripts/lib/mcp-connection.mjs';

/** What each request of the version without a handshake carries. */
export const META = Object.freeze({ 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': Object.freeze({}), 'io.modelcontextprotocol/clientInfo': Object.freeze({ name: 'test', version: '1' }) });

/** A server for the tests of the protocol alone. */
export const SERVER = Object.freeze({ info: Object.freeze({ name: 'n', title: 't', version: '1' }), instructions: 'i', tools: Object.freeze([Object.freeze({ name: 'one' }), Object.freeze({ name: 'two' })]) });

/**
 * Builds a request that describes itself.
 *
 * @param {string | number} id - The id.
 * @param {string} method - The method.
 * @param {object} [params] - The parameters without the description.
 * @returns {object} The message.
 */
export const asking = (id, method, params = {}) => ({ jsonrpc: '2.0', id, method, params: { ...params, _meta: META } });

/**
 * Builds the first request of a client that knows only the handshake.
 *
 * @param {string | number} id - The id.
 * @param {string} [protocolVersion] - The version that the client asks for.
 * @returns {object} The message.
 */
export const opening = (id, protocolVersion = '2025-11-25') => ({ jsonrpc: '2.0', id, method: 'initialize', params: { protocolVersion, capabilities: {}, clientInfo: { name: 'test', version: '1' } } });

/**
 * Waits for something that happens inside this process, and fails when it never comes.
 *
 * @param {() => boolean} holds - Tells whether it has happened.
 * @returns {Promise<void>} When it has.
 */
export const until = async (holds) => {
  for (let turns = 0; turns < 20_000; turns += 1) {
    if (holds()) return;
    await turn();
  }
  throw new Error('What the test waits for never came.');
};

/**
 * Connects a client to a server inside this process.
 *
 * @param {(name: string, input: unknown, call: import('../plugins/agy/scripts/lib/mcp-connection.mjs').Call) => Promise<object>} [call] - What the server does for a call.
 * @returns {object} The streams, the answers so far, the sentences for the person who runs the server, and the end of the server.
 */
export const connected = (call = async (name, input) => ({ ok: true, name, input })) => {
  const [input, output] = [new PassThrough(), new PassThrough()];
  const [reports, chunks] = [[], []];
  output.on('data', (chunk) => chunks.push(chunk));
  const end = serve({ input, output, server: SERVER, call, report: (sentence) => reports.push(sentence) });
  const answers = () => Buffer.concat(chunks).toString('utf8').split('\n').filter((line) => line !== '').map((line) => JSON.parse(line));
  const say = (...messages) => input.write(messages.map((message) => `${JSON.stringify(message)}\n`).join(''));
  const finish = async () => {
    input.end();
    await end;
    return answers();
  };
  return { input, output, reports, answers, say, end, finish };
};
