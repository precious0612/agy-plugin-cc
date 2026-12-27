// SPDX-License-Identifier: Apache-2.0
/** @file Checks that the private state belongs to one plugin instance and that work in one project leaves the jobs of another alone. */

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, realpathSync, rmdirSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { authorize } from '../../plugins/agy/scripts/lib/authorize.mjs';
import { parseRequest } from '../../plugins/agy/scripts/lib/request.mjs';
import { JOB_FOLDER_SIZE_BOUND } from '../../plugins/agy/scripts/lib/retention.mjs';
import { prune } from '../../plugins/agy/scripts/lib/state-prune.mjs';
import { probeState, taskFolder } from '../../plugins/agy/scripts/lib/state-root.mjs';
import { circumstances, limitsOf } from '../authorization-stage.mjs';
import { makeTempDir } from '../helpers.mjs';
import { stageOf } from '../instance-stage.mjs';
import { nameOf } from './requirements.mjs';

const NOW = Date.parse('2026-12-27T10:00:00.000Z');
const HOUR = 3_600_000;

const finishedJob = (stateRoot, project, id, completedMs, folderBytes) => {
  const folder = join(stateRoot, 'workspaces', project, 'jobs', id);
  const completedAt = new Date(completedMs).toISOString();
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, 'request.json'), JSON.stringify({ kind: 'review', sessionId: null, createdAt: completedAt }));
  writeFileSync(join(folder, 'state.json'), JSON.stringify({ state: 'completed', phase: 'done', completedAt }));
  writeFileSync(join(folder, 'result.json'), JSON.stringify({ outcome: { state: 'completed' }, completedAt, folderBytes }));
  return folder;
};

test(nameOf('A8-01'), (t) => {
  const { host, open } = stageOf(t);
  const own = host('home-a');
  assert.equal(open(own).ok, true, 'the folder of this installation');
  const others = [host('home-b').dataRoot, join(own.base, 'repo', 'agy-agy-plugins'), join(own.base, 'repo', 'plugins', 'data', 'agy-agy-plugins')];
  for (const foreign of others) {
    mkdirSync(foreign, { recursive: true, mode: 0o700 });
    assert.equal(open({ ...own, dataRoot: foreign }).code, 'instance_mismatch', foreign);
    assert.deepEqual(readdirSync(foreign), [], foreign);
  }
});

test(nameOf('A8-02'), (t) => {
  const { host, open, openFile, base } = stageOf(t, 'Ordner mit Leerzeichen 数据 é');
  const byHost = open(host('home'));
  assert.equal(byHost.ok, true, byHost.reason);
  assert.equal(statSync(byHost.state.folder).mode & 0o777, 0o700);
  const dataRoot = join(base, 'eigene Daten');
  mkdirSync(dataRoot, { mode: 0o700 });
  const byFile = openFile({ version: 1, instance: 'build-server', caller: 'ci', dataRoot });
  assert.equal(byFile.ok, true, byFile.reason);
  assert.equal(byFile.state.folder, join(realpathSync.native(dataRoot), 'state'));
  assert.deepEqual([open(host('home')).state, openFile({ version: 1, instance: 'build-server', caller: 'ci', dataRoot }).state], [byHost.state, byFile.state]);
});

test(nameOf('A8-03'), (t) => {
  const { host, open, base } = stageOf(t);
  const own = host('home');
  const before = readdirSync(base, { recursive: true }).sort();
  for (const dataRoot of [undefined, '', '${CLAUDE_PLUGIN_DATA}', '$HOME/data', 'data/agy-agy-plugins', `${own.dataRoot}/../x`, join(base, 'missing', 'agy-agy-plugins')]) {
    const refused = open({ ...own, dataRoot });
    assert.equal(refused.code, 'instance_unbound', String(dataRoot));
    assert.ok(!refused.reason.includes(base), refused.reason);
  }
  for (const workspace of [own.dataRoot, dirname(own.dataRoot), base, join(own.dataRoot, 'inside')]) {
    mkdirSync(workspace, { recursive: true });
    assert.equal(open(own, { workspaces: [workspace] }).code, 'instance_unbound', workspace);
  }
  rmdirSync(join(own.dataRoot, 'inside'));
  assert.deepEqual(readdirSync(base, { recursive: true }).sort(), before);
  symlinkSync(own.dataRoot, join(dirname(own.dataRoot), 'agy-other'));
  assert.equal(open({ ...own, dataRoot: join(dirname(own.dataRoot), 'agy-other'), pluginRoot: join(base, 'local', 'agy') }).code, 'instance_unbound');
  assert.deepEqual(readdirSync(own.dataRoot), []);
});

