// SPDX-License-Identifier: Apache-2.0
/** @file Writes the notice of a start: two lines for a person and one more for each command, and the same facts as fields for a program. */

import { ABILITIES } from './abilities.mjs';

/** The most columns of one line of a notice. A longer line was never observed to be shown as a whole. */
export const MOST_COLUMNS = 100;

/** The columns that a line has for a command, beside the words around it. */
export const COMMAND_COLUMNS = 70;

// How many letters of a task id and of any other name a line shows. Shorter ones are tried when the line does not fit, and the id gives way first.
const LENGTHS = Object.freeze([{ id: 24, name: 24 }, { id: 12, name: 24 }, { id: 12, name: 16 }, { id: 10, name: 10 }, { id: 6, name: 6 }]);
const WIDE = /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe6f\uff00-\uff60\uffe0-\uffe6\u{1f300}-\u{1faff}\u{20000}-\u{3fffd}\p{Emoji_Presentation}]/u;

/**
 * Counts the columns that a line takes on a screen.
 *
 * @param {string} line - The line.
 * @returns {number} The columns; a letter of Chinese, Japanese or Korean takes two, and a picture as well.
 */
export const columnsOf = (line) => Array.from(line).reduce((sum, letter) => sum + (WIDE.test(letter) ? 2 : 1), 0);

const fitted = (write) => LENGTHS.map((length) => write(length)).find((line) => columnsOf(line) <= MOST_COLUMNS) ?? write(LENGTHS.at(-1));

/**
 * Finds the language of the person from the settings of the system.
 *
 * @param {Record<string, string | undefined>} env - The environment.
 * @returns {'en' | 'zh'} Chinese where the system says so, English everywhere else.
 */
export const languageIn = ({ LC_ALL, LC_MESSAGES, LANG }) => (/^zh/i.test([LC_ALL, LC_MESSAGES, LANG].find(Boolean) ?? '') ? 'zh' : 'en');

const isGranted = (right) => (Array.isArray(right) ? right.length > 0 : right);

/**
 * Describes who gets what when a request runs.
 *
 * @param {import('./submission.mjs').SealedForm} form - The sealed form.
 * @returns {object} The rights, the tools, the network and the recipients.
 */
export const grantOf = ({ effective, omitted, needsApproval, input, changes }) => {
  const reads = isGranted(effective.read);
  const opens = isGranted(effective.domains);
  return {
    rights: { effective, omitted, needsApproval },
    tools: ABILITIES.filter(({ name }) => Object.hasOwn(effective, name) && isGranted(effective[name])).flatMap(({ tools }) => tools),
    network: { model: 'agy reaches its model service.', addresses: effective.domains, enforcedBy: 'agy' },
    recipients: [
      { service: 'the model service of agy', receives: ['the task text', ...(input.context === null ? [] : ['the context']), ...(reads ? ['the approved files that the agent reads'] : []), ...(changes === null ? [] : ['what changed in them, with their earlier content'])] },
      ...(opens ? [{ service: 'the named web addresses', receives: ['the addresses that the agent opens'] }] : []),
    ],
    excluded: reads ? ['secrets', 'links', 'files that git ignores, unless the request names them', 'files that your own rules of agy deny or ask about'] : ['every file'],
  };
};

/**
 * Writes a name for a line that a person reads.
 *
 * WHY: a name comes from the project or from the caller. It must look like a name and never like a sentence of the plugin.
 *
 * @param {string} text - The name.
 * @param {number} most - The most letters of it.
 * @returns {string} The name without spaces and signs, cut at its end when it is longer.
 */
export const named = (text, most) => {
  const letters = Array.from(text.replaceAll(/[^\p{L}\p{N}._-]+/gu, '_'));
  return letters.length > most ? `${letters.slice(0, most - 1).join('')}…` : letters.join('');
};

const inBrackets = (open, text, close) => (text === null ? '' : `${open}${text}${close}`);
const inSeries = (comma, ...parts) => parts.filter((part) => part !== null).join(comma);

