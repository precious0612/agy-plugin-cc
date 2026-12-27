// SPDX-License-Identifier: Apache-2.0
/** @file Checks that a run never gets more rights, web domains or secrets than its caller grants. */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { agyEnv, agyProbeEnv } from '../../plugins/agy/scripts/lib/agy-env.mjs';
import { PROFILES, overlay } from '../../plugins/agy/scripts/lib/agy-profiles.mjs';
import { nameOf } from './requirements.mjs';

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
  for (const env of [agyEnv(shell, { platform: 'linux' }), agyProbeEnv(shell)]) {
    assert.deepEqual([env.PATH, env.HOME], ['/usr/bin', '/home/caller']);
    assert.deepEqual(secrets.filter((name) => name in env), []);
  }
});
