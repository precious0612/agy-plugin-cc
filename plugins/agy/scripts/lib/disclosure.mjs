// SPDX-License-Identifier: Apache-2.0
/** @file Holds the versioned disclosure catalogue and renders its texts and the README section, without effects. */

import { renderPrompt } from './prompts.mjs';

/**
 * The kind of a catalogue text, which decides where the text appears.
 *
 * @typedef {'egress' | 'readme' | 'first-run' | 'gate' | 'transfer'} DisclosureKind
 */

/**
 * One versioned text of the disclosure catalogue.
 *
 * Ids are `first-run`, `gate`, `transfer`, `egress.<job class>` and `readme.<item>`. The job
 * classes of the egress rows are `review`, `rescue`, `gate`, `seed`, `probe` and `setup-probes`.
 *
 * @typedef {object} DisclosureEntry
 * @property {string} id - The stable id of the text.
 * @property {DisclosureKind} kind - Where the text appears: an egress row, a README item, the first-run notice, the gate disclosure or the transfer disclosure.
 * @property {string} template - The text before the renderer fills any parameter, with `{{NAME}}` placeholders.
 * @property {string[]} params - The placeholder names that the template uses.
 * @property {string} version - The first 16 hex characters of the sha256 of the template, stored as a constant.
 * @property {string | null} consentPoint - The consent point of an egress row, or null for every other kind.
 */

const PLACEHOLDER = /\{\{([A-Z][A-Z0-9_]*)\}\}/g;

const lines = (...parts) => parts.join('\n');

const FIRST_RUN = lines(
  'agy plugin: every job sends code and text to the Google Antigravity service.',
  "Reviews send the diff and the files that agy reads. A rescue, which Claude can also start on its own, sends the task and what agy reads and runs. It only reads unless the request asks for changes; a write rescue edits your files and runs commands as your own agy settings allow, also outside agy's sandbox where they say so. Commands can read files outside the repository and environment values. Every review, gate run and rescue can search the web and read the web pages that your agy rules allow. Reviews, gate runs and read-only rescues run commands only on macOS with agy 1.5.32 or later, where your agy settings already run commands unasked in its sandbox; such commands can write temporary and cache folders. Searches, page requests and command network can carry what a job sends or reads to other services and sites.",
  "Claude can also run /agy:setup. Its review gate is off until setup turns it on for one repository; then it sends Claude's edits and a masked copy of Claude's last message. The update hold and the parallel limit apply to every repository.",
  'Transfer sends a masked copy of this Claude session after you read the preview and confirm.',
  'Runs load your Antigravity configuration and every customization of the repository. Repository hooks run with your rights.',
  'Google stores these as Antigravity Interactions under its terms, which state no retention period.',
  'agy keeps each conversation on this machine, and the plugin never deletes one.',
  'The plugin sends no telemetry of its own. The README section "What leaves your machine" lists every disclosure.',
);

const GATE = lines(
  'Review gate on for {{WORKSPACE_ROOT}}. Failure policy: {{POLICY}}.',
  'At each Stop with new edits, agy reviews them from the Stop hook, outside the Claude Code sandbox, with your full user access.',
  'The review runs in this repository and loads every repository customization, so its hooks and MCP server commands run with your rights.',
  "Each review sends the edits unmasked, a masked copy of Claude's last message and the files that agy reads to Google. It can also search the web, read web pages and, on macOS with agy 1.5.32 or later, run sandboxed commands that read files outside the repository and environment values and can write temporary and cache folders; searches, page requests and command network can carry your edits, Claude's last message or what agy reads to other services and sites.",
  "Each review leaves a conversation in agy's history.",
  'Each review costs one to three permissions probes and one agy turn, and Claude waits up to 12 minutes at Stop.',
  'Run /agy:setup --disable-review-gate to turn the gate off.',
);

