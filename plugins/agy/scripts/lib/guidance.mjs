// SPDX-License-Identifier: Apache-2.0
/** @file Holds the family, the retry rule and the fix text of each failure class and command error, without effects. */

/**
 * The guidance of one failure class, command error or readiness check.
 *
 * Setup next steps, launch refusals and result guidance render the same entry for the same cause.
 * The text is plugin text, so it renders outside the delegate block.
 *
 * @typedef {object} GuidanceEntry
 * @property {string} id - The class or command error type, with `.<reason>` for a reason such as `capability_missing.agy_not_found`, or `R<n>` for a readiness check without a class.
 * @property {string} family - The family of the cause: sandbox, installation, sign-in, network, billing, configuration, state, host or usage.
 * @property {'yes' | 'no' | 'after_fix'} retry - Whether a retry can succeed: at once, never, or after the fix.
 * @property {string} text - The fixed fix text with its parameters filled.
 */

/** The four documented install commands, which setup shows and never runs. */
export const INSTALL_COMMANDS = Object.freeze([
  'macOS, Linux: curl -fsSL https://antigravity.google/cli/install.sh | bash',
  'macOS with Homebrew: brew install --cask antigravity-cli',
  'Windows PowerShell: irm https://antigravity.google/cli/install.ps1 | iex',
  'Windows CMD: curl -fsSL https://antigravity.google/cli/install.cmd -o install.cmd && install.cmd && del install.cmd',
]);

/** The update command of each install channel. */
export const UPDATE_COMMANDS = Object.freeze({ native: 'agy update', homebrew: 'brew upgrade --cask antigravity-cli', override: 'agy update' });

/** The text that the setup body shows when the shell finds no node. */
export const MISSING_NODE_TEXT = [
  'The /agy commands need Node.js 22 or later on the PATH that Claude Code uses. Claude Code\'s native installer does not include Node.js.',
  'Install a current LTS release from https://nodejs.org/en/download or with your package manager.',
  'Open a new terminal, restart Claude Code, then run /agy:setup again.',
].join('\n');

const AGY_HOSTS = 'daily-cloudcode-pa.googleapis.com, cloudcode-pa.googleapis.com, jetski-webchannel.googleapis.com and oauth2.googleapis.com';

const installText = () =>
  ['No agy CLI was found. Install it with one of these commands, which the plugin never runs:', ...INSTALL_COMMANDS.map((line) => `  ${line}`), 'Then open a new terminal, run agy once and sign in.'].join('\n');

const exclusionJson = (dataFolder) =>
  JSON.stringify({ sandbox: { excludedCommands: [`node "${dataFolder}/launcher/agy-launcher.mjs" *`] } }, null, 2);

const settingsFileLabel = (p) => (p.settingsFile ? String(p.settingsFile) : 'your user settings file');

const entryLines = (p) =>
  p.entry === 'risk'
    ? [
        `No exclusion entry is shown: a registered plugin root lies in a folder that sandboxed commands can write (${p.riskRoots}).`,
        'A sandboxed command could rewrite that root\'s companion script, and the stable launcher would then run it outside the sandbox with full access.',
        'Load the plugin from a folder outside the working folder, TMPDIR and the folders that your settings let sandboxed commands write.',
      ]
    : [
        `This optional entry in ${settingsFileLabel(p)} runs every /agy command except /agy:setup outside the sandbox without a retry:`,
        '',
        exclusionJson(p.dataFolder),
        '',
        'The entry stays valid across plugin updates.',
        'Excluded calls run outside the sandbox with your full user access.',
        'agy then runs your Antigravity hooks and MCP servers with full access, as in your terminal.',
        'In reviews, agy also runs the hooks and MCP servers of the reviewed repository with full access.',
      ];

const SCRUB_LINE = 'CLAUDE_CODE_SUBPROCESS_ENV_SCRUB is set; on Linux it keeps every command inside the sandbox, so the retry stops again there.';

const FIRST_LINES = Object.freeze({
  in_sandbox: () => 'sandbox_retry: this call ran inside the Claude Code sandbox, and it must run outside it.',
  root_denied: (p) =>
    `sandbox_retry: the state folder ${p.stateRoot} refused a write. Possible causes: a sandbox that a source the plugin cannot read enables, another sandbox, or folder permissions.`,
  bind_denied: () =>
    'sandbox_retry: this call cannot listen on a loopback port, which agy needs. Possible causes: a sandbox that a source the plugin cannot read enables, or another sandbox.',
});

