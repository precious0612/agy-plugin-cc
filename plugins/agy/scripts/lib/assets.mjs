// SPDX-License-Identifier: Apache-2.0
// Adapted from a reference plugin under the Apache License 2.0; see NOTICE. Changed for the agy plugin.
/** @file Reads the PromptAssets of the plugin folder without their provenance markers. */

import { readFileSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { schemaForSend, stripProvenance } from './prompts.mjs';

/** The plugin root folder that holds this module. */
export const PLUGIN_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

/** The companion entry script that workers and reapers run. */
export const COMPANION_ENTRY = join(PLUGIN_ROOT, 'scripts', 'agy-companion.mjs');

const COMPANION_SUFFIX = '/scripts/agy-companion.mjs';

/**
 * Gets the companion path as Node received it, keeping any links in that path.
 *
 * @returns {string} The invoked companion script, or the installed companion path for an in-process caller.
 */
export const invokedCompanion = () => {
  const script = process.argv[1];
  const spelling = process.platform === 'win32' ? script?.replaceAll('\\', '/') : script;
  if (spelling?.endsWith(COMPANION_SUFFIX) && isAbsolute(script)) {
    try {
      if (realpathSync.native(script) === realpathSync.native(COMPANION_ENTRY)) return script;
    } catch {
      return COMPANION_ENTRY;
    }
  }
  return COMPANION_ENTRY;
};

const ASSET_NAME = /^[a-z0-9-]+$/;

const assetPath = (folder, file) => join(PLUGIN_ROOT, folder, file);

/**
 * Reads a prompt template and removes its provenance markers.
 *
 * @param {string} name - The template name without `.md`, such as `review`.
 * @returns {string} The template text that may reach agy.
 * @throws {Error} When the name is malformed or the file cannot be read.
 */
export const readPromptTemplate = (name) => {
  if (!ASSET_NAME.test(name)) throw new Error(`The prompt name ${name} is not valid.`);
  return stripProvenance(readFileSync(assetPath('prompts', `${name}.md`), 'utf8'));
};

/**
 * Reads an output schema and removes its provenance annotations.
 *
 * @param {string} name - The schema name without `.schema.json`, such as `review-output`.
 * @returns {object} The schema that may reach agy.
 * @throws {Error} When the name is malformed, or the file cannot be read or parsed.
 */
export const readSchema = (name) => {
  if (!ASSET_NAME.test(name)) throw new Error(`The schema name ${name} is not valid.`);
  return schemaForSend(JSON.parse(readFileSync(assetPath('schemas', `${name}.schema.json`), 'utf8')));
};