const TRANSFER = lines(
  'After the confirm, agy sends the pending handoff file to the Google Antigravity service as an Antigravity Interaction.',
  'The file holds masked user and assistant text of this session, tool names and paths. Redaction can miss secrets.',
  'The seed runs in this repository and loads every repository customization. Repository hooks and MCP server commands run with your rights.',
  'The seed profile denies every permission action that agy documents. A step outside them, such as a web search, fails the seed only after it ran.',
  'Google stores Interactions under its terms, which state no retention period. The README section "What leaves your machine" names their use.',
  'agy keeps the seeded conversation on this machine, and the plugin never deletes it.',
  'Your answer is a policy gate, not a security boundary. Inside this turn, the command\'s rule lets Claude run the confirm line without it.',
);

// INVARIANT: the cells follow the README table columns: job class, plugin input, agy additions, consent point, what stays local.
const EGRESS_ROWS = Object.freeze([
  [
    'review',
    'review, adversarial review',
    'The rubric and the git context of the target: inline up to 2 files and 256 KiB, else as context files. Untracked text files up to 24 KiB. The focus text of an adversarial review. The patches go unmasked. The prompt rules of the job.',
    "Repository files that agy reads, ignored files included; your and the repository's rules, skills and MCP tool lists; web searches and their results; the URLs and the content of the pages that agy reads; command output, environment values and files outside the repository that commands read, and the network requests of commands.",
    'your `/agy:review` or `/agy:adversarial-review`',
    "The agy conversation; the job folder, with tool output and web content, within the retention bounds.",
  ],
  [
    'rescue',
    'rescue',
    "The task text or the fixed follow-up text, after the prompt rules of the job.",
    "A read-only rescue: as for a review. A write rescue, as your own agy settings allow: repository files that agy reads, ignored files included; your and the repository's customizations; command output, environment values and files outside the repository that commands read; the network requests of commands, in full where your settings run them outside agy's sandbox; web searches and their results; web page reads and page content; MCP calls; subagent work.",
    '`/agy:rescue` or the `agy:agy-rescue` subagent, started by you or by Claude without a typed command, under your Claude Code permission rules',
    "The agy conversation, a resume target; the edits in the worktree; the job folder, with tool output and web content.",
  ],
  [
    'gate',
    'gate run',
    "The gate prompt, the window patches unmasked, Claude's last message masked and cut to 16 KiB, and the earlier findings. The prompt rules of the job.",
    "As for a review.",
    "`/agy:setup --enable-review-gate` in that repository, run by you or by Claude, bound to a version of the gate disclosure that this plugin accepts",
    "One agy conversation per reviewed Stop; the job folder, with tool output and web content, for 7 days, without the message and the prompt.",
  ],
  [
    'seed',
    'transfer seed',
    'The pending handoff file: masked user and assistant text, tool names and paths.',
    "Your and the repository's customizations. The profile denies every permission action that agy documents. A step outside them, such as a web search, fails the seed only after it ran.",
    'the confirm of a transfer preview',
    'The seeded agy conversation, a resume target; the ledger record.',
  ],
  [
    'probe',
    'permissions probes of each review, gate and seed job, and of a read-only rescue whose commands are on before the probe',
    'The `/permissions` literal and no repository content.',
    'The sign-in and configuration calls of an agy start. Where the agy folder `~/.gemini/config/projects` holds a `.json` file for any project, or the plugin cannot read that folder, the probes of a read-only job with sandboxed commands run in the repository, so its hooks and MCP servers can start there before the prompt.',
    'the consent point of its job',
    "The masked probe log; the overlay and probe records of the job folder, which hold your agy permission rules.",
  ],
  [
    'setup-probes',
    'setup probes',
    '`agy models`, and `agy usage --json` on request, without a model turn.',
    'The sign-in, the model list and the quota view.',
    '`/agy:setup`, run by you or by Claude',
    'The installation cache.',
  ],
]);

