// SPDX-License-Identifier: Apache-2.0
// Adapted from a reference plugin under the Apache License 2.0; see NOTICE. Changed for the agy plugin.
/** @file Prepares PromptAsset text for agy, without effects. */

/** The change notice that adapted files carry and that never reaches agy. */
export const CHANGE_NOTICE =
  'Adapted from a reference plugin under the Apache License 2.0; see NOTICE. Changed for the agy plugin.';

// WHY: licence and provenance text is for readers of the plugin source, never for the delegate model.
const MARKER_LINE = /^\s*<!--\s*(?:SPDX-License-Identifier:[^>]*|Adapted from a reference plugin[^>]*)-->\s*$/;
const PLACEHOLDER = /\{\{([A-Z][A-Z0-9_]*)\}\}/g;

/**
 * Removes the provenance markers from a Markdown template.
 *
 * A marker is a line that holds only an HTML comment with the SPDX identifier or the change
 * notice. The function also drops the blank lines that lead the remaining text, so the prompt
 * starts with template text.
 *
 * @param {string} template - The template text as stored in the plugin.
 * @returns {string} The template without markers.
 */
export const stripProvenance = (template) =>
  template
    .split('\n')
    .filter((line) => !MARKER_LINE.test(line))
    .join('\n')
    .replace(/^\s*\n/, '');

/**
 * Interpolates `{{NAME}}` placeholders in one pass.
 *
 * A value that holds `{{NAME}}` stays literal, because the pass never rescans inserted text.
 *
 * @param {string} template - The template text.
 * @param {Record<string, string>} values - The value of each placeholder.
 * @returns {string} The rendered prompt.
 * @throws {Error} When the template names a placeholder without a value.
 */
export const renderPrompt = (template, values) =>
  template.replace(PLACEHOLDER, (_, name) => {
    if (!Object.hasOwn(values, name)) throw new Error(`The prompt template needs a value for ${name}.`);
    return values[name];
  });

/**
 * Removes every `$comment` annotation from a schema before agy receives it.
 *
 * @param {unknown} schema - The schema as stored in the plugin.
 * @returns {unknown} A copy of the schema without `$comment` keys.
 */
export const schemaForSend = (schema) => {
  if (Array.isArray(schema)) return schema.map(schemaForSend);
  if (schema === null || typeof schema !== 'object') return schema;
  return Object.fromEntries(
    Object.entries(schema)
      .filter(([key]) => key !== '$comment')
      .map(([key, value]) => [key, schemaForSend(value)]),
  );
};
