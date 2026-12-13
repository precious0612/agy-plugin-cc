// SPDX-License-Identifier: Apache-2.0
/** @file Answers the setup probes of the fake agy: help, ACP initialize, models and usage, each recorded with its working folder and update hold. */

const HELP = 'Usage: agy [options]\n  -p, --print\n  --input-format <format>\n  --output-format <format>\n';

/**
 * Answers `--help`, `acp`, `models` and `usage --json`; every other call falls through to the default fake.
 *
 * FAKE_AGY_SIGNED_OUT selects the signed-out form of `models`, FAKE_AGY_PROMPT a sign-in prompt
 * that waits for a code, and FAKE_AGY_HANG_PROBES a probe that never ends on its own.
 *
 * @param {{argv: string[], env: Record<string, string | undefined>, helpers: object}} context - The call.
 * @returns {Promise<number | undefined>} The exit code, or undefined to fall through.
 */
export const run = async ({ argv, env, helpers }) => {
  const entry = (kind) => helpers.record({ kind, argv, cwd: process.cwd(), hold: env.AGY_CLI_DISABLE_AUTO_UPDATE ?? null, delegated: env.AGYCC_DELEGATED ?? null });
  if (argv.includes('--help')) {
    entry('help');
    process.stdout.write(HELP);
    return 0;
  }
  if (argv[0] === 'acp') {
    entry('acp');
    const request = (await new Promise((done) => process.stdin.once('data', (chunk) => done(String(chunk))))).trim();
    const { id } = JSON.parse(request);
    helpers.writeLine({ jsonrpc: '2.0', id, result: { protocolVersion: 1, agentCapabilities: {} } });
    await new Promise((done) => process.stdin.once('end', done));
    return 0;
  }
  if (argv[0] !== 'models' && argv[0] !== 'usage') return undefined;
  entry(argv[0]);
  if (env.FAKE_AGY_PROMPT) {
    process.stderr.write('Enter the authorization code: ');
    await new Promise(() => setInterval(() => {}, 1 << 30));
  }
  if (env.FAKE_AGY_HANG_PROBES) await new Promise(() => setInterval(() => {}, 1 << 30));
  if (argv[0] === 'usage') {
    process.stdout.write(`${JSON.stringify({ plan: 'test', remaining: 42, account: `${env.HOME}/owner` })}\n`);
    return 0;
  }
  if (env.FAKE_AGY_SIGNED_OUT) {
    process.stderr.write('Please sign in\n');
    return 1;
  }
  process.stdout.write('model-a\nmodel-b\n');
  return 0;
};