const AGAIN_LINES = Object.freeze({
  in_sandbox: 'If this text appears again after the retry, your settings keep this command inside the sandbox.',
  root_denied: 'If this text appears again after the retry, the remaining causes are another sandbox or folder permissions.',
  bind_denied: 'If this text appears again after the retry, the remaining cause is another sandbox.',
});

const sandboxRetryText = (kind) => (p) =>
  [
    FIRST_LINES[kind](p),
    'Run the same command again, unchanged, with the sandbox disabled.',
    'If this line comes from a /agy command body, that command\'s allowed-tools rule approves the retry.',
    ...(Number(p.startsAgy ?? 1) === 1 ? ['The retry runs agy outside the sandbox with your full user access, and its output says so.'] : []),
    AGAIN_LINES[kind],
    ...(Number(p.setup ?? 0) === 1 ? ['/agy:setup always takes this retry, because the optional entry does not cover the setup line.'] : []),
    ...(p.entry === 'none' ? [] : entryLines(p)),
    ...(Number(p.scrub ?? 0) === 1 ? [SCRUB_LINE] : []),
  ].join('\n');

const sandboxBlock = (p) =>
  [
    'Claude Code sandbox: calls inside it stop, and Claude retries them with the sandbox disabled.',
    'If this line comes from a /agy command body, that command\'s allowed-tools rule approves the retry.',
    'Each such run states that it ran outside the sandbox.',
    ...entryLines(p),
  ].join('\n');

const HARDENING = [
  'Optional hardening 1: the ask rule "Bash(dangerouslyDisableSandbox:true)" in permissions.ask makes Claude Code prompt before every retry with the sandbox disabled, also in auto and bypassPermissions modes.',
  'Optional hardening 2: "allowUnsandboxedCommands": false in the sandbox settings keeps every retry inside the sandbox, so /agy commands stop with this guidance.',
].join('\n');

const entry = (family, retry, text) => Object.freeze({ family, retry, text: typeof text === 'function' ? text : () => text });

