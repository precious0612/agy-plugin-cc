// SPDX-License-Identifier: Apache-2.0
/** @file Checks the launch-ticket store: exclusive creation, the three names, the rename race and the prune. */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { consumeTicket, createTicket, listTickets, pruneTickets, readTicket, revokeTicket } from '../plugins/agy/scripts/lib/state-tickets.mjs';
import { PLUGIN_ROOT, makeTempDir } from './helpers.mjs';

const KEY = 'repo-0123456789abcdef';
const STORE = pathToFileURL(join(PLUGIN_ROOT, 'scripts', 'lib', 'state-tickets.mjs')).href;

const ticketOf = (jobId, overrides = {}) => ({
  schemaVersion: 1,
  jobId,
  sessionId: '11111111-1111-4111-8111-111111111111',
  workspaceKey: KEY,
  mintedAt: '2026-12-09T10:00:00.000Z',
  expiresAt: '2026-12-09T10:10:00.000Z',
  request: { kind: 'task', profile: 'task-write', workspaceRoot: '/work/repo', taskText: 'fix it' },
  followUp: null,
  ...overrides,
});

const ticketFiles = (root) => readdirSync(join(root, 'workspaces', KEY, 'tickets')).filter((name) => !name.startsWith('.')).toSorted();

test('Launch ticket: a ticket is created once, and an id with a ticket or a job folder counts as taken', (t) => {
  const root = makeTempDir(t);
  const created = createTicket(root, ticketOf('task-a-000001'));
  assert.equal(created.ok, true);
  assert.ok(existsSync(join(root, 'workspaces', KEY, 'workspace.json')));
  assert.deepEqual(createTicket(root, ticketOf('task-a-000001')), { ok: false, taken: true });
  mkdirSync(join(root, 'workspaces', KEY, 'jobs', 'task-a-000002'), { recursive: true });
  assert.deepEqual(createTicket(root, ticketOf('task-a-000002')), { ok: false, taken: true });
  assert.equal(consumeTicket(root, KEY, 'task-a-000001').ok, true);
  assert.deepEqual(createTicket(root, ticketOf('task-a-000001')), { ok: false, taken: true });
  assert.throws(() => createTicket(root, ticketOf('../escape')), /not a job id/);
});

test('Launch ticket: consumption and revocation rename the ticket, and a second rename learns the winner', (t) => {
  const root = makeTempDir(t);
  createTicket(root, ticketOf('task-a-000001'));
  createTicket(root, ticketOf('task-a-000002'));
  assert.equal(readTicket(root, KEY, 'task-a-000001').state, 'pending');
  const consumed = consumeTicket(root, KEY, 'task-a-000001');
  assert.equal(consumed.ok, true);
  assert.deepEqual(consumed.ticket, ticketOf('task-a-000001'));
  assert.deepEqual(consumeTicket(root, KEY, 'task-a-000001'), { ok: false, reason: 'used' });
  assert.deepEqual(revokeTicket(root, KEY, 'task-a-000001'), { ok: false, reason: 'consumed' });
  assert.deepEqual(revokeTicket(root, KEY, 'task-a-000002'), { ok: true });
  assert.deepEqual(consumeTicket(root, KEY, 'task-a-000002'), { ok: false, reason: 'revoked' });
  assert.deepEqual(revokeTicket(root, KEY, 'task-a-000002'), { ok: false, reason: 'revoked' });
  assert.deepEqual(consumeTicket(root, KEY, 'task-a-000009'), { ok: false, reason: 'missing' });
  assert.deepEqual(revokeTicket(root, KEY, 'task-a-000009'), { ok: false, reason: 'missing' });
  assert.equal(readTicket(root, KEY, 'task-a-000001').state, 'consumed');
  assert.equal(readTicket(root, KEY, 'task-a-000002').state, 'revoked');
  assert.deepEqual(readTicket(root, KEY, 'task-a-000009'), { state: 'missing', ticket: null });
  assert.deepEqual(readTicket(root, KEY, '../task-a-000001'), { state: 'missing', ticket: null });
  assert.deepEqual(ticketFiles(root), ['task-a-000001.consumed', 'task-a-000002.revoked']);
  assert.deepEqual(
    listTickets(root, KEY).map(({ state, ticket }) => [ticket.jobId, state]).toSorted(),
    [
      ['task-a-000001', 'consumed'],
      ['task-a-000002', 'revoked'],
    ],
  );
});

test('Launch ticket: a record whose id differs from its file name authorizes nothing', (t) => {
  const root = makeTempDir(t);
  createTicket(root, ticketOf('task-a-000001'));
  writeFileSync(join(root, 'workspaces', KEY, 'tickets', 'task-a-000003.json'), JSON.stringify(ticketOf('task-a-000001')));
  assert.deepEqual(readTicket(root, KEY, 'task-a-000003'), { state: 'missing', ticket: null });
  assert.deepEqual(consumeTicket(root, KEY, 'task-a-000003'), { ok: false, reason: 'missing' });
  assert.deepEqual(listTickets(root, KEY).map(({ ticket }) => ticket.jobId), ['task-a-000001']);
  assert.deepEqual(listTickets(root, 'no-such-key'), []);
});

