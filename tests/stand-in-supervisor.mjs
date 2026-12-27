// SPDX-License-Identifier: Apache-2.0
/** @file Starts a supervisor for tests: the real one, with an isolation that isolates nothing and with short bounds, so that the stand-in agy can run on every host. */

import process from 'node:process';
import { spawnDetached } from '../plugins/agy/scripts/lib/process.mjs';
import { bounds } from '../plugins/agy/scripts/lib/supervision.mjs';
import { superviseInherited } from '../plugins/agy/scripts/lib/supervisor-entry.mjs';

const shorter = JSON.parse(process.env.STAND_IN_BOUNDS ?? '{}');
const refusal = process.env.STAND_IN_REFUSAL;

process.exitCode = await superviseInherited({
  isolation: {
    check: async () => (refusal ? { ok: false, code: refusal, reason: 'r', remedy: 'r' } : { ok: true }),
    launch: spawnDetached,
  },
  boundsFor: () => bounds('task', 'task-read-only', { platform: process.platform, shorter }),
});
