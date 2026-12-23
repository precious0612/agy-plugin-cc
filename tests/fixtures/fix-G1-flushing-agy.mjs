#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
/**
 * @file Stands in for agy in the runtime tests whose output exceeds a pipe buffer, and exits only after both pipes flushed.
 *
 * `FIX_G1_SCENARIO` names a scenario file in the fake-agy fixture form: a `stream` of events, a
 * `stderr` text and an `exit` code. The init events go out first, then the fake reads stdin to its
 * end, then the other events and the stderr text follow.
 * `FIX_G1_APPEND_PATH`, when set, names a workspace file to append one comment line to after stdin ends.
 */

import { appendFileSync, readFileSync } from 'node:fs';
import process from 'node:process';

const CONVERSATION_ID = '00000000-0000-4000-8000-000000000001';

const fill = (value) => {
  if (typeof value === 'string') return value.replaceAll('${CWD}', process.cwd()).replaceAll('${CONVERSATION_ID}', CONVERSATION_ID);
  if (Array.isArray(value)) return value.map(fill);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([name, item]) => [name, fill(item)]));
  return value;
};

// WHY: a pipe write is asynchronous on macOS, so an exit before the write callback would cut the output at the pipe buffer.
const written = (stream, text) => new Promise((resolve) => (text ? stream.write(text, resolve) : resolve()));

const readAll = () =>
  new Promise((resolve) => {
    process.stdin.on('data', () => {});
    process.stdin.on('end', resolve);
    process.stdin.on('error', resolve);
  });

const main = async () => {
  if (process.argv.includes('--version')) {
    await written(process.stdout, '1.5.25\n');
    return 0;
  }
  const scenario = JSON.parse(readFileSync(process.env.FIX_G1_SCENARIO, 'utf8'));
  const lines = scenario.stream.map((event) => `${JSON.stringify(fill(event))}\n`);
  const leading = scenario.stream.findIndex((event) => event.event !== 'init');
  const split = leading === -1 ? lines.length : leading;
  await written(process.stdout, lines.slice(0, split).join(''));
  await readAll();
  const appendPath = process.env.FIX_G1_APPEND_PATH;
  if (appendPath) appendFileSync(appendPath, '// Changed during the rescue.\n');
  await written(process.stdout, lines.slice(split).join(''));
  await written(process.stderr, scenario.stderr ?? '');
  return scenario.exit ?? 0;
};

main().then((code) => process.exit(code));