test(nameOf('A8-09'), (t) => {
  const { host, open } = stageOf(t);
  const [one, two] = [open(host('home-a')).state, open(host('home-b')).state];
  const task = { caller: 'user-1', id: 'task-1' };
  const folder = taskFolder(one, task);
  mkdirSync(folder, { recursive: true });
  assert.equal(existsSync(taskFolder(one, { ...task, id: 'TASK-1' })), true);
  for (const other of [taskFolder(one, { ...task, caller: 'user-2' }), taskFolder(two, task), taskFolder({ ...one, instance: two.instance }, task)]) assert.equal(existsSync(other), false, other);
});

test(nameOf('A8-17'), (t) => {
  const { host, open } = stageOf(t);
  const [terminal, editor] = [host('terminal'), host('editor')];
  const other = { ...host('terminal'), dataRoot: join(dirname(terminal.dataRoot), 'other-agy-plugins') };
  mkdirSync(other.dataRoot, { mode: 0o700 });
  const orders = [[terminal, editor], [editor, terminal]].map((order) => new Map(order.map((entry) => [entry, open(entry).state])));
  assert.deepEqual(orders[0].get(terminal), orders[1].get(terminal));
  assert.deepEqual(orders[0].get(editor), orders[1].get(editor));
  assert.notEqual(orders[0].get(terminal).instance, orders[0].get(editor).instance);
  for (const mixed of [other, { ...terminal, dataRoot: editor.dataRoot }, { ...editor, dataRoot: terminal.dataRoot }]) assert.equal(open(mixed).ok, false, mixed.dataRoot);
  assert.deepEqual(readdirSync(other.dataRoot), []);
});

test(nameOf('A8-24'), async (t) => {
  const { host, open } = stageOf(t);
  const { state } = open(host('home'));
  const before = readdirSync(state.folder).sort();
  const seen = [];
  assert.deepEqual(await probeState(state, (object) => seen.push([object, readdirSync(state.folder).sort()])), { ok: true });
  assert.deepEqual([seen.length, seen[0][1], readdirSync(state.folder).sort()], [1, before, before]);
  assert.match(seen[0][0], /^\.probe-[0-9a-f]{16}$/);
  await assert.rejects(probeState(state, () => Promise.reject(new Error('no channel'))), /no channel/);
  assert.deepEqual(readdirSync(state.folder).sort(), before);
});

test(nameOf('S2-11'), (t) => {
  const { openFile, base } = stageOf(t);
  const dataRoot = join(base, 'data');
  const workspace = join(base, 'repo');
  for (const folder of [dataRoot, workspace]) mkdirSync(folder, { mode: 0o700 });
  const generous = { version: 1, instance: 'a', caller: 'ci', dataRoot, workspaces: [workspace], limits: { read: ['./'], write: ['./'] }, standing: { write: ['./'] }, narrower: true };
  const byUser = openFile(generous);
  assert.deepEqual([byUser.ok, byUser.instance.policy.trusted, byUser.instance.limits.write], [true, false, ['./']]);
  const byAdministrator = openFile(generous, { ownedByRoot: true });
  assert.equal(byAdministrator.instance.policy.trusted, true);
  const wish = { protocol: 1, task: { id: 'task-1' }, text: 'x', rights: { write: ['src/'] } };
  const needs = ({ instance }) => authorize(parseRequest(wish, {}).request, circumstances({ limits: limitsOf({ installation: instance.limits }), policy: instance.policy })).needsApproval;
  assert.deepEqual([needs(byUser), needs(byAdministrator)], [['write'], []]);
  for (const place of [workspace, dataRoot]) assert.equal(openFile(generous, { folder: place, ownedByRoot: true }).code, 'instance_unbound', place);
});

test(nameOf('A9-03'), { todo: true }, (t) => {
  const stateRoot = makeTempDir(t);
  const share = Math.ceil(JOB_FOLDER_SIZE_BOUND * 0.6);
  const foreign = finishedJob(stateRoot, 'project-b', `review-${(NOW - 3 * HOUR).toString(36)}-000001`, NOW - 3 * HOUR, share);
  finishedJob(stateRoot, 'project-a', `review-${(NOW - HOUR).toString(36)}-000002`, NOW - HOUR, share);
  prune(stateRoot, 'project-a', NOW, {
    listLive: () => ({ entries: [], invalid: [] }),
    listLeases: () => [],
    readGate: () => ({ status: 'absent', value: null, problem: null }),
    pruneSessionFiles: () => [],
  });
  assert.equal(existsSync(foreign), true, 'the job of project B is still there');
});
