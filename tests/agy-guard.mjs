// SPDX-License-Identifier: Apache-2.0
/** @file Removes the variables of the surrounding shell and points every test process at the fake agy and at a fresh temporary HOME before any test runs, so no test sees the host, resolves the real agy or reads the agy configuration of the person who runs the suite. */

import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { isNeutral } from './env.mjs';
import { FAKE_AGY } from './helpers.mjs';

// WHY: a plugin host, a sandbox mark, a proxy or a credential of the shell would change what the plugin does in a test.
for (const name of Object.keys(process.env)) if (!isNeutral(name)) delete process.env[name];

// WHY: the resolver also looks in the default install folder under HOME, so a PATH without agy does not keep a worker of a test from the real binary.
process.env.AGYCC_AGY_PATH = FAKE_AGY;

// WHY: a worker that a test launches directly inherits this environment; a test that forgets its runtime HOME then reads an empty folder, never the user's settings.
const home = realpathSync(mkdtempSync(join(tmpdir(), 'agy-test-home-')));
process.env.HOME = home;
process.env.USERPROFILE = home;
process.on('exit', () => rmSync(home, { recursive: true, force: true }));
