// SPDX-License-Identifier: Apache-2.0
/** @file Finds out at the start of the component for which installation it works, from its start arguments and its host alone. It reads, and creates nothing. */

import { readFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { confinementHere } from './confine.mjs';
import { hostInstance, pathProblem } from './instance.mjs';
import { openInstanceFile } from './instance-file.mjs';
import { MOST_BYTES, MOST_CALLS } from './mcp-connection.mjs';
import { channelsOf } from './notice-channels.mjs';
import { VIEW_LIMITS } from './project-view.mjs';
import { refuse } from './refusal.mjs';
import { LIMITS } from './space-rule.mjs';

// WHY: what needs an approval is allowed here, because the user of the host gives it there. There is no web address, because agy gives the model no tool for pages in a run without a terminal.
const HOST_LIMITS = Object.freeze({ read: Object.freeze(['./']), write: Object.freeze(['./']), domains: Object.freeze([]), commands: true, webSearch: true, connectors: true, subagents: true, extensions: true });

const NO_HOST = Object.freeze({ client: null, surface: 'unknown' });

const versionOf = (pluginRoot) => {
  try {
    const { version } = JSON.parse(readFileSync(join(pluginRoot, '.claude-plugin', 'plugin.json'), 'utf8'));
    return typeof version === 'string' ? version : 'unknown';
  } catch {
    return 'unknown';
  }
};

const startedByClaude = ({ env, pluginRoot, user }) => ({
  binding: hostInstance({ dataRoot: env.CLAUDE_PLUGIN_DATA, pluginRoot, user, limits: HOST_LIMITS, seeds: (env.CLAUDE_CODE_PLUGIN_SEED_DIR ?? '').split(delimiter) }),
  workspaces: pathProblem(env.CLAUDE_PROJECT_DIR) === null ? [env.CLAUDE_PROJECT_DIR] : [],
  // The host names no sign that tells a terminal and an editor apart, so nothing is claimed.
  host: { client: 'claude-code', surface: 'unknown' },
});

const startedWithFile = (path) => {
  const binding = openInstanceFile(path);
  return { binding, workspaces: binding.ok ? binding.instance.workspaces : [], host: NO_HOST };
};

const startedAs = (args, circumstances) => {
  const [option, value] = args;
  if (args.length === 2 && option === '--host' && value === 'claude') return startedByClaude(circumstances);
  if (args.length === 2 && option === '--instance') return startedWithFile(value);
  return { binding: refuse('instance_unbound', 'The start arguments name no installation. They are either --host claude or --instance and a file.'), workspaces: [], host: NO_HOST };
};

/**
 * Collects what the component knows about itself, once for its whole life.
 *
 * A start that names no valid installation is no failure: discovery then still answers and names the
 * reason, and everything that needs the installation is refused. No other source is tried.
 *
 * @param {object} start - How the component was started.
 * @param {string[]} start.args - The start arguments.
 * @param {Record<string, string | undefined>} start.env - The environment, of which only the names are read that the host sets for a plugin.
 * @param {string} start.pluginRoot - The place of this copy of the plugin.
 * @param {number | undefined} start.user - The user of this process.
 * @param {{platform: string, arch: string}} start.system - The system.
 * @returns {import('./discovery.mjs').ServerSituation} The facts.
 */
export const situationAt = ({ args, env, pluginRoot, user, system }) => {
  const started = startedAs(args, { env, pluginRoot, user });
  return Object.freeze({
    args,
    version: versionOf(pluginRoot),
    ...started,
    channels: Object.keys(channelsOf(started.host)),
    system,
    confinement: confinementHere(system),
    sizes: { messageBytes: MOST_BYTES, callsAtOnce: MOST_CALLS, view: VIEW_LIMITS, space: LIMITS },
  });
};
