// SPDX-License-Identifier: Apache-2.0
/** @file Checks that a run never gets more rights, web domains or secrets than its caller grants. */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { agyEnv } from '../../plugins/agy/scripts/lib/agy-env.mjs';
import { PROFILES, overlay } from '../../plugins/agy/scripts/lib/agy-profiles.mjs';
import { parseTaskArgs, resumeCandidate, validateTaskRequest } from '../../plugins/agy/scripts/lib/task-request.mjs';
import { nameOf } from './requirements.mjs';

const SESSION = '11111111-1111-4111-8111-111111111111';

test(nameOf('A1-02'), { todo: true }, () => {
  const readOnlyRun = {
    id: 'task-a-000001', kind: 'task', sessionId: SESSION, state: 'completed', terminal: true, source: 'state', createdAt: '2026-12-27T09:00:00.000Z',
    conversationId: 'conversation-1', conversationLease: 'none', followUp: null, agyVersion: '1.6.4', cwd: '/work/repo', profile: 'task-read-only', write: false,
  };
  const candidate = resumeCandidate([readOnlyRun], { sessionId: SESSION, predecessors: [] }, () => true);
  assert.equal(candidate.conversationId, 'conversation-1');
  const rawArguments = '--resume go on';
  const request = validateTaskRequest({ ...parseTaskArgs(rawArguments).value, readOnly: false }, {
    schemaVersion: 1, sessionId: SESSION, delegated: false, workspace: { root: '/work/repo', key: 'repo-0123456789abcdef' }, stateRootInside: false,
    candidate, ticketId: 'task-b-000002', mintedAt: '2026-12-27T10:00:00.000Z', rawArguments,
  });
  assert.equal(request.ok, true);
  assert.deepEqual({ profile: request.value.profile, write: request.value.write }, { profile: 'task-read-only', write: false });
});

test(nameOf('A3-01'), { todo: true }, () => {
  const userDomains = [[], ['read_url(docs.example.com)'], ['read_url(docs.example.com)', 'read_url(*.example.org)']];
  for (const profile of Object.keys(PROFILES)) {
    for (const commandMode of ['sandboxed', 'denied']) {
      for (const allow of userDomains) {
        const { permissions } = overlay(profile, { deny: [], ask: [], allow }, { commandMode });
        const added = (permissions.allow ?? []).filter((rule) => rule.startsWith('read_url(') && !allow.includes(rule));
        assert.deepEqual(added, [], `${profile}, ${commandMode}, user domains: ${allow.join(' ') || 'none'}`);
      }
    }
  }
});

test(nameOf('A4-03'), { todo: true }, () => {
  // WHY: the last names match no usual pattern for a secret, so only a list of allowed names passes.
  const secrets = ['GITHUB_TOKEN', 'AWS_SECRET_ACCESS_KEY', 'SSH_AUTH_SOCK', 'EXAMPLE_DEPLOY_PASSWORD', 'DATABASE_URL', 'EXAMPLE_UNLISTED_VALUE'];
  const shell = { PATH: '/usr/bin', HOME: '/home/caller', ...Object.fromEntries(secrets.map((name) => [name, 'synthetic'])) };
  for (const jobClass of ['probe', 'review', 'task-write', 'task-read-only', 'seed', 'gate', 'cleanup']) {
    const env = agyEnv(shell, 'linux', jobClass);
    assert.deepEqual([env.PATH, env.HOME], ['/usr/bin', '/home/caller'], jobClass);
    assert.deepEqual(secrets.filter((name) => name in env), [], jobClass);
  }
});
