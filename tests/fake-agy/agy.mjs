#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
/** @file Stands in for the agy CLI in tests by replaying recorded or synthetic print-mode scenarios. */

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const FIXTURES = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'fixtures', 'agy');
const DEFAULT_CONVERSATION_ID = '00000000-0000-4000-8000-000000000001';
const env = process.env;

/**
 * Returns the value that follows a flag in argv, or undefined.
 *
 * @param {string[]} argv - The command-line arguments after the script path.
 * @param {string} flag - The flag name, such as `--settings`.
 * @returns {string | undefined} The flag value.
 */
const flagValue = (argv, flag) => {
  const at = argv.indexOf(flag);
  return at >= 0 ? argv[at + 1] : undefined;
};

/**
 * Appends one line to a file of the record folder when FAKE_AGY_RECORD names one.
 *
 * The folder holds three files. `starts.ndjson` counts the processes that started, `bodies.ndjson`
 * the prompts that arrived, and `calls.ndjson` the calls that the fake understood and answered.
 *
 * @param {'starts' | 'bodies' | 'calls'} file - The file name without its suffix.
 * @param {object} entry - The record to append.
 */
const append = (file, entry) => {
  if (!env.FAKE_AGY_RECORD) return;
  mkdirSync(env.FAKE_AGY_RECORD, { recursive: true });
  appendFileSync(join(env.FAKE_AGY_RECORD, `${file}.ndjson`), `${JSON.stringify(entry)}\n`);
};

const record = (entry) => append('calls', entry);

/**
 * Loads the scenario that FAKE_AGY_SCENARIO (a path) or FAKE_AGY_FIXTURE (`<version>/<name>`) selects.
 *
 * @returns {object} The scenario.
 * @throws {Error} When neither variable is set.
 */
const loadScenario = () => {
  const path = env.FAKE_AGY_SCENARIO ?? (env.FAKE_AGY_FIXTURE && join(FIXTURES, `${env.FAKE_AGY_FIXTURE}.json`));
  if (!path) throw new Error('fake agy: set FAKE_AGY_SCENARIO or FAKE_AGY_FIXTURE');
  return JSON.parse(readFileSync(isAbsolute(path) ? path : resolve(path), 'utf8'));
};

/**
 * Replaces the placeholders of a scenario value with the values of this run.
 *
 * @param {unknown} value - A scenario value.
 * @param {{cwd: string, conversationId: string, schema: unknown}} run - The run values.
 * @returns {unknown} The value with every placeholder filled.
 */
const fill = (value, run) => {
  if (value === '${JSON_SCHEMA}') return run.schema;
  if (typeof value === 'string') {
    return value.replaceAll('${CWD}', run.cwd).replaceAll('${CONVERSATION_ID}', run.conversationId);
  }
  if (Array.isArray(value)) return value.map((item) => fill(item, run));
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value)
        .map(([key, item]) => [key, fill(item, run)])
        .filter(([, item]) => item !== undefined),
    );
  }
  return value;
};

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

/**
 * Reads the prompt from standard input and records its arrival in `bodies.ndjson`.
 *
 * The first bytes write a `started` line, the end writes a `complete` line with the byte count and
 * the SHA-256 digest. An input that closes without a byte writes no line, and an input that breaks
 * writes no `complete` line. The record shows what the fake read: a fake that ends by SIGKILL, or a
 * mode that never calls this function, can leave a sent prompt without a line.
 *
 * @returns {Promise<string>} The prompt text.
 */
const readStdin = () =>
  new Promise((done) => {
    const chunks = [];
    const finish = () => done(Buffer.concat(chunks).toString('utf8'));
    process.stdin.on('data', (chunk) => {
      // WHY: a run that is killed in the middle of its prompt must still show that text reached it.
      if (chunks.length === 0) append('bodies', { pid: process.pid, state: 'started' });
      chunks.push(chunk);
    });
    process.stdin.once('end', () => {
      const body = Buffer.concat(chunks);
      if (body.length > 0) append('bodies', { pid: process.pid, state: 'complete', bytes: body.length, sha256: createHash('sha256').update(body).digest('hex') });
      finish();
    });
    process.stdin.once('error', finish);
  });

/**
 * Starts a detached child in its own process group, as agy does for background commands.
 *
 * @param {number} seconds - How long the child lives.
 * @returns {number | undefined} The child pid.
 */
const startSurvivor = (seconds) => {
  const child = spawn(process.execPath, ['-e', `setTimeout(() => {}, ${seconds * 1000})`], {
    detached: true,
    stdio: 'ignore',
  });
  child.unref();
  return child.pid;
};

const writeLine = (event) => process.stdout.write(`${JSON.stringify(event)}\n`);

