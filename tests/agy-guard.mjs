// SPDX-License-Identifier: Apache-2.0
/** @file Points every test process at the fake agy and at a fresh temporary HOME before any test runs, so no test can resolve the real agy or read the agy configuration of the person who runs the suite. */

import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { FAKE_AGY } from './helpers.mjs';

// WHY: the resolver also looks in the default install folder under HOME, so a PATH without agy does not keep a worker of a test from the real binary.
process.env.AGYCC_AGY_PATH = FAKE_AGY;

// WHY: a worker that a test launches directly inherits this environment; a test that forgets its runtime HOME then reads an empty folder, never the user's settings.
const home = realpathSync(mkdtempSync(join(tmpdir(), 'agy-test-home-')));
process.env.HOME = home;
process.env.USERPROFILE = home;
process.on('exit', () => rmSync(home, { recursive: true, force: true }));
