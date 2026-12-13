// SPDX-License-Identifier: Apache-2.0
// Adapted from a reference plugin under the Apache License 2.0; see NOTICE. Changed for the agy plugin.
/** @file Launches one job: its folder, its records before the spawn, its live entry, its detached worker and its launch record. */

import { closeSync, mkdirSync, openSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import * as disclosure from './disclosure.mjs';
import { spawnDetached } from './process.mjs';
import { boundsInForce, startReapersFor } from './reaper.mjs';
import { addLive, listLive } from './state-live.mjs';
import { prune } from './state-prune.mjs';
import * as store from './state.mjs';

/** How often a launch without a ticket draws a new random part after a folder collision. */
export const ID_REDRAWS = 8;

/**
 * What the launcher needs to start one job.
 *
 * @typedef {object} LaunchRequest
 * @property {string} stateRoot - The opened and probed state root.
 * @property {{root: string, key: string}} workspace - The workspace of the job.
 * @property {object} request - The content of `request.json`; it holds the kind and the owning session id.
 * @property {{name: string, content: string}[]} assets - The PromptAsset copies, provenance markers removed.
 * @property {string} companionPath - The companion entry script that the worker runs.
 * @property {{name: string, content: string}[]} [files] - Further job-folder files that exist before the spawn, each created once, such as `message.txt` of a gate job.
 * @property {{from: string, name: string}[]} [moves] - Files that a rename moves into the job folder before the spawn, such as the pending handoff file of a seed job.
 */

/**
 * What a launch reports.
 *
 * A launch that spawned its worker names the worker pid. A ticketed launch whose job folder
 * already existed spawns no worker and reports the state that the folder records instead.
 *
 * @typedef {object} LaunchResult
 * @property {string} jobId - The job id; a ticketed launch keeps the ticket id.
 * @property {string} jobDir - The job folder.
 * @property {number | null} workerPid - The worker pid, or null when no worker started.
 * @property {{state: string, failureClass: string | null} | null} [recorded] - The state that an existing folder records, such as failed with `launch_failed` or cancelled; absent after a spawn.
 * @property {string | null} [firstRunNotice] - The first-run notice when this launch took the marker of the catalogue version; the caller prints it outside every delegate block.
 */

/**
 * The options of a launch beside its request and ticket.
 *
 * @typedef {object} LaunchOptions
 * @property {(kind: string) => string} [drawId] - Draws a job id for a launch without a ticket; the store's `newJobId` when absent.
 */

/**
 * Takes the first-run marker of the disclosure catalogue version and returns the first-run notice, or null when another call took it.
 *
 * Every launch path and the Stop entry use this exclusive create, so the notice shows once per
 * catalogue version and state root.
 *
 * @param {string} stateRoot - The opened state root.
 * @returns {string | null} The first-run notice for the winner, or null.
 * @throws {Error} When the notices folder or the marker cannot be written.
 */
export const takeFirstRunNotice = (stateRoot) => {
  mkdirSync(join(stateRoot, 'notices'), { recursive: true, mode: 0o700 });
  const marker = join(stateRoot, 'notices', `first-run-${disclosure.catalogueVersion()}.json`);
  return store.createExclusive(marker, { schemaVersion: store.SCHEMA_VERSION, at: new Date().toISOString() }) ? disclosure.text('first-run', {}).trim() : null;
};

const exclusiveDir = (dir) => {
  try {
    mkdirSync(dir, { mode: 0o700 });
    return true;
  } catch (error) {
    if (error.code === 'EEXIST') return false;
    throw error;
  }
};

/**
 * Creates the job folder of a launch without a ticket, drawing a new random part after each collision.
 *
 * @param {string} jobsDir - The jobs folder of the workspace.
 * @param {string} kind - The job kind.
 * @param {(kind: string) => string} drawId - The id draw.
 * @returns {{id: string, dir: string}} The job id and its folder.
 * @throws {Error} When every draw collides.
 */
const createJobFolder = (jobsDir, kind, drawId) => {
  const attempt = (redrawsLeft) => {
    const id = drawId(kind);
    const dir = join(jobsDir, id);
    if (exclusiveDir(dir)) return { id, dir };
    if (redrawsLeft === 0) throw new Error(`The job folder of ${id} exists, and ${ID_REDRAWS} new draws collided too.`);
    return attempt(redrawsLeft - 1);
  };
  return attempt(ID_REDRAWS);
};

/**
 * Reads the state that an existing job folder records, for a ticketed launch that lost the folder create.
 *
 * @param {string} dir - The job folder.
 * @returns {{state: string, failureClass: string | null}} The recorded state; a folder without records reads as queued.
 */
const recordedState = (dir) => {
  const reap = store.readRecord(join(dir, 'reap.json'));
  if (reap) return { state: reap.state, failureClass: reap.failureClass ?? null };
  const state = store.readRecord(join(dir, 'state.json'));
  return { state: state?.state ?? 'queued', failureClass: state?.failureClass ?? null };
};

/**
 * Runs the retention prune of the launched workspace and the state root, without failing the launch.
 *
 * The new job is queued and has its live entry, so the prune keeps its folder.
 *
 * @param {string} stateRoot - The opened state root.
 * @param {string} workspaceKey - The workspace of the launch.
 * @returns {void}
 */
const pruneAfterLaunch = (stateRoot, workspaceKey) => {
  try {
    prune(stateRoot, workspaceKey, Date.now());
  } catch {
    // WHY: the prune is housekeeping that the next launch, transfer call or setup repeats, and the worker already runs.
  }
};

const ticketFields = (ticket, request, createdAt) =>
  ticket
    ? {
        ticketId: ticket.jobId,
        mintedAt: ticket.mintedAt,
        profile: request.profile ?? ticket.request?.profile,
        followUp: request.followUp ?? ticket.followUp ?? null,
        createdAt,
      }
    : {};

/**
 * Launches one job and returns as soon as its worker runs.
 *
 * The launcher creates the job folder exclusively. Without a ticket a collision draws a new random
 * part, at most 8 times. With a ticket the job id is the ticket id, and a folder that exists means
 * that a reader, the reaper or the cancel handler handled the launch: the launcher spawns no
 * worker and reports the recorded state. After the folder create it writes `request.json`, the
 * assets and the queued `state.json`; a ticketed launch records the time of its folder create as
 * `createdAt` there, beside the minting time. It then creates the live entry, spawns the worker and writes
 * `launch.json` with the acknowledgment deadline. The worker runs detached with ignored stdin and
 * with `worker.log` as stdout and stderr, so an early crash keeps its message. A launch also starts
 * the reaper of its workspace when another live job there needs one.
 *
 * @param {LaunchRequest} launchRequest - What to launch.
 * @param {import('./state-tickets.mjs').Ticket | null} [ticket] - The consumed ticket of a rescue job, or null.
 * @param {LaunchOptions} [options] - The id draw.
 * @returns {LaunchResult} The job id, its folder and the worker pid, or the recorded state of an existing ticketed folder.
 * @throws {Error} When a record cannot be written, every id draw collides or the worker cannot be spawned.
 */
export const launch = ({ stateRoot, workspace, request, assets, companionPath, files = [], moves = [] }, ticket = null, { drawId = (kind) => store.newJobId(kind) } = {}) => {
  const limits = boundsInForce(request);
  const workspaceDir = store.ensureWorkspace(stateRoot, workspace);
  const jobsDir = join(workspaceDir, 'jobs');
  if (ticket) {
    const dir = join(jobsDir, ticket.jobId);
    if (!exclusiveDir(dir)) return { jobId: ticket.jobId, jobDir: dir, workerPid: null, recorded: recordedState(dir) };
  }
  const { id, dir } = ticket ? { id: ticket.jobId, dir: join(jobsDir, ticket.jobId) } : createJobFolder(jobsDir, request.kind, drawId);
  // WHY: a rescue job begins with its folder, not with its ticket, so its launch bound counts from this create and not from the minting.
  const createdAt = ticket ? new Date().toISOString() : request.createdAt;
  store.createExclusive(join(dir, 'request.json'), { ...request, jobId: id, ...ticketFields(ticket, request, createdAt) });
  mkdirSync(join(dir, 'assets'), { mode: 0o700 });
  assets.forEach((asset) => store.createExclusive(join(dir, 'assets', asset.name), asset.content));
  files.forEach((extra) => store.createExclusive(join(dir, extra.name), extra.content));
  moves.forEach((move) => renameSync(move.from, join(dir, move.name)));
  store.writeAtomic(join(dir, 'state.json'), {
    schemaVersion: store.SCHEMA_VERSION,
    jobId: id,
    kind: request.kind,
    sessionId: request.sessionId,
    workspaceKey: workspace.key,
    state: 'queued',
    phase: 'queued',
    createdAt,
    updatedAt: createdAt,
  });
  addLive(stateRoot, { jobId: id, workspaceKey: workspace.key, kind: request.kind, createdAt: new Date().toISOString() });
  const log = openSync(join(dir, 'worker.log'), 'a', 0o600);
  const worker = (() => {
    try {
      return spawnDetached(process.execPath, [companionPath, 'worker', '--state-root', stateRoot, '--job', id], {
        cwd: workspace.root,
        env: process.env,
        stdio: ['ignore', log, log],
      });
    } finally {
      closeSync(log);
    }
  })();
  // WHY: a failed spawn emits an error event later; the missing pid already reports it, so the event must not crash the launcher.
  worker.once('error', () => {});
  if (!worker.pid) throw new Error('The job worker did not start.');
  worker.unref();
  const spawnedAt = Date.now();
  store.createExclusive(join(dir, 'launch.json'), {
    schemaVersion: store.SCHEMA_VERSION,
    workerPid: worker.pid,
    spawnedAt: new Date(spawnedAt).toISOString(),
    ackDeadline: new Date(spawnedAt + limits.ackDeadlineMs).toISOString(),
  });
  const others = listLive(stateRoot).entries.filter((entry) => entry.workspaceKey === workspace.key && entry.jobId !== id);
  startReapersFor(stateRoot, others, 'launch', limits);
  pruneAfterLaunch(stateRoot, workspace.key);
  return { jobId: id, jobDir: dir, workerPid: worker.pid, firstRunNotice: takeFirstRunNotice(stateRoot) };
};
