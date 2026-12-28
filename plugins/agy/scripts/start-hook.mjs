// SPDX-License-Identifier: Apache-2.0
/** @file Refuses a start of agy that a subagent of Claude Code asks for, and an approval in a mode in which nothing may change. */

import { readFileSync } from 'node:fs';
import process from 'node:process';

const STDIN = 0;
// Claude Code refuses the call of a tool when its hook ends with this number, and shows the reason to the model.
const REFUSED = 2;
const START = 'mcp__plugin_agy_agy__start';
const CHANGING_MODES = Object.freeze(['default', 'acceptEdits', 'auto', 'dontAsk', 'bypassPermissions']);

const reasonAgainst = () => {
  try {
    const { agent_id: subagent, tool_name: tool, permission_mode: mode } = JSON.parse(readFileSync(STDIN, 'utf8'));
    // WHY: a start needs a notice that the user can see. Whether the message of a call by a subagent is ever shown was not observed, and the server cannot tell such a call from others.
    if (subagent !== undefined && subagent !== null) return 'A subagent cannot start agy, because the notice might not reach the user. Give the work back to the main conversation and let it start the task.';
    // WHY: the user of plan mode wants no changes for now, and the server never learns the mode.
    if (tool === START || CHANGING_MODES.includes(mode)) return null;
    return 'In plan mode, and in a mode that this version does not know, no task starts that may change something. Leave plan mode first, or submit the task with the right to read only.';
  } catch {
    return 'Who asks for this start could not be read, so it is refused. Try again from the main conversation.';
  }
};

const reason = reasonAgainst();
if (reason !== null) {
  process.stderr.write(`${reason}\n`);
  process.exitCode = REFUSED;
}
