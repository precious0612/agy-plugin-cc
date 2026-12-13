// SPDX-License-Identifier: Apache-2.0
/** @file Decides the /clear pairing and the session lineage that bounds every selection without a job id, without effects. */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CANONICAL_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const BASE36_TIME = /^[0-9a-z]{1,11}$/;

/** The time window within which two clear halves of one host process can pair, in milliseconds. */
export const PAIR_WINDOW_MS = 10_000;

/** The most predecessor pairs that a lineage and a lineage snapshot keep. */
export const LINEAGE_LIMIT = 32;

/**
 * One predecessor of a session with its bound.
 *
 * @typedef {object} LineagePair
 * @property {string} sessionId - The predecessor session id, a lowercase UUID.
 * @property {number} boundMs - The clear time of that predecessor in epoch milliseconds; its jobs count only when created before it.
 */

/**
 * The session lineage of a call: the calling session without a bound, and the sessions that /clear replaced before it, each with its bound.
 *
 * @typedef {object} Lineage
 * @property {string | null} sessionId - The calling session id, a lowercase UUID; null without a valid session id, which makes the lineage empty.
 * @property {LineagePair[]} predecessors - The predecessors, newest first, at most 32.
 */

/**
 * The answer of the pairing rule for one clear half.
 *
 * @typedef {object} Pairing
 * @property {import('./state-sessions.mjs').HalfEntry | null} partner - The half to claim, or null when no link may form.
 * @property {'paired' | 'no_candidate' | 'several_candidates' | 'overlapping_clear'} reason - Why the rule paired or declined.
 */

/**
 * The relation of a job's owner to the viewing session.
 *
 * @typedef {'this' | 'linked' | 'other' | 'none'} OwnerRelation
 */

/**
 * Returns the canonical form of a session id: a UUID in lowercase.
 *
 * The plugin accepts a UUID in either case. Any other value counts as no session.
 *
 * @param {unknown} value - The session id from `--session`, CLAUDE_CODE_SESSION_ID or a hook input.
 * @returns {string | null} The lowercase UUID, or null for any other value.
 */
export const canonicalSessionId = (value) => (typeof value === 'string' && UUID.test(value) ? value.toLowerCase() : null);

/**
 * Reads the creation time from a job id `<prefix>-<time>-<random>`.
 *
 * The time is the second-to-last hyphen field, so a prefix that holds a hyphen still parses.
 *
 * @param {string} jobId - The job id.
 * @returns {number | null} The creation time in epoch milliseconds, or null when the id holds no base-36 time.
 */
export const jobTimeMs = (jobId) => {
  const parts = typeof jobId === 'string' ? jobId.split('-') : [];
  const time = parts.length >= 3 ? parts.at(-2) : '';
  const value = BASE36_TIME.test(time) ? Number.parseInt(time, 36) : Number.NaN;
  return Number.isSafeInteger(value) ? value : null;
};

const withinWindow = (own, now) => (half) => Math.abs(half.atMs - own.atMs) <= PAIR_WINDOW_MS && half.atMs <= now;

/**
 * Chooses the partner of a clear half, or declines when a link could be wrong.
 *
 * A candidate is an unclaimed half of the opposite side with the same host process id, another
 * session id and a time within 10 s of the own half. The rule pairs only when exactly one candidate
 * exists and no other unclaimed half of the own side lies within 10 s. A missing link hides no job,
 * while a wrong link could widen a cancel without an id.
 *
 * @param {import('./state-sessions.mjs').HalfEntry} own - The half that the calling entry created.
 * @param {import('./state-sessions.mjs').HalfEntry[]} halves - The listed halves of the state root.
 * @param {number} now - The clock of the entry in epoch milliseconds; a half stamped after it never pairs.
 * @returns {Pairing} The partner to claim, or the reason for no link.
 */
export const pair = (own, halves, now) => {
  const near = withinWindow(own, now);
  const open = halves.filter((half) => !half.claimed && half.hostPid === own.hostPid && near(half));
  const candidates = open.filter((half) => half.side !== own.side && half.sessionId !== own.sessionId);
  const rivals = open.filter((half) => half.side === own.side && half.name !== own.name);
  if (candidates.length === 0) return { partner: null, reason: 'no_candidate' };
  if (candidates.length > 1) return { partner: null, reason: 'several_candidates' };
  if (rivals.length > 0) return { partner: null, reason: 'overlapping_clear' };
  return { partner: candidates[0], reason: 'paired' };
};

const isPair = (value) =>
  typeof value === 'object' && value !== null && CANONICAL_UUID.test(String(value.sessionId)) && Number.isFinite(value.boundMs);