const README_ITEMS = Object.freeze([
  [
    'terms',
    'agy sends its turns to the Google Antigravity service, where they become Antigravity Interactions. Google records and stores user data, interaction data, related metadata and feedback as Interactions while the service runs. Google may use Interactions to improve its products and machine-learning technologies, and its employees and contractors may review them. The terms ask users not to submit confidential data. With Telemetry off, Google still uses the data to provide the service, to process feedback and to keep Antigravity safe. A third-party model applies the terms of that model. The terms state no retention period; you request deletion of Interactions by e-mail to Antigravity support. Google\'s general policy names about 2 months for a deletion and up to 6 months in backups; whether it covers Interactions is an interpretation. The enterprise tier falls under the Google Cloud Terms of Service, which state that Google trains no model on the prompts, code and transcripts of that tier; the statement covers the Antigravity enterprise tier, not the CLI alone. That everything in the model context reaches the service is an interpretation of the terms.',
  ],
  [
    'inherited-customizations',
    'Every run inherits your rules, skills, plugins, hooks and MCP servers. Your hooks fire from the first user event on.',
  ],
  [
    'repository-customizations',
    'Reviews, gate runs and transfer seeds load every repository customization. Repository hooks, repository MCP server commands and the hooks and MCP servers of repository plugins run with your rights.',
  ],
  ['hook-input', 'Whether a repository hook receives the prompt or the handoff text is undocumented.'],
  [
    'review-reads',
    'Reviews and gate runs can read every repository file, ignored files included. A committed link can lead a review outside the repository, and the plugin fails the review only after agy read the file.',
  ],
  [
    'web-reads',
    "Reviews, gate runs and rescues may search the web. A search query reaches the search service that agy uses, and agy documents no permission rule for searches, so do not rely on your `read_url` rules to limit them. Reviews, gate runs and read-only rescues may also read the web pages that your own `read_url` allow rules name; the plugin adds no web rule. Your own `read_url` deny and ask rules apply there as deny rules. A URL that agy requests can reach its site. Search results and the content of a page that agy reads enter the agy conversation. An agy hook that answers `ask` can make agy refuse a search, and the run can then end without an answer.",
  ],
  [
    'read-only-commands',
    "Reviews, gate runs and read-only rescues run commands only on macOS with agy 1.5.32 or later, and only while your saved agy Tool Permission is `proceed-in-sandbox`, so that agy itself runs them unasked in its terminal sandbox; the plugin adds no such permission. They run none when the workspace lies in or contains a temporary or cache folder, the plugin cannot resolve such a folder, or a `read_url` deny or ask rule stands in your agy settings file or in another scope that the permissions probe shows. Sandboxed commands cannot write the repository; they can write agy's temporary folder and build caches, and they read environment values and mounted files outside the repository without a report. Your `read_url` allow rules open their domains to these commands, so their requests can carry what they read to those sites. agy can store permissions for commands, in the shared settings of the Antigravity app or for a project, and such a permission lets agy run its command outside the sandbox with your full rights. A read-only job blocks the commands of these permissions for its own run, inside the sandbox too, and changes no settings file. Its result gives their number and names their programs where it can. When a permission covers every command, or the plugin cannot confirm the block, the job runs no commands at all. A permission that agy gains between the last probe and the run stays unseen. The system folders lead the PATH of agy in these runs, so a system tool can take the place of your own tool of the same name.",
  ],
  ['state-root-in-workspace', 'A workspace that contains the plugin state folder exposes it to reviews. Setup refuses the gate there.'],
  [
    'sandbox',
    'Inside the Claude Code sandbox, `/agy:status` and `/agy:result` still answer from the stored records. A call that would start agy or change something stops there, names the failed check and changes nothing; the plugin never asks Claude to leave the sandbox. The optional exclusion entry, which only you add, runs the calls of one plugin version outside the sandbox with your full user access. A user exclusion entry for a plugin folder in a sandbox-writable folder runs a companion that sandboxed commands can rewrite outside the sandbox. The check for such folders misses folders added with `--add-dir` and the temporary folder of the sandbox.',
  ],
  ['rescue-residuals', 'The accepted rescue residuals cross the sandbox with the exclusion entry.'],
  [
    'transfer-consent',
    'The transfer consent is a policy gate, not a security boundary. Inside the transfer turn, Claude can run the confirm line without asking.',
  ],
  ['gate-placement', 'Gate runs start from the Stop hook outside the Claude Code sandbox.'],
  [
    'unreadable-settings',
    'A settings rule in a source that the plugin cannot read can grant writes to the plugin data folder unseen. So can a folder added with `--add-dir` or `/add-dir`.',
  ],
  [
    'environment',
    'agy and its MCP servers, hooks and tool commands receive your environment, with your own secrets in it, but not what belongs to the Claude Code session and its plugins: every `CLAUDE_*` variable, the plugin folders, the `<name>_COMPANION_*` variables that other plugins export, where `<name>` is one word without an underscore, and every variable of the vendor of Claude Code, its API keys included. agy receives none of these keys, even when you set one for your own programs, so a test or an MCP server that needs one does not find it in a run. Over SSH, agy receives SSH_TTY and the other SSH variables, with an unverified effect on sign-in.',
  ],
  [
    'terminal-sandbox',
    "Write rescues run under your own agy settings; the plugin adds only the mode `accept-edits`, because a run without a terminal cannot ask before an edit. Your Tool Permission therefore decides about commands. With `request-review` agy refuses every command that no allow rule of yours covers, and the result names the refusals. With `proceed-in-sandbox` commands run in the terminal sandbox of agy: they can write the workspace, the temporary folder, build caches and the paths of your `write_file` allow rules; they read environment values and mounted files outside the repository without a report; the system folders lead the PATH of agy, so a system tool can take the place of your own tool of the same name; git cannot write its index; network access is off except for the domains of your `read_url` allow rules, and a `read_url` deny or ask rule may not stop a command from reaching a domain that a broader `read_url` allow rule opens. With `always-proceed`, or where a `command` or `unsandboxed` allow rule, a shared grant included, covers a command and no deny rule does, it runs outside the sandbox with your full rights and network, and its output does not mark such a run.",
  ],
  ['untracked-race', 'The inline read of untracked files keeps a race window: a file can change between the check and the read.'],
  [
    'billing',
    'Each job reports its billing route and its token usage. Under AI credits the payment source can stay unknown. Each gate run costs one to three permissions probes and one agy turn.',
  ],
  ['node', 'A Node.js line past its end of life gets no fixes. A Node.js older than 12.17 cannot parse the entry guard.'],
  ['agy-settings-writes', "Every agy start, probes included, can rewrite the key order of agy's settings file and write caches under `~/.gemini`."],
  ['namespace', 'Community plugins in `plugins/agy/` folders can use the same `/agy:` namespace.'],
  [
    'newest-conversations',
    'Plugin runs become the newest conversations of the repository folder. `agy --continue` there can resume a plugin conversation.',
  ],
  [
    'gate-window',
    'The gate reviews the edits since its last accepted decision per session. Older hunks of a changed file, your edits between turns and edits of other sessions in the worktree can enter the window. Files that repository hooks write during plugin jobs enter it with a flag. A gated Stop without a turn mark reviews every uncommitted change: the first one, a fork, an unread start, a cleared session without a link or without a predecessor mark, a resumed or compacted session without a mark and a session that ran before another session enabled the gate. Unreviewed edits survive /clear through the link of the two sessions.',
  ],
  [
    'gate-continuation',
    'After a block, the gate lets Claude stop at the continuation and reviews the edit and its fix at the next gated Stop. Another plugin\'s Stop hook blocks independently.',
  ],
  ['gate-clear', 'A /clear restarts the block budget and the breaker of the gate, because both count per session.'],
  ['gate-suspension', 'A profile breach suspends the gate of the workspace until setup enables it again.'],
  ['unmasked-patches', 'Reviews and gate runs send their patches as they are, so secret-like values in them stay unmasked.'],
  [
    'gate-message',
    "The gate sends Claude's last message, which can quote files from outside the repository. Redaction masks only secret-like values in it.",
  ],
  [
    'import',
    "An import of this plugin into Antigravity runs its hooks there with an unverified behaviour, the JSON answer included. When the import keeps the hook arguments and substitutes the plugin folder, each hook entry answers with `{}`. Otherwise each hook is expected to fail without printing JSON.",
  ],
  [
    'transcript-read',
    'Transfer reads the Claude Code transcript of the session, outside the repository, as its consented source. The handoff can quote files from outside the repository, and redaction masks only secret-like values in it.',
  ],
  ['handoff-render', 'Transfer renders a handoff. It is no native import, and the original turns are not visible agy turns.'],
  ['redaction', 'Redaction can miss secrets. The preview shows the counts, and the pending handoff file shows every byte.'],
  [
    'handoff-lag',
    'The handoff can miss the newest turns, because Claude Code writes the transcript asynchronously. Two concurrent resumes of one session can lose messages.',
  ],
  ['seed-resume-settings', 'The seeded conversation runs under your own agy settings and modes when you resume it.'],
  [
    'seed-profile',
    'The seed profile denies every permission action that agy documents. A step outside them, such as a web search, fails the seed only after it ran.',
  ],
  [
    'agy-retention',
    'agy keeps every saved conversation since version 1.5.15, without a documented local retention, and its log files have no documented retention. The plugin never deletes an agy conversation.',
  ],
  [
    'second-driver',
    "Your own agy session can drive a conversation that a plugin job drives. agy then shows only a non-blocking advisory. The plugin's resume lines invite such a session.",
  ],
  [
    'dead-worker-survivor',
    'After a worker dies, a surviving agy process of a write task keeps only the conversation lease. A new write task can then run beside it, and the survivor runs outside the run budget.',
  ],
  ['forged-link', 'A writer with your rights can forge a /clear link record, which widens the job filter of one session.'],
  [
    'multi-session-host',
    'A host that runs several sessions in one process can link the wrong session after a lost end half. A cancel without an id can then reach a job of that session.',
  ],
  [
    'clear-without-link',
    "A /clear without a link shows the earlier session's active jobs in the other-session line. Its finished jobs show only as a count with the 3 newest ids.",
  ],
  ['version-manager-shim', 'A version-manager shim that runs node as its child can leave every /clear without a link.'],
  ['fork-lineage', 'A fork starts without a lineage, so the jobs of its parent session need explicit ids.'],
  [
    'retention',
    'The plugin keeps the newest 50 job folders per workspace for at most 30 days and the newest 20 gate job folders for at most 7 days, and all finished job folders within 512 MiB. It applies these limits, and the times below for transfer records, only when it starts a job, on a transfer call and on `/agy:setup`, so an older file can stay until then. A job start or a transfer applies the age and count limits to its own workspace only, and `/agy:setup` applies them to every workspace. The limits also remove a finished job whose result nobody opened. A job with no recorded end, a job whose records the plugin cannot read and a job that may still have a running process stay beyond them. While the plugin cannot read its live index or a lease record, the limits remove no job folder. Pending transfer files last 30 minutes, consent records 30 days and ledger records the newest two per session and workspace for at most 90 days. Gate and seed job folders drop their copies of sent text when the job ends. Review and rescue job folders keep the sent text until retention removes the folder. Raw agy logs become bounded, masked copies.',
  ],
  ['telemetry', "The plugin sends no telemetry of its own. agy's Telemetry setting governs agy, and the plugin never changes it."],
  [
    'legal',
    'Google is a trademark of Google LLC, and Google Antigravity is a Google product. This plugin is an independent project and is not endorsed by, sponsored by, or affiliated with Google.',
  ],
]);

