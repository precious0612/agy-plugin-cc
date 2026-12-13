// SPDX-License-Identifier: Apache-2.0
/** @file Names the records and folders of the state root that the retention bounds expire, without effects. */

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

/** The bound of the recorded folder size of every terminal job folder of the state root, in bytes. */
export const JOB_FOLDER_SIZE_BOUND = 512 * 1024 * 1024;

/**
 * The kinds of records and folders that the prune can remove; each kind has one retention row.
 *
 * Job folders keep the newest 50 per workspace for at most 30 days after the terminal state, and gate
 * job folders the newest 20 for at most 7 days. All terminal job folders of the state root stay within
 * 512 MiB. Pending files last 30 min and consents 30 days. Ledger records keep the newest two per key
 * for at most 90 days. Gate marks and gate states keep the newest two per session, and a gate session
 * folder lasts 7 days after its last write. A suspension of an earlier enable time goes at the next
 * prune. Session folders last 30 days after their newest record and keep the newest 8 start and 8 end
 * records. Clear halves last 1 h. Trash folders go at the next prune, and temporary files at the next
 * prune after at least 1 h.
 *
 * @typedef {'job-folder' | 'gate-job-folder' | 'pending-file' | 'consent' | 'ledger-record' | 'gate-session-folder' | 'gate-mark' | 'gate-state' | 'gate-suspension' | 'session-folder' | 'start-record' | 'end-record' | 'clear-half' | 'trash-folder' | 'temporary-file'} RemovalKind
 */

/**
 * One record or folder of the state root, as the prune found it.
 *
 * @typedef {object} RetentionView
 * @property {RemovalKind} kind - The retention row that applies.
 * @property {string} path - The absolute path.
 * @property {string | null} workspaceKey - The workspace of the record; null for the records of the state root itself.
 * @property {number} sinceMs - The start of its period in epoch milliseconds: the terminal time of a job, the last write of a gate session folder, the newest record of a session folder or a ledger key, else the write time.
 * @property {string | null} series - The group whose newest members a count bound keeps, such as the workspace for job folders, the ledger key or the session; null when no count bound applies.
 * @property {number} order - The position inside its series; a larger value is newer.
 * @property {number | null} sizeBytes - The size of a terminal job folder: the size that `result.json` records, or the measured size when no record holds one; null otherwise.
 * @property {boolean} pinned - Whether a rule keeps it whatever its age, count and size: a non-terminal job, a job with a live entry or a lease, or the suspension of the current enable time.
 * @property {boolean} [sizeOnly] - Whether only the size bound reaches it: a job folder of a workspace that this prune does not name.
 */

/**
 * One removal that the retention rules name.
 *
 * @typedef {object} Removal
 * @property {RemovalKind} kind - The retention row that expired it.
 * @property {string} path - The absolute path.
 * @property {'age' | 'count' | 'size' | 'next-prune'} reason - The bound that expired it.
 * @property {'trash' | 'delete'} action - Trash for a folder that readers list: one rename into a trash folder, then deletion. Delete for a file or a trash folder.
 */

/**
 * The retention row of each kind: the age bound, the count bound per series, the next-prune rule and the removal action.
 *
 * @type {Readonly<Record<RemovalKind, {ageMs?: number, count?: number, nextPrune?: boolean, action: 'trash' | 'delete'}>>}
 */
export const RETENTION_ROWS = Object.freeze({
  'job-folder': { ageMs: 30 * DAY_MS, count: 50, action: 'trash' },
  'gate-job-folder': { ageMs: 7 * DAY_MS, count: 20, action: 'trash' },
  'pending-file': { ageMs: 30 * MINUTE_MS, action: 'delete' },
  consent: { ageMs: 30 * DAY_MS, action: 'delete' },
  'ledger-record': { ageMs: 90 * DAY_MS, count: 2, action: 'delete' },
  'gate-session-folder': { ageMs: 7 * DAY_MS, action: 'trash' },
  'gate-mark': { count: 2, action: 'delete' },
  'gate-state': { count: 2, action: 'delete' },
  'gate-suspension': { nextPrune: true, action: 'delete' },
  'session-folder': { ageMs: 30 * DAY_MS, action: 'trash' },
  'start-record': { count: 8, action: 'delete' },
  'end-record': { count: 8, action: 'delete' },
  'clear-half': { ageMs: HOUR_MS, action: 'delete' },
  'trash-folder': { nextPrune: true, action: 'delete' },
  'temporary-file': { ageMs: HOUR_MS, action: 'delete' },
});

const JOB_KINDS = new Set(['job-folder', 'gate-job-folder']);

const removal = (view, reason) => ({ kind: view.kind, path: view.path, reason, action: RETENTION_ROWS[view.kind].action });

const reasonByAgeOrRule = (view, now) => {
  const row = RETENTION_ROWS[view.kind];
  if (view.sizeOnly) return null;
  if (row.nextPrune) return 'next-prune';
  return row.ageMs !== undefined && now - view.sinceMs > row.ageMs ? 'age' : null;
};

const seriesKey = (view) => `${view.kind}\u0000${view.series ?? ''}`;

// WHY: pinned members keep their rank, so a pinned old job still holds one of the newest places it occupies.
const beyondCount = (views) => {
  const groups = Map.groupBy(
    views.filter((view) => RETENTION_ROWS[view.kind].count !== undefined && view.series !== null && !view.sizeOnly),
    seriesKey,
  );
  return new Set(
    [...groups.values()].flatMap((members) =>
      members
        .toSorted((left, right) => right.order - left.order)
        .slice(RETENTION_ROWS[members[0].kind].count)
        .map((view) => view.path),
    ),
  );
};

const oversized = (views, removedPaths) => {
  const terminal = views.filter((view) => JOB_KINDS.has(view.kind) && view.sizeBytes !== null && !removedPaths.has(view.path));
  const total = terminal.reduce((sum, view) => sum + view.sizeBytes, 0);
  const oldestFirst = terminal.filter((view) => !view.pinned).toSorted((left, right) => left.sinceMs - right.sinceMs);
  return oldestFirst.reduce(
    (state, view) => (state.total > JOB_FOLDER_SIZE_BOUND ? { total: state.total - view.sizeBytes, paths: [...state.paths, view] } : state),
    { total, paths: [] },
  ).paths;
};

/**
 * Names every record and folder that a retention bound expires.
 *
 * A pinned view never expires. The age and next-prune rules apply first, then the count bound of
 * each series, then the size bound, which removes the oldest unpinned terminal job folders of the
 * state root until the recorded sizes of the rest fit 512 MiB. A view marked `sizeOnly` meets the
 * size bound alone.
 *
 * @param {RetentionView[]} views - The records and folders that the prune found.
 * @param {number} now - The clock of the prune in epoch milliseconds.
 * @returns {Removal[]} The removals, oldest first, so the folders of the oldest jobs go first.
 */
export const expired = (views, now) => {
  const counted = beyondCount(views);
  const firstPass = views
    .filter((view) => !view.pinned)
    .flatMap((view) => {
      const reason = reasonByAgeOrRule(view, now) ?? (counted.has(view.path) ? 'count' : null);
      return reason ? [{ view, reason }] : [];
    });
  const removedPaths = new Set(firstPass.map(({ view }) => view.path));
  const bySize = oversized(views, removedPaths).map((view) => ({ view, reason: 'size' }));
  return [...firstPass, ...bySize]
    .toSorted((left, right) => left.view.sinceMs - right.view.sinceMs)
    .map(({ view, reason }) => removal(view, reason));
};
