// SPDX-License-Identifier: Apache-2.0
/** @file Checks that the CI workflow runs the suite on the five platform legs: macOS, Linux with glibc and musl, and Windows with and without Git Bash. */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { REPO_ROOT } from './helpers.mjs';

const WORKFLOW = readFileSync(join(REPO_ROOT, '.github', 'workflows', 'ci.yml'), 'utf8');

/**
 * Splits the workflow into its jobs, keyed by job id, from the lines under `jobs:`.
 *
 * @param {string} text - The workflow text.
 * @returns {Map<string, string>} The text of each job.
 */
const jobsOf = (text) => {
  const body = text.slice(text.indexOf('\njobs:\n') + '\njobs:\n'.length);
  const parts = body.split(/^ {2}(?=[a-z][\w-]*:\s*$)/m).filter((part) => part.trim());
  return new Map(parts.map((part) => [part.slice(0, part.indexOf(':')), part]));
};

test('Portability: CI runs the suite on macOS, on Linux with glibc and musl, and on Windows with and without Git Bash', () => {
  const jobs = [...jobsOf(WORKFLOW).values()];
  const legs = ['Linux glibc', 'macOS', 'Windows with Git Bash', 'Windows without Git Bash', 'Linux musl'];
  for (const leg of legs) {
    const job = jobs.find((text) => text.includes(`leg: ${leg}`) || text.includes(`name: Test (${leg},`));
    assert.ok(job, `a job names the leg ${leg}`);
    assert.match(job, /\bnpm test\b/, `the ${leg} leg runs the suite`);
  }
  const musl = jobs.find((text) => text.includes('name: Test (Linux musl,'));
  assert.match(musl, /node:\$\{\{ matrix\.node \}\}-alpine/, 'the musl leg runs in an Alpine image');
  const withoutBash = jobs.find((text) => text.includes('name: Test (Windows without Git Bash,'));
  assert.match(withoutBash, /runs-on: windows-latest/);
  assert.match(withoutBash, /shell: pwsh/, 'the leg without Git Bash runs under PowerShell');
  assert.match(withoutBash, /-notmatch '\\\\Git\\\\\(bin\|usr\\\\bin\|mingw64\\\\bin\)/, 'the leg without Git Bash drops the Git for Windows folders from PATH');
});