const README_INTRO = lines(
  'Every job sends its input to the Google Antigravity service through agy. The plugin itself opens no network connection: every byte that leaves goes through agy, or through a tool, hook or MCP server that agy starts.',
);

// INVARIANT: each stored version equals the first 16 hex characters of the sha256 of its template; a test recomputes every one.
const VERSIONS = Object.freeze({
  'first-run': 'fa4fcfb5f47b4c8a',
  gate: '1f7b476ab7b23f1f',
  transfer: 'd6fd8595b8e93a34',
  'egress.review': 'c50331239659e2a5',
  'egress.rescue': 'f50b334e2471479f',
  'egress.gate': 'b6dba1f6b826187b',
  'egress.seed': '4cd1c567820b3d0a',
  'egress.probe': '4907c67c48e2f55f',
  'egress.setup-probes': '1b701f599cc59221',
  'readme.intro': '506eeab18f625b69',
  'readme.terms': '14a1bcc3d9bdedd4',
  'readme.inherited-customizations': '102044b555e4022e',
  'readme.repository-customizations': '60e1d255bbe883ee',
  'readme.hook-input': '6607492b94ceec55',
  'readme.review-reads': '97aa7acc8d70181f',
  'readme.web-reads': '5a726dc6c0eb2cf1',
  'readme.read-only-commands': '69ff6043c7e6d52d',
  'readme.state-root-in-workspace': 'f3e3162936600afe',
  'readme.sandbox': '4113a8e7a64ad791',
  'readme.rescue-residuals': '0f6368cce4040301',
  'readme.transfer-consent': 'ac66b27919a07f5c',
  'readme.gate-placement': 'a0794858815498eb',
  'readme.unreadable-settings': '3cafd55d1046c6ec',
  'readme.environment': '1a508e0ca121a704',
  'readme.terminal-sandbox': 'f9b714df8852b553',
  'readme.untracked-race': '26f8738f3e0c7140',
  'readme.billing': 'b768af41d9ce6d7a',
  'readme.node': 'f0c8976aede72aa4',
  'readme.agy-settings-writes': '00fb26e52bcc2343',
  'readme.namespace': 'a17d362a16a053f7',
  'readme.newest-conversations': 'dfd5ef97944e8aeb',
  'readme.gate-window': '9722a7d3cd85d5a5',
  'readme.gate-continuation': '7d01358ea371c5b1',
  'readme.gate-clear': 'f9dc33b7d1ddad88',
  'readme.gate-suspension': 'ea2e6feee3a622b9',
  'readme.unmasked-patches': '30c95fec55d7f702',
  'readme.gate-message': '787fbc6b78d80b08',
  'readme.import': '08b63949b3774a4a',
  'readme.transcript-read': '2aa980131c46e844',
  'readme.handoff-render': 'a4b1ece98bbd0e79',
  'readme.redaction': '9c877d71227bb4f9',
  'readme.handoff-lag': 'f1beaa06a0a3d42c',
  'readme.seed-resume-settings': '705a6c1dca39fea3',
  'readme.seed-profile': 'e0ab54de8cc05f74',
  'readme.agy-retention': 'f0d14b1e5a82d591',
  'readme.second-driver': '8dc9f777bcd535fa',
  'readme.dead-worker-survivor': 'e1d1e9fe3909d2db',
  'readme.forged-link': 'ab1d4e44b6bd73b4',
  'readme.multi-session-host': 'd83de87974dffab6',
  'readme.clear-without-link': '6bb3005352b6f2b3',
  'readme.version-manager-shim': 'de508278596bfbac',
  'readme.fork-lineage': '19c15b5dedfe9a50',
  'readme.retention': '97baa0a5894db8eb',
  'readme.telemetry': '66b92c3c8fdd10db',
  'readme.legal': '0e7cd333b6def148',
});

