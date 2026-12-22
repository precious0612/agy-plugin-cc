// SPDX-License-Identifier: Apache-2.0
/** @file Fake-agy mode of the review path: answers the permissions probe and replays review scenarios with the startup, idle and writer variants. */

import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const FIXTURES = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', 'fixtures', 'agy');
const ENVELOPE_FIXTURE = join(FIXTURES, '1.5.25', 'permissions-sp06b.json');

const waitForSignal = () =>
  new Promise((done) => {
    process.once('SIGINT', () => done('SIGINT'));
    process.once('SIGTERM', () => done('SIGTERM'));
    setInterval(() => {}, 1 << 30);
  });

/**
 * Lists the deny rules that a probe variant reports in the global deny list.
 *
 * The mismatch variant leaves out the last overlay rule, and the drop variant leaves out the rule
 * that FAKE_AGY_DROP_RULE names, so a test can take away any one rule, a fixed rule included.
 *
 * @param {string[]} deny - The deny rules of the overlay.
 * @param {string} variant - The probe variant.
 * @param {Record<string, string | undefined>} env - The environment of the fake.
 * @returns {string[]} The reported rules.
 * @throws {Error} When the drop variant names no rule or a rule that the overlay lacks, so a test cannot drop nothing.
 */
const reportedDeny = (deny, variant, env) => {
  if (variant === 'mismatch') return deny.slice(0, -1);
  if (variant !== 'drop') return deny;
  if (!deny.includes(env.FAKE_AGY_DROP_RULE)) throw new Error(`fake agy: the overlay holds no deny rule ${env.FAKE_AGY_DROP_RULE} to drop`);
  return deny.filter((rule) => rule !== env.FAKE_AGY_DROP_RULE);
};

/**
 * Answers the prompt-free `/permissions` probe in one of its variants.
 *
 * @param {string[]} argv - The command-line arguments.
 * @param {object} helpers - The helpers of the fake agy.
 * @param {string} variant - answer, mismatch, drop, unreadable, turn, hang or exit2.
 * @param {Record<string, string | undefined>} env - The environment of the fake, with FAKE_AGY_DROP_RULE for the drop variant.
 * @returns {Promise<number | undefined>} The exit code, or undefined when a signal ends the fake.
 */
const answerProbe = async (argv, helpers, variant, env) => {
  helpers.record({ kind: 'permissions', argv, cwd: process.cwd() });
  if (env.FAKE_AGY_PROBE_ENVELOPE) {
    helpers.writeLine(JSON.parse(env.FAKE_AGY_PROBE_ENVELOPE));
    return 0;
  }
  const scenario = JSON.parse(readFileSync(ENVELOPE_FIXTURE, 'utf8'));
  if (variant === 'hang') {
    await waitForSignal();
    process.kill(process.pid, 'SIGTERM');
    return undefined;
  }
  if (variant === 'unreadable') {
    process.stdout.write('permissions: global deny write_file(*)\n');
    return 0;
  }
  if (variant === 'exit2') {
    process.stderr.write('error: unknown flag\n');
    return 2;
  }
  const settings = JSON.parse(readFileSync(helpers.flagValue(argv, '--settings'), 'utf8'));
  const deny = settings.permissions?.deny ?? [];
  const envelope = structuredClone(scenario.envelope);
  envelope.command.data.permissions = [{ scope: 'project' }, { scope: 'shared' }, { scope: 'global', ...settings.permissions, deny: reportedDeny(deny, variant, env) }];
  if (variant === 'turn') {
    envelope.num_turns = 1;
    envelope.conversation_id = '00000000-0000-4000-8000-0000000000aa';
  }
  process.stdout.write(`${JSON.stringify(envelope)}\n`);
  return 0;
};

const withSchema = (scenario, argv, helpers) => {
  const schemaPath = helpers.flagValue(argv, '--json-schema');
  if (!schemaPath || scenario.keepInit) return scenario;
  // WHY: agy echoes the schema of its own argv in init, so a recorded init without the echo gets it here.
  const stream = scenario.stream.map((event) =>
    event.event === 'init' && event.init && event.init.json_schema === undefined ? { ...event, init: { ...event.init, json_schema: '${JSON_SCHEMA}' } } : event,
  );
  return { ...scenario, stream };
};

