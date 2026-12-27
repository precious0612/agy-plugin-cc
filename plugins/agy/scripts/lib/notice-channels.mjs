// SPDX-License-Identifier: Apache-2.0
/** @file Defines the channels through which a notice can reach the user of a host, when a notice of each counts, and on which hosts each was observed to work. */

/**
 * A way to show a notice before an action starts.
 *
 * The authorization core knows none of the rules of a channel. It only asks two questions about a
 * moment in milliseconds, so a host that shows a notice at once needs no delay and no repetition.
 * Only the answer `true` counts. Evidence that is not the one of the channel gives `false`.
 *
 * @typedef {object} NoticeChannel
 * @property {'channel_emitted' | 'host_receipt'} level - What a notice of the channel proves: that it was sent where the user can see it, or that the host confirmed its display. Neither proves that anybody read it.
 * @property {(notice: {at: number, evidence: Record<string, number>}, moment: number) => boolean} wasGiven - Tells whether the notice was completely shown by then, so that a person could decide with it. How long the person takes does not matter.
 * @property {(notice: {at: number, evidence: Record<string, number>}, moment: number) => boolean} isCurrent - Tells whether the action may start on this notice then.
 */

/**
 * Progress messages of a running call, repeated until the action starts.
 *
 * The terminal of Claude Code shows such a message only while the call runs, and can miss a single
 * one or a burst. So the message is sent several times over some seconds before the action starts,
 * and it counts only for a short time afterwards. These numbers were observed there and mean
 * nothing for another host.
 *
 * @type {Readonly<NoticeChannel & {messages: number, spreadMs: number, leadMs: number, freshMs: number}>}
 */
export const REPEATED_PROGRESS = Object.freeze({
  level: 'channel_emitted',
  /** How often the notice is sent at least. */
  messages: 3,
  /** How far the first and the last message lie apart at least. */
  spreadMs: 1500,
  /** How long before the action the first message is sent at least. */
  leadMs: 3000,
  /** How old the last message may be when the action starts. */
  freshMs: 10_000,
  wasGiven: ({ at, evidence: { firstAt, lastAt, messages } }) => messages >= REPEATED_PROGRESS.messages && lastAt - firstAt >= REPEATED_PROGRESS.spreadMs && lastAt <= at,
  isCurrent: (notice, moment) =>
    REPEATED_PROGRESS.wasGiven(notice, moment) && moment - notice.evidence.firstAt >= REPEATED_PROGRESS.leadMs && moment - notice.evidence.lastAt <= REPEATED_PROGRESS.freshMs,
});

const NONE = Object.freeze({});

// WHY: a channel is listed for a host only after a person saw the notice there before the action started. Without that, nothing starts from the host.
const OBSERVED = Object.freeze([
  Object.freeze({ client: 'claude-code', surface: 'terminal', channels: Object.freeze({ repeated_progress: REPEATED_PROGRESS }) }),
]);

/**
 * Finds the channels that were observed to work on a host.
 *
 * The facts about the host come from the component itself, which knows by whom and where it was
 * started. They never come from a request, a label or a text of a task.
 *
 * @param {{client?: string, surface?: string}} host - The program that shows the notices, and the kind of its display.
 * @returns {Readonly<Record<string, NoticeChannel>>} The channels by their names; none for a host that was not observed.
 */
export const channelsOf = ({ client, surface }) => OBSERVED.find((known) => known.client === client && known.surface === surface)?.channels ?? NONE;
