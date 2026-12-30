// SPDX-License-Identifier: Apache-2.0
/** @file Runs the `transfer` handler in its own process with test ports: the checked reader of the fixtures and a launch that ends each seed job at once. */

import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { run } from '../../../plugins/agy/scripts/lib/handlers/transfer.mjs';
import { renderTransferResult } from '../../../plugins/agy/scripts/lib/render-transfer.mjs';
import { createExclusive } from '../../../plugins/agy/scripts/lib/state.mjs';
import { READER } from './F-fixtures.mjs';

let launched = 0;

/**
 * Creates the job folder with its request, performs the moves and records a completed seed with a stored rendering.
 *
 * @param {import('../../../plugins/agy/scripts/lib/launch.mjs').LaunchRequest} launchRequest - What to launch.
 * @returns {{jobId: string, jobDir: string, workerPid: number | null}} The job.
 */
const terminalLaunch = ({ stateRoot, workspace, request, moves = [] }) => {
  launched += 1;
  const jobId = `seed-cmd-${process.pid}-${launched}`;
  const jobDir = join(stateRoot, 'workspaces', workspace.key, 'jobs', jobId);
  mkdirSync(jobDir, { recursive: true });
  createExclusive(join(jobDir, 'request.json'), { ...request, jobId });
  moves.forEach((move) => renameSync(move.from, join(jobDir, move.name)));
  const at = new Date().toISOString();
  // WHY: F_DRIVER_RUNNING keeps the job running with this process as its live worker, so the wait ends at its slice.
  if (process.env.F_DRIVER_RUNNING) {
    writeFileSync(join(jobDir, 'state.json'), JSON.stringify({ schemaVersion: 1, jobId, kind: 'seed', state: 'running', phase: 'running', createdAt: at, updatedAt: at, worker: { pid: process.pid } }));
    writeFileSync(join(jobDir, 'launch.json'), JSON.stringify({ schemaVersion: 1, workerPid: process.pid, spawnedAt: at, ackDeadline: at }));
    // The handler reads the running job before yielding to the event loop.
    if (process.env.F_DRIVER_RUNNING === 'vanish') setImmediate(() => rmSync(jobDir, { recursive: true }));
    return { jobId, jobDir, workerPid: process.pid };
  }
  writeFileSync(join(jobDir, 'state.json'), JSON.stringify({ schemaVersion: 1, jobId, kind: 'seed', state: 'completed', phase: 'done', createdAt: at, updatedAt: at }));
  const outcome = { state: 'completed', failureClass: null };
  const renderInput = {
    form: 'seed',
    jobId,
    outcome: { ...outcome, schemaErrors: [] },
    conversationId: '00000000-0000-4000-8000-0000000000aa',
    agyVersion: '1.5.25',
    response: 'Seeded the conversation.',
    workspaceRoot: request.workspaceRoot,
    handoff: request.handoffSummary,
    ledger: { number: request.ledgerNumber + 1, created: true },
    superseded: null,
  };
  const rendered = renderTransferResult(renderInput, '0123456789abcdef');
  writeFileSync(join(jobDir, 'result.json'), JSON.stringify({ schemaVersion: 1, jobId, kind: 'seed', outcome, renderInput, rendered }));
  return { jobId, jobDir, workerPid: null };
};

const PORTS = Object.freeze({
  readChecked: READER.readChecked,
  launch: terminalLaunch,
  prune: () => ({ removed: [], skipped: [] }),
  readStartRecords: () => [],
});

process.exitCode = await run(JSON.parse(process.argv[2]), process.env, PORTS);
