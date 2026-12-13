// SPDX-License-Identifier: Apache-2.0
/** @file Fake-agy mode of the review path: a review process that ends by a signal that the plugin did not send. */

import { behave } from './R-probe.mjs';

/**
 * Runs the review-path behaviour with this variant.
 *
 * @param {{argv: string[], env: Record<string, string | undefined>, helpers: object}} context - The fake-agy context.
 * @returns {Promise<number | undefined>} The exit code, or undefined to fall through.
 */
export const run = (context) => behave(context, { stream: 'crash-signal' });
