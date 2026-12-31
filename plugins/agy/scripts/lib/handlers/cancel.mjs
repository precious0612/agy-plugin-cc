// SPDX-License-Identifier: Apache-2.0
/** @file Handles the `cancel` subcommand: selects one job or ticket of the lineage and runs the cancel chain. */

import { join } from 'node:path';
import { parseRawArguments } from '../args.mjs';
import { pidAlive } from '../process.mjs';
import { renderCancel } from '../render-cancel.mjs';
import { revokeTicket } from '../state-tickets.mjs';
import { SCHEMA_VERSION, createExclusive, createReapedJob, createTerminal } from '../state.mjs';
import { gateLaunch } from '../launch-gate.mjs';
import { COMMON_VALUES, delay, fail, rawArgumentsOf, report, usageError } from './cli-contract.mjs';
import { PROVIDERS, callOf, detailEntry, jobJson, readViews, withNotices } from './status.mjs';

/** The argv grammar of `cancel`. */
export const grammar = Object.freeze({ values: COMMON_VALUES, flags: ['json'] });

/** The grammar of the raw `/agy:cancel` arguments: one optional job id or prefix. */
export const rawGrammar = Object.freeze({ flags: ['json'], positionals: 1 });

/**
 * The view providers plus the writes and probes of the cancel chain.
 *
 * @typedef {import('./status.mjs').ViewProviders & {
 *   revokeTicket: (root: string, workspaceKey: string, jobId: string) => {ok: true} | {ok: false, reason: 'consumed' | 'revoked' | 'missing'},
 *   createReapedJob: (workspaceDir: string, jobId: string, request: object, reap: import('../job-control.mjs').ReapRecord) => boolean,
 *   createReap: (dir: string, record: import('../job-control.mjs').ReapRecord) => boolean,
 *   createCancel: (dir: string, record: import('../job-control.mjs').CancelRecord) => boolean,
 *   workerAlive: (pid: number) => boolean,
 *   ackWaitMs: number,
 * }} CancelProviders
 */

/** The providers of the cancel chain, wired to the packages that own them. */
export const CANCEL_PROVIDERS = Object.freeze({
  ...PROVIDERS,
  revokeTicket: (root, key, jobId) => revokeTicket(root, key, jobId),
  createReapedJob: (workspaceDir, jobId, request, reap) => createReapedJob(workspaceDir, jobId, request, reap),
  createReap: (dir, record) => createTerminal(join(dir, 'reap.json'), record),
  createCancel: (dir, record) => createExclusive(join(dir, 'cancel.json'), record),
  workerAlive: (pid) => pidAlive(pid),
  ackWaitMs: 2000,
});

const ACK_POLL_MS = 100;
const READ_ONLY = Object.freeze({ write: false, identityRead: false });

const cancelRecord = (sessionId) => ({ schemaVersion: SCHEMA_VERSION, requestedAt: new Date().toISOString(), requestedBy: sessionId });

const cancelledReap = (workerPid) => ({
  schemaVersion: SCHEMA_VERSION,
  state: 'cancelled',
  failureClass: null,
  at: new Date().toISOString(),
  evidence: { writer: 'cancel', workerPid, workerAlive: false },
});

const waitForAcknowledgment = async (entry, providers, startedMs) => {
  const observation = providers.observe(entry.dir, entry.id, READ_ONLY);
  const acknowledged = observation.view.terminal || Boolean(observation.records.state?.cancelAcknowledgedAt);
  if (acknowledged || Date.now() - startedMs >= providers.ackWaitMs) return { acknowledged, observation };
  await delay(ACK_POLL_MS);
  return waitForAcknowledgment(entry, providers, startedMs);
};

const cancelJob = async (root, call, entry, providers) => {
  const { view, records } = entry.observation;
  if (view.terminal) return { path: records.cancel ? 'repeated' : 'finished', entry };
  if (!providers.createCancel(entry.dir, cancelRecord(call.sessionId))) {
    return { path: 'repeated', entry: { ...entry, observation: providers.observe(entry.dir, entry.id, READ_ONLY) } };
  }
  const startReaper = () => providers.startReaper(root, call.workspaceKey, entry.id);
  if (view.workerPid !== null && !providers.workerAlive(view.workerPid)) {
    try {
      const current = providers.observe(entry.dir, entry.id, READ_ONLY);
      // INVARIANT: an outcome stored before the worker exited must stand, even if an unreadable file could hide it.
      if (!current.view.terminal && current.records.unreadable.length === 0) providers.createReap(entry.dir, cancelledReap(view.workerPid));
    } catch (error) {
      try {
        startReaper();
      } catch {
        // WHY: the first error explains why cancel could not check or record the outcome, even if cleanup also failed to start.
      }
      throw error;
    }
    startReaper();
    return { path: 'requested', entry: { ...entry, observation: providers.observe(entry.dir, entry.id, READ_ONLY) } };
  }
  const waited = await waitForAcknowledgment(entry, providers, Date.now());
  if (!waited.acknowledged) startReaper();
  return { path: 'requested', entry: { ...entry, observation: waited.observation } };
};

