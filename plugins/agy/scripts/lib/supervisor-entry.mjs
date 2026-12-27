// SPDX-License-Identifier: Apache-2.0
/** @file Takes the grant from the inherited pipe, finds the installation again by itself, and uses the grant. */

import { createReadStream, fstatSync } from 'node:fs';
import { dirname } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { GRANT_BYTES, readGrant } from './grant.mjs';
import { supervise } from './job-supervisor.mjs';
import { situationAt } from './server-start.mjs';

const GRANT_DESCRIPTOR = 3;
// WHY: the server writes the grant at once. A pipe that stays open longer belongs to a server that hangs, and its right to start is about to end.
const WAIT_MS = 10_000;

const DONE = 0;
const NOT_USED = 1;
const NO_GRANT = 2;

const pluginRoot = () => dirname(dirname(dirname(fileURLToPath(import.meta.url))));

// WHY: without an inherited connection this number belongs to Node.js itself, which ends at once when somebody closes it.
const isInherited = () => {
  try {
    return fstatSync(GRANT_DESCRIPTOR).isSocket();
  } catch {
    return false;
  }
};

const received = async () => {
  if (!isInherited()) return null;
  const pipe = createReadStream('', { fd: GRANT_DESCRIPTOR });
  const limit = setTimeout(() => pipe.destroy(new Error('No grant came.')), WAIT_MS);
  const chunks = [];
  let bytes = 0;
  try {
    for await (const chunk of pipe) {
      bytes += chunk.length;
      if (bytes > GRANT_BYTES) return null;
      chunks.push(chunk);
    }
    return readGrant(Buffer.concat(chunks));
  } catch {
    // A pipe that breaks or stays silent gives no right to start.
    return null;
  } finally {
    clearTimeout(limit);
  }
};

/**
 * Uses the grant that this program inherited.
 *
 * @param {Omit<Parameters<typeof supervise>[1], 'situation' | 'env'>} port - The isolation, and for tests the bounds and the clock.
 * @returns {Promise<number>} The exit code: 0 when the attempt was used, 1 when it was not, 2 without a grant.
 */
export const superviseInherited = async (port) => {
  const grant = await received();
  if (grant === null) return NO_GRANT;
  const situation = situationAt({ args: grant.args, env: process.env, pluginRoot: pluginRoot(), user: process.getuid?.(), system: { platform: process.platform, arch: process.arch } });
  const { isUsed } = await supervise(grant, { situation, env: process.env, ...port });
  return isUsed ? DONE : NOT_USED;
};