// The folder that agy works with instead of its usual one, or null.
const ownFolder = (argv) => argv.find((argument) => argument.startsWith('--gemini_dir='))?.slice('--gemini_dir='.length) ?? null;

/**
 * Finds the default project in the own folder, or creates it, as agy does before its first conversation and for its list of rules.
 *
 * @param {string[]} argv - The command-line arguments.
 * @returns {void}
 * @throws {Error} When the folder is closed.
 */
const openProject = (argv) => {
  const folder = ownFolder(argv);
  if (folder === null) return;
  const path = join(folder, 'config', 'projects', 'default-cli-project.json');
  if (existsSync(path)) return;
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, '{"id":"default-cli-project"}\n');
};

/**
 * Finds the agent that `--agent` names, in the own folder.
 *
 * @param {string[]} argv - The command-line arguments.
 * @returns {string | null} The name, or null without the option.
 * @throws {Error} When there is no such agent file.
 */
const agentIn = (argv) => {
  const name = flagValue(argv, '--agent') ?? null;
  if (name !== null && !existsSync(join(ownFolder(argv) ?? '', 'config', 'agents', `${name}.md`))) throw new Error(`agent ${name} not found`);
  return name;
};

/**
 * Answers the prompt-free `/permissions` command with the recorded envelope and the permission lists of the settings.
 *
 * FAKE_AGY_RULES, a JSON object, adds rules: its `shared`, `project` and `global` entries hold lists by their kind.
 * FAKE_AGY_ENVELOPE replaces fields of the envelope.
 *
 * @param {string[]} argv - The command-line arguments.
 * @param {object} scenario - The permissions scenario.
 */
const answerPermissions = (argv, scenario) => {
  openProject(argv);
  const settingsPath = flagValue(argv, '--settings');
  const settings = settingsPath ? JSON.parse(readFileSync(settingsPath, 'utf8')) : {};
  // WHY: Personal accounts ignore this action across all permission lists. Business accounts report it.
  const lists = Object.fromEntries(Object.entries(settings.permissions ?? {}).map(([kind, rules]) => [kind, rules.filter((rule) => env.FAKE_AGY_BUSINESS_ACCOUNT === '1' || !rule.startsWith('unsandboxed('))]));
  const more = JSON.parse(env.FAKE_AGY_RULES ?? '{}');
  const { command } = scenario.envelope;
  const permissions = [{ scope: 'project', ...more.project }, { scope: 'shared', ...more.shared }, { scope: 'global', ...lists, ...more.global }];
  writeLine({
    ...scenario.envelope,
    command: { ...command, data: { ...command.data, permissions } },
    response: (lists.deny ?? []).map((rule) => `global\tdeny\t${rule}\n`).join(''),
    ...JSON.parse(env.FAKE_AGY_ENVELOPE ?? '{}'),
  });
};

/**
 * Replays a stream-json scenario, then ends as the scenario says or waits for a signal.
 *
 * @param {string[]} argv - The command-line arguments.
 * @param {object} scenario - The stream scenario.
 * @returns {Promise<number>} The exit code.
 */
const waitForStopSignal = () =>
  new Promise((done) => {
    process.once('SIGINT', () => done('SIGINT'));
    process.once('SIGTERM', () => done('SIGTERM'));
    setInterval(() => {}, 1 << 30);
  });

/**
 * Adds to an event what agy takes from its options: the sent schema in the init and result events that lack it, and the agent in the init event.
 *
 * FAKE_AGY_INIT, a JSON object, then replaces fields of the init event.
 *
 * @param {object} event - A filled stream event.
 * @param {{schema: unknown, agent: string | null}} run - The parsed schema of `--json-schema`, or undefined; and the agent, or null.
 * @returns {object} The event.
 */
const echoOptions = (event, { schema, agent }) => {
  if (event.event === 'init') {
    const echoed = { ...(schema === undefined ? {} : { json_schema: schema }), ...event.init, ...(agent === null ? {} : { agent }) };
    return { ...event, init: { ...echoed, ...JSON.parse(env.FAKE_AGY_INIT ?? '{}') } };
  }
  if (event.event === 'result' && schema !== undefined && event.result.json_schema === undefined) return { ...event, result: { ...event.result, json_schema: schema } };
  return event;
};

/**
 * Collects what a run takes from its options.
 *
 * @param {string[]} argv - The command-line arguments.
 * @returns {{cwd: string, conversationId: string, schema: unknown, agent: string | null}} The run values.
 * @throws {Error} When the agent is missing or the project cannot be created.
 */
const runOf = (argv) => {
  const schemaPath = flagValue(argv, '--json-schema');
  const agent = agentIn(argv);
  openProject(argv);
  return {
    cwd: process.cwd(),
    conversationId: flagValue(argv, '--conversation') ?? DEFAULT_CONVERSATION_ID,
    schema: schemaPath ? JSON.parse(readFileSync(schemaPath, 'utf8')) : undefined,
    agent,
  };
};

