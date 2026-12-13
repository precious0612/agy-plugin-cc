// SPDX-License-Identifier: Apache-2.0
/** @file Provides the shared fixtures of the transfer tests: a checked record reader, synthetic transcript lines and a fake configuration folder. */

import { lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Reads one record under the reader checks of the state root, as its owner defines them: no link, a regular file, a size bound, a parse and a schema check.
 *
 * @param {string} path - The record path.
 * @param {{maxBytes: number, validate?: (value: unknown) => boolean}} limits - The size bound and the schema check.
 * @returns {{status: 'absent' | 'invalid' | 'valid', value: any, problem: string | null}} The checked read.
 */
export const checkedRead = (path, { maxBytes, validate }) => {
  const invalid = (problem) => ({ status: 'invalid', value: null, problem });
  let stat;
  try {
    stat = lstatSync(path);
  } catch (error) {
    if (error.code === 'ENOENT') return { status: 'absent', value: null, problem: null };
    throw error;
  }
  if (stat.isSymbolicLink()) return invalid('link');
  if (!stat.isFile()) return invalid('not_regular');
  if (stat.size > maxBytes) return invalid('size');
  let value;
  try {
    value = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return invalid('parse');
  }
  if (validate && !validate(value)) return invalid('schema');
  return { status: 'valid', value, problem: null };
};

/** The record reader that the tests pass where the state-root reader is not available. */
export const READER = Object.freeze({ readChecked: checkedRead });

/**
 * Builds the uuid of a synthetic record.
 *
 * @param {number} n - The record number.
 * @returns {string} A UUID-form id.
 */
export const uuidOf = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

/**
 * Builds one synthetic user record line.
 *
 * @param {number} n - The record number.
 * @param {unknown} content - The message content.
 * @returns {string} The JSON line.
 */
export const userLine = (n, content) => JSON.stringify({ type: 'user', uuid: uuidOf(n), message: { role: 'user', content } });

/**
 * Builds one synthetic assistant record line with one text block.
 *
 * @param {number} n - The record number.
 * @param {string} text - The text.
 * @returns {string} The JSON line.
 */
export const assistantLine = (n, text) =>
  JSON.stringify({ type: 'assistant', uuid: uuidOf(n), message: { role: 'assistant', content: [{ type: 'text', text }] } });

/**
 * Builds the synthetic record of a typed slash command.
 *
 * @param {number} n - The record number.
 * @param {string} name - The command, such as `/agy:transfer`.
 * @returns {string} The JSON line.
 */
export const commandLine = (n, name) => userLine(n, `<command-message>${name.slice(1)}</command-message>\n<command-name>${name}</command-name>`);

/**
 * Encodes a folder as Claude Code names its project folder: every character that is not a letter or a digit becomes `-`.
 *
 * @param {string} cwd - The absolute folder.
 * @returns {string} The encoded name.
 */
export const encodeProject = (cwd) => cwd.replace(/[^A-Za-z0-9]/g, '-');

/**
 * Creates a fake configuration folder with the plugin data folder, the state root path and the projects folder.
 *
 * @param {string} base - A temporary folder.
 * @returns {{configDir: string, dataDir: string, stateRoot: string, projectsDir: string}} The folders; the state root itself is not created.
 */
export const fakeConfigDir = (base) => {
  const configDir = join(base, 'claude-config');
  const dataDir = join(configDir, 'plugins', 'data', 'agy-fixture-market');
  const projectsDir = join(configDir, 'projects');
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  mkdirSync(projectsDir, { recursive: true });
  return { configDir, dataDir, stateRoot: join(dataDir, 'state'), projectsDir };
};

/**
 * Writes a transcript into the project folder of a working folder.
 *
 * @param {string} projectsDir - The projects folder of the fake configuration folder.
 * @param {string} cwd - The working folder whose project folder receives the file.
 * @param {string} name - The file name, such as `<session id>.jsonl`.
 * @param {string[]} lines - The record lines.
 * @returns {string} The transcript path.
 */
export const writeTranscript = (projectsDir, cwd, name, lines) => {
  const dir = join(projectsDir, encodeProject(cwd));
  mkdirSync(dir, { recursive: true });
  const path = join(dir, name);
  writeFileSync(path, lines.map((line) => `${line}\n`).join(''));
  return path;
};
