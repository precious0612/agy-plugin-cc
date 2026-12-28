// SPDX-License-Identifier: Apache-2.0
/** @file Defines every record that the journal of a task can hold, and folds them into what they say together. */

import { isSealedForm } from './submission.mjs';
import { CLASSES, collide } from './task-places.mjs';

/** The most bytes that a record takes which closes something: the creation, the seal or the withdrawal of an object, a cancel, and the end of a run. */
export const CLOSING_BYTES = 1024;

/** How a run can end. A stopped one was ended by a rule of the component, a refused one never reached the agent. */
export const OUTCOMES = Object.freeze(['completed', 'failed', 'cancelled', 'stopped', 'refused']);

const MOST_NEEDS = 16;

const isWhole = (value) => Number.isSafeInteger(value) && value >= 0;
const isCount = (value) => isWhole(value) && value >= 1;
const isDigest = (value) => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
const isAction = (value) => typeof value === 'string' && /^[a-z][a-z0-9_]{0,63}$/.test(value);
const isObject = (value) => typeof value === 'string' && /^[0-9a-f]{16}$/.test(value);
const areObjects = (value) => Array.isArray(value) && value.length <= MOST_NEEDS && new Set(value).size === value.length && value.every((one) => isObject(one));
const isInode = (value) => typeof value === 'string' && /^\d{1,20}$/.test(value);
const isVersion = (value) => typeof value === 'string' && /^\d{1,5}\.\d{1,5}\.\d{1,5}$/.test(value);
const isOneOf = (values) => (value) => values.includes(value);
// The own proof of a channel: a few whole numbers whose meaning only the channel knows.
const isEvidence = (value) =>
  value !== null && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length <= 8 && Object.entries(value).every(([name, number]) => /^[a-zA-Z]\w{0,31}$/.test(name) && isWhole(number));
// WHY: small letters alone keep two places from being one on a disk that does not tell letter cases apart.
const isPlace = (value) => typeof value === 'string' && /^(?:[a-z0-9][a-z0-9_-]{0,63}(?:\.[a-z0-9]{1,8})?)(?:\/[a-z0-9][a-z0-9_-]{0,63}(?:\.[a-z0-9]{1,8})?){0,3}$/.test(value);

const isStart = (value) => value === null || (typeof value === 'string' && value.length > 0 && value.length <= 100);

/**
 * One record of a task.
 *
 * An object is a file or folder that the task owns: it is registered with its kind, its path in the
 * folder of that kind, its upper size and the objects that it cannot do without, then created, then
 * sealed with its real size and digest; or it is withdrawn before it exists. A record on a form names the form by its digest. A notice names its channel, the moment
 * when it was complete, and what the channel itself needs to judge it. A start and a cancel also name the task
 * and the attempt, so the same attempt cannot start again under a form that was sealed anew.
 *
 * A run has five records in this order: the release, with which the server gives the one right to
 * start; `begun`, with which one supervisor takes it and names itself by its number and its start
 * time, or by null when the system did not tell that time; `spawned`, right before the agent gets the
 * text; `received`, once the agent confirmed it with its first step; and `ended`, which can follow
 * any of the last three. Without `received` nobody knows whether the agent took the text.
 *
 * @typedef {{kind: 'prepared', at: number, sealed: import('./submission.mjs').SealedForm}
 *   | {kind: 'notice', form: string, action: string, channel: string, at: number, evidence: Record<string, number>}
 *   | {kind: 'receipt', form: string, action: string, at: number}
 *   | {kind: 'approval', form: string, action: string, source: 'native_prompt', at: number}
 *   | {kind: 'release', form: string, task: string, attempt: number, action: string, at: number}
 *   | {kind: 'cancel', form: string, task: string, attempt: number, at: number}
 *   | {kind: 'begun', form: string, task: string, attempt: number, at: number, pid: number, started: string | null}
 *   | {kind: 'spawned', form: string, task: string, attempt: number, at: number, pid: number, version: string}
 *   | {kind: 'received', form: string, task: string, attempt: number, at: number, bytes: number, digest: string}
 *   | {kind: 'ended', form: string, task: string, attempt: number, at: number, outcome: string, code: string}
 *   | {kind: 'object_registered', at: number, object: string, class: string, path: string, shape: 'file' | 'tree', bytes: number, entries: number, needs: string[]}
 *   | {kind: 'object_created', at: number, object: string, dev: string, ino: string}
 *   | {kind: 'object_sealed', at: number, object: string, bytes: number, entries: number, taken: number, digest: string}
 *   | {kind: 'object_withdrawn', at: number, object: string}} TaskRecord
 */

const ATTEMPT = Object.freeze({ form: isDigest, task: isDigest, attempt: isCount, at: isWhole });

