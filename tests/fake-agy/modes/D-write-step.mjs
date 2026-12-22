// SPDX-License-Identifier: Apache-2.0
/** @file Fake agy mode that writes one real file in its working folder through a write step that reaches DONE. */

import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

const DEFAULT_CONVERSATION_ID = '00000000-0000-4000-8000-0000000000d1';

/**
 * Runs one print-mode turn that writes FAKE_AGY_WRITE_FILE (default `agy-written.txt`) with FAKE_AGY_WRITE_TEXT.
 *
 * The file write happens between the ACTIVE and the DONE event of the write step, so a reader of
 * the DONE event finds the written content. `--version` falls through to the default behaviour.
 *
 * @param {{argv: string[], env: Record<string, string | undefined>, helpers: object}} context - The fake-agy context.
 * @returns {Promise<number | undefined>} The exit code, or undefined to fall through.
 */
export const run = async ({ argv, env, helpers }) => {
  if (argv.includes('--version')) return undefined;
  const conversationId = helpers.flagValue(argv, '--conversation') ?? env.FAKE_AGY_CONVERSATION_ID ?? DEFAULT_CONVERSATION_ID;
  const cwd = process.cwd();
  const name = env.FAKE_AGY_WRITE_FILE ?? 'agy-written.txt';
  const target = join(cwd, name);
  const step = (index, state, fields) => helpers.writeLine({ event: 'step_update', step_update: { conversation_id: conversationId, step_index: index, state, ...fields } });
  helpers.writeLine({ event: 'init', conversation_id: conversationId, init: { cwd, permission_mode: env.FAKE_AGY_PERMISSION_MODE ?? 'proceed-in-sandbox' } });
  const stdin = await helpers.readStdin();
  helpers.record({ kind: 'stream', argv, cwd, stdin });
  step(0, 'DONE', { step_type: 'user_input' });
  const toolInfo = { name: 'write_file', parameters: { TargetFile: target } };
  step(1, 'ACTIVE', { step_type: 'tool', tool_name: 'write_file', tool_info: toolInfo });
  writeFileSync(target, env.FAKE_AGY_WRITE_TEXT ?? 'written by the fake agy\n');
  step(1, 'DONE', { step_type: 'tool', tool_name: 'write_file', tool_info: { ...toolInfo, output: 'Created file' } });
  helpers.writeLine({ event: 'result', result: { conversation_id: conversationId, status: 'SUCCESS', response: `Wrote ${name}.` } });
  return 0;
};
