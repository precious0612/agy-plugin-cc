// SPDX-License-Identifier: Apache-2.0
/** @file Builds synthetic projects, with and without git, for the tests of the view that a task gets of them. */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs, { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, symlinkSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { dirname, join } from 'node:path';
import process from 'node:process';
import { programIn } from '../plugins/agy/scripts/lib/find-program.mjs';
import { makeTempDir } from './helpers.mjs';

const GIT = programIn(process.env.PATH, 'git');

/**
 * Builds the rights of a task that asked for these entries by name.
 *
 * @param {...string} read - The entries; `./` is the whole workspace and names nothing in it.
 * @returns {{read: string[], named: string[], extensions: boolean}} The rights.
 */
export const rightsTo = (...read) => ({ read, named: read.filter((entry) => entry !== './'), extensions: false });

/** The right to read the whole workspace. */
export const ALL = Object.freeze(rightsTo('./'));

const manifestOf = (view) => {
  assert.equal(view.ok, true, `the view was refused: ${view.reason}`);
  return view.manifest;
};

/** Lists the paths of the files in a view. */
export const pathsOf = (view) => manifestOf(view).files.map(({ path }) => path);

/** Lists what a view leaves out, with the reasons. */
export const reasonsOf = (view) => Object.fromEntries(manifestOf(view).leftOut.map(({ path, reason }) => [path, reason]));

/**
 * Checks a refusal and that it names no place of the machine.
 *
 * @param {object} refused - The answer.
 * @param {string} base - The temporary folder of the test.
 * @param {string} code - The expected code.
 * @param {RegExp} reason - The expected reason.
 * @returns {void}
 */
export const checkRefusal = (refused, base, code, reason) => {
  assert.equal(refused.code, code, JSON.stringify(refused));
  assert.match(refused.reason, reason);
  assert.ok(!JSON.stringify(refused).includes(base), 'the refusal names no path');
};

/** The environment of git in the tests: no configuration of the user and no repository above the project. */
export const gitEnv = (home) => ({ PATH: process.env.PATH, HOME: home, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(home, 'no-config'), GIT_CEILING_DIRECTORIES: home });

/**
 * Runs git and stops the test when it fails.
 *
 * @param {string} folder - The folder.
 * @param {string[]} args - The arguments.
 * @param {Record<string, string>} env - The environment.
 * @returns {string} The output.
 */
export const git = (folder, args, env) => {
  // WHY: a commit otherwise leaves a program of git at work in the repository, while the test already changes its folders.
  const { status, stdout, stderr } = spawnSync(GIT, ['-c', 'maintenance.auto=false', ...args], { cwd: folder, env, encoding: 'utf8' });
  if (status !== 0) throw new Error(`git ${args[0]} of the test failed: ${stderr}`);
  return stdout;
};

/**
 * Commits files, also when a rule ignores them.
 *
 * @param {string} root - The top of the repository.
 * @param {Record<string, string>} env - The environment.
 * @param {...string} paths - The files.
 * @returns {void}
 */
export const commit = (root, env, ...paths) => {
  git(root, ['add', '--force', '--', ...paths], env);
  git(root, ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '-m', 'x'], env);
};

/**
 * Turns a folder of a repository into a submodule of it.
 *
 * @param {string} root - The top of the outer repository.
 * @param {Record<string, string>} env - The environment.
 * @param {string} folder - The folder, relative to it.
 * @param {string[]} [kept] - The files that the submodule keeps; all by default.
 * @returns {void}
 */
export const addSubmodule = (root, env, folder, kept = ['.']) => {
  git(join(root, folder), ['init', '-q'], env);
  commit(join(root, folder), env, ...kept);
  git(root, ['add', folder], env);
};

/**
 * Replaces one function of the file system until something asynchronous has ended, for every module.
 *
 * @template T
 * @param {string} name - The name of the function in `node:fs`.
 * @param {(original: () => any, ...args: any[]) => any} replacement - Gets the call as it would happen, and its arguments.
 * @param {() => Promise<T>} act - What runs meanwhile.
 * @returns {Promise<T>} The answer of `act`.
 */
export const whileDisk = async (name, replacement, act) => {
  const original = fs[name];
  fs[name] = (...args) => replacement(() => original(...args), ...args);
  syncBuiltinESMExports();
  try {
    return await act();
  } finally {
    fs[name] = original;
    syncBuiltinESMExports();
  }
};

/**
 * Changes what the disk lists in folders until something asynchronous has ended.
 *
 * @template T
 * @param {(names: Buffer[], folder: string) => Buffer[]} change - Gets the real names in a folder and gives those that the component gets.
 * @param {() => Promise<T>} act - What runs meanwhile.
 * @returns {Promise<T>} The answer of `act`.
 */
export const whileListed = (change, act) => whileDisk('opendirSync', (call, path) => {
  const folder = call();
  const names = [];
  for (let entry = folder.readSync(); entry !== null; entry = folder.readSync()) names.push(entry.name);
  folder.closeSync();
  const listed = change(names, String(path).replaceAll('//', '/').replace(/\/$/, '')).values();
  return { readSync: () => { const { value, done } = listed.next(); return done ? null : { name: value }; }, closeSync: () => {} };
}, act);