const FIELDS = new Map(Object.entries({
  prepared: { at: isWhole, sealed: isSealedForm },
  notice: { form: isDigest, action: isAction, channel: isAction, at: isWhole, evidence: isEvidence },
  receipt: { form: isDigest, action: isAction, at: isWhole },
  // WHY: the list of sources is closed, so no text of a model, a log or another program can ever count as an approval.
  approval: { form: isDigest, action: isAction, source: isOneOf(['native_prompt']), at: isWhole },
  release: { ...ATTEMPT, action: isAction },
  cancel: ATTEMPT,
  begun: { ...ATTEMPT, pid: isCount, started: isStart },
  spawned: { ...ATTEMPT, pid: isCount, version: isVersion },
  received: { ...ATTEMPT, bytes: isWhole, digest: isDigest },
  ended: { ...ATTEMPT, outcome: isOneOf(OUTCOMES), code: isAction },
  object_registered: { at: isWhole, object: isObject, class: isOneOf(CLASSES), path: isPlace, shape: isOneOf(['file', 'tree']), bytes: isWhole, entries: isCount, needs: areObjects },
  object_created: { at: isWhole, object: isObject, dev: isInode, ino: isInode },
  object_sealed: { at: isWhole, object: isObject, bytes: isWhole, entries: isCount, taken: isWhole, digest: isDigest },
  object_withdrawn: { at: isWhole, object: isObject },
}));

/**
 * Tells whether a value has the exact form of a record.
 *
 * @param {unknown} record - The value.
 * @returns {boolean} False for an unknown kind, a missing or an additional field.
 */
export const isTaskRecord = (record) => {
  const fields = FIELDS.get(record?.kind);
  if (fields === undefined) return false;
  const known = Object.entries(fields);
  return Object.keys(record).length === known.length + 1 && known.every(([name, fits]) => fits(record[name]));
};

/**
 * An object of a task as its records describe it.
 *
 * @typedef {object} TaskObject
 * @property {string} object - The id.
 * @property {string} class - The kind of material, which decides its folder.
 * @property {string} path - The place inside of that folder.
 * @property {'file' | 'tree'} shape - A single file, or a folder with everything below it.
 * @property {'registered' | 'created' | 'sealed' | 'withdrawn'} state - How far it got.
 * @property {number} bytes - The upper size.
 * @property {number} entries - The upper number of files, folders and links.
 * @property {readonly string[]} needs - The objects of the task that this one cannot do without.
 * @property {{dev: string, ino: string} | null} identity - The identity on the disk, once it exists.
 * @property {{bytes: number, entries: number, taken: number, digest: string} | null} sealed - What the seal noted: the logical size, the number of entries, the bytes that count against the limits, and the digest of the content.
 */

/**
 * What the records of a task say together.
 *
 * @typedef {object} TaskView
 * @property {string} key - The key of the task.
 * @property {readonly import('./submission.mjs').SealedForm[]} forms - The prepared forms in their order.
 * @property {readonly number[]} cancelled - The cancelled attempts.
 * @property {readonly {attempt: number, stage: 'released' | 'begun' | 'spawned' | 'received' | 'ended'}[]} runs - How far the run of each released attempt got.
 * @property {readonly TaskObject[]} objects - The objects in the order of their registration.
 */

/**
 * Describes a task without records.
 *
 * @param {string} key - The key of the task.
 * @returns {TaskView} The empty view.
 */
export const emptyView = (key) => ({ key, forms: [], cancelled: [], runs: [], objects: [] });

/** The action of a release that starts the agent. */
export const RUN = 'run';

const stageOf = (view, attempt) => view.runs.find((run) => run.attempt === attempt)?.stage;

/**
 * Tells whether a run of a task can still be at work. A supervisor that was killed leaves its run in this state, because nobody knows then what it left behind.
 *
 * @param {TaskView} view - What the records say.
 * @returns {boolean} True for a released attempt without an end.
 */
export const isAtWork = ({ runs }) => runs.some(({ stage }) => stage !== 'ended');

const onObject = (from, change) => (view, record) => {
  const found = view.objects.find(({ object }) => object === record.object);
  if (!from.includes(found?.state)) return { problem: `An object cannot be ${record.kind.slice('object_'.length)} now.` };
  return { view: { ...view, objects: view.objects.map((entry) => (entry === found ? { ...entry, ...change(record) } : entry)) } };
};

const onForm = (view, { form }) => (view.forms.some(({ digest }) => digest === form) ? { view } : { problem: 'A record names a form that was not prepared.' });

const onAttempt = (view, { form, task, attempt }) =>
  view.forms.some((one) => one.digest === form && one.task.key === task && one.task.attempt === attempt) ? { view } : { problem: 'A record names an attempt that was not prepared.' };

