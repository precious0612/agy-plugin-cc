// SPDX-License-Identifier: Apache-2.0
/** @file Removes from the state root what the retention rules name, and moves each folder aside before it deletes it. */

import { randomBytes } from 'node:crypto';
import { lstatSync, mkdirSync, readdirSync, renameSync, rmSync, unlinkSync } from 'node:fs';
import { basename, join, sep } from 'node:path';
import { jobView } from './job-control.mjs';
import { expired } from './retention.mjs';
import { pruneSessionFiles, readGate } from './state-gate.mjs';
import { listLeases } from './state-leases.mjs';
import { listLive } from './state-live.mjs';
import { jobFolderBytes, listTemporaries, readJobFiles } from './state.mjs';

const NUMBERED = /^(start|end)-(\d{1,15})\.json$/;
const LEDGER_NAME = /^(\d{1,15})\.json$/;
const SUSPENSION_NAME = /^suspended-(\d{1,15})\.json$/;

/**
 * What one prune removed and what it left for the next prune.
 *
 * @typedef {object} PruneReport
 * @property {import('./retention.mjs').Removal[]} removed - The removals that took effect.
 * @property {{path: string, reason: string}[]} skipped - The removals that failed, such as a trash rename that a held file blocked, and the rows that the prune could not judge.
 */

/**
 * The record readers of other owners that the prune consults; tests replace them with fixture readers.
 *
 * @typedef {object} PruneSources
 * @property {typeof listLive} listLive - Lists the live index.
 * @property {typeof listLeases} listLeases - Lists the leases of a workspace.
 * @property {typeof readGate} readGate - Reads `gate.json` of a workspace.
 * @property {typeof pruneSessionFiles} pruneSessionFiles - Removes the gate marks and states of a session beyond the newest two.
 */

/** @type {PruneSources} */
const DEFAULT_SOURCES = { listLive, listLeases, readGate, pruneSessionFiles };

const statOrNull = (path) => {
  try {
    return lstatSync(path);
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
    throw error;
  }
};

const entriesOf = (dir) => {
  try {
    return readdirSync(dir).filter((name) => !name.startsWith('.'));
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return [];
    throw error;
  }
};

// WHY: the prune never follows a link, so it lists only the plain files and folders that lstat reports.
const plainEntries = (dir, wantFolders) =>
  entriesOf(dir).flatMap((name) => {
    const path = join(dir, name);
    const stats = statOrNull(path);
    const fits = stats && (wantFolders ? stats.isDirectory() : stats.isFile());
    return fits ? [{ name, path, mtimeMs: stats.mtimeMs }] : [];
  });

const newestWrite = (dir) =>
  plainEntries(dir, false)
    .concat(plainEntries(dir, true).map((folder) => ({ mtimeMs: newestWrite(folder.path) })))
    .reduce((newest, entry) => Math.max(newest, entry.mtimeMs), statOrNull(dir)?.mtimeMs ?? 0);

const view = (fields) => ({ workspaceKey: null, series: null, order: 0, sizeBytes: null, pinned: false, ...fields });

const terminalMs = (files, source) => {
  const stamp = { state: files.state?.completedAt ?? files.state?.updatedAt, reap: files.reap?.at, result: files.result?.completedAt }[source];
  return Date.parse(stamp ?? '') || files.heartbeatMs || files.createdMs;
};

// WHY: a reaped job has no result.json, so the prune measures a terminal folder whose records hold no size.
const terminalSize = (files, path) => {
  const recorded = Number(files.result?.folderBytes);
  return Number.isFinite(recorded) && recorded > 0 ? recorded : jobFolderBytes(path);
};

const jobViews = (stateRoot, key, pins, sizeOnly) =>
  plainEntries(join(stateRoot, 'workspaces', key, 'jobs'), true).map(({ name, path }) => {
    const files = readJobFiles(path, name);
    const folded = jobView(files);
    return view({
      kind: folded.kind === 'gate' ? 'gate-job-folder' : 'job-folder',
      path,
      workspaceKey: key,
      sinceMs: folded.terminal ? terminalMs(files, folded.source) : files.createdMs,
      series: key,
      order: files.createdMs,
      sizeBytes: folded.terminal ? terminalSize(files, path) : null,
      // WHY: an unreadable record or an unknown live index could hide running processes.
      pinned: !folded.terminal || files.unreadable.length > 0 || !pins.known || pins.jobIds.has(name),
      sizeOnly,
    });
  });

const transferViews = (workspaceDir, key) => {
  const transfers = join(workspaceDir, 'transfers');
  const pending = plainEntries(join(transfers, 'pending'), false).map((file) => view({ kind: 'pending-file', path: file.path, workspaceKey: key, sinceMs: file.mtimeMs }));
  const consents = plainEntries(join(transfers, 'consents'), false).map((file) => view({ kind: 'consent', path: file.path, workspaceKey: key, sinceMs: file.mtimeMs }));
  const ledger = plainEntries(join(transfers, 'ledger'), true).flatMap((folder) => {
    const records = plainEntries(folder.path, false).filter((file) => LEDGER_NAME.test(file.name));
    const newest = records.reduce((latest, file) => Math.max(latest, file.mtimeMs), 0);
    return records.map((file) =>
      view({ kind: 'ledger-record', path: file.path, workspaceKey: key, sinceMs: newest, series: `${key}/${folder.name}`, order: Number(LEDGER_NAME.exec(file.name)[1]) }),
    );
  });
  return [...pending, ...consents, ...ledger];
};

