// SPDX-License-Identifier: Apache-2.0
/** @file Checks that the confinement of the test harness reports a host that cannot confine a program, instead of running the program without limits. */

import assert from 'node:assert/strict';
import { chmodSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { confine } from './confine/executor.mjs';
import { makeTempDir } from './helpers.mjs';

const PLATFORMS = ['darwin', 'linux'];

const writeTool = (t, script) => {
  const tool = join(makeTempDir(t), 'tool');
  writeFileSync(tool, `#!/bin/sh\n${script}\n`);
  chmodSync(tool, 0o755);
  return tool;
};

test('Confinement harness: a platform without a mechanism is blocked', (t) => {
  assert.throws(() => confine(t, {}, { platform: 'win32' }), /^Error: BLOCKED_CONFINEMENT: no mechanism for the platform win32$/);
});

test('Confinement harness: a missing tool is blocked', (t) => {
  const tool = join(makeTempDir(t), 'absent');
  for (const platform of PLATFORMS) assert.throws(() => confine(t, {}, { platform, tool }), /^Error: BLOCKED_CONFINEMENT: the confined program did not run: .*ENOENT/);
});

test('Confinement harness: a tool that refuses to start is blocked with its reason', (t) => {
  const tool = writeTool(t, 'echo "Operation not permitted" >&2; exit 71');
  for (const platform of PLATFORMS) assert.throws(() => confine(t, {}, { platform, tool }), /^Error: BLOCKED_CONFINEMENT: the confined program did not run: Operation not permitted$/);
});

test('Confinement harness: a tool that starts the program without limits is blocked', (t) => {
  const tool = writeTool(t, 'while [ "$1" != "--" ]; do shift; done; shift; exec "$@"');
  for (const platform of PLATFORMS) assert.throws(() => confine(t, {}, { platform, tool }), /^Error: BLOCKED_CONFINEMENT: the confined program wrote into a folder that the rules deny$/);
});

test('Confinement harness: a tool that limits writes but not reads is blocked', (t) => {
  // The script drops the forbidden write and keeps the read, as a profile without its read rule would.
  const tool = writeTool(t, 'while [ "$1" != "sh" ]; do shift; done; echo ok > "$2/file"; cat "$4/marker" > "$2/leak"');
  for (const platform of PLATFORMS) assert.throws(() => confine(t, {}, { platform, tool }), /^Error: BLOCKED_CONFINEMENT: the confined program read a folder that the rules deny$/);
});