const PHRASES = Object.freeze({
  en: Object.freeze({
    files: (project) => `agy reads a copy of ${project}: no changes, web or commands; no secrets or ignored files.`,
    changes: (project) => `agy reads a copy of ${project} and what changed: no edits, web or commands; no secrets.`,
    edits: (project) => `agy edits a copy of ${project}, not the project itself: no web or commands; no secrets.`,
    text: 'agy answers a text task: no files, no web, no commands.',
    command: (line) => `Then runs offline in a copy: ${line}`,
    more: ({ task, role, model, effort, minutes, goesOn, waits }) => {
      const how = inSeries(', ', model ?? 'default model', effort, goesOn ? 'resumed' : null, `${minutes} min`);
      return `Goes to its model service. Task ${task}${inBrackets(' (', role, ')')}, ${how}. ${waits ? 'Needs your approval.' : 'Starts now.'}`;
    },
    allows: Object.freeze({
      read: (project, entry) => `agy reads in a copy of ${project}, and its model service gets what it reads: ${entry}`,
      write: (project, entry) => `agy changes in that copy, not in ${project} itself: ${entry}`,
      commands: (line) => `The plugin then runs in a second copy, without a network: ${line}`,
      all: 'everything',
    }),
  }),
  zh: Object.freeze({
    files: (project) => `agy 将读取 ${project} 的副本：只读，不联网查资料，不执行命令；不含密钥与被忽略的文件。`,
    changes: (project) => `agy 将读取 ${project} 的副本与改动内容：只读，不联网查资料，不执行命令；不含密钥。`,
    edits: (project) => `agy 将修改 ${project} 的副本，不改项目本身：不联网查资料，不执行命令；不含密钥。`,
    text: 'agy 将处理一段文字：不读文件，不联网查资料，不执行命令。',
    command: (line) => `随后在副本中离线运行：${line}`,
    more: ({ task, role, model, effort, minutes, goesOn, waits }) => {
      const how = inSeries('，', model ?? '默认模型', effort, goesOn ? '续接' : null, `最长 ${minutes} 分钟`);
      return `内容会发给它的模型服务。任务 ${task}${inBrackets('（', role, '）')}，${how}。${waits ? '需要你批准。' : '即将开始。'}`;
    },
    allows: Object.freeze({
      read: (project, entry) => `agy 读取 ${project} 的副本，读到的内容会发给它的模型服务：${entry}`,
      write: (project, entry) => `agy 修改这个副本，不改 ${project} 本身：${entry}`,
      commands: (line) => `之后插件在第二个副本中断网运行：${line}`,
      all: '全部',
    }),
  }),
});

const projectOf = ({ workspace }) => (workspace === '' ? null : workspace.slice(workspace.lastIndexOf('/') + 1));

/**
 * Writes what a person approves with a task: everything that it may do, one line for each file, folder and command.
 *
 * WHY: the host shows these lines in its question. They stand there in full, because what is cut off nobody has approved.
 *
 * @param {import('./submission.mjs').SealedForm} form - The sealed form.
 * @param {'en' | 'zh'} language - The language of the person.
 * @returns {{task: {id: string, attempt: number}, version: string, allows: string[]}} The task, the digest of exactly this request, and the lines.
 */
export const approvalFor = (form, language) => {
  const { task: { id, attempt }, effective, commands, digest } = form;
  const { allows } = PHRASES[language];
  const project = projectOf(form);
  const places = (right) => effective[right].map((entry) => allows[right](project, entry === './' ? allows.all : entry));
  return { task: { id, attempt }, version: digest, allows: [...places('read'), ...places('write'), ...commands.map(allows.commands)] };
};

/**
 * Writes the notice of a start.
 *
 * @param {import('./submission.mjs').SealedForm} form - The sealed form.
 * @param {{language: 'en' | 'zh', labels: {role?: string, client?: string}, seconds: number, waits?: boolean}} around - The language, the names for display, the time limit that holds, and whether a person must approve before the start.
 * @returns {{lines: string[], facts: object}} The lines, and the facts, in which nothing that agy has not said yet is given as known.
 */
export const noticeFor = (form, { language, labels, seconds, waits = false }) => {
  const { task, effective, options, resume, caller, digest, template, changes, commands } = form;
  const project = projectOf(form);
  const phrases = PHRASES[language];
  const role = labels.role ?? template;
  const isEditing = isGranted(effective.write);
  const whenReading = changes === null ? phrases.files : phrases.changes;
  const aboutFiles = isEditing ? phrases.edits : whenReading;
  const details = (length) => ({
    task: `${named(task.id, length.id)}.${task.attempt}`,
    role: role === null ? null : named(role, length.name),
    model: options.model === undefined ? null : named(options.model, length.name),
    effort: options.effort ?? null,
    minutes: Math.ceil(seconds / 60),
    goesOn: resume !== null,
    waits,
  });
  return {
    lines: [isGranted(effective.read) ? fitted(({ name }) => aboutFiles(named(project, name))) : phrases.text, ...commands.map((line) => phrases.command(line)), fitted((length) => phrases.more(details(length)))],
    facts: {
      executor: 'agy',
      action: 'run',
      purpose: template ?? 'one task of the caller',
      task: { id: task.id, attempt: task.attempt },
      caller,
      version: digest,
      role: labels.role ?? null,
      target: isGranted(effective.read) ? { project, read: effective.read, write: effective.write, as: isEditing ? 'a copy that agy may change where write names it' : 'a read-only copy', changes } : null,
      ...grantOf(form),
      effect: 'Nothing in the project changes.',
      conversation: resume === null ? 'new' : `goes on from attempt ${resume.attempt}`,
      requested: { model: options.model ?? null, effort: options.effort ?? null },
      observed: null,
      unknown: ['the version of agy', 'the model that answers', 'which files the agent will read'],
      commands: commands.length === 0 ? 'none' : { lines: commands, by: 'the plugin itself, one after the other, once agy has given its answer', in: 'a second copy of the approved files', network: 'none' },
      limitSeconds: seconds,
      continuation: waits ? 'It waits until a person approves it.' : 'It starts by itself after this notice.',
    },
  };
};
