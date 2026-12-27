// SPDX-License-Identifier: Apache-2.0
/** @file Refuses a start of agy that a subagent of Claude Code asks for. */

import { readFileSync } from 'node:fs';
import process from 'node:process';

const STDIN = 0;
// Claude Code refuses the call of a tool when its hook ends with this number, and shows the reason to the model.
const REFUSED = 2;

// WHY: a start needs a notice that the user can see. Whether the message of a call by a subagent is ever shown was not observed, and the server cannot tell such a call from others.
const reasonAgainst = () => {
  try {
    const { agent_id: subagent } = JSON.parse(readFileSync(STDIN, 'utf8'));
    return subagent === undefined || subagent === null ? null : 'A subagent cannot start agy, because the notice might not reach the user. Give the work back to the main conversation and let it start the task.';
  } catch {
    return 'Who asks for this start could not be read, so it is refused. Try again from the main conversation.';
  }
};

const reason = reasonAgainst();
if (reason !== null) {
  process.stderr.write(`${reason}\n`);
  process.exitCode = REFUSED;
}
