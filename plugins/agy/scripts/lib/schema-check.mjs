// SPDX-License-Identifier: Apache-2.0
/** @file Validates a JSON value against the JSON Schema keywords that the plugin's output schemas use, without effects. */

/**
 * One schema violation.
 *
 * @typedef {{path: string, message: string}} SchemaError
 */

// WHY: annotation keywords carry no constraint, so the validator accepts them without a check.
const ANNOTATIONS = new Set(['$schema', '$comment', '$id', 'title', 'description']);
const CHECKED = new Set([
  'type',
  'enum',
  'required',
  'properties',
  'additionalProperties',
  'items',
  'minLength',
  'minimum',
  'maximum',
]);

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

const TYPE_TESTS = {
  object: isObject,
  array: Array.isArray,
  string: (value) => typeof value === 'string',
  integer: Number.isInteger,
  number: (value) => typeof value === 'number' && Number.isFinite(value),
  boolean: (value) => typeof value === 'boolean',
  null: (value) => value === null,
};

const error = (path, message) => ({ path, message });

/** The keywords that this check knows, for a sentence about them. */
export const KEYWORDS = Object.freeze([...CHECKED]);

const MOST_LEVELS = 50;

const isList = (value, fits) => Array.isArray(value) && value.every((one) => fits(one));
const isTextValue = (value) => typeof value === 'string';

const FORMS = Object.freeze({
  type: (value) => [value].flat().length > 0 && [value].flat().every((type) => isTextValue(type) && Object.hasOwn(TYPE_TESTS, type)),
  enum: (value) => isList(value, (option) => !isObject(option) && !Array.isArray(option)),
  required: (value) => isList(value, isTextValue),
  properties: (value, level) => isObject(value) && Object.values(value).every((schema) => isCheckable(schema, level)),
  additionalProperties: (value, level) => typeof value === 'boolean' || isCheckable(value, level),
  items: (value, level) => isCheckable(value, level),
  minLength: Number.isInteger,
  minimum: Number.isFinite,
  maximum: Number.isFinite,
});

/**
 * Tells whether this check can judge every value against a schema.
 *
 * @param {unknown} schema - The schema, also one that somebody else wrote.
 * @param {number} [level] - How deep the schema lies in another one.
 * @returns {boolean} False for an unknown keyword, for a keyword with a value that it cannot have, and for a schema that is nested too deeply.
 */
export const isCheckable = (schema, level = 0) =>
  level < MOST_LEVELS && isObject(schema) && Object.entries(schema).every(([keyword, value]) => ANNOTATIONS.has(keyword) || (Object.hasOwn(FORMS, keyword) && FORMS[keyword](value, level + 1)));

const keywordErrors = (schema, path) =>
  Object.keys(schema)
    .filter((keyword) => !ANNOTATIONS.has(keyword) && !CHECKED.has(keyword))
    .map((keyword) => error(path, `The schema keyword ${keyword} is not supported.`));

const typeErrors = (schema, value, path) => {
  if (schema.type === undefined) return [];
  const types = Array.isArray(schema.type) ? schema.type : [schema.type];
  const known = types.every((type) => TYPE_TESTS[type]);
  if (!known) return [error(path, `The schema type ${types.join(', ')} is not supported.`)];
  return types.some((type) => TYPE_TESTS[type](value)) ? [] : [error(path, `Expected ${types.join(' or ')}.`)];
};

const enumErrors = (schema, value, path) =>
  schema.enum === undefined || schema.enum.some((option) => option === value)
    ? []
    : [error(path, `Expected one of ${schema.enum.map((option) => JSON.stringify(option)).join(', ')}.`)];

const stringErrors = (schema, value, path) =>
  typeof value === 'string' && schema.minLength !== undefined && [...value].length < schema.minLength
    ? [error(path, `Expected at least ${schema.minLength} characters.`)]
    : [];

const numberErrors = (schema, value, path) => {
  if (typeof value !== 'number') return [];
  return [
    ...(schema.minimum !== undefined && value < schema.minimum ? [error(path, `Expected at least ${schema.minimum}.`)] : []),
    ...(schema.maximum !== undefined && value > schema.maximum ? [error(path, `Expected at most ${schema.maximum}.`)] : []),
  ];
};

const objectErrors = (schema, value, path) => {
  if (!isObject(value)) return [];
  const properties = schema.properties ?? {};
  const missing = (schema.required ?? [])
    .filter((name) => !Object.hasOwn(value, name))
    .map((name) => error(`${path}/${name}`, 'Required property is missing.'));
  const extra = Object.keys(value)
    .filter((name) => !Object.hasOwn(properties, name))
    .flatMap((name) => {
      if (schema.additionalProperties === false) return [error(`${path}/${name}`, 'Property is not allowed.')];
      if (isObject(schema.additionalProperties)) return validate(schema.additionalProperties, value[name], `${path}/${name}`);
      return [];
    });
  const nested = Object.keys(properties)
    .filter((name) => Object.hasOwn(value, name))
    .flatMap((name) => validate(properties[name], value[name], `${path}/${name}`));
  return [...missing, ...extra, ...nested];
};

const arrayErrors = (schema, value, path) =>
  Array.isArray(value) && isObject(schema.items)
    ? value.flatMap((item, index) => validate(schema.items, item, `${path}/${index}`))
    : [];

/**
 * Validates a value against a schema.
 *
 * The validator supports the keywords type, enum, required, properties, additionalProperties,
 * items, minLength, minimum and maximum, and ignores the annotation keywords. Any other keyword
 * fails the check, so a schema that the validator cannot judge never passes.
 *
 * @param {object} schema - The JSON Schema.
 * @param {unknown} value - The value to check.
 * @param {string} [path] - The JSON Pointer of the value inside the checked document.
 * @returns {SchemaError[]} The violations; an empty array means the value is valid.
 */
export const validate = (schema, value, path = '') => {
  if (!isObject(schema)) return [error(path, 'The schema is not an object.')];
  const unsupported = keywordErrors(schema, path);
  if (unsupported.length > 0) return unsupported;
  const typed = typeErrors(schema, value, path);
  if (typed.length > 0) return typed;
  return [
    ...enumErrors(schema, value, path),
    ...stringErrors(schema, value, path),
    ...numberErrors(schema, value, path),
    ...objectErrors(schema, value, path),
    ...arrayErrors(schema, value, path),
  ];
};
