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
    files: (project, isNamed) => `agy reads a copy of ${project}: no changes, web or commands; no secrets${isNamed ? '' : ' or ignored files'}.`,
    changes: (project) => `agy reads a copy of ${project} and what changed: no edits, web or commands; no secrets.`,
    edits: (project, seesChanges) => `agy edits a copy of ${project}, not the project itself${seesChanges ? ', and sees what changed' : ''}: no web or commands; no secrets.`,
    text: 'agy answers a text task: no files, no web, no commands.',
    command: (line) => `Then runs offline in a copy: ${line}`,
    more: ({ task, role, model, effort, minutes, goesOn }) => {
      const how = inSeries(', ', model ?? 'default model', effort, goesOn ? 'resumed' : null, `${minutes} min`);
      return `Goes to its model service. Task ${task}${inBrackets(' (', role, ')')}, ${how}. Starts now.`;
    },
    allows: Object.freeze({
      read: (project, entry) => `agy reads in a copy of ${project}, and its model service gets what it reads: ${entry}`,
      readAll: 'everything except secrets and files that git ignores',
      named: (entry) => `${entry} (also if git ignores it)`,
      changes: ({ scope, base }) => `Both also get what changed there ${base === null ? { auto: 'since the last commit or since this branch began', uncommitted: 'since the last commit', branch: 'since this branch began' }[scope] : `since this branch left ${base}`}, with earlier and deleted content.`,
      write: (project, entry) => `agy changes in that copy, not in ${project} itself: ${entry}`,
      writeAll: 'everything',
      commands: (line) => `The plugin then runs in a second copy, without a network: ${line}`,
    }),
  }),
  zh: Object.freeze({
    files: (project, isNamed) => `agy 将读取 ${project} 的副本：只读，不联网查资料，不执行命令；不含密钥${isNamed ? '' : '与被忽略的文件'}。`,
    changes: (project) => `agy 将读取 ${project} 的副本与改动内容：只读，不联网查资料，不执行命令；不含密钥。`,
    edits: (project, seesChanges) => `agy 将修改 ${project} 的副本${seesChanges ? '并查看改动内容' : ''}，不改项目本身：不联网查资料，不执行命令；不含密钥。`,
    text: 'agy 将处理一段文字：不读文件，不联网查资料，不执行命令。',
    command: (line) => `随后在副本中离线运行：${line}`,
    more: ({ task, role, model, effort, minutes, goesOn }) => {
      const how = inSeries('，', model ?? '默认模型', effort, goesOn ? '续接' : null, `最长 ${minutes} 分钟`);
      return `内容会发给它的模型服务。任务 ${task}${inBrackets('（', role, '）')}，${how}。即将开始。`;
    },
    allows: Object.freeze({
      read: (project, entry) => `agy 读取 ${project} 的副本，读到的内容会发给它的模型服务：${entry}`,
      readAll: '除密钥和 git 忽略的文件以外的全部内容',
      named: (entry) => `${entry}（即使被 git 忽略）`,
      changes: ({ scope, base }) => `两者还会得到这些文件的改动，包括旧内容和已删除的内容，范围：${base === null ? { auto: '自上次提交或分支建立以来', uncommitted: '自上次提交以来', branch: '自分支建立以来' }[scope] : `自分支离开 ${base} 以来`}。`,
      write: (project, entry) => `agy 修改这个副本，不改 ${project} 本身：${entry}`,
      writeAll: '全部',
      commands: (line) => `之后插件在第二个副本中断网运行：${line}`,
    }),
  }),
});

const projectOf = ({ workspace }) => (workspace === '' ? null : workspace.slice(workspace.lastIndexOf('/') + 1));

/**
 * Writes what a person approves with a task: everything that it may do and that leaves the machine, one line for each file, folder and command.
 *
 * WHY: the host shows these lines in its question. They stand there in full, because what is cut off nobody has approved.
 *
 * @param {import('./submission.mjs').SealedForm} form - The sealed form.
 * @param {'en' | 'zh'} language - The language of the person.
 * @returns {{action: 'run', task: {id: string, attempt: number}, version: string, allows: string[]}} The action, the task, the digest of exactly this request, and the lines.
 */
export const approvalFor = (form, language) => {
  const { task: { id, attempt }, effective, named: byName, changes, commands, digest } = form;
  const { allows } = PHRASES[language];
  const project = projectOf(form);
  // What the request named itself is read although git ignores it. It can lie inside of a folder that covers it.
  const plain = effective.read.filter((entry) => !byName.includes(entry)).map((entry) => (entry === './' ? allows.readAll : entry));
  return {
    action: 'run',
    task: { id, attempt },
    version: digest,
    allows: [
      ...[...plain, ...byName.map(allows.named)].map((entry) => allows.read(project, entry)),
      ...(changes === null ? [] : [allows.changes(changes)]),
      ...effective.write.map((entry) => allows.write(project, entry === './' ? allows.writeAll : entry)),
      ...commands.map(allows.commands),
    ],
  };
};

/**
 * Writes the notice of a start.
 *
 * @param {import('./submission.mjs').SealedForm} form - The sealed form.
 * @param {{language: 'en' | 'zh', labels: {role?: string, client?: string}, seconds: number}} around - The language, the names for display and the time limit that holds.
 * @returns {{lines: string[], facts: object}} The lines, and the facts, in which nothing that agy has not said yet is given as known.
 */
export const noticeFor = (form, { language, labels, seconds }) => {
  const { task, effective, options, resume, caller, digest, template, changes, commands } = form;
  const project = projectOf(form);
  const phrases = PHRASES[language];
  const role = labels.role ?? template;
  const isEditing = isGranted(effective.write);
  const aboutFiles = (name) => {
    if (isEditing) return phrases.edits(name, changes !== null);
    return changes === null ? phrases.files(name, form.named.length > 0) : phrases.changes(name);
  };
  const details = (length) => ({
    task: `${named(task.id, length.id)}.${task.attempt}`,
    role: role === null ? null : named(role, length.name),
    model: options.model === undefined ? null : named(options.model, length.name),
    effort: options.effort ?? null,
    minutes: Math.ceil(seconds / 60),
    goesOn: resume !== null,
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
      continuation: 'It starts by itself after this notice.',
    },
  };
};
