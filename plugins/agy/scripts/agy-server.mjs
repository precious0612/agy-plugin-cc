// SPDX-License-Identifier: Apache-2.0
/** @file Starts the component as a local server for one client over its standard input and output. */

import { dirname } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { serve } from './lib/mcp-connection.mjs';
import { TOOLS, operate } from './lib/operations.mjs';
import { situationAt } from './lib/server-start.mjs';

const situation = situationAt({
  args: process.argv.slice(2),
  env: process.env,
  pluginRoot: dirname(dirname(fileURLToPath(import.meta.url))),
  user: process.getuid?.(),
  system: { platform: process.platform, arch: process.arch },
});

await serve({
  input: process.stdin,
  output: process.stdout,
  server: {
    info: { name: 'agy', title: 'Agy', version: situation.version },
    instructions: 'Hands tasks to the Google Antigravity CLI (agy). Call describe to learn what this installation can do, and check to learn what a request would get. Neither starts anything.',
    tools: TOOLS,
  },
  call: async (name, input) => operate(situation, name, input),
  report: (sentence) => process.stderr.write(`agy: ${sentence}\n`),
});
