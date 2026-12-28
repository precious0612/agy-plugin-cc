// SPDX-License-Identifier: Apache-2.0
/** @file Starts a supervisor for tests: the real one, with an isolation that isolates nothing and with short bounds, so that the stand-in agy can run on every host. */

import process from 'node:process';
// WHY: what the others import takes the functions of the system as they are at that moment.
import './stand-in-list.mjs';
import { bounds } from '../plugins/agy/scripts/lib/supervision.mjs';
import { superviseInherited } from '../plugins/agy/scripts/lib/supervisor-entry.mjs';
import { STAND_IN } from './executor-stage.mjs';
import { OPEN } from './run-stage.mjs';

const shorter = JSON.parse(process.env.STAND_IN_BOUNDS ?? '{}');
const refusal = process.env.STAND_IN_REFUSAL;

process.exitCode = await superviseInherited({
  isolate: async () => (refusal ? { ok: false, code: refusal, reason: 'r', remedy: 'r' } : OPEN),
  boundsFor: () => bounds('read', { shorter }),
  batch: { confinement: STAND_IN },
});