const enabledMs = (stateRoot, key, sources) => {
  try {
    const read = sources.readGate(stateRoot, key);
    if (read.status === 'absent') return { known: true, ms: null };
    return read.status === 'valid' ? { known: true, ms: Date.parse(read.value.enabledAt ?? '') } : { known: false };
  } catch (error) {
    return { known: false, reason: error.message };
  }
};

const gateViews = (stateRoot, workspaceDir, key, sources) => {
  const gate = join(workspaceDir, 'gate');
  const folders = plainEntries(join(gate, 'sessions'), true).map((folder) =>
    view({ kind: 'gate-session-folder', path: folder.path, workspaceKey: key, sinceMs: newestWrite(folder.path) }),
  );
  const suspensions = plainEntries(gate, false).filter((file) => SUSPENSION_NAME.test(file.name));
  const enable = suspensions.length > 0 ? enabledMs(stateRoot, key, sources) : { known: true, ms: null };
  const detail = enable.reason ? ` (${enable.reason})` : '';
  const skipped = enable.known ? [] : [{ path: join(workspaceDir, 'gate.json'), reason: `gate state unreadable; suspensions kept${detail}` }];
  const suspensionViews = suspensions.map((file) =>
    view({ kind: 'gate-suspension', path: file.path, workspaceKey: key, sinceMs: file.mtimeMs, pinned: !enable.known || Number(SUSPENSION_NAME.exec(file.name)[1]) === enable.ms }),
  );
  return { views: [...folders, ...suspensionViews], skipped };
};

const trashViews = (trashDir, key) =>
  plainEntries(trashDir, true).map((folder) => view({ kind: 'trash-folder', path: folder.path, workspaceKey: key, sinceMs: folder.mtimeMs }));

const sessionViews = (stateRoot) =>
  plainEntries(join(stateRoot, 'sessions'), true).flatMap((folder) => {
    const records = plainEntries(folder.path, false);
    const numbered = records.flatMap((file) => {
      const match = NUMBERED.exec(file.name);
      return match ? [view({ kind: `${match[1]}-record`, path: file.path, sinceMs: file.mtimeMs, series: folder.name, order: Number(match[2]) })] : [];
    });
    // WHY: a deletion by the count rule refreshes the folder time, so only an empty folder takes its own time as its age base.
    const newest = records.length > 0 ? records.reduce((latest, file) => Math.max(latest, file.mtimeMs), 0) : folder.mtimeMs;
    return [view({ kind: 'session-folder', path: folder.path, sinceMs: newest }), ...numbered];
  });

const stateViews = (stateRoot) => [
  ...sessionViews(stateRoot),
  ...plainEntries(join(stateRoot, 'clear-halves'), false).map((file) => view({ kind: 'clear-half', path: file.path, sinceMs: file.mtimeMs })),
  ...trashViews(join(stateRoot, 'trash'), null),
  ...listTemporaries(stateRoot).map((file) => view({ kind: 'temporary-file', path: file.path, sinceMs: file.mtimeMs })),
];

const pinsOf = (stateRoot, keys, sources) => {
  try {
    const index = sources.listLive(stateRoot);
    // WHY: the name of a live entry is the job id, so an entry whose content cannot be read still names the job that it protects.
    const live = [...index.entries.map((entry) => entry.jobId), ...(index.invalid ?? []).map((entry) => basename(entry.name, '.json'))];
    const leases = [...keys.flatMap((key) => sources.listLeases(stateRoot, key)), ...sources.listLeases(stateRoot, null)];
    if (leases.some((lease) => lease.record === null)) throw new Error('a lease record is unreadable');
    const leased = leases.map((lease) => lease.record.jobId);
    return { known: true, jobIds: new Set([...live, ...leased].filter(Boolean)), skipped: [] };
  } catch (error) {
    const reason = `live index or leases unreadable; every job folder kept (${error.message})`;
    return { known: false, jobIds: new Set(), skipped: [{ path: join(stateRoot, 'live'), reason }] };
  }
};

const insideAny = (path, folders) => folders.some((folder) => path.startsWith(`${folder}${sep}`));

const trashDirOf = (stateRoot, target) =>
  target.workspaceKey === null ? join(stateRoot, 'trash') : join(stateRoot, 'workspaces', target.workspaceKey, 'trash');

const removeTree = (path) => {
  try {
    rmSync(path, { recursive: true });
    return null;
  } catch (error) {
    return error.code === 'ENOENT' ? null : error.code ?? error.message;
  }
};