// INVARIANT: the catalogue version is the first 16 hex characters of the sha256 over every text version, one per line, in catalogue order.
const CATALOGUE_VERSION = '1cc08157fdea22c9';

const paramsOf = (template) => [...new Set([...template.matchAll(PLACEHOLDER)].map((match) => match[1]))];

const egressTemplate = (cells) => `| ${cells.join(' | ')} |`;

const entryOf = (id, kind, template, consentPoint = null) =>
  Object.freeze({ id, kind, template, params: paramsOf(template), version: VERSIONS[id] ?? '', consentPoint });

const ENTRIES = Object.freeze([
  entryOf('first-run', 'first-run', FIRST_RUN),
  entryOf('gate', 'gate', GATE),
  entryOf('transfer', 'transfer', TRANSFER),
  ...EGRESS_ROWS.map(([jobClass, ...cells]) => entryOf(`egress.${jobClass}`, 'egress', egressTemplate(cells), cells[3])),
  entryOf('readme.intro', 'readme', README_INTRO),
  ...README_ITEMS.map(([item, template]) => entryOf(`readme.${item}`, 'readme', template)),
]);

const BY_ID = new Map(ENTRIES.map((entry) => [entry.id, entry]));

const entryFor = (id) => {
  const entry = BY_ID.get(id);
  if (!entry) throw new Error(`The disclosure catalogue has no text ${id}.`);
  return entry;
};