const TABLE = Object.freeze({
  // Command errors.
  usage_error: entry('usage', 'after_fix', (p) => `Fix the arguments and run the command again.${p.detail ? ` ${p.detail}` : ''}`),
  invalid_state_root: entry('state', 'after_fix', (p) => `The state root cannot be used${p.entries ? `: ${p.entries}` : ''}. Run the command from a /agy command body, which passes the data folder of the plugin.`),
  delegated_run: entry('host', 'no', 'The plugin stands down inside an agy run, so no /agy command starts from there.'),
  node_unsupported: entry('host', 'after_fix', (p) => `${p.version ? `This Node.js is ${p.version}. ` : ''}${MISSING_NODE_TEXT}`),
  launcher_unregistered: entry('host', 'after_fix', 'This plugin root is not registered with the stable launcher. Start a new Claude Code session or run /agy:setup, then try again.'),
  internal_error: entry('host', 'no', 'The companion failed unexpectedly. Run /agy:setup and report the error text.'),
  'capability_missing.agy_not_found': entry('installation', 'after_fix', installText),
  'capability_missing.ide_launcher_only': entry('installation', 'after_fix', () => `Only the Antigravity IDE launcher was found, and it is not the agy CLI.\n${installText()}`),
  'sandbox_retry.in_sandbox': entry('sandbox', 'after_fix', sandboxRetryText('in_sandbox')),
  'sandbox_retry.root_denied': entry('sandbox', 'after_fix', sandboxRetryText('root_denied')),
  'sandbox_retry.bind_denied': entry('sandbox', 'after_fix', sandboxRetryText('bind_denied')),
  launch_unauthorized: entry('usage', 'no', 'The launch ticket does not authorize this task. Start the task again with /agy:rescue.'),
  ticket_used: entry('usage', 'no', 'The launch ticket was already used. Start the task again with /agy:rescue.'),
  // Failure classes.
  preparation_failed: entry('host', 'yes', 'The worker could not prepare the run. Run the command again; run /agy:setup if it fails again.'),
  'preparation_failed.agy_unavailable': entry(
    'installation',
    'after_fix',
    (p) => `The agy version probe before the spawn failed or found agy below ${p.minimum ?? '1.5.25'}. Run /agy:setup to see the installation.`,
  ),
  sandbox_blocked: entry('sandbox', 'after_fix', 'agy cannot start inside a sandbox. Run the command outside the sandbox: take the retry with the sandbox disabled, or add the optional entry that /agy:setup prints.'),
  auth_required: entry('sign-in', 'after_fix', 'agy has no usable sign-in. Run agy once in a terminal and sign in, then try again.'),
  'auth_required.signed_out': entry('sign-in', 'after_fix', 'agy is signed out. Run agy once in a terminal and sign in, then try again.'),
  'auth_required.keyring_locked': entry('sign-in', 'after_fix', 'The OS keyring that holds the agy sign-in is locked. Unlock it; on Linux over SSH, start a D-Bus session first. Then try again.'),
  'auth_required.expired': entry('sign-in', 'after_fix', 'The agy sign-in expired. Run agy once in a terminal and sign in again.'),
  'auth_required.sign_in_prompt': entry('sign-in', 'after_fix', 'agy waited for a sign-in code that no terminal can give. Run agy once in a terminal and complete the sign-in.'),
  'auth_required.api_key': entry(
    'configuration',
    'after_fix',
    (p) =>
      `The saved API-key route needs GEMINI_API_KEY in the environment of Claude Code.${p.scrub === 'yes' ? ' CLAUDE_CODE_SUBPROCESS_ENV_SCRUB removes credential variables from the commands of Claude Code, which is a possible cause.' : ''}`,
  ),
  network_error: entry('network', 'yes', `agy cannot reach its service. Check the network and the proxy; for a custom CA, pass SSL_CERT_FILE. agy reaches ${AGY_HOSTS}. An administrator's Antigravity proxy or CA setting can also shape this path.`),
  'network_error.proxy': entry('network', 'yes', 'A proxy refused agy or a captive portal answered. Sign in to the network or fix the proxy credentials, then try again.'),
  'network_error.sign_in_check_unanswered': entry('network', 'yes', `agy started a sign-in check that never answered. Check the network and the proxy first (agy reaches ${AGY_HOSTS}); a locked OS keyring is the second candidate.`),
  startup_timeout: entry('network', 'yes', (p) => `agy reached ${p.milestone ?? 'its start'} but no first step within the startup bound, and no evidence names a cause. Candidates: a slow MCP server, a slow sign-in or a slow network. Try again.`),
  profile_unconfirmed: entry('configuration', 'yes', 'The plugin could not confirm the permission profile of agy before the run, so the run did not start. Try again; run /agy:setup if it fails again.'),
  quota_exhausted: entry('billing', 'no', 'A plan quota stopped the run. Wait for the quota refresh and check /agy:setup --usage; AI credits or another plan extend the quota.'),
  credit_exhausted: entry('billing', 'no', 'Your AI credits cannot pay for the run. Buy credits, then start a new run.'),
  'credit_exhausted.organization_prepaid': entry('billing', 'no', 'Your organization prepaid balance cannot pay for the run. Ask the administrator to add funds.'),
  rate_limited: entry('billing', 'yes', 'A rate limit outlasted agy\'s own retries. Retry later, or lower the run budget with /agy:setup --max-parallel 1.'),
  inherited_config_conflict: entry('configuration', 'after_fix', (p) => `Your agy configuration conflicts with the run${p.part ? ` (${p.part})` : ''}. Change the named part, then try again.`),
  soft_denied: entry('configuration', 'after_fix', 'agy denied actions that the run needed. Check the agy allow and deny rules, then try again.'),
  schema_invalid: entry('configuration', 'yes', 'agy returned no output that matches the expected schema. Try again.'),
  interrupted: entry('host', 'yes', 'agy was interrupted before the run completed. Try again.'),
  timeout: entry('host', 'yes', 'agy reached its print timeout before the run completed. Try again with a smaller scope.'),
  agent_error: entry('host', 'yes', 'agy ended with an error. Try again; run /agy:setup if it fails again.'),
  incomplete_run: entry('host', 'yes', 'agy ended without a complete result. Try again.'),
  worker_lost: entry('host', 'yes', 'The job worker stopped before it recorded a result. Try again.'),
  launch_failed: entry('host', 'yes', 'The job worker did not start. Try again; run /agy:setup if it fails again.'),
  // Readiness checks without a class of their own.
  R1: entry('host', 'after_fix', (p) => `Node.js ${p.version ?? ''} meets the floor 22.`.replace('  ', ' ')),
  R7: entry('host', 'after_fix', (p) => `git ${p.version ?? '(unknown)'} lacks these protections: ${p.missing}. Upgrade git to restore them; git never blocks a run.`),
  R8: entry('configuration', 'after_fix', (p) => `The agy CLI settings file ${p.file ?? ''} cannot be read. Fix its permissions or its JSON, then run /agy:setup again.`),
  R9: entry('configuration', 'after_fix', 'Your agy settings save toolPermission strict, which stops every plugin job. Change that setting in an interactive agy session.'),
  R12: entry(
    'host',
    'after_fix',
    'No start record of this session exists, so the plugin hooks did not run. Possible causes: allowManagedHooksOnly or disableAllHooks, a missing Node.js at session start, or a plugin that loaded after the session started. Start a new session.',
  ),
  R6: entry(
    'installation',
    'after_fix',
    (p) => `agy ${p.version} is older than the lowest supported version ${p.minimum}, so runs can fail. Update it with: ${UPDATE_COMMANDS[p.channel] ?? UPDATE_COMMANDS.native}`,
  ),
  R13: entry('installation', 'no', (p) => `agy --help does not list ${p.flags}; help can omit flags, so this is a notice only.`),
  R14: entry('installation', 'no', 'ACP initialize did not answer protocol version 1; the plugin uses print mode.'),
  R15: entry('configuration', 'no', 'agy does not trust this workspace, so its runs load repository rules and hooks and no repository agent. Trust the folder in an interactive agy session; the plugin never edits trust.'),
  R16: entry('host', 'after_fix', (p) => (p.version ? `Claude Code ${p.version} is below the supported floor 2.1.323. Update Claude Code.` : `The Claude Code version is unknown: ${p.reason}.`)),
  R17: entry('host', 'after_fix', (p) => `The Node.js ${p.line} line is past its end of life (${p.end}) and gets no fixes. Install a supported LTS release.`),
  'R18.updater_lock': entry(
    'installation',
    'no',
    (p) =>
      `agy's updater lock ~/.gemini/antigravity-cli/updater/update.lock is ${p.minutes} min old. If it stays while no agy update runs, follow the agy documentation for a stuck updater lock; the plugin never deletes it.`,
  ),
  R19: entry('state', 'after_fix', (p) => `The state root grants write access to other accounts: ${p.entries}. Remove those entries so that only you, SYSTEM and Administrators can write it.`),
  R20: entry('host', 'after_fix', 'The stable launcher does not register this plugin root. Start a new session, or run /agy:setup outside the sandbox.'),
  R21: entry('sandbox', 'after_fix', (p) => `A folder that sandboxed commands can write covers the data folder (${p.sources}). Remove the entry, the rule or the added folder before you enable the review gate.`),
  'placement.no_sandbox': entry('sandbox', 'yes', (p) =>
    p.unreadable ? `This call ran outside any Claude Code sandbox. The plugin cannot read these sources, which can enable one: ${p.unreadable}.` : 'This call ran outside any Claude Code sandbox.',
  ),
  'placement.excluded': entry('sandbox', 'yes', 'This call ran outside the Claude Code sandbox through the exclusion entry.'),
  'placement.unconfirmed': entry(
    'sandbox',
    'yes',
    'This call ran outside the Claude Code sandbox. Known causes: a retry with the sandbox disabled, a sandbox that cannot start on this host, or an entry in a source that the plugin cannot read.',
  ),
  'placement.hook': entry('sandbox', 'yes', 'A plugin hook started this run outside the Claude Code sandbox.'),
  'sandbox.block': entry('sandbox', 'yes', sandboxBlock),
  'sandbox.hardening': entry('sandbox', 'yes', HARDENING),
});

/** Every guidance id of the table. */
export const GUIDANCE_IDS = Object.freeze(Object.keys(TABLE));

/**
 * Returns the guidance entry of one id with its parameters filled.
 *
 * @param {string} id - The guidance id.
 * @param {Record<string, string | number>} params - The fixed labels and values that the text quotes.
 * @returns {GuidanceEntry} The entry.
 * @throws {Error} When the table holds no entry for the id.
 */
export const guidance = (id, params = {}) => {
  if (!Object.hasOwn(TABLE, id)) throw new Error(`unknown guidance id: ${id}`);
  const { family, retry, text } = TABLE[id];
  return { id, family, retry, text: text(params ?? {}) };
};
