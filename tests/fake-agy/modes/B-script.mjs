// SPDX-License-Identifier: Apache-2.0
/**
 * @file Plays a supervision script for the fake agy: timed events, child processes in chosen groups, hangs and signal handling.
 *
 * A script fixture holds a `stream` of events and a `script` of actions. `emit` writes one stream
 * event by index or a range `[from, to)`; `replay` writes events of another fixture; `stdin` reads
 * the user event; `sleep` waits; `hold` waits until the file that the named environment variable
 * gives exists; `spawn` and `kill` start and end named children; `stderr` writes a line; `hang`
 * waits for a signal that it does not ignore and then emits, writes and exits as its `onSignal`
 * says; `exit` ends the run.
 */

import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const FIXTURES = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', 'fixtures', 'agy');
const DEFAULT_CONVERSATION_ID = '00000000-0000-4000-8000-000000000001';

/**
 * Starts one child process that lives for a time, in its own process group or in the group of the fake.
 *
 * The child carries the marker `B-fake-child`, its name and the record folder in its argv, so the
 * hermetic census of a test finds it by its command line.
 *
 * @param {{name: string, group: 'own' | 'agy', ms: number, children?: object[]}} spec - The child: its name, its group, its lifetime and its own children.
 * @param {Record<string, string | undefined>} env - The environment of the fake.
 * @returns {import('node:child_process').ChildProcess} The child.
 */
const startChild = (spec, env) => {
  const nested = JSON.stringify(spec.children ?? []);
  const code = [
    "const { spawn } = require('node:child_process');",
    `for (const c of ${nested}) spawn(process.execPath, ['-e', 'setTimeout(() => {}, ' + c.ms + ')', 'B-fake-child', c.name, process.argv[3] || ''], { detached: c.group === 'own', stdio: 'ignore' }).unref();`,
    `setTimeout(() => {}, ${spec.ms});`,
  ].join('\n');
  const child = spawn(process.execPath, ['-e', code, 'B-fake-child', spec.name, env.FAKE_AGY_RECORD ?? ''], {
    detached: spec.group === 'own',
    stdio: 'ignore',
    env,
  });
  child.unref();
  return child;
};

const loadScript = (env) => JSON.parse(readFileSync(env.FAKE_AGY_SCRIPT ?? join(FIXTURES, `${env.FAKE_AGY_FIXTURE}.json`), 'utf8'));

const fixtureEvents = (name, from, to) => JSON.parse(readFileSync(join(FIXTURES, `${name}.json`), 'utf8')).stream.slice(from ?? 0, to);

/**
 * Waits for the listed signals: an ignored signal is recorded and ignored, any other ends the wait.
 *
 * @param {string[]} ignore - The signals to ignore.
 * @param {(entry: object) => void} record - The call recorder.
 * @returns {Promise<string>} The signal that ended the wait.
 */
const hang = (ignore, record) =>
  new Promise((done) => {
    for (const signal of ['SIGINT', 'SIGTERM']) {
      process.on(signal, () => {
        record({ kind: 'signal', signal, ignored: ignore.includes(signal) });
        if (!ignore.includes(signal)) done(signal);
      });
    }
    setInterval(() => {}, 1 << 30);
  });

/**
 * Plays the script of the fixture that FAKE_AGY_FIXTURE or FAKE_AGY_SCRIPT names.
 *
 * Every invocation other than a stream run falls through to the default fake, so `--version` and
 * the permissions probe keep their behaviour.
 *
 * @param {{argv: string[], env: Record<string, string | undefined>, helpers: object}} context - The argv, the environment and the helpers of the fake.
 * @returns {Promise<number | undefined>} The exit code, or undefined for a call that the default fake answers.
 */
export const run = async ({ argv, env, helpers }) => {
  if (argv.includes('--version') || argv.includes('-p') || argv[0] === 'conversations' || argv[0] === 'models') return undefined;
  const script = loadScript(env);
  const schemaPath = helpers.flagValue(argv, '--json-schema');
  const values = {
    cwd: process.cwd(),
    conversationId: helpers.flagValue(argv, '--conversation') ?? env.FAKE_AGY_CONVERSATION_ID ?? DEFAULT_CONVERSATION_ID,
    schema: schemaPath ? JSON.parse(readFileSync(schemaPath, 'utf8')) : undefined,
  };
  const children = new Map();
  // WHY: agy echoes the sent `--json-schema` in its init and result events, as the default replay does.
  const emit = (event) => helpers.writeLine(helpers.echoSchema(helpers.fill(event, values), values.schema));
  const own = (selector) => (Array.isArray(selector) ? script.stream.slice(selector[0], selector[1]) : [script.stream[selector]]);
  const actions = {
    emit: (selector) => own(selector).forEach(emit),
    replay: ({ fixture, from, to }) => fixtureEvents(fixture, from, to).forEach(emit),
    stdin: async () => helpers.record({ kind: 'stream', argv, cwd: values.cwd, stdin: await helpers.readStdin() }),
    sleep: (ms) => helpers.sleep(ms),
    hold: async (variable) => {
      if (!env[variable]) throw new Error(`fake agy: the hold needs a file path in ${variable}`);
      while (!existsSync(env[variable])) await helpers.sleep(20);
    },
    spawn: (spec) => {
      const child = startChild(spec, env);
      children.set(spec.name, child);
      helpers.record({ kind: 'child', name: spec.name, pid: child.pid, group: spec.group });
    },
    kill: (name) => children.get(name)?.kill('SIGKILL'),
    stderr: (text) => process.stderr.write(text),
    hang: async ({ ignore = [], onSignal = {} }) => {
      await hang(ignore, helpers.record);
      if (onSignal.emit !== undefined) own(onSignal.emit).forEach(emit);
      if (onSignal.stderr) process.stderr.write(onSignal.stderr);
      return onSignal.exit ?? 1;
    },
    exit: (code) => code,
  };
  for (const step of script.script) {
    const [name, value] = Object.entries(step)[0];
    const outcome = await actions[name](value);
    if (name === 'hang' || name === 'exit') return outcome;
  }
  return 0;
};
