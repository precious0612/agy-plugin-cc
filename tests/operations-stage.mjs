// SPDX-License-Identifier: Apache-2.0
/** @file Opens the operations of an installation inside the test, with the stand-in agy behind the real start point, and plays their caller. */

import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { connect } from '../plugins/agy/examples/client.mjs';
import { serve } from '../plugins/agy/scripts/lib/mcp-connection.mjs';
import { TOOLS, openOperations } from '../plugins/agy/scripts/lib/operations.mjs';
import { NO_RIGHTS } from '../plugins/agy/scripts/lib/rights.mjs';
import { answering } from './run-stage.mjs';
import { installationAt, situationOf } from './start-stage.mjs';

/**
 * Builds a request as a caller would send it.
 *
 * @param {object} [fields] - The fields that differ from a plain text task without an id.
 * @returns {object} The request.
 */
export const asked = (fields = {}) => ({ protocol: 1, text: 'Say hello.', ...fields });

/**
 * Writes a stand-in agy that takes the text, confirms it and gives an answer.
 *
 * @param {string} response - The code of the answer; `text` holds the text and `argv` the arguments.
 * @param {string} [before] - Code that runs between the confirmation and the answer.
 * @returns {string} The script.
 */
export const replying = (response, before = '') => answering(`first(); process.stdin.once('data', async (data) => {
  const text = JSON.parse(data).message.content;
  emit({ event: 'step_update', step_update: { step_index: 0, state: 'DONE', step_type: 'user_input' } });
  ${before}
  emit({ event: 'result', result: { status: 'SUCCESS', num_turns: 1, response: ${response} } });
  process.stdout.write('', () => process.exit(0));
});`);

// The installation of a place as a file of the administrator would describe it, which no test can write.
const allowing = (place, standing) => {
  const { binding } = situationOf(place);
  return { binding: { ...binding, instance: { ...binding.instance, policy: { ...binding.instance.policy, trusted: true, standing: { ...NO_RIGHTS, ...standing } } } } };
};

/**
 * Opens the operations of an installation that is there.
 *
 * @param {object} place - The place.
 * @param {object | null} [standing] - The rights that a protected policy grants without a question, or null for an installation without such a policy.
 * @returns {object} The caller: `call` carries out an operation, `submit` starts a task, `through` also waits for its end, `said` holds the notices, `told` holds the lines about the progress,`open` starts another server for the same installation, and `connected` gives a client over a connection.
 */
export const callerAt = (place, standing = null) => {
  const [said, told] = [[], []];
  const say = async (text) => { said.push(text); return true; };
  const tell = async (text) => { told.push(text); return true; };
  const operating = ({ situation = {}, ...port } = {}) => openOperations({ ...situationOf(place), ...(standing === null ? {} : allowing(place, standing)), ...situation }, { env: place.env, spawn: place.supervisor, ...port });
  const open = (port) => {
    const operate = operating(port);
    return (name, input, around = {}) => operate(name, input, { say: ['start', 'approve'].includes(name) ? say : tell, signal: new AbortController().signal, ...around });
  };
  const call = open();
  const submit = (fields, around) => call('start', { request: asked(fields) }, around);
  const through = async (fields) => {
    const started = await submit(fields);
    assert.equal(started.ok, true, `${started.code}: ${started.reason}`);
    return call('wait', { task: started.task, seconds: 60 });
  };
  const connected = (port) => {
    const [input, output] = [new PassThrough(), new PassThrough()];
    const [notices, progress, reports, raw] = [[], [], [], []];
    output.on('data', (chunk) => raw.push(chunk));
    const end = serve({ input, output, server: { info: { name: 'agy', title: 'Agy', version: '1' }, instructions: '', tools: TOOLS }, call: operating(port), report: (sentence) => reports.push(sentence) });
    const client = connect({ input: output, output: input, onNotice: (text) => notices.push(text), onProgress: (text) => progress.push(text) });
    return { ...client, notices, progress, reports, end, written: () => Buffer.concat(raw).toString('utf8'), breakOff: () => { input.destroy(); output.destroy(); } };
  };
  return { said, told, say, open, call, submit, through, connected };
};

/**
 * Opens the operations of a new installation whose caller shows each notice.
 *
 * @param {import('node:test').TestContext} t - The test.
 * @param {object} [options] - What differs, as `installationAt` takes it, and the `standing` rights of a protected policy.
 * @returns {object} The place together with its caller, as `callerAt` gives it.
 */
export const served = (t, { instance = {}, standing = null, ...options } = {}) => {
  const place = installationAt(t, { instance: { showsNotices: true, ...instance }, ...options });
  return { ...place, ...callerAt(place, standing) };
};
