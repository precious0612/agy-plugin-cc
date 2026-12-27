// SPDX-License-Identifier: Apache-2.0
/** @file Remembers the limits that an installation declared when it started something, so that a lost or changed declaration never gives more. */

import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { digestOf } from './canonical.mjs';
import { onDisk, privateFolder } from './private-folder.mjs';
import { refuse } from './refusal.mjs';
import { meetRights, rightsProblem } from './rights.mjs';
import { createLinked, flushFolder, readChecked } from './state.mjs';

const VERSION = 1;
const ENTRY_BYTES = 4 * 1024 * 1024;

const folderOf = (state) => join(state.folder, 'limits');
const isEntry = (value) => value?.version === VERSION && Object.keys(value).length === 2 && rightsProblem(value.limits) === null;

// WHY: the limits of a host are a part of the plugin, and those in a protected file cannot be lost without the installation being lost.
const isRemembering = ({ kind, policy }) => kind === 'file' && !policy.trusted;

const namesIn = (state) => {
  try {
    return readdirSync(folderOf(state)).filter((name) => !name.startsWith('.'));
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
};

const damaged = () => refuse('state_integrity_unproven', 'What the installation declared before cannot be read.', 'Move the state folder inside the data folder aside to start empty; its old records are not taken over.');

/**
 * Reads what an installation may do at most by everything that it declared before.
 *
 * Each declaration is a file of its own, named by its content. So two programs at the same moment
 * can lose none, and the order does not matter: what counts is what all of them allow.
 *
 * @param {import('./state-root.mjs').OpenState | null} state - The open state, or null when nothing was prepared yet.
 * @param {import('./instance.mjs').Instance} instance - The installation.
 * @returns {{ok: true, limits: import('./rights.mjs').Rights | null} | import('./refusal.mjs').Refusal} The limits, or null when nothing is remembered; the refusal when a declaration cannot be read.
 */
export const rememberedLimits = (state, instance) => {
  if (state === null || !isRemembering(instance)) return { ok: true, limits: null };
  return onDisk(() => {
    const entries = namesIn(state).map((name) => ({ name, read: readChecked(join(folderOf(state), name), { maxBytes: ENTRY_BYTES, validate: isEntry }) }));
    if (!entries.every(({ name, read }) => read.status === 'valid' && name === `${digestOf(read.value)}.json`)) return damaged();
    const limits = entries.reduce((least, { read }) => (least === null ? read.value.limits : meetRights(least, read.value.limits)), null);
    return { ok: true, limits };
  });
};

/**
 * Remembers what an installation declares now. It must be done before anything starts.
 *
 * @param {import('./state-root.mjs').OpenState} state - The open state.
 * @param {import('./instance.mjs').Instance} instance - The installation.
 * @returns {{ok: true, limits: import('./rights.mjs').Rights | null} | import('./refusal.mjs').Refusal} What all declarations together allow, this one included, or the refusal.
 */
export const rememberLimits = (state, instance) => {
  if (!isRemembering(instance)) return { ok: true, limits: null };
  const kept = onDisk(() => {
    const entry = { version: VERSION, limits: instance.limits };
    createLinked(join(privateFolder(folderOf(state)), `${digestOf(entry)}.json`), entry);
    for (const folder of [folderOf(state), state.folder]) flushFolder(folder);
    return { ok: true };
  });
  return kept.ok ? rememberedLimits(state, instance) : kept;
};
