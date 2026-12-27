// SPDX-License-Identifier: Apache-2.0
/** @file Removes the variables of the surrounding shell and points every test process at the fake agy and at a fresh temporary HOME before any test runs, so no test sees the host, finds the real agy or reads the agy configuration of the person who runs the suite. */

import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import process from 'node:process';
import { isNeutral } from './env.mjs';
import { installFakeAgy } from './helpers.mjs';

// WHY: a plugin host, a sandbox mark, a proxy or a credential of the shell would change what the plugin does in a test.
for (const name of Object.keys(process.env)) if (!isNeutral(name)) delete process.env[name];

// WHY: a program that a test starts directly inherits this environment; a test that forgets its own HOME then reads an empty folder, never the user's settings.
const home = realpathSync(mkdtempSync(join(tmpdir(), 'agy-test-home-')));
process.env.HOME = home;
process.env.USERPROFILE = home;

// WHY: the search for agy takes the first program on PATH, so with the fake in front nobody finds an installed one.
const bin = join(home, '.local', 'bin');
mkdirSync(bin, { recursive: true });
installFakeAgy(bin);
process.env.PATH = [bin, process.env.PATH].join(delimiter);
process.on('exit', () => rmSync(home, { recursive: true, force: true }));