const replay = async (argv, scenario) => {
  const run = runOf(argv);
  const delay = Number(env.FAKE_AGY_DELAY_MS ?? 0);
  const events = scenario.stream.map((event) => echoOptions(fill(event, run), run));
  const interrupt = scenario.interrupt ?? null;
  // WHY: the handlers exist before the first line, so a signal that follows any line never meets the default handler.
  const signalled = interrupt ? waitForStopSignal() : null;
  // WHY: the fake listens before its first line, so a prompt that comes too early is recorded even when a signal ends the run right after init.
  const prompt = readStdin();
  const emit = async (event) => {
    writeLine(event);
    if (delay) await sleep(delay);
  };
  // WHY: agy writes init before it reads the user event, so an adapter that holds the prompt until init passes sees init first.
  const leading = events.findIndex((event) => event.event !== 'init');
  const initCount = leading === -1 ? events.length : leading;
  for (const event of events.slice(0, initCount)) await emit(event);
  // WHY: an adapter that refuses the init holds stdin open and signals instead, so a stop signal also ends the wait for the user event, and it wins over a prompt that arrived as well.
  const first = await Promise.race([...(interrupt ? [signalled.then((signal) => ({ signal }))] : []), prompt.then((text) => ({ text }))]);
  if (first.signal) {
    record({ kind: 'signal', signal: first.signal });
    process.stderr.write(interrupt.stderr ?? '');
    return interrupt.exit ?? 1;
  }
  const stdin = first.text;
  record({ kind: 'stream', argv, cwd: run.cwd, stdin });
  for (const event of events.slice(initCount)) await emit(event);
  if (scenario.survivor) record({ kind: 'survivor', pid: startSurvivor(scenario.survivor.seconds) });
  if (signalled) {
    const signal = await signalled;
    record({ kind: 'signal', signal });
    if (interrupt.result) writeLine(fill(interrupt.result, run));
    process.stderr.write(interrupt.stderr ?? '');
    return interrupt.exit ?? 1;
  }
  process.stderr.write(scenario.stderr ?? '');
  return scenario.exit ?? 0;
};

// WHY: a mode name selects a module file, so it must not carry a path separator or a dot segment.
const MODE_NAME = /^[A-Z]-[a-z0-9-]+$/;

/**
 * Loads the package mode that FAKE_AGY_MODE names, from `modes/<name>.mjs`.
 *
 * A mode module exports `run({argv, env, helpers})`. It returns an exit code to end the fake, or
 * undefined to fall through to the default behaviour.
 *
 * @returns {Promise<{run: Function} | null>} The mode module, or null when no mode is set.
 * @throws {Error} When the mode name is not of the form `<package letter>-<name>`.
 */
const loadMode = async () => {
  const name = env.FAKE_AGY_MODE;
  if (!name) return null;
  if (!MODE_NAME.test(name)) throw new Error(`fake agy: invalid mode name ${name}`);
  return import(new URL(`./modes/${name}.mjs`, import.meta.url).href);
};

/** The helpers that a package mode can reuse. */
const HELPERS = Object.freeze({ echoOptions, fill, flagValue, readStdin, record, runOf, sleep, writeLine });

const main = async () => {
  const argv = process.argv.slice(2);
  // INVARIANT: this line comes before anything that can wait, answer or fail, so the count of starts depends on no later step.
  append('starts', { pid: process.pid, argv });
  const mode = await loadMode();
  const answered = mode ? await mode.run({ argv, env, helpers: HELPERS }) : undefined;
  if (answered !== undefined) return answered;
  if (argv.includes('--version')) {
    record({ kind: 'version', argv });
    process.stdout.write(`${env.FAKE_AGY_VERSION ?? '1.6.4'}\n`);
    return 0;
  }
  if (argv[0] === 'models') {
    record({ kind: 'models', argv });
    process.stdout.write('gemini-3-pro\n');
    return 0;
  }
  const scenario = loadScenario();
  if (flagValue(argv, '-p') !== undefined && flagValue(argv, '--output-format') === 'json') {
    record({ kind: 'permissions', argv });
    // WHY: review scenarios carry no envelope; the probe then answers with the recorded 1.5.25 envelope.
    answerPermissions(argv, scenario.envelope ? scenario : JSON.parse(readFileSync(join(FIXTURES, '1.5.25', 'permissions-sp06b.json'), 'utf8')));
    return 0;
  }
  return replay(argv, scenario);
};

main().then(
  (code) => process.exit(code),
  (error) => {
    process.stderr.write(`${error.message}\n`);
    process.exit(2);
  },
);