/**
 * Puts a script in the place of git.
 *
 * @param {string} base - The temporary folder of the test.
 * @param {Record<string, string>} env - The environment.
 * @param {string} script - The lines of the shell script; `"$REAL"` is the real git.
 * @returns {Record<string, string>} The environment in which the script is git.
 */
export const withGit = (base, env, script) => {
  fill(join(base, 'bin'), { git: { run: `#!/bin/sh\nREAL='${GIT}'\n${script}\n` } });
  return { ...env, PATH: `${join(base, 'bin')}:${env.PATH}` };
};

/**
 * Changes the answer of git to one kind of question alone.
 *
 * @param {string} base - The temporary folder of the test.
 * @param {Record<string, string>} env - The environment.
 * @param {string} pattern - The question, as a pattern of the shell for all arguments.
 * @param {string} answer - What the shell does instead.
 * @returns {Record<string, string>} The environment.
 */
export const withAnswer = (base, env, pattern, answer) => withGit(base, env, `case "$*" in ${pattern}) ${answer} ;; *) exec "$REAL" "$@" ;; esac`);

/**
 * Counts how often the component could have done something else.
 *
 * @param {import('node:test').TestContext} t - The test, which ends the count.
 * @returns {{turns: number}} The count so far.
 */
export const turnsOf = (t) => {
  const counter = { turns: 0 };
  let handle;
  const next = () => {
    counter.turns += 1;
    handle = setImmediate(next);
  };
  next();
  t.after(() => clearImmediate(handle));
  return counter;
};

/**
 * Writes files and links into a folder.
 *
 * @param {string} root - The folder, which is created.
 * @param {Record<string, string | Buffer | {link: string} | {run: string}>} files - The content for each path; `link` makes a link, `run` an executable file.
 * @returns {void}
 */
export const fill = (root, files) => {
  mkdirSync(root, { recursive: true });
  for (const [path, content] of Object.entries(files)) {
    const place = join(root, path);
    mkdirSync(dirname(place), { recursive: true });
    const isPlain = typeof content === 'string' || Buffer.isBuffer(content);
    if (isPlain) writeFileSync(place, content);
    else if (content.link) symlinkSync(content.link, place);
    else writeFileSync(place, content.run, { mode: 0o755 });
  }
};

/**
 * Lists everything below a folder with its type, mode, content and times, to find any change.
 *
 * @param {string} root - The folder.
 * @returns {string[]} One line for each entry.
 */
export const everythingIn = (root) => entriesBelow(root).map(({ path, place, stats }) => {
  const content = stats.isFile() ? readFileSync(place).toString('base64') : '';
  return [path, stats.mode, stats.mtimeMs, stats.ctimeMs, stats.isSymbolicLink() ? readlinkSync(place) : content].join(' ');
});

// WHY: the recursive listing of Node.js follows links to folders, so it could leave the temporary folder of a test.
const entriesBelow = (root, folder = '') => readdirSync(join(root, folder)).sort((one, two) => (one < two ? -1 : 1)).flatMap((name) => {
  const path = join(folder, name);
  const place = join(root, path);
  const stats = lstatSync(place);
  return [{ path, place, stats }, ...(stats.isDirectory() ? entriesBelow(root, path) : [])];
});

/**
 * Lists the files below a folder and follows no link.
 *
 * @param {string} root - The folder.
 * @returns {string[]} The paths in order.
 */
export const filesBelow = (root) => entriesBelow(root).filter(({ stats }) => stats.isFile()).map(({ path }) => path).sort((one, two) => (one < two ? -1 : 1));

/**
 * Lists the folders below a folder and follows no link.
 *
 * @param {string} root - The folder.
 * @returns {string[]} The paths in order.
 */
export const foldersBelow = (root) => entriesBelow(root).filter(({ stats }) => stats.isDirectory()).map(({ path }) => path).sort((one, two) => (one < two ? -1 : 1));

/**
 * Lists the folders that files need.
 *
 * @param {string[]} files - The paths of the files.
 * @returns {string[]} The paths of the folders in order.
 */
export const foldersOf = (files) => {
  const above = (path) => (dirname(path) === '.' ? [] : [dirname(path), ...above(dirname(path))]);
  return Array.from(new Set(files.flatMap(above))).sort((one, two) => (one < two ? -1 : 1));
};

const repositoryAbove = (folder) => existsSync(join(folder, '.git')) || (dirname(folder) !== folder && repositoryAbove(dirname(folder)));

/**
 * Builds a place with a project folder, an empty target beside it and the environment of git.
 *
 * @param {import('node:test').TestContext} t - The test, which removes the place at its end.
 * @param {object} files - The files of the project.
 * @param {{isRepository?: boolean}} [options] - Whether git knows the project; yes by default.
 * @returns {{base: string, root: string, target: string, env: Record<string, string>}} The places.
 */
export const projectOf = (t, files, { isRepository = true } = {}) => {
  const base = makeTempDir(t);
  if (repositoryAbove(base)) throw new Error('The temporary folder of the tests lies in a repository, so its rules would count for the synthetic projects. Set TMPDIR to a place outside of any repository.');
  const [root, target] = [join(base, 'project'), join(base, 'view')];
  fill(root, files);
  mkdirSync(target, { mode: 0o700 });
  const env = gitEnv(base);
  if (isRepository) git(root, ['init', '-q'], env);
  return { base, root, target, env };
};