// WHY: an older predecessor can never count jobs after the clear of a newer one, so each bound is capped by the bound before it.
const boundedChain = (calling, pairs) =>
  pairs.reduce(
    (chain, next) => {
      if (chain.stopped || chain.pairs.length >= LINEAGE_LIMIT) return chain;
      if (!isPair(next) || next.sessionId === calling || chain.pairs.some((kept) => kept.sessionId === next.sessionId)) return { ...chain, stopped: true };
      const ceiling = chain.pairs.at(-1)?.boundMs ?? Number.POSITIVE_INFINITY;
      return { ...chain, pairs: [...chain.pairs, { sessionId: next.sessionId, boundMs: Math.min(next.boundMs, ceiling) }] };
    },
    { pairs: [], stopped: false },
  ).pairs;

const pairsOf = (link) => [
  { sessionId: link.predecessorId, boundMs: link.clearedAtMs },
  ...(Array.isArray(link.lineage) ? link.lineage.filter((entry) => entry?.sessionId !== link.predecessorId) : []),
];

/**
 * Builds the lineage snapshot that a new link record stores.
 *
 * The snapshot holds the predecessor with the clear time, then the pairs of the predecessor's own
 * lineage. Each bound is the smaller of its own value and the bound before it, and the newest 32
 * pairs stay.
 *
 * @param {string} sessionId - The new session, the session of the start half.
 * @param {string} predecessorId - The session that /clear ended.
 * @param {number} clearedAtMs - The clear time in epoch milliseconds.
 * @param {Lineage} predecessorLineage - The lineage of the predecessor, from its own link records.
 * @returns {LineagePair[]} The snapshot, newest first.
 */
export const snapshotOf = (sessionId, predecessorId, clearedAtMs, predecessorLineage) =>
  boundedChain(sessionId, [{ sessionId: predecessorId, boundMs: clearedAtMs }, ...predecessorLineage.predecessors]);

/**
 * Builds the lineage of a session from its link record and the link record of the oldest predecessor in its snapshot.
 *
 * A predecessor found only in the second record takes the smaller of its clear time and the bound of
 * its successor, so a pair that completed late still joins. The lineage keeps at most 32 pairs and
 * stops at a repeated id.
 *
 * @param {string | null} sessionId - The canonical session id of the call.
 * @param {import('./state-sessions.mjs').SessionLink[]} links - The valid link records that the shell read.
 * @returns {Lineage} The lineage; empty for a null session id.
 */
export const lineage = (sessionId, links) => {
  if (sessionId === null) return { sessionId: null, predecessors: [] };
  const own = links.find((link) => link.sessionId === sessionId);
  if (!own) return { sessionId, predecessors: [] };
  const first = boundedChain(sessionId, pairsOf(own));
  const oldest = first.length > 0 ? links.find((link) => link.sessionId === first.at(-1).sessionId && link !== own) : undefined;
  return { sessionId, predecessors: oldest ? boundedChain(sessionId, [...first, ...pairsOf(oldest)]) : first };
};

/**
 * Decides whether a job belongs to a lineage.
 *
 * A job of the calling session belongs. A job of a predecessor belongs only when the time part of
 * its id lies before the bound of that predecessor.
 *
 * @param {string} jobId - The job id, `<prefix>-<time>-<random>` with the time in base 36.
 * @param {string | null} ownerId - The owning session id of the job.
 * @param {Lineage} lineage - The lineage of the call.
 * @returns {boolean} True when the job belongs to the lineage.
 */
export const inLineage = (jobId, ownerId, lineage) => {
  if (lineage.sessionId === null || ownerId === null || ownerId === undefined) return false;
  if (ownerId === lineage.sessionId) return true;
  const predecessor = lineage.predecessors.find((entry) => entry.sessionId === ownerId);
  const createdMs = jobTimeMs(jobId);
  return Boolean(predecessor) && createdMs !== null && createdMs < predecessor.boundMs;
};

/**
 * Names the relation of a job's owner to the viewing session, for the owner line of every view.
 *
 * @param {string} jobId - The job id.
 * @param {string | null} ownerId - The owning session id of the job.
 * @param {Lineage} lineage - The lineage of the viewing call.
 * @returns {OwnerRelation} This session, an earlier session linked by /clear, another session, or no session.
 */
export const ownerRelation = (jobId, ownerId, lineage) => {
  if (ownerId === null || ownerId === undefined) return 'none';
  if (lineage.sessionId !== null && ownerId === lineage.sessionId) return 'this';
  return inLineage(jobId, ownerId, lineage) ? 'linked' : 'other';
};