const removeFile = (path) => {
  try {
    unlinkSync(path);
    return null;
  } catch (error) {
    return error.code ?? error.message;
  }
};

const applyRemoval = (stateRoot, removal, target) => {
  if (removal.action === 'trash') {
    const moved = pruneToTrash(removal.path, trashDirOf(stateRoot, target));
    if (!moved) return 'trash rename failed';
    // WHY: a deletion that stops halfway leaves only a trash folder, which no reader lists and the next prune removes.
    removeTree(moved);
    return null;
  }
  return removal.kind === 'trash-folder' ? removeTree(removal.path) : removeFile(removal.path);
};

const gateFileRemovals = (stateRoot, folder, sources) => {
  try {
    const removed = sources.pruneSessionFiles(stateRoot, folder.workspaceKey, basename(folder.path)).map((path) => ({
      kind: path.includes(`${sep}marks${sep}`) ? 'gate-mark' : 'gate-state',
      path,
      reason: 'count',
      action: 'delete',
    }));
    return { removed, skipped: [] };
  } catch (error) {
    return { removed: [], skipped: [{ path: folder.path, reason: `gate marks and states not pruned (${error.message})` }] };
  }
};

/**
 * Prunes the records of one workspace, or of every workspace, and the records of the state root itself.
 *
 * Launches, gate launches, transfer calls and setup run the prune. The count and age rows of job
 * folders, transfer files, gate files and trash folders apply to the named workspace, or to every
 * workspace for setup. The size bound reaches every terminal job folder of the state root, and the
 * rows of session folders, clear halves, the state trash and temporary files apply at every prune.
 * The prune never removes a job whose processes can still run, never follows a link and never
 * removes a record that another rule pins. A failed removal stays for the next prune.
 *
 * @param {string} stateRoot - The opened state root.
 * @param {string | null} workspaceKey - The workspace to prune; null prunes every workspace, as setup does.
 * @param {number} now - The clock of the prune in epoch milliseconds.
 * @param {Partial<PruneSources>} [sources] - Replacement record readers for tests; the owners' readers by default.
 * @returns {PruneReport} The removals and the skips.
 */
export const prune = (stateRoot, workspaceKey, now, sources = {}) => {
  const readers = { ...DEFAULT_SOURCES, ...sources };
  const allKeys = plainEntries(join(stateRoot, 'workspaces'), true).map((folder) => folder.name);
  const targetKeys = workspaceKey === null ? allKeys : allKeys.filter((key) => key === workspaceKey);
  const pins = pinsOf(stateRoot, allKeys, readers);
  const gates = targetKeys.map((key) => gateViews(stateRoot, join(stateRoot, 'workspaces', key), key, readers));
  const workspaceViews = targetKeys.flatMap((key, at) => {
    const dir = join(stateRoot, 'workspaces', key);
    return [...transferViews(dir, key), ...gates[at].views, ...trashViews(join(dir, 'trash'), key)];
  });
  const views = [
    ...allKeys.flatMap((key) => jobViews(stateRoot, key, pins, !targetKeys.includes(key))),
    ...workspaceViews,
    ...stateViews(stateRoot),
  ];
  const byPath = new Map(views.map((entry) => [entry.path, entry]));
  const removals = expired(views, now);
  const folders = removals.filter((removal) => removal.action === 'trash' || removal.kind === 'trash-folder').map((removal) => removal.path);
  const outcomes = removals
    .filter((removal) => !insideAny(removal.path, folders))
    .map((removal) => ({ removal, failure: applyRemoval(stateRoot, removal, byPath.get(removal.path)) }));
  const gateFiles = workspaceViews
    .filter((entry) => entry.kind === 'gate-session-folder' && !folders.includes(entry.path))
    .map((folder) => gateFileRemovals(stateRoot, folder, readers));
  return {
    removed: [...outcomes.filter((outcome) => !outcome.failure).map((outcome) => outcome.removal), ...gateFiles.flatMap((entry) => entry.removed)],
    skipped: [
      ...pins.skipped,
      ...gates.flatMap((entry) => entry.skipped),
      ...gateFiles.flatMap((entry) => entry.skipped),
      ...outcomes.filter((outcome) => outcome.failure).map((outcome) => ({ path: outcome.removal.path, reason: outcome.failure })),
    ],
  };
};

/**
 * Moves a folder into a trash folder with one rename, so a reader never sees half of it.
 *
 * The target name is `<folder name>-<8 hex>`. A rename that fails leaves the folder in place for
 * the next prune; another prune may have moved it first.
 *
 * @param {string} dir - The folder to move.
 * @param {string} trashDir - The trash folder on the same file system; the function creates it when it is missing.
 * @returns {string | null} The path inside the trash folder, or null when the rename failed.
 */
export const pruneToTrash = (dir, trashDir) => {
  const target = join(trashDir, `${basename(dir)}-${randomBytes(4).toString('hex')}`);
  try {
    mkdirSync(trashDir, { recursive: true, mode: 0o700 });
    renameSync(dir, target);
    return target;
  } catch {
    return null;
  }
};
