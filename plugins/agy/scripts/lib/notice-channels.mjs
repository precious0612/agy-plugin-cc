// SPDX-License-Identifier: Apache-2.0
/** @file Defines the channels through which a notice can reach the user of a host: how each shows it, when a notice of each counts, and on which hosts each was observed to work. */

/**
 * What a channel needs to show a notice.
 *
 * @typedef {object} Showing
 * @property {(text: string) => Promise<boolean>} say - Sends a text for the user and tells whether it went out.
 * @property {() => number} now - The clock in milliseconds.
 * @property {(ms: number) => Promise<void>} pause - Waits.
 */

/**
 * A way to show a notice before an action starts.
 *
 * The authorization core knows none of the rules of a channel. It only asks two questions about a
 * moment in milliseconds, so a host that shows a notice at once needs no delay and no repetition.
 * Only the answer `true` counts. Evidence that is not the one of the channel gives `false`.
 *
 * @typedef {object} NoticeChannel
 * @property {'channel_emitted' | 'host_receipt'} level - What a notice of the channel proves: that it was sent where the user can see it, or that the host confirmed its display. Neither proves that anybody read it.
 * @property {(lines: readonly string[], showing: Showing) => Promise<{at: number, evidence: Record<string, number>} | null>} show - Shows a notice and gives the moment when it was complete with the evidence of the channel, or null when it did not go out as a whole.
 * @property {(notice: {at: number, evidence: Record<string, number>}, moment: number) => boolean} wasGiven - Tells whether the notice was completely shown by then, so that a person could decide with it. How long the person takes does not matter.
 * @property {(notice: {at: number, evidence: Record<string, number>}, moment: number) => boolean} isCurrent - Tells whether the action may start on this notice then.
 */

const BETWEEN_MS = 1000;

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
  show: async (lines, { say, now, pause }) => {
    const text = lines.join('\n');
    if ((await say(text)) !== true) return null;
    const firstAt = now();
    for (let sent = 1; sent < REPEATED_PROGRESS.messages; sent += 1) {
      await pause(BETWEEN_MS);
      if ((await say(text)) !== true) return null;
    }
    const lastAt = now();
    // The last message stays on the screen until the call goes on. A timer can end a moment before its time.
    for (let left = firstAt + REPEATED_PROGRESS.leadMs - now(); left > 0; left = firstAt + REPEATED_PROGRESS.leadMs - now()) await pause(left);
    return { at: lastAt, evidence: { firstAt, lastAt, messages: REPEATED_PROGRESS.messages } };
  },
  wasGiven: ({ at, evidence: { firstAt, lastAt, messages } }) => messages >= REPEATED_PROGRESS.messages && lastAt - firstAt >= REPEATED_PROGRESS.spreadMs && lastAt <= at,
  isCurrent: (notice, moment) =>
    REPEATED_PROGRESS.wasGiven(notice, moment) && moment - notice.evidence.firstAt >= REPEATED_PROGRESS.leadMs && moment - notice.evidence.lastAt <= REPEATED_PROGRESS.freshMs,
});

/**
 * One progress message to a program whose installation says that it shows each of them at once.
 *
 * @type {Readonly<NoticeChannel>}
 */
export const DECLARED_PROGRESS = Object.freeze({
  level: 'channel_emitted',
  show: async (lines, { say, now }) => ((await say(lines.join('\n'))) === true ? { at: now(), evidence: {} } : null),
  wasGiven: () => true,
  isCurrent: () => true,
});

/** The name of the channel in which a host asks a person. Where a host has it, a call that comes through it is an approval. */
export const QUESTION = 'native_question';

/**
 * The question of a host about one call of a tool that needs the word of a person.
 *
 * Claude Code shows the whole input of such a call and lets it through only after a click on it. No
 * rule and no mode answers in the place of the person. So when the call arrives, its input was shown
 * and confirmed, and the action may follow at once. A program that shows its notices itself has no
 * such channel, because no program is a person.
 *
 * @type {Readonly<NoticeChannel & {freshMs: number}>}
 */
export const NATIVE_QUESTION = Object.freeze({
  level: 'host_receipt',
  /** How old the call may be when the action starts. */
  freshMs: 10_000,
  show: async (_, { now }) => ({ at: now(), evidence: {} }),
  wasGiven: () => true,
  isCurrent: ({ at }, moment) => moment - at <= NATIVE_QUESTION.freshMs,
});

const NONE = Object.freeze({});

// WHY: a channel is listed for a host only after a person saw the notice there before the action started, or when the owner of the installation answers for the display. Without that, nothing starts from the host.
const KNOWN = Object.freeze([
  Object.freeze({ client: 'claude-code', surface: 'terminal', channels: Object.freeze({ repeated_progress: REPEATED_PROGRESS, [QUESTION]: NATIVE_QUESTION }) }),
  Object.freeze({ client: null, surface: 'declared', channels: Object.freeze({ declared_progress: DECLARED_PROGRESS }) }),
]);

/**
 * Finds the channels that work on a host.
 *
 * The facts about the host come from the component itself, which knows by whom and where it was
 * started, and from its installation. They never come from a request, a label or a text of a task.
 *
 * @param {{client?: string | null, surface?: string}} host - The program that shows the notices, and the kind of its display.
 * @returns {Readonly<Record<string, NoticeChannel>>} The channels by their names; none for a host that was not observed.
 */
export const channelsOf = ({ client, surface }) => KNOWN.find((known) => known.client === client && known.surface === surface)?.channels ?? NONE;

/** The mark with which a server tells Claude Code that a person must confirm every call of a tool. */
export const ASK_EACH_TIME = Object.freeze({ 'anthropic/requiresUserInteraction': true });