/**
 * Lists every entry of the catalogue in its fixed order, so a test can recompute each stored version from its template.
 *
 * @returns {readonly DisclosureEntry[]} The entries.
 */
export const entries = () => ENTRIES;

/**
 * Renders one catalogue text with its parameters filled.
 *
 * @param {string} id - The id of the entry.
 * @param {Record<string, string>} [params] - The value of each placeholder that the template names; other keys are ignored.
 * @returns {string} The rendered text, ending with a line break.
 * @throws {Error} When the id is unknown or a placeholder of the template has no value.
 */
export const text = (id, params = {}) => `${renderPrompt(entryFor(id).template, params)}\n`;

/**
 * Returns the stored version of one catalogue text.
 *
 * Setup stores the current gate version when enabling the gate, and the hook checks stored consent
 * against the accepted versions. Transfer confirmation checks the pending record against the
 * current transfer version.
 *
 * @param {string} id - The id of the entry.
 * @returns {string} The 16 hex characters of the version.
 * @throws {Error} When the id is unknown.
 */
export const version = (id) => entryFor(id).version;

// Consent under earlier gate disclosures still authorizes a review.
const PREVIOUS_GATE_VERSIONS = Object.freeze(['0cafb5731c222471', '7f366cc179ae56e4']);

/**
 * Returns the frozen list of versions whose stored consent is still valid for an entry.
 *
 * @param {string} id - The id of the entry.
 * @returns {readonly string[]} The accepted versions, with the current version first.
 * @throws {Error} When the id is unknown.
 */