const ticketRequest = (entry, view, call) => ({
  ...entry.observation.records.request,
  jobId: view.id,
  kind: 'task',
  sessionId: view.sessionId,
  workspaceKey: call.workspaceKey,
  // WHY: the job begins with the folder that this cancel creates, so a reader between its writes counts the launch bound from now and not from the minting.
  createdAt: new Date().toISOString(),
});

const cancelTicket = async (root, call, entry, providers) => {
  const { view } = entry.observation;
  const workspaceDir = join(root, 'workspaces', call.workspaceKey);
  if (view.state !== 'launching') {
    const revoked = providers.revokeTicket(root, call.workspaceKey, view.id);
    if (revoked.ok || revoked.reason === 'revoked') return { path: 'revoked', entry };
    if (revoked.reason === 'missing') return { error: usageError(`No job ${view.id} exists.`) };
  }
  if (providers.createReapedJob(workspaceDir, view.id, ticketRequest(entry, view, call), cancelledReap(null))) {
    const dir = join(workspaceDir, 'jobs', view.id);
    return { path: 'requested', entry: { id: view.id, dir, observation: providers.observe(dir, view.id, READ_ONLY) } };
  }
  // WHY: a failed folder create means that the launcher created the folder first, so the job path takes over.
  const dir = join(workspaceDir, 'jobs', view.id);
  return cancelJob(root, call, { id: view.id, dir, observation: providers.observe(dir, view.id, READ_ONLY) }, providers);
};

/**
 * Runs `cancel`: revokes a pending ticket, or writes the cancel record, waits for the acknowledgment and starts the reaper when needed.
 *
 * Without a job id the call reads every listed folder with a live entry before the bounded scan
 * and takes the only active job or pending ticket of the session lineage. An exact id reaches every
 * session of the workspace, a prefix only the lineage. Matching folders are read outside the scan
 * bounds.
 *
 * For an open job the call writes `cancel.json` first, so the request survives a failed stop. When the
 * recorded worker is gone, the call reads the job again and writes a cancelled `reap.json` only
 * if the job is still open and no file is unreadable. It starts the reaper even if that read or
 * write fails. A worker that does not acknowledge within 2 s hands the stop to the reaper.
 * A root that refuses a write stops the call with `sandbox_retry` before any record.
 *
 * @param {Record<string, string | boolean>} options - The parsed argv options.
 * @param {Record<string, string | undefined>} env - The environment of the call.
 * @param {CancelProviders} [providers] - The providers of the cancel chain.
 * @returns {Promise<number>} The exit status.
 * @throws {Error} When the state scan, cancel chain or a provider fails unexpectedly.
 */
export const run = async (options, env, providers = CANCEL_PROVIDERS) => {
  const startedMs = Date.now();
  const raw = rawArgumentsOf(options, env);
  if (raw.error) return fail(Boolean(options.json), raw.error);
  const parsed = parseRawArguments(raw.text, rawGrammar);
  if (!parsed.ok) return fail(Boolean(options.json), parsed.error);
  const json = Boolean(options.json || parsed.value.options.json);
  const [reference = null] = parsed.value.positionals;
  const referenceError = reference ? providers.checkReference(reference) : null;
  if (referenceError) return fail(json, referenceError);
  const gate = await gateLaunch('cancel', options, env, { spawnsAgy: false });
  if (!gate.verdict.ok) return fail(json, gate.verdict.error);
  const opened = { root: gate.root };
  // WHY: the selection scan writes no reap.json, so a dead worker's record names cancelled once the cancel record exists.
  const call = callOf(options, env, startedMs, false, reference, reference === null);
  const scan = await readViews(opened.root, call, providers);
  const target = providers.cancelTarget(scan.views, scan.lineage, reference);
  if (!target.ok) return fail(json, target.error);
  const entry = scan.entries.get(target.view.id);
  const outcome = target.view.source === 'ticket' ? await cancelTicket(opened.root, call, entry, providers) : await cancelJob(opened.root, call, entry, providers);
  if (outcome.error) return fail(json, outcome.error);
  const detailed = withNotices(detailEntry(outcome.entry, scan, call, providers), target.notices);
  const view = { ...detailed, cancelPath: outcome.path, kindLabel: detailed.detail.kindLabel };
  return report(json, { ok: true, job: jobJson(view), cancelPath: outcome.path }, renderCancel(view));
};
