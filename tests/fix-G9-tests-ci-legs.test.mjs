// SPDX-License-Identifier: Apache-2.0
/** @file Checks that the CI workflow runs the suite on Linux with Node.js 22 and 24, in an Alpine (musl) container under an init process, checks a real confinement on Linux and macOS, and validates the manifests. */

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

test('Portability: CI runs the suite on Linux with Node.js 22 and 24 and in an Alpine (musl) container under an init process', () => {
  const jobs = [...jobsOf(WORKFLOW).values()];
  const linux = jobs.find((text) => text.includes('name: Test (Node ${{ matrix.node }})'));
  assert.ok(linux, 'a job runs the suite on Linux');
  assert.match(linux, /runs-on: ubuntu-latest/);
  assert.match(linux, /node: \[22, 24\]/, 'the Linux job covers Node.js 22 and 24');
  assert.match(linux, /\bnpm test\b/, 'the Linux job runs the suite');
  const musl = jobs.find((text) => text.includes('name: Test (Linux musl,'));
  assert.ok(musl, 'a job runs the suite on musl');
  assert.match(musl, /node:22-alpine/, 'the musl job runs in an Alpine image');
  assert.match(musl, /docker run --rm --init /, 'tini runs as PID 1 and reaps the processes that the suite orphans');
  assert.match(musl, /\bnpm test\b/, 'the musl job runs the suite');
  assert.ok(jobs.some((text) => /\bnpm run validate\b/.test(text)), 'a job validates the plugin and marketplace manifests');
});

test('Portability: CI checks a real confinement on Linux and macOS', () => {
  const confinement = [...jobsOf(WORKFLOW).values()].find((text) => text.includes('name: Confinement (${{ matrix.os }})'));
  assert.ok(confinement, 'a job runs the confinement tests');
  assert.match(confinement, /os: \[ubuntu-latest, macos-latest\]/, 'the job covers both mechanisms');
  assert.match(confinement, /\bnpm run test:confine\b/, 'the job runs the confinement tests');
  assert.doesNotMatch(confinement, /continue-on-error|\|\| true/, 'a host without a confinement fails the job');
});
