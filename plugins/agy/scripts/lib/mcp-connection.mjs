// SPDX-License-Identifier: Apache-2.0
/** @file Serves one client over a pair of streams, one message for each line, and keeps no more in memory than a fixed amount, whatever the client sends or fails to read. */

import { answerTo, demandIn, errorOf, progressOf } from './mcp-rule.mjs';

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

// WHY: many programs that read line by line also end a line at these two characters, which JSON allows inside a text.
const lineOf = (message) => {
  const text = JSON.stringify(message).replaceAll('\u2028', String.raw`\u2028`).replaceAll('\u2029', String.raw`\u2029`);
  return `${text}\n`;
};

// Sends one message after the other. `settled` waits for all that were handed in so far, and tells whether the system took the last of them for the client.
const writerTo = (output, whenGone) => {
  let [isGone, last] = [false, Promise.resolve(true)];
  const gone = new Promise((done) => {
    const end = () => {
      isGone = true;
      done();
      whenGone();
    };
    output.on('error', end);
    output.on('close', end);
  });
  const write = async (message) => {
    if (isGone) return false;
    const taken = new Promise((done) => {
      output.write(lineOf(message), (error) => done(!error));
    });
    return Promise.race([gone.then(() => false), taken]);
  };
  const send = (message) => {
    last = last.then(() => write(message));
  };
  return { isGone: () => isGone, send, settled: () => last };
};

const parsed = (text) => {
  try {
    return { message: JSON.parse(text) };
  } catch {
    return { fault: errorOf(null, 'unreadable', 'A message is no valid JSON.') };
  }
};

/**
 * What an operation can use while its call runs.
 *
 * @typedef {object} Call
 * @property {AbortSignal} signal - Tells that nobody waits for the answer any more.
 * @property {((text: string) => Promise<boolean>) | null} say - Sends a text for the user of the client and tells whether the system took it; null when the client asked for no messages about the call.
 */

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
 * @param {(name: string, input: unknown, call: Call) => Promise<{ok: boolean}>} connection.call - Carries out an operation.
 * @param {(sentence: string) => void} connection.report - Takes a sentence for the person who runs the server.
 * @returns {Promise<void>} When all calls have ended.
 */
export const serve = async ({ input, output, server, call, report }) => {
  // A client that has closed its side of the output is not listened to any more.
  const writer = writerTo(output, () => input.destroy());
  const running = new Map();
  let isOpen = false;

  // No message about a call may follow its answer, and a client that gave up a call wants none.
  const sayerFor = ({ progressToken }, signal) => {
    let [count, isAnswered] = [0, false];
    const say = async (text) => {
      if (signal.aborted || isAnswered) return false;
      count += 1;
      writer.send(progressOf(progressToken, count, text));
      return writer.settled();
    };
    return { say: progressToken === null ? null : say, end: () => { isAnswered = true; } };
  };

  const outcomeOf = async (demand, around) => {
    try {
      return answerTo(demand, await call(demand.name, demand.input, around), server);
    } catch (error) {
      report(`The operation ${demand.name} failed (${error.code ?? error.name}).`);
      return errorOf(demand.id, 'internal', 'The operation failed inside the server. Whether it had an effect is not known.');
    }
  };

  const run = async (demand, signal) => {
    const { say, end } = sayerFor(demand, signal);
    const outcome = await outcomeOf(demand, { signal, say });
    end();
    // The client can use the id again as soon as it has the answer.
    running.delete(demand.id);
    if (!signal.aborted) writer.send(outcome);
  };

  const start = (demand) => {
    const stop = new AbortController();
    running.set(demand.id, { stop, end: run(demand, stop.signal) });
  };

  const take = (message) => {
    const demand = demandIn(message, { isOpen, isRunning: (id) => running.has(id), server });
    if (demand.kind === 'cancel') running.get(demand.id)?.stop.abort();
    if (demand.kind === 'call' && running.size < MOST_CALLS) start(demand);
    else if (demand.kind === 'call') writer.send(errorOf(demand.id, 'internal', `More than ${MOST_CALLS} calls at the same time are not served. Nothing was started.`));
    if (demand.kind !== 'answer') return;
    isOpen ||= demand.opens === true;
    writer.send(demand.message);
  };

  const takeLine = (text) => {
    const { message, fault } = parsed(text);
    if (fault) writer.send(fault);
    else take(message);
  };

  try {
    for await (const { text, fault } of linesOf(input)) {
      if (fault) writer.send(fault);
      else if (text.trim() !== '') takeLine(text);
      await writer.settled();
    }
  } catch (error) {
    if (!writer.isGone()) report(`The input broke off (${error.code ?? error.name}).`);
  }
  const left = Array.from(running.values());
  for (const { stop } of left) stop.abort();
  await Promise.all(left.map(({ end }) => end));
  await writer.settled();
};