test('pruneTickets removes the tickets whose expiry lies before the cutoff, under every name', (t) => {
  const root = makeTempDir(t);
  createTicket(root, ticketOf('task-a-000001', { expiresAt: '2026-12-09T08:00:00.000Z' }));
  createTicket(root, ticketOf('task-a-000002', { expiresAt: '2026-12-09T08:30:00.000Z' }));
  createTicket(root, ticketOf('task-a-000003', { expiresAt: '2026-12-09T10:10:00.000Z' }));
  consumeTicket(root, KEY, 'task-a-000002');
  assert.deepEqual(pruneTickets(root, KEY, '2026-12-09T09:10:00.000Z').toSorted(), ['task-a-000001', 'task-a-000002']);
  assert.deepEqual(ticketFiles(root), ['task-a-000003.json']);
});

test('Pruning keeps a consumed ticket and propagates a refused failed-launch record write', (t) => {
  const root = makeTempDir(t);
  const id = 'task-a-000001';
  const ticket = ticketOf(id, { mintedAt: '2000-01-01T00:00:00.000Z', expiresAt: '2000-01-01T00:10:00.000Z' });
  assert.equal(createTicket(root, ticket).ok, true);
  assert.equal(consumeTicket(root, KEY, id).ok, true);
  const dir = join(root, 'workspaces', KEY, 'jobs', id);
  const refused = Object.assign(new Error('Failed-launch record write refused'), { code: 'EROFS' });
  const open = fs.openSync;
  const patch = t.mock.method(fs, 'openSync', (path, flags, ...args) => {
    if (flags === 'wx' && dirname(String(path)) === dir) throw refused;
    return open(path, flags, ...args);
  });
  syncBuiltinESMExports();
  t.after(() => {
    patch.mock.restore();
    syncBuiltinESMExports();
  });
  assert.throws(() => pruneTickets(root, KEY, '2000-01-02T00:00:00.000Z'), (error) => error === refused);
  assert.deepEqual(readdirSync(dir), []);
  assert.deepEqual(ticketFiles(root), [`${id}.consumed`]);
  assert.deepEqual(readTicket(root, KEY, id), { state: 'consumed', ticket });
});

/**
 * Starts racers that each consume or revoke one ticket as soon as a start file appears.
 *
 * @param {string} root - The state root.
 * @param {string} jobId - The ticket id.
 * @param {string[]} actions - The action of each racer: consume or revoke.
 * @param {string} gate - The start file.
 * @returns {Promise<object[]>} The answer of each racer.
 */
const race = (root, jobId, actions, gate) =>
  Promise.all(
    actions.map(
      (action) =>
        new Promise((resolve, reject) => {
          const script = [
            `import { existsSync } from 'node:fs';`,
            `const store = await import(${JSON.stringify(STORE)});`,
            `while (!existsSync(${JSON.stringify(gate)})) await new Promise((done) => setTimeout(done, 1));`,
            `const answer = ${JSON.stringify(action)} === 'consume' ? store.consumeTicket(${JSON.stringify(root)}, ${JSON.stringify(KEY)}, ${JSON.stringify(jobId)}) : store.revokeTicket(${JSON.stringify(root)}, ${JSON.stringify(KEY)}, ${JSON.stringify(jobId)});`,
            `process.stdout.write(JSON.stringify({ action: ${JSON.stringify(action)}, ok: answer.ok, reason: answer.reason ?? null }));`,
          ].join('\n');
          const child = spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: ['ignore', 'pipe', 'pipe'] });
          const out = [];
          child.stdout.on('data', (chunk) => out.push(chunk));
          child.on('error', reject);
          child.on('exit', (code) => (code === 0 ? resolve(JSON.parse(Buffer.concat(out).toString('utf8'))) : reject(new Error(`racer exited ${code}`))));
        }),
    ),
  );

test('Ticket race (store part): among racing consumptions and revocations exactly one rename wins, and each loser names the winner', async (t) => {
  const root = makeTempDir(t);
  for (const round of [1, 2, 3]) {
    const jobId = `task-r-00000${round}`;
    createTicket(root, ticketOf(jobId));
    const gate = join(root, `go-${round}`);
    const racing = race(root, jobId, ['consume', 'revoke', 'consume', 'revoke'], gate);
    await new Promise((resolve) => setTimeout(resolve, 300));
    writeFileSync(gate, '');
    const answers = await racing;
    const winners = answers.filter((answer) => answer.ok);
    assert.equal(winners.length, 1, JSON.stringify(answers));
    const final = readTicket(root, KEY, jobId).state;
    assert.equal(final, winners[0].action === 'consume' ? 'consumed' : 'revoked');
    for (const loser of answers.filter((answer) => !answer.ok)) {
      const expected = loser.action === 'consume' ? (final === 'consumed' ? 'used' : 'revoked') : final;
      assert.equal(loser.reason, expected);
    }
  }
});
