// SPDX-License-Identifier: Apache-2.0
/** @file Builds the environment that every agy process receives, without effects. */

/** The variable that marks a process as part of a delegated agy run. */
export const DELEGATION_MARKER = 'AGYCC_DELEGATED';

/** The agy variable that holds the background self-update. */
export const UPDATE_HOLD_VARIABLE = 'AGY_CLI_DISABLE_AUTO_UPDATE';

// WHY: the terminal sandbox cannot read a shell outside the system folders, so these lead the PATH of such a task.
const SYSTEM_PATH = Object.freeze(['/usr/bin', '/bin', '/usr/sbin', '/sbin']);

// WHY: these variables belong to the Claude Code session or to one of its plugins. agy needs none of them, and they can hold a session credential, the data folder of another plugin or the transcript path that a companion plugin exports.
const HOST_CONTEXT = /^(?:CLAUDECODE|CLAUDE_.*|ANTHROPIC_.*|[A-Z0-9]+_COMPANION_.*|PLUGIN_ROOT|PLUGIN_DATA)$/i;

const withoutHostContext = (env) => Object.fromEntries(Object.entries(env).filter(([name]) => !HOST_CONTEXT.test(name)));

const holdOn = (defaults) => defaults?.values?.['update-hold']?.value === true;

// WHY: Windows environments can spell the variable `Path`, and the sandbox PATH must replace that spelling, not add a second one.
const pathOf = (env) => (env.PATH === undefined && 'Path' in env ? 'Path' : 'PATH');

/**
 * Builds the environment of an agy process from the environment of the worker.
 *
 * The process receives the user's environment, so inherited MCP servers and hooks keep their
 * variables, without the variables that the Claude Code session and its plugins add. The delegation
 * marker lets the plugin stand down when agy loads it again. Probes run outside any job budget and
 * always hold the self-update; job runs hold it only while the update-hold default is on and
 * otherwise keep the user's own value. A process whose commands run in agy's sandbox gets the
 * system folders first on its PATH outside native Windows. The function sets no credential variable
 * and moves neither HOME nor the agy configuration folder.
 *
 * @param {Record<string, string | undefined>} parentEnv - The environment of the worker.
 * @param {string} [platform] - The operating system platform, which decides the sandbox PATH.
 * @param {'probe' | 'review' | 'task-write' | 'task-read-only' | 'seed' | 'gate'} [jobClass] - The class of the agy process; absent means a job run.
 * @param {import('./state-defaults.mjs').DefaultsView | null} [defaults] - The plugin defaults, whose update hold applies to job runs.
 * @param {{sandbox?: boolean}} [options] - Whether the commands of the run start in agy's sandbox.
 * @returns {Record<string, string | undefined>} A new environment.
 */
export const agyEnv = (parentEnv, platform, jobClass, defaults, { sandbox = false } = {}) => {
  const held = jobClass === 'probe' || holdOn(defaults);
  const sandboxPath = sandbox && platform !== undefined && platform !== 'win32';
  const key = pathOf(parentEnv);
  const inherited = parentEnv[key];
  return {
    ...withoutHostContext(parentEnv),
    [DELEGATION_MARKER]: '1',
    ...(held ? { [UPDATE_HOLD_VARIABLE]: 'true' } : {}),
    ...(sandboxPath ? { [key]: [...SYSTEM_PATH, ...(inherited ? [inherited] : [])].join(':') } : {}),
  };
};

/**
 * Builds the environment of a local agy probe, such as `agy --version`.
 *
 * A probe also holds the background self-update, so the binary that the probe reports stays the
 * binary that the run starts.
 *
 * @param {Record<string, string | undefined>} parentEnv - The environment of the caller.
 * @returns {Record<string, string | undefined>} A new environment with the delegation marker and the update hold.
 */
export const agyProbeEnv = (parentEnv) => agyEnv(parentEnv, undefined, 'probe');
