// SPDX-License-Identifier: Apache-2.0
/** @file Serves one client over a pair of streams, one message for each line, and keeps no more in memory than a fixed amount, whatever the client sends or fails to read. */

import { answerTo, demandIn, errorOf } from './mcp-rule.mjs';

/** The longest message in bytes. The largest request with every character written in its longest form stays below it. */
export const MOST_BYTES = 2 * 1024 * 1024;

/** The most calls that run at the same time. */
export const MOST_CALLS = 32;

const NEWLINE = 0x0a;
const FIRST_BYTES = 64 * 1024;

const textOf = (bytes) => {
  try {
    return { text: new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes) };
  } catch {
    return { fault: errorOf(null, 'unreadable', 'A message is no valid UTF-8.') };
  }
};

const tooLong = () => ({ fault: errorOf(null, 'request', `A message is longer than ${MOST_BYTES} bytes.`) });

// Hands out one line after the other. What follows the last line break was not finished by the client, so nobody gets it.
const linesOf = async function* (input) {
  let held = Buffer.allocUnsafe(FIRST_BYTES);
  let size = 0;
  const take = (part) => {
    const needed = size + part.length;
    if (needed <= MOST_BYTES && needed > held.length) {
      // PERF: the space doubles, so a client that sends single bytes causes no copy of the whole for each of them.
      const larger = Buffer.allocUnsafe(Math.min(MOST_BYTES, Math.max(needed, held.length * 2)));
      held.copy(larger, 0, 0, size);
      held = larger;
    }
    if (needed <= MOST_BYTES) part.copy(held, size);
    size = needed;
  };
  for await (const chunk of input) {
    let from = 0;
    for (let end = chunk.indexOf(NEWLINE); end !== -1; end = chunk.indexOf(NEWLINE, from)) {
      take(chunk.subarray(from, end));
      yield size > MOST_BYTES ? tooLong() : textOf(held.subarray(0, size));
      size = 0;
      from = end + 1;
    }
    take(chunk.subarray(from));
  }
};

const writerTo = (output) => {
  let [isGone, last] = [false, Promise.resolve()];
  const gone = new Promise((done) => {
    const end = () => {
      isGone = true;
      done();
    };
    output.on('error', end);
    output.on('close', end);
  });
  const write = async (message) => {
    if (isGone || output.write(`${JSON.stringify(message)}\n`)) return;
    await Promise.race([gone, new Promise((done) => output.once('drain', done))]);
  };
  const send = (message) => {
    last = last.then(() => write(message));
    return last;
  };
  return { gone, isGone: () => isGone, send, settled: () => last };
};

const parsed = (text) => {
  try {
    return { message: JSON.parse(text) };
  } catch {
    return { fault: errorOf(null, 'unreadable', 'A message is no valid JSON.') };
  }
};

/**
 * Serves a client until it closes the connection.
 *
 * Nothing more is read while the client does not take the answers, not even the end of the input; a
 * client that stops reading ends the server by closing the output. A cancelled call gets no answer.
 * At the end of the input, and when the output is closed, all calls are told to stop.
 *
 * @param {object} connection - The connection.
 * @param {import('node:stream').Readable} connection.input - What the client writes.
 * @param {import('node:stream').Writable} connection.output - What the client reads. Nothing else may write there.
 * @param {import('./mcp-rule.mjs').ServerFacts} connection.server - The server.
 * @param {(name: string, input: unknown, signal: AbortSignal) => Promise<{ok: boolean}>} connection.call - Carries out an operation.
 * @param {(sentence: string) => void} connection.report - Takes a sentence for the person who runs the server.
 * @returns {Promise<void>} When all calls have ended.
 */
export const serve = async ({ input, output, server, call, report }) => {
  const writer = writerTo(output);
  const [running, ends] = [new Map(), new Set()];
  let isOpen = false;

  const run = async (demand) => {
    const stop = new AbortController();
    running.set(demand.id, stop);
    const outcome = await call(demand.name, demand.input, stop.signal).then(
      (content) => answerTo(demand, content, server),
      (error) => {
        report(`The operation ${demand.name} failed (${error.code ?? error.name}).`);
        return errorOf(demand.id, 'internal', 'The operation failed inside the server. Whether it had an effect is not known.');
      },
    );
    // The client can use the id again as soon as it has the answer.
    running.delete(demand.id);
    if (!stop.signal.aborted) await writer.send(outcome);
  };

  const start = (demand) => {
    if (running.size >= MOST_CALLS) return writer.send(errorOf(demand.id, 'internal', `More than ${MOST_CALLS} calls at the same time are not served. Nothing was started.`));
    const end = run(demand);
    ends.add(end);
    end.finally(() => ends.delete(end));
    return undefined;
  };

  const take = (text) => {
    const { message, fault } = parsed(text);
    if (fault) return writer.send(fault);
    const demand = demandIn(message, { isOpen, isRunning: (id) => running.has(id), server });
    if (demand.kind === 'cancel') running.get(demand.id)?.abort();
    if (demand.kind === 'call') return start(demand);
    if (demand.kind !== 'answer') return undefined;
    isOpen ||= demand.opens === true;
    return writer.send(demand.message);
  };

  // Ends the waiting for a client that has closed its side of the output.
  writer.gone.then(() => input.destroy());
  try {
    for await (const { text, fault } of linesOf(input)) {
      if (fault) writer.send(fault);
      else if (text.trim() !== '') take(text);
      await writer.settled();
    }
  } catch (error) {
    if (!writer.isGone()) report(`The input broke off (${error.code ?? error.name}).`);
  }
  for (const stop of running.values()) stop.abort();
  await Promise.all(ends);
};
