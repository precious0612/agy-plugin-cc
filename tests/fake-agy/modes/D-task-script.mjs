// SPDX-License-Identifier: Apache-2.0
/**
 * @file Plays a supervision script of the B-script mode for a task run, with the init permission mode of the task profile.
 *
 * The supervision scripts record review runs, whose init reports `request-review`. A write task
 * expects the init value of its profile, so this mode replaces the permission mode of every init
 * event with FAKE_AGY_INIT_MODE and leaves every other event and action of the script unchanged.
 */

import { run as playScript } from './B-script.mjs';

/**
 * Plays the script of the fixture with the init permission mode that FAKE_AGY_INIT_MODE names.
 *
 * @param {{argv: string[], env: Record<string, string | undefined>, helpers: object}} context - The argv, the environment and the helpers of the fake.
 * @returns {Promise<number | undefined>} The exit code, or undefined for a call that the default fake answers.
 */
export const run = (context) => {
  const mode = context.env.FAKE_AGY_INIT_MODE;
  if (!mode) return playScript(context);
  const writeLine = (event) => context.helpers.writeLine(event?.event === 'init' ? { ...event, init: { ...event.init, permission_mode: mode } } : event);
  return playScript({ ...context, helpers: { ...context.helpers, writeLine } });
};
