// SPDX-License-Identifier: Apache-2.0
/** @file Defines every record that the journal of a task can hold, and folds them into what they say together. */

import { isSealedForm } from './submission.mjs';

/** The most bytes that a record takes which closes something: the creation, the seal or the withdrawal of an object, and a cancel. */
export const CLOSING_BYTES = 1024;

/** The kinds of material that a task can own. */
export const CLASSES = Object.freeze(['exchange', 'log', 'snapshot', 'copy', 'changeset', 'run', 'recovery']);

const isWhole = (value) => Number.isSafeInteger(value) && value >= 0;
const isCount = (value) => isWhole(value) && value >= 1;
const isDigest = (value) => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
const isAction = (value) => typeof value === 'string' && /^[a-z][a-z0-9_]{0,63}$/.test(value);
const isObject = (value) => typeof value === 'string' && /^[0-9a-f]{16}$/.test(value);
const isInode = (value) => typeof value === 'string' && /^\d{1,20}$/.test(value);
const isOneOf = (values) => (value) => values.includes(value);
// The own proof of a channel: a few whole numbers whose meaning only the channel knows.
const isEvidence = (value) =>
  value !== null && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length <= 8 && Object.entries(value).every(([name, number]) => /^[a-zA-Z]\w{0,31}$/.test(name) && isWhole(number));
// WHY: small letters alone keep two places from being one on a disk that does not tell letter cases apart.
const isPlace = (value) => typeof value === 'string' && /^(?:[a-z0-9][a-z0-9_-]{0,63}(?:\.[a-z0-9]{1,8})?)(?:\/[a-z0-9][a-z0-9_-]{0,63}(?:\.[a-z0-9]{1,8})?){0,3}$/.test(value);

/**
 * One record of a task.
 *
 * An object is a file or folder that the task owns: it is registered with its place and its upper
 * size, then created, then sealed with its real size and digest; or it is withdrawn before it
 * exists. A record on a form names the form by its digest. A notice names its channel, the moment
 * when it was complete, and what the channel itself needs to judge it. A start and a cancel also name the task
 * and the attempt, so the same attempt cannot start again under a form that was sealed anew.
 *
 * @typedef {{kind: 'prepared', at: number, sealed: import('./submission.mjs').SealedForm}
 *   | {kind: 'notice', form: string, action: string, channel: string, at: number, evidence: Record<string, number>}
 *   | {kind: 'receipt', form: string, action: string, at: number}
 *   | {kind: 'approval', form: string, source: 'native_prompt', at: number}
 *   | {kind: 'release', form: string, task: string, attempt: number, action: string, at: number}
 *   | {kind: 'cancel', form: string, task: string, attempt: number, at: number}
 *   | {kind: 'object_registered', at: number, object: string, area: 'state' | 'work', path: string, class: string, shape: 'file' | 'tree', bytes: number, entries: number}
 *   | {kind: 'object_created', at: number, object: string, dev: string, ino: string}
 *   | {kind: 'object_sealed', at: number, object: string, bytes: number, entries: number, taken: number, digest: string}
 *   | {kind: 'object_withdrawn', at: number, object: string}} TaskRecord
 */

const FIELDS = new Map(Object.entries({
  prepared: { at: isWhole, sealed: isSealedForm },
  notice: { form: isDigest, action: isAction, channel: isAction, at: isWhole, evidence: isEvidence },
  receipt: { form: isDigest, action: isAction, at: isWhole },
  // WHY: the list of sources is closed, so no text of a model, a log or another program can ever count as an approval.
  approval: { form: isDigest, source: isOneOf(['native_prompt']), at: isWhole },
  release: { form: isDigest, task: isDigest, attempt: isCount, action: isAction, at: isWhole },
  cancel: { form: isDigest, task: isDigest, attempt: isCount, at: isWhole },
  object_registered: { at: isWhole, object: isObject, area: isOneOf(['state', 'work']), path: isPlace, class: isOneOf(CLASSES), shape: isOneOf(['file', 'tree']), bytes: isWhole, entries: isCount },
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
 * @property {'state' | 'work'} area - Whether it lies among the control records or where a run may write.
 * @property {string} path - The place inside the area.
 * @property {string} class - The kind of material.
 * @property {'file' | 'tree'} shape - A single file, or a folder with everything below it.
 * @property {'registered' | 'created' | 'sealed' | 'withdrawn'} state - How far it got.
 * @property {number} bytes - The upper size.
 * @property {number} entries - The upper number of files, folders and links.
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
 * @property {readonly TaskObject[]} objects - The objects in the order of their registration.
 */

/**
 * Describes a task without records.
 *
 * @param {string} key - The key of the task.
 * @returns {TaskView} The empty view.
 */
export const emptyView = (key) => ({ key, forms: [], cancelled: [], objects: [] });

const isWithin = (one, other) => one === other || one.startsWith(`${other}/`);
const collide = (one, other) => one.area === other.area && (isWithin(one.path, other.path) || isWithin(other.path, one.path));

const onObject = (from, change) => (view, record) => {
  const found = view.objects.find(({ object }) => object === record.object);
  if (!from.includes(found?.state)) return { problem: `An object cannot be ${record.kind.slice('object_'.length)} now.` };
  return { view: { ...view, objects: view.objects.map((entry) => (entry === found ? { ...entry, ...change(record) } : entry)) } };
};

const onForm = (view, { form }) => (view.forms.some(({ digest }) => digest === form) ? { view } : { problem: 'A record names a form that was not prepared.' });

const onAttempt = (view, { form, task, attempt }) =>
  view.forms.some((one) => one.digest === form && one.task.key === task && one.task.attempt === attempt) ? { view } : { problem: 'A record names an attempt that was not prepared.' };

const EFFECTS = {
  prepared: (view, { sealed }) => {
    if (sealed.task.key !== view.key || view.forms.some(({ task }) => task.id !== sealed.task.id)) return { problem: 'A form belongs to another task.' };
    if (view.forms.some(({ digest }) => digest === sealed.digest)) return { problem: 'A form was prepared twice.' };
    return { view: { ...view, forms: [...view.forms, sealed] } };
  },
  notice: onForm,
  receipt: onForm,
  approval: onForm,
  release: onAttempt,
  cancel: (view, record) => {
    if (view.cancelled.includes(record.attempt)) return { problem: 'An attempt was cancelled twice.' };
    const { problem } = onAttempt(view, record);
    return problem ? { problem } : { view: { ...view, cancelled: [...view.cancelled, record.attempt] } };
  },
  object_registered: (view, { object, area, path, class: kind, shape, bytes, entries }) => {
    if (view.forms.length === 0) return { problem: 'An object belongs to no prepared form.' };
    if (area === 'state' && isWithin(path, 'journal')) return { problem: 'An object lies among the records.' };
    const place = { area, path };
    if (view.objects.some((other) => other.object === object || (other.state !== 'withdrawn' && collide(other, place)))) return { problem: 'Another object has this place.' };
    return { view: { ...view, objects: [...view.objects, { object, area, path, class: kind, shape, state: 'registered', bytes, entries, identity: null, sealed: null }] } };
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

/**
 * Counts the records that a task still needs to close what it began.
 *
 * @param {TaskView} view - What the records say.
 * @returns {number} One for each attempt that may still be cancelled, and the open steps of each object.
 */
export const owed = ({ forms, cancelled, objects }) => {
  const attempts = new Set(forms.map(({ task }) => task.attempt));
  return attempts.size - cancelled.length + objects.reduce((sum, { state }) => sum + OWED_BY_OBJECT[state], 0);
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
