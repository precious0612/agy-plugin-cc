// SPDX-License-Identifier: Apache-2.0
/** @file Builds the environment that every agy process receives, without effects. */

/** The variable that marks a process as part of a delegated agy run. */
export const DELEGATION_MARKER = 'AGYCC_DELEGATED';

/** The agy variable that holds the background self-update. */
export const UPDATE_HOLD_VARIABLE = 'AGY_CLI_DISABLE_AUTO_UPDATE';

// WHY: the terminal sandbox cannot read a shell outside the system folders, so these lead the PATH of such a task.
const SYSTEM_PATH = Object.freeze(['/usr/bin', '/bin', '/usr/sbin', '/sbin']);

// WHY: probes and the conversation cleanup run outside any job budget, so they always hold the update.
const ALWAYS_HELD = Object.freeze(['probe', 'cleanup']);

const holdOn = (defaults) => defaults?.values?.['update-hold']?.value === true;

// WHY: Windows environments can spell the variable `Path`, and the sandbox PATH must replace that spelling, not add a second one.
const pathOf = (env) => (env.PATH === undefined && 'Path' in env ? 'Path' : 'PATH');

/**
 * Builds the environment of an agy process from the environment of the worker.
 *
 * The process receives the full environment of the worker, so inherited MCP servers and hooks keep
 * their variables. The delegation marker lets the plugin stand down when agy loads it again.
 * Probes and the cleanup always hold the self-update; job runs hold it only while the update-hold
 * default is on and otherwise keep the user's own value. A sandboxed process gets the system
 * folders first on its PATH outside native Windows. The function sets no
 * credential variable and moves neither HOME nor the agy configuration folder. A call with only the
 * parent environment adds the marker alone.
 *
 * @param {Record<string, string | undefined>} parentEnv - The environment of the worker.
 * @param {string} [platform] - The operating system platform, which decides the sandbox PATH.
 * @param {'probe' | 'review' | 'task-write' | 'task-read-only' | 'seed' | 'gate' | 'cleanup'} [jobClass] - The class of the agy process; absent means a job run.
 * @param {import('./state-defaults.mjs').DefaultsView | null} [defaults] - The plugin defaults, whose update hold applies to job runs.
 * @param {{sandbox?: boolean}} [options] - Whether argv includes --sandbox.
 * @returns {Record<string, string | undefined>} A new environment.
 */
export const agyEnv = (parentEnv, platform, jobClass, defaults, { sandbox = false } = {}) => {
  const held = ALWAYS_HELD.includes(jobClass) || holdOn(defaults);
  const sandboxPath = sandbox && platform !== undefined && platform !== 'win32';
  const key = pathOf(parentEnv);
  const inherited = parentEnv[key];
  return {
    ...parentEnv,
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