const runValues = (argv, helpers, env) => {
  const schemaPath = helpers.flagValue(argv, '--json-schema');
  return {
    cwd: process.cwd(),
    conversationId: env.FAKE_AGY_CONVERSATION_ID ?? '00000000-0000-4000-8000-000000000001',
    schema: schemaPath ? JSON.parse(readFileSync(schemaPath, 'utf8')) : undefined,
  };
};

/**
 * Emits a scenario that ends before agy reads its stdin: a startup failure without a prompt.
 *
 * @param {object} scenario - The scenario.
 * @param {object} values - The run values for the placeholders.
 * @param {object} helpers - The helpers of the fake agy.
 * @returns {number} The exit code of the scenario.
 */
const startupExit = (scenario, values, helpers) => {
  helpers.record({ kind: 'stream', argv: [], cwd: values.cwd, stdin: null });
  for (const event of scenario.stream) helpers.writeLine(helpers.fill(event, values));
  process.stderr.write(scenario.stderr ?? '');
  return scenario.exit ?? 1;
};

/**
 * Emits the leading init events and waits; a signal before any prompt ends the run as agy ends an idle run.
 *
 * @param {object} scenario - The scenario with its `interrupt` block.
 * @param {object} values - The run values for the placeholders.
 * @param {string[]} argv - The command-line arguments.
 * @param {object} helpers - The helpers of the fake agy.
 * @returns {Promise<number>} The exit code.
 */
const idle = async (scenario, values, argv, helpers) => {
  const init = scenario.stream.filter((event) => event.event === 'init');
  for (const event of init) helpers.writeLine(helpers.fill(event, values));
  const signal = await waitForSignal();
  helpers.record({ kind: 'signal', signal, argv, cwd: values.cwd });
  if (scenario.interrupt?.result) helpers.writeLine(helpers.fill(scenario.interrupt.result, values));
  process.stderr.write(scenario.interrupt?.stderr ?? 'error: interrupted\n');
  return scenario.interrupt?.exit ?? 1;
};

const replayWithWriter = (argv, scenario, helpers, env) => {
  // WHY: the write lands after the first drift record and before the result, as a hook of the reviewed repository would write.
  writeFileSync(join(process.cwd(), env.FAKE_AGY_WRITE_PATH ?? 'drift-writer.txt'), `written by a fixture writer at ${process.pid}\n`);
  return helpers.replay(argv, scenario);
};

/**
 * Runs the review-path behaviour of the fake agy with a probe variant and a stream variant.
 *
 * @param {{argv: string[], env: Record<string, string | undefined>, helpers: object}} context - The fake-agy context.
 * @param {{probe?: string, stream?: string}} [variants] - The probe variant and the stream variant.
 * @returns {Promise<number | undefined>} The exit code, or undefined to fall through.
 */
export const behave = async ({ argv, env, helpers }, variants = {}) => {
  if (argv.includes('--version') || argv[0] === 'conversations' || argv[0] === 'models') return undefined;
  if (helpers.flagValue(argv, '-p') !== undefined && helpers.flagValue(argv, '--output-format') === 'json') {
    return answerProbe(argv, helpers, variants.probe ?? env.FAKE_AGY_PROBE ?? 'answer', env);
  }
  const scenario = withSchema(helpers.loadScenario(), argv, helpers);
  const values = runValues(argv, helpers, env);
  const streamVariant = variants.stream ?? scenario.mode ?? 'replay';
  if (streamVariant === 'startup') return startupExit(scenario, values, helpers);
  if (streamVariant === 'idle') return idle(scenario, values, argv, helpers);
  if (streamVariant === 'init-hang') {
    await waitForSignal();
    return 1;
  }
  if (streamVariant === 'writer') return replayWithWriter(argv, scenario, helpers, env);
  if (streamVariant === 'crash-signal') {
    await helpers.replay(argv, { ...scenario, exit: 0, stderr: '' });
    process.kill(process.pid, 'SIGKILL');
    return undefined;
  }
  return helpers.replay(argv, scenario);
};

/**
 * Answers the probe from the SP-06B envelope and replays the selected scenario.
 *
 * @param {{argv: string[], env: Record<string, string | undefined>, helpers: object}} context - The fake-agy context.
 * @returns {Promise<number | undefined>} The exit code.
 */
export const run = (context) => behave(context);
