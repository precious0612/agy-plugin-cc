// SPDX-License-Identifier: Apache-2.0
/** @file Shows how any program hands a task to agy through the plugin and takes its whole answer. It needs Node.js alone and shares no code with the plugin. */

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import process from 'node:process';
import { createInterface } from 'node:readline';
import { text as readAll } from 'node:stream/consumers';
import { pathToFileURL } from 'node:url';

const ABOUT = Object.freeze({
  'io.modelcontextprotocol/protocolVersion': '2026-07-28',
  'io.modelcontextprotocol/clientCapabilities': {},
  'io.modelcontextprotocol/clientInfo': { name: 'example-client', version: '1' },
});

/**
 * Connects to a server that is running already.
 *
 * @param {{input: import('node:stream').Readable, output: import('node:stream').Writable, onNotice: (text: string) => void, onProgress?: (text: string) => void}} streams - What the server writes, what it reads, who shows a notice to the user, and who shows how far a task is.
 * @returns {{call: (name: string, input: object) => Promise<object>, close: () => void}} Carries out an operation and gives its answer, and ends the connection.
 */
export const connect = ({ input, output, onNotice, onProgress = () => {} }) => {
  const waiting = new Map();
  let last = 0;
  const lines = createInterface({ input, crlfDelay: Infinity });
  lines.on('line', (line) => {
    const { id, method, params, result, error } = JSON.parse(line);
    // Only the messages of a start are notices. They come before the action that they announce, so they are shown at once.
    if (method === 'notifications/progress') (waiting.get(params.progressToken)?.name === 'start' ? onNotice : onProgress)(params.message);
    const call = waiting.get(id);
    if (call === undefined) return;
    waiting.delete(id);
    if (error) call.fail(new Error(error.message));
    else call.done(result.structuredContent);
  });
  input.once('close', () => {
    for (const { fail } of waiting.values()) fail(new Error('The server is gone.'));
    waiting.clear();
  });
  const call = (name, args) => new Promise((done, fail) => {
    last += 1;
    waiting.set(last, { name, done, fail });
    output.write(`${JSON.stringify({ jsonrpc: '2.0', id: last, method: 'tools/call', params: { name, arguments: args, _meta: { ...ABOUT, progressToken: last } } })}\n`);
  });
  return { call, close: () => output.end() };
};

const digestOf = (text) => createHash('sha256').update(text).digest('hex');

/**
 * Joins the parts of an answer, and accepts them only when they are the whole.
 *
 * @param {{whole: {bytes: number, sha256: string, parts: number}, part: {number: number, bytes: number, sha256: string, text: string}}[]} pieces - The parts as `result` gave them, in their order.
 * @returns {string} The answer.
 * @throws {Error} When a part is missing, stands in another place, was cut or was changed.
 */
export const joined = (pieces) => {
  const whole = pieces[0]?.whole;
  const isRight = ({ whole: other, part }, index) => other.sha256 === whole.sha256 && part.number === index + 1 && Buffer.byteLength(part.text) === part.bytes && digestOf(part.text) === part.sha256;
  if (pieces.length !== whole?.parts || !pieces.every((piece, index) => isRight(piece, index))) throw new Error('A part of the answer is missing or was changed.');
  const text = pieces.map(({ part }) => part.text).join('');
  if (Buffer.byteLength(text) !== whole.bytes || digestOf(text) !== whole.sha256) throw new Error('The parts do not make the whole answer.');
  return text;
};

/**
 * Hands in one task, waits for its end and takes its whole answer.
 *
 * @param {ReturnType<typeof connect>} server - The connection.
 * @param {object} request - The request.
 * @returns {Promise<{report: object, answer: string | null}>} How the task ended, and the answer; without one when agy gave none.
 * @throws {Error} When the start or the result was refused, with the reason and the smallest thing that helps.
 */
export const run = async (server, request) => {
  const taken = async (name, input) => {
    const answer = await server.call(name, input);
    if (!answer.ok) throw new Error(`${answer.code}: ${answer.reason} ${answer.remedy}`);
    return answer;
  };
  let report = await taken('start', { request });
  const { task } = report;
  while (!report.isOver) report = await taken('wait', { task });
  const first = await taken('result', { task });
  if (!first.answer) return { report: first, answer: null };
  const pieces = [first.answer];
  while (pieces.length < first.answer.whole.parts) pieces.push((await server.call('result', { task, part: pieces.length + 1 })).answer);
  return { report: first, answer: joined(pieces) };
};

const main = async ([serverFile, instanceFile, ...flags]) => {
  if (!serverFile || !instanceFile) throw new Error('Usage: node client.mjs <agy-server.mjs> <instance.json> [--read] < task.txt');
  const { NODE_OPTIONS, ...env } = process.env;
  const child = spawn(process.execPath, ['--disable-sigusr1', serverFile, '--instance', instanceFile], { env, stdio: ['pipe', 'pipe', 'inherit'] });
  const server = connect({ input: child.stdout, output: child.stdin, onNotice: (text) => process.stderr.write(`${text}\n`) });
  try {
    const rights = flags.includes('--read') ? { read: ['./'] } : {};
    const { report, answer } = await run(server, { protocol: 1, text: await readAll(process.stdin), rights });
    // The answer goes out as it is, so a warning never stands in it.
    if (report.warning !== null) process.stderr.write(`Warning: ${report.warning}\n`);
    if (answer !== null) process.stdout.write(answer);
    if (report.state !== 'completed') process.stderr.write(`${report.state}: ${report.reason} ${report.remedy}\n`);
    return report.state === 'completed' ? 0 : 1;
  } finally {
    server.close();
  }
};

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  process.exitCode = await main(process.argv.slice(2)).catch((error) => {
    process.stderr.write(`${error.message}\n`);
    return 2;
  });
}
