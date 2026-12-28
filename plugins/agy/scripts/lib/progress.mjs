// SPDX-License-Identifier: Apache-2.0
/** @file Says how far a running attempt has come: its stage, and the tool and the file of the last step. None of it is text of agy. */

import { MOST_COLUMNS, columnsOf, named } from './notice-text.mjs';
import { redact } from './redact.mjs';

/**
 * The steps of agy that used a tool: how many there were, and the last one with its number, its tool and the file of the project that it works on.
 *
 * @typedef {{count: number, index: number, tool: string, target: string | null}} Steps
 */

const isWhole = (value) => Number.isSafeInteger(value) && value >= 0;

/**
 * Tells whether a value that was read from a file describes steps.
 *
 * @param {unknown} value - The value.
 * @returns {boolean} False for any other form.
 */
export const isSteps = (value) =>
  value !== null && typeof value === 'object' && isWhole(value.count) && isWhole(value.index) && typeof value.tool === 'string' && (value.target === null || typeof value.target === 'string');

/**
 * Adds what agy tells about one step. An update of an earlier step changes nothing, because only the last one is shown.
 *
 * @param {Steps | null} before - The steps so far, or null.
 * @param {{index: number | null, tool: string, target: string | null}} step - The step. An update need not name the file again.
 * @returns {Steps | null} The steps with it.
 */
export const stepsAfter = (before, { index, tool, target }) => {
  if (!isWhole(index) || (before !== null && index < before.index)) return before;
  // WHY: the name of a file can hold a secret, so it is masked here, before anybody keeps or shows it.
  const file = target === null ? null : redact(target, null).text;
  if (before?.index === index) return file === null || file === before.target ? before : { ...before, target: file };
  return { count: (before?.count ?? 0) + 1, index, tool, target: file };
};

/**
 * Names the stage of an attempt that was started and has no end yet.
 *
 * @param {{spawned?: object, received?: object}} own - The records of the attempt.
 * @param {{hasAnswer: boolean, hasCommands: boolean}} known - Whether the answer of agy is kept already, and whether commands follow it.
 * @returns {'preparing' | 'starting' | 'working' | 'commands' | 'ending'} The stage.
 */
export const stageOf = ({ spawned, received }, { hasAnswer, hasCommands }) => {
  if (hasAnswer) return hasCommands ? 'commands' : 'ending';
  if (received !== undefined) return 'working';
  return spawned === undefined ? 'preparing' : 'starting';
};

const PHRASES = Object.freeze({
  en: Object.freeze({
    line: (task, minutes, what) => `Task ${task}, ${minutes} min: ${what}`,
    step: (count) => `, step ${count}`,
    cancelling: 'a cancel was asked for.',
    preparing: 'the start is being prepared.',
    starting: 'agy starts.',
    working: 'agy works',
    commands: 'the announced commands run.',
    ending: 'the answer is there, and the end is being noted.',
  }),
  zh: Object.freeze({
    line: (task, minutes, what) => `任务 ${task}，已 ${minutes} 分钟：${what}`,
    step: (count) => `，第 ${count} 步`,
    cancelling: '已请求取消。',
    preparing: '正在准备启动。',
    starting: 'agy 正在启动。',
    working: 'agy 正在工作',
    commands: '正在运行已预告的命令。',
    ending: '回答已保存，正在记录结束。',
  }),
});

/**
 * Writes one line for the person who waits. It announces nothing: whatever it names was announced before the start.
 *
 * @param {{task: {id: string, attempt: number}, state: string, progress: {stage: string, steps: number | null, tool: string | null, target: string | null}}} report - The report about an attempt that goes on.
 * @param {{language: 'en' | 'zh', minutes: number}} around - The language, and how long the attempt goes on already.
 * @returns {string} The line, which fits into the width of a notice. A file that does not fit is left out.
 */
export const progressLine = ({ task, state, progress }, { language, minutes }) => {
  const phrases = PHRASES[language];
  const { stage, steps, tool, target } = progress;
  const hasSteps = state !== 'cancelling' && stage === 'working' && steps !== null;
  const what = phrases[state === 'cancelling' ? 'cancelling' : stage] + (hasSteps ? `${phrases.step(steps)}: ${tool}` : '');
  const line = phrases.line(`${named(task.id, 24)}.${task.attempt}`, minutes, what);
  if (!hasSteps || target === null) return line;
  const file = target.split('/').map((part) => named(part, MOST_COLUMNS)).join('/');
  return columnsOf(`${line} ${file}`) <= MOST_COLUMNS ? `${line} ${file}` : line;
};
