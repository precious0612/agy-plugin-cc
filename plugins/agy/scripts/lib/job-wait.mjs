// SPDX-License-Identifier: Apache-2.0
// Adapted from a reference plugin under the Apache License 2.0; see NOTICE. Changed for the agy plugin.
/** @file Waits for a job to reach a terminal state within one wait slice that the shell timeout bounds. */

import process from 'node:process';
import { delay } from './handlers/cli-contract.mjs';
import { waitSlice } from './job-control-status.mjs';
import { observeJob } from './job-reader.mjs';
import { renderWaitProgress } from './render-status.mjs';

/** The defaults of a wait in milliseconds: the total wait, the poll interval and the poll floor, as the reference plugin sets them, and the longest gap between progress lines. */
export const WAIT_DEFAULTS = Object.freeze({ timeoutMs: 240_000, pollMs: 2000, pollFloorMs: 100, progressMs: 30_000 });

/**
 * Coerces one wait value as the reference plugin does: no number or 0 takes the fallback, and the floor raises a smaller value.
 *
 * The result is a whole number of milliseconds no larger than the largest safe integer, so an
 * infinite value stays effectively unbounded and every `Next:` line carries an integer.
 *
 * @param {string | undefined} value - The raw flag value.
 * @param {number} fallbackMs - The value for a missing, non-numeric or zero flag.
 * @param {number} floorMs - The smallest value the wait accepts.
 * @returns {number} The coerced milliseconds.
 */
const coerceWaitValue = (value, fallbackMs, floorMs) => Math.min(Number.MAX_SAFE_INTEGER, Math.floor(Math.max(floorMs, Number(value) || fallbackMs)));

/**
 * Coerces the `--timeout-ms` value of a wait: no number or 0 takes the default, and a negative value becomes 0.
 *
 * No value ends with a usage error, as in the reference plugin.
 *
 * @param {string | undefined} value - The raw flag value.
 * @param {number} fallbackMs - The default timeout.
 * @returns {number} The timeout in milliseconds, a whole number from 0 to the largest safe integer.
 */
export const coerceTimeoutMs = (value, fallbackMs) => coerceWaitValue(value, fallbackMs, 0);

/**
 * Coerces the `--poll-interval-ms` value of a wait: no number or 0 takes the default, and a value below 100 ms becomes 100 ms.
 *
 * No value ends with a usage error, as in the reference plugin.
 *
 * @param {string | undefined} value - The raw flag value.
 * @param {number} fallbackMs - The default poll interval.
 * @returns {number} The poll interval in milliseconds, a whole number from 100 to the largest safe integer.
 */
export const coercePollIntervalMs = (value, fallbackMs) => coerceWaitValue(value, fallbackMs, WAIT_DEFAULTS.pollFloorMs);

/**
 * Waits one slice for a job: polls its view until the job is terminal, the call reaches its bound or the total wait is spent.
 *
 * The call reads the job once at its start and then at each poll. The last sleep ends at the
 * bound of the call, so a poll interval above the slice polls once, at the slice end. A progress
 * line goes out at least every 30 s from the last read view, because the host shows no other sign
 * of life during a long foreground call; a progress line never adds a read.
 *
 * @param {string} dir - The job folder.
 * @param {string} id - The job id.
 * @param {{timeoutMs: number, pollMs: number, write: boolean, observe?: (dir: string, id: string, options: {write: boolean, identityRead: boolean}) => import('./job-reader.mjs').Observation, progressMs?: number}} wait - The coerced total wait and poll interval, whether the reader may write `reap.json`, the optional reader that replaces the job reader, and the optional progress interval.
 * @param {Record<string, string | undefined>} env - The environment of the call, for BASH_DEFAULT_TIMEOUT_MS.
 * @param {(line: string) => void} progress - Receives each progress line.
 * @returns {Promise<{observation: import('./job-reader.mjs').Observation, slice: import('./job-control-status.mjs').WaitSlice}>} The last observation and the bounds of the call when it ended.
 */
export const waitInSlice = async (dir, id, wait, env, progress) => {
  const read = wait.observe ?? observeJob;
  const options = { write: wait.write, identityRead: false };
  const progressMs = wait.progressMs ?? WAIT_DEFAULTS.progressMs;
  const startedMs = Date.now();
  const sliceAt = (waited) => waitSlice(env.BASH_DEFAULT_TIMEOUT_MS, wait.timeoutMs, waited);
  const step = async (observation, readAtMs, nextPollMs, nextProgressMs) => {
    const slice = sliceAt(readAtMs - startedMs);
    if (observation.view.terminal || slice.waited >= slice.callMs) return { observation, slice };
    const boundMs = startedMs + slice.callMs;
    const wakeMs = Math.min(nextPollMs, boundMs, nextProgressMs);
    await delay(Math.max(0, wakeMs - Date.now()));
    const nowMs = Date.now();
    if (nowMs >= nextProgressMs) progress(renderWaitProgress(observation.view, nowMs - startedMs));
    const nextProgress = nowMs >= nextProgressMs ? nowMs + progressMs : nextProgressMs;
    if (nowMs < nextPollMs && nowMs < boundMs) return step(observation, readAtMs, nextPollMs, nextProgress);
    return step(read(dir, id, options), nowMs, nowMs + wait.pollMs, nextProgress);
  };
  return step(read(dir, id, options), startedMs, startedMs + wait.pollMs, startedMs + progressMs);
};

/**
 * Waits the first slice of a job that the calling command launched with `--wait`, with the default total wait and poll interval.
 *
 * The progress lines go to stderr. A job that is still active at the end of the slice gets the
 * notice of `renderWaitNotice`, whose `Next:` line the command body repeats through `status`.
 *
 * @param {string} dir - The job folder.
 * @param {string} id - The job id.
 * @param {Record<string, string | undefined>} env - The environment of the call, for BASH_DEFAULT_TIMEOUT_MS.
 * @returns {Promise<{observation: import('./job-reader.mjs').Observation, slice: import('./job-control-status.mjs').WaitSlice, pollMs: number}>} The last observation, the bounds of the call and the poll interval in effect.
 */
export const waitLaunched = async (dir, id, env) => {
  const wait = { timeoutMs: WAIT_DEFAULTS.timeoutMs, pollMs: WAIT_DEFAULTS.pollMs, write: true };
  const waited = await waitInSlice(dir, id, wait, env, (line) => process.stderr.write(line));
  return { ...waited, pollMs: wait.pollMs };
};
