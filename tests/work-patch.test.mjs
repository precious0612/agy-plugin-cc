// SPDX-License-Identifier: Apache-2.0
/** @file Checks that the patch of a task shows its changes exactly, and names each one that it cannot show with the reason. */

import assert from 'node:assert/strict';
import { chmodSync, existsSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { test } from 'node:test';
import { showWork } from '../plugins/agy/scripts/lib/work-patch.mjs';
import { runIn } from './import-stage.mjs';

const ENV = Object.freeze({ PATH: process.env.PATH });
const TREE = Object.freeze({ one: '1\n', two: '2\n', 'src/three': '3\n', 'src/run.sh': 'x\n' });

const shownAfter = async (t, work, { tree = TREE, options, meanwhile = () => {}, env = ENV } = {}) => {
  const { base, root, copy, sealed } = await runIn(t, tree, work, options);
  assert.equal(sealed.ok, true, sealed.reason);
  meanwhile({ root, copy });
  const scratch = join(base, 'shown');
  const answer = await showWork(sealed, { copy, project: root, scratch }, env).finally(() => assert.equal(existsSync(scratch), false, 'nothing is left of the work'));
  return answer;
};
const filesIn = (text) => text.split('\n').filter((line) => line.startsWith('diff --git ')).map((line) => line.split(' ').at(-1).slice(2));

test('a patch shows added, changed, deleted and marked files, and an empty set gives an empty one', async (t) => {
  const { text, missing } = await shownAfter(t, (copy) => {
    writeFileSync(join(copy, 'one'), 'eins\n');
    unlinkSync(join(copy, 'two'));
    writeFileSync(join(copy, 'src/n\u00e9w'), 'n\n');
    chmodSync(join(copy, 'src/run.sh'), 0o700);
  });
  assert.deepEqual([filesIn(text).sort(), missing], [['one', 'src/n\u00e9w', 'src/run.sh', 'two'], []]);
  for (const part of ['-1\n+eins\n', '+++ b/src/n\u00e9w\n@@ -0,0 +1 @@\n+n\n', '+++ /dev/null\n@@ -1 +0,0 @@\n-2\n', 'old mode 100644\nnew mode 100755\n']) assert.ok(text.includes(part), part);
  assert.deepEqual(await shownAfter(t, () => {}), { text: '', missing: [] });
});

test('what a patch cannot show is named with the reason, and the rest is shown', async (t) => {
  const large = 'x'.repeat(1024 * 1024 + 1);
  const { text, missing } = await shownAfter(t, (copy) => {
    writeFileSync(join(copy, 'one'), 'eins\n');
    writeFileSync(join(copy, 'two'), Buffer.from([0x66, 0xff, 0x0a]));
    writeFileSync(join(copy, 'src/three'), 'drei\n');
    writeFileSync(join(copy, 'src/large'), large);
    writeFileSync(join(copy, 'src/.env'), 'T=1');
    writeFileSync(join(copy, 'src/fine'), 'f\n');
    writeFileSync(join(copy, 'src/zero'), 'a\0b\n');
    unlinkSync(join(copy, 'src/was-zero'));
  }, { tree: { ...TREE, 'src/was-zero': 'a\0b\n' }, meanwhile: ({ root }) => writeFileSync(join(root, 'one'), 'mine\n') });
  assert.deepEqual([filesIn(text), Object.fromEntries(missing.map(({ path, reason }) => [path, reason]))], [['src/fine', 'src/three'], { one: 'moved', two: 'no_text', 'src/zero': 'no_text', 'src/was-zero': 'no_text', 'src/large': 'large', 'src/.env': 'problem' }]);
});

test('a place that is no longer the file that the set names gives no content, whatever lies there', async (t) => {
  const plants = {
    'a link to the same content': ({ root }) => { rmSync(join(root, 'one')); symlinkSync(join(root, 'two'), join(root, 'one')); },
    'nothing': ({ root }) => rmSync(join(root, 'one')),
    'the same size with another content': ({ root }) => writeFileSync(join(root, 'one'), '7\n'),
    'a later change of the copy': ({ copy }) => writeFileSync(join(copy, 'one'), 'zwei\n'),
  };
  for (const [name, meanwhile] of Object.entries(plants)) {
    assert.deepEqual(await shownAfter(t, (copy) => writeFileSync(join(copy, 'one'), 'eins\n'), { meanwhile }), { text: '', missing: [{ path: 'one', reason: 'moved' }] }, name);
  }
});

test('without git there is no patch, and the reason is a refusal', async (t) => {
  await assert.rejects(shownAfter(t, (copy) => writeFileSync(join(copy, 'one'), 'eins\n'), { env: { PATH: '/nothing' } }), (error) => error.refusal?.ok === false && error.refusal.reason.length > 0);
});