export const acceptedVersions = (id) => Object.freeze(id === 'gate' ? [version(id), ...PREVIOUS_GATE_VERSIONS] : [version(id)]);

/**
 * Returns the catalogue version: the hash over every text version, stored as a constant.
 *
 * The first-run marker carries it in its name so the next eligible output can show a changed catalogue's notice.
 *
 * @returns {string} The 16 hex characters of the catalogue version.
 */
export const catalogueVersion = () => CATALOGUE_VERSION;

const EGRESS_HEADER = [
  '| Job class | The plugin puts into the run | agy can add during the run | Consent point | Stays on this machine |',
  '| --- | --- | --- | --- | --- |',
];

/**
 * Renders the README section "What leaves your machine" from the egress rows and the README items.
 *
 * A test compares the README with this rendering, so the README cannot drift from the code. The
 * legal line renders last, after the items.
 *
 * @returns {string} The section in Markdown, ending with a line break.
 */
export const readmeSection = () => {
  const ofKind = (kind) => ENTRIES.filter((entry) => entry.kind === kind);
  const items = ofKind('readme').filter((entry) => entry.id !== 'readme.intro' && entry.id !== 'readme.legal');
  return `${[
    '## What leaves your machine',
    '',
    entryFor('readme.intro').template,
    '',
    ...EGRESS_HEADER,
    ...ofKind('egress').map((entry) => entry.template),
    '',
    ...items.map((entry) => `- ${entry.template}`),
    '',
    `Catalogue version: ${CATALOGUE_VERSION}.`,
    '',
    entryFor('readme.legal').template,
  ].join('\n')}\n`;
};
