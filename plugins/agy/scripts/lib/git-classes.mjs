// SPDX-License-Identifier: Apache-2.0
/** @file Asks git which files of a folder it keeps, which it does not know yet, and which it ignores. The component goes on answering meanwhile, and no repository can make git start a program. */

import { spawn } from 'node:child_process';
import { existsSync, lstatSync, opendirSync } from 'node:fs';
import { delimiter, dirname, join } from 'node:path';
import { fixedFolders, programIn } from './find-program.mjs';
import { changed, isDenied } from './read-whole.mjs';

const MOST_BYTES = 64 * 1024 * 1024;

// SAFETY: a project can come from a stranger, with its own configuration of git. An empty `core.fsmonitor` switches off the program that it can name there, in old and new versions of git.
const OPTIONS = ['-c', 'core.fsmonitor='];
// SAFETY: git would fetch a missing object through a program that the project can name as well. The first variable forbids the fetch, and the second allows no way to any other machine, also in versions that do not know the first.
const NO_FETCH = { GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: 'none' };
// `check-ignore` takes no literal paths, and the messages must come in one language to be recognized.
const SETTINGS = { ...NO_FETCH, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', GIT_LITERAL_PATHSPECS: '0', LC_ALL: 'C' };
// WHY: many variables lead git to another repository, index or rule file, and new ones can come. So only those are handed on that name the configuration of the user and the programs of git itself.
const HANDED_ON = /^GIT_(?:CONFIG(?:_\w+)?|EXEC_PATH)$/;

// WHY: git ends with success although it could not read an ignore file, and says so only in a warning. Then nobody knows what it should have ignored.
const COMPLAINT = /^(?:warning|error|fatal): .*$/gm;
const CLOSED_FOLDER = /^warning: could not open directory '(?<path>.+)': (?:Permission denied|Operation not permitted)$/;

const ENTRY = /^(?<tag>\S) (?<mode>\d+) (?<id>[0-9a-f]+) \d\t(?<path>.+)$/s;
const LINK_MODE = '160000';
const NOT_CHECKED_OUT = 'S';

const NO_ANSWER = Object.freeze({ code: null, complaints: Object.freeze([]), text: '' });

const environmentFrom = (env) => ({ ...Object.fromEntries(Object.entries(env).filter(([name]) => !name.startsWith('GIT_') || HANDED_ON.test(name))), ...SETTINGS, PATH: fixedFolders(env.PATH).join(delimiter) });

const ask = (folder, args, { git, env, until }) =>
  new Promise((resolve) => {
    if (git === null) {
      resolve(NO_ANSWER);
      return;
    }
    const child = spawn(git, [...OPTIONS, ...args], { cwd: folder, env, shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const said = { stdout: [], stderr: [] };
    let bytes = 0;
    const textOf = (name) => Buffer.concat(said[name]).toString('utf8');
    // WHY: where `git` is a script, a program behind it can keep the pipes open after the script has ended. Closing them ends the question in any case.
    const giveUp = () => {
      clearTimeout(timer);
      child.kill('SIGKILL');
      child.stdout?.destroy();
      child.stderr?.destroy();
      resolve(NO_ANSWER);
    };
    const timer = setTimeout(giveUp, Math.max(1, Math.ceil(until - performance.now())));
    // The system can start no further program. This must come first, because then there are no pipes to listen to.
    child.on('error', giveUp);
    child.once('close', (code) => {
      clearTimeout(timer);
      resolve({ code, complaints: textOf('stderr').match(COMPLAINT) ?? [], text: textOf('stdout') });
    });
    const listenTo = (name) => child[name]?.on('data', (chunk) => {
      bytes += chunk.length;
      // An answer that was cut off is none, whatever git says at its end.
      if (bytes > MOST_BYTES) giveUp();
      else said[name].push(chunk);
    });
    listenTo('stdout');
    listenTo('stderr');
  });

// Gives the entries of a whole list, or null. A list that does not end with its mark was cut off.
const listOf = ({ code, text }) => (code === 0 && (text === '' || text.endsWith('\0')) ? text.split('\0').slice(0, -1) : null);

const isClosedFolder = (place) => {
  if (!lstatSync(place).isDirectory()) return false;
  try {
    opendirSync(place).closeSync();
    return false;
  } catch (error) {
    return isDenied(error);
  }
};

/**
 * Finds out whether complaints of git leave its answer whole.
 *
 * WHY: only a folder that nobody may read is harmless. Nothing in it can get into a view, and an
 * ignore file in it speaks for this folder alone. The component does not take the word of git for
 * it, so when the folder can be read, or is no folder any more, everything is examined again.
 *
 * @param {string} top - The top folder of the repository.
 * @param {string[]} complaints - The complaints.
 * @returns {boolean} False when one of them can concern the class of a file.
 * @throws {Error} With the code `ECHANGED` when the project is not as git saw it.
 */
const areHarmless = (top, complaints) => Array.from(new Set(complaints)).every((complaint) => {
  const path = CLOSED_FOLDER.exec(complaint)?.groups.path;
  if (path === undefined || path.split('/').includes('.git')) return false;
  if (!isClosedFolder(join(top, path))) throw changed();
  return true;
});

const isSamePlace = (one, two) => {
  const [first, second] = [one, two].map((place) => lstatSync(place, { bigint: true, throwIfNoEntry: false }));
  return first !== undefined && first.dev === second?.dev && first.ino === second.ino;
};

const composed = (path) => path.normalize('NFC');

// Makes a path of the repository relative to a folder in it: an empty text for the folder itself and for one above it, and nothing for a path beside it.
const relativeIn = (within) => {
  const depth = within.split('/').length - 1;
  return (path) => {
    if (composed(path).startsWith(composed(within)) && path !== './') return [path.split('/').slice(depth).join('/')];
    return path === './' || (path.endsWith('/') && composed(within).startsWith(composed(path))) ? [''] : [];
  };
};

/**
 * A folder about which git is asked.
 *
 * WHY: git is always asked at the top of the repository. From a folder below, it silently leaves out
 * rules that lie above and are not checked out.
 *
 * @typedef {object} Asked
 * @property {string} top - The real path of the folder that holds the `.git`.
 * @property {string} within - The asked folder relative to it, with a slash at its end, or an empty text for the top itself.
 */

/**
 * What git says about the entries of a folder. All paths are relative to it, and one that no list names is unknown to git.
 *
 * @typedef {object} Classes
 * @property {string[]} tracked - The files that git keeps, by the names that it knows; a name can be spelled in another way on the disk.
 * @property {string[]} links - The folders of submodules. Git says nothing about the files in them.
 * @property {string[]} untracked - The files that git does not keep and that no rule ignores.
 * @property {string[]} ignored - The files and folders that git ignores. A folder ends with a slash, and is also named when only every single file in it is ignored; the asked folder itself is an empty text.
 */

/**
 * Prepares questions to git. Each has its own time limit, and each answer is null when git does not give a sure one: it is missing, fails, complains, takes too long, or works on another folder than the asked one.
 *
 * @param {Record<string, string | undefined>} env - The environment of the caller.
 * @returns {{isUsedIn: (folder: string, top: string, timeoutMs: number) => Promise<boolean | null>, classesIn: (asked: Asked, timeoutMs: number) => Promise<Classes | null>, isIgnored: (asked: Asked, timeoutMs: number) => Promise<boolean | null>}} `isUsedIn` tells whether git, started in a folder, works on the repository with this top. `isIgnored` tells whether a rule ignores the folder itself or one above it, whatever it holds. All of them throw an error with the code `ECHANGED` when the project changes meanwhile.
 */
export const askerOf = (env) => {
  const settings = environmentFrom(env);
  const git = programIn(env.PATH, 'git');

  const isIgnored = async ({ top, within }, call) => {
    // WHY: only the rules count, also when git keeps a file in the folder. And no slash at the end, because with one a rule for the content, such as `out/*`, would fit the folder too.
    const { code, complaints } = await ask(top, ['check-ignore', '--quiet', '--no-index', `./${within.replace(/\/$/, '')}`], call);
    return areHarmless(top, complaints) && (code === 0 || code === 1) ? code === 0 : null;
  };

  // WHY: git reads an ignore file that is not checked out from the repository, and it is silent when the content is missing there.
  const hasAllRules = async ({ top, within }, call) => {
    const answer = await ask(top, ['ls-files', '--stage', '-t', '-z', '--', ':(top,glob)**/.gitignore'], call);
    const entries = areHarmless(top, answer.complaints) ? listOf(answer) : null;
    if (entries === null) return false;
    const missing = entries.flatMap((entry) => {
      const { tag, id, path } = ENTRY.exec(entry).groups;
      const folder = path.slice(0, -'.gitignore'.length);
      const isOnTheWay = composed(within).startsWith(composed(folder)) || composed(folder).startsWith(composed(within));
      return tag === NOT_CHECKED_OUT && isOnTheWay && !existsSync(join(top, path)) && existsSync(join(top, folder)) ? [id] : [];
    });
    for (const id of new Set(missing)) if ((await ask(top, ['cat-file', '-e', id], call)).code !== 0) return false;
    return true;
  };

  const isUsedIn = async (folder, top, call) => {
    const { code, text } = await ask(folder, ['rev-parse', '--show-toplevel'], call);
    return code === 0 ? isSamePlace(text.replace(/\n$/, ''), top) : null;
  };

  const classesIn = async (asked, call) => {
    const { top, within } = asked;
    // WHY: before git reads the rules it forgets everything outside of the path that all wanted paths have in common, also rules that are not checked out. The second path leaves nothing in common.
    const limited = within === '' ? [] : ['--', `:(top,literal)${within.replace(/\/$/, '')}`, ':(top,literal).gitignore'];
    const [isRight, isWhole, ...answers] = await Promise.all([
      isUsedIn(top, top, call),
      hasAllRules(asked, call),
      ask(top, ['ls-files', '--stage', '-t', '-z', ...limited], call),
      ask(top, ['ls-files', '--others', '--exclude-standard', '-z', ...limited], call),
      ask(top, ['ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z', ...limited], call),
    ]);
    if (!isRight || !isWhole || !areHarmless(top, answers.flatMap(({ complaints }) => complaints))) return null;
    const lists = answers.map((answer) => listOf(answer));
    if (lists.includes(null)) return null;

    const [entries, untracked, ignored] = lists;
    const kept = entries.map((entry) => ENTRY.exec(entry).groups);
    const relativeTo = relativeIn(within);
    const pathsOf = (isWanted) => kept.filter(isWanted).flatMap(({ path }) => relativeTo(path));
    return { tracked: pathsOf(({ mode }) => mode !== LINK_MODE), links: pathsOf(({ mode }) => mode === LINK_MODE), untracked: untracked.flatMap(relativeTo), ignored: ignored.flatMap(relativeTo) };
  };

  const callFor = (timeoutMs) => ({ git, env: settings, until: performance.now() + timeoutMs });
  return {
    isUsedIn: (folder, top, timeoutMs) => isUsedIn(folder, top, callFor(timeoutMs)),
    classesIn: (asked, timeoutMs) => classesIn(asked, callFor(timeoutMs)),
    isIgnored: (asked, timeoutMs) => isIgnored(asked, callFor(timeoutMs)),
  };
};

/**
 * Finds the repository that git uses in a folder.
 *
 * @param {string} folder - The real path of the folder.
 * @returns {Asked | null} Where to ask about the folder, or null when it lies in no repository.
 */
export const repositoryOf = (folder) => {
  const search = (top, within) => {
    if (existsSync(join(top, '.git'))) return { top, within };
    return dirname(top) === top ? null : search(dirname(top), `${top.slice(dirname(top).length).replace(/^\//, '')}/${within}`);
  };
  return search(folder, '');
};