const onRun = (from, stage) => (view, record) => {
  const { problem } = onAttempt(view, record);
  if (problem) return { problem };
  if (!from.includes(stageOf(view, record.attempt))) return { problem: `A run cannot be ${stage} now.` };
  return { view: { ...view, runs: view.runs.map((run) => (run.attempt === record.attempt ? { ...run, stage } : run)) } };
};

const EFFECTS = {
  prepared: (view, { sealed }) => {
    if (sealed.task.key !== view.key || view.forms.some(({ task }) => task.id !== sealed.task.id)) return { problem: 'A form belongs to another task.' };
    if (view.forms.some(({ digest }) => digest === sealed.digest)) return { problem: 'A form was prepared twice.' };
    return { view: { ...view, forms: [...view.forms, sealed] } };
  },
  notice: onForm,
  receipt: onForm,
  approval: onForm,
  release: (view, record) => {
    const { problem } = onAttempt(view, record);
    if (problem || record.action !== RUN) return problem ? { problem } : { view };
    if (stageOf(view, record.attempt) !== undefined) return { problem: 'An attempt was released twice.' };
    return { view: { ...view, runs: [...view.runs, { attempt: record.attempt, stage: 'released' }] } };
  },
  begun: onRun(['released'], 'begun'),
  spawned: onRun(['begun'], 'spawned'),
  received: onRun(['spawned'], 'received'),
  ended: onRun(['begun', 'spawned', 'received'], 'ended'),
  cancel: (view, record) => {
    if (view.cancelled.includes(record.attempt)) return { problem: 'An attempt was cancelled twice.' };
    if (stageOf(view, record.attempt) === 'ended') return { problem: 'An attempt that has ended was cancelled.' };
    const { problem } = onAttempt(view, record);
    return problem ? { problem } : { view: { ...view, cancelled: [...view.cancelled, record.attempt] } };
  },
  object_registered: (view, { object, class: kind, path, shape, bytes, entries, needs }) => {
    if (view.forms.length === 0) return { problem: 'An object belongs to no prepared form.' };
    const present = view.objects.filter(({ state }) => state !== 'withdrawn');
    if (view.objects.some((other) => other.object === object) || present.some((other) => collide(other, { class: kind, path }))) return { problem: 'Another object has this place.' };
    if (!needs.every((one) => present.some((other) => other.object === one))) return { problem: 'An object needs another one that does not exist.' };
    return { view: { ...view, objects: [...view.objects, { object, class: kind, path, shape, state: 'registered', bytes, entries, needs, identity: null, sealed: null }] } };
  },
  object_created: onObject(['registered'], ({ dev, ino }) => ({ state: 'created', identity: { dev, ino } })),
  object_sealed: onObject(['created'], ({ bytes, entries, taken, digest }) => ({ state: 'sealed', sealed: { bytes, entries, taken, digest } })),
  object_withdrawn: onObject(['registered'], () => ({ state: 'withdrawn' })),
};

/**
 * Adds one record to what the earlier ones say.
 *
 * @param {TaskView} view - What the earlier records say.
 * @param {TaskRecord} record - The next record, whose form was checked.
 * @returns {{view: TaskView} | {problem: string}} The new view, or why the record cannot follow the earlier ones.
 */
export const follow = (view, record) => EFFECTS[record.kind](view, record);

const OWED_BY_OBJECT = { registered: 2, created: 1, sealed: 0, withdrawn: 0 };
// A run can end only after it was taken, so a released one needs both records.
const OWED_BY_RUN = { released: 2, begun: 1, spawned: 1, received: 1, ended: 0 };

/**
 * Counts the records that a task still needs to close what it began.
 *
 * @param {TaskView} view - What the records say.
 * @returns {number} One for each attempt that may still be cancelled, and the open steps of each run and each object.
 */
export const owed = (view) => {
  const cancellable = Array.from(new Set(view.forms.map(({ task }) => task.attempt))).filter((attempt) => !view.cancelled.includes(attempt) && stageOf(view, attempt) !== 'ended');
  const open = [...view.runs.map(({ stage }) => OWED_BY_RUN[stage]), ...view.objects.map(({ state }) => OWED_BY_OBJECT[state])];
  return open.reduce((sum, count) => sum + count, cancellable.length);
};

/**
 * Tells whether a journal can take a record and still close everything that is open.
 *
 * @param {{records: number, bytes: number, view: TaskView}} before - The journal so far.
 * @param {{records: number, bytes: number, view: TaskView}} after - The journal with the record.
 * @param {{records: number, bytes: number}} limits - The limits of one journal.
 * @returns {boolean} True for every record that closes something, and for others only while enough room is left.
 */
export const hasRoom = (before, after, limits) => {
  const open = owed(after.view);
  return open < owed(before.view) || (after.records + open <= limits.records && after.bytes + open * CLOSING_BYTES <= limits.bytes);
};
