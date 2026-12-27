// SPDX-License-Identifier: Apache-2.0
/** @file Checks which files of a resting project get into a view, how everything else is named, and that the project stays as it is. */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, truncateSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { digestOf, textDigest } from '../plugins/agy/scripts/lib/canonical.mjs';
import { VIEW_LIMITS, takeView } from '../plugins/agy/scripts/lib/project-view.mjs';
import { barredBy, foldersAbove, isRepositoryData } from '../plugins/agy/scripts/lib/view-rule.mjs';
import { seeded } from './generators.mjs';
import { failing } from './records-stage.mjs';
import { ALL, addSubmodule, checkRefusal, everythingIn, filesBelow, fill, foldersBelow, foldersOf, git, pathsOf, projectOf, reasonsOf, rightsTo, whileDisk, whileListed, withAnswer, withGit } from './view-stage.mjs';

const NO_ANSWER = /^Git does not say for sure which files belong to this project and which it ignores\.$/;

const FOLDERS = ['src', 'lib', 'a b', 'ü', '.git', '.ssh', '.agents', 'dist', 'deep'];
const NAMES = ['main.js', 'x', 'é.txt', '.env', '.env.example', 'id_rsa', 'cert.pem', 'note.log', '.gitignore-not', 'LICENSE'];

const randomTree = (random) => {
  const pick = (list) => list[Math.floor(random() * list.length)];
  return Object.fromEntries(Array.from({ length: 3 + Math.floor(random() * 14) }, (_, index) => {
    const folders = Array.from({ length: Math.floor(random() * 4) }, () => pick(FOLDERS));
    const content = random() < 0.12 ? { link: pick(['../outside', 'src', '..', 'gone']) } : `content ${index} ${'x'.repeat(Math.floor(random() * 50))}`;
    return [[...folders, `${index}${pick(NAMES)}`].join('/').replace(/\/\d+(\.env|id_rsa)/, '/$1').replace(/^\d+(\.env|id_rsa)/, '$1'), content];
  }));
};

// Asks git in another way than the component: the files that a commit of everything would hold. Git names a second repository inside the project as a folder only.
const committable = (root, env) => git(root, ['ls-files', '--cached', '--others', '--exclude-standard', '-z'], env).split('\0').filter((path) => path !== '' && !path.endsWith('/'));

const isBarred = (path, extensions) => {
  const segments = path.split('/');
  return segments.some((name, depth) => barredBy(name, { isFolder: depth < segments.length - 1, isAtTop: depth === 0, extensions }) !== null);
};

test('of any project the view holds exactly the approved files, and the project stays as it was', async (t) => {
  const random = seeded(351);
  const met = { files: 0, inner: 0, tracked: 0, untracked: 0, ignored: 0 };
  t.after(() => assert.ok(Object.values(met).every((count) => count >= 5), JSON.stringify(met)));
  for (let index = 0; index < 25; index += 1) {
    const { base, root, target, env } = projectOf(t, { '.gitignore': '*.log\ndist/\n', 'dist/built/a.js': 'a', 'dist/b': 'b', ...randomTree(random) });
    fill(join(base, 'outside'), { foreign: 'foreign' });
    const places = foldersBelow(root).filter((folder) => !isBarred(`${folder}/x`, true) && !folder.startsWith('dist')).map((folder) => `${folder}/`);
    const inner = random() < 0.6 ? places[Math.floor(random() * places.length)] : undefined;
    if (inner !== undefined) {
      git(join(root, inner), ['init', '-q'], env);
      fill(join(root, inner), { '.gitignore': 'LICENSE*\n*x\n' });
    }
    if (random() < 0.5) git(root, ['add', '--force', '--', ...filesBelow(root).filter((path) => !path.includes('.git/') && (inner === undefined || !path.startsWith(inner)) && random() < 0.3), '.gitignore'], env);
    const read = random() < 0.4 ? ['./'] : FOLDERS.filter((name) => existsSync(join(root, name)) && random() < 0.5).map((name) => `${name}/`);
    const extensions = random() < 0.5;
    const before = everythingIn(root);
    const view = await takeView(root, { ...rightsTo(...read), extensions }, { target, env });
    assert.equal(view.ok, true, `${index}: ${view.reason}`);
    // Nothing gets in that a commit would not hold, unless the request named the ignored folder; and everything approved that a commit would hold is there.
    const known = committable(root, env).filter((path) => lstatSync(join(root, path)).isFile() && !isBarred(path, extensions) && read.some((entry) => entry === './' || path.startsWith(entry)));
    assert.deepEqual(pathsOf(view).filter((path) => !read.includes('dist/') || !path.startsWith('dist/')), known.filter((path) => !read.includes('dist/') || !path.startsWith('dist/')).sort(), `${index}: the files that git knows`);
    met.files += known.length;
    assert.ok(inner === undefined || !pathsOf(view).some((path) => path.startsWith(inner)), `${index}: nothing of the second repository`);
    met.inner += view.manifest.leftOut.filter(({ path, reason }) => path === inner && reason === 'repository').length;
    for (const { git: standing } of view.manifest.files) met[standing] += 1;
    assert.deepEqual([filesBelow(target), foldersBelow(target)], [pathsOf(view), foldersOf(pathsOf(view))], `${index}: the copy and the manifest`);
    for (const { path, bytes, sha256 } of view.manifest.files) {
      const content = readFileSync(join(target, path));
      assert.deepEqual([content.length, textDigest(content), content.equals(readFileSync(join(root, path)))], [bytes, sha256, true], path);
      assert.ok(read.some((entry) => entry === './' || path.startsWith(entry)), `${path} is approved`);
      assert.ok(!/(?:^|\/)(?:\.git|\.ssh)\/|(?:^|\/)(?:\.env|id_rsa)$|\.pem$/.test(path), path);
    }
    // Each file of the project is in the view, lies in something that was left out, or is not approved.
    const out = view.manifest.leftOut.map(({ path }) => path);
    for (const path of filesBelow(root)) {
      const isApproved = read.some((entry) => entry === './' || path.startsWith(entry));
      const isAccounted = pathsOf(view).includes(path) || out.some((one) => one === path || (one.endsWith('/') && path.startsWith(one)));
      assert.equal(isAccounted, isApproved, `${index}: ${path}`);
    }
    assert.deepEqual(everythingIn(root), before, `${index}: the project`);
  }
});

const SECRET_FILES = [
  '.env', '.env.local', '.env_old', '.env-prod', 'prod.env', '.ENV', '.envrc', '.dev.vars', 'id_rsa', 'id_dsa', 'id_ecdsa', 'ID_ED25519', 'id_ed25519_sk', 'id_ecdsa_sk', 'server.key', 'a.PEM', 'AuthKey_X.p8', 'x.p12', 'x.pfx', 'x.jks', 'x.keystore', 'x.kdbx', 'x.ppk',
  '.netrc', '_netrc', '.npmrc', '.pypirc', '.pgpass', '.my.cnf', '.htpasswd', '.git-credentials', '.dockercfg', '.dockerconfigjson', '.terraformrc', '.vault-token', '.yarnrc.yml', '.boto', '.s3cfg', '.kubeconfig', 'kubeconfig', 'auth.json',
  'credentials', 'Credentials.json', 'service-account.json', 'serviceAccountKey.json', 'application_default_credentials.json', 'client_secret_12.apps.json', 'client_secret.json', 'app-firebase-adminsdk-x1.json',
  'secrets.json', 'secrets.yml', 'secrets.yaml', 'secrets.toml', 'x.tfstate', 'x.tfstate.backup', 'x.tfstate.170000.backup', 'x.tfvars', 'prod.tfvars.json',
  // Other spellings that some disks take for the same name.
  '.e\u200Bnv', 'id_r\u017Fa', '\u017Fecrets.json', '\u212Aubeconfig', 'server.\u212Aey',
];
const OPEN_FILES = ['.env.example', '.env.sample', 'app.env.template', '.env.dist', 'id_rsa.pub', 'my_id_rsa', 'environment', '.environment', 'env', 'keys.md', 'monkey', 'pem', 'secrets.md', 'credentials.ts', 'client_secret.md', 'my-client_secret.json', 'tfstate', 'x.tfstate.md', 'package.json', 'tsconfig.json'];

test('names that keep secrets, repositories or extensions stay out in any spelling, and similar ones do not', () => {
  const file = { isFolder: false, isAtTop: false, extensions: false };
  const folder = { ...file, isFolder: true };
  for (const name of SECRET_FILES) assert.deepEqual([barredBy(name, file), barredBy(name, { ...file, extensions: true })], ['secret', 'secret'], name);
  for (const name of OPEN_FILES) assert.equal(barredBy(name, file), null, name);
  for (const name of ['.ssh', '.AWS', '.azure', '.gnupg', '.kube', '.docker', '.gcloud', '.password-store', '.\u017Fsh', '.\u00DFh', '.\u1E9Eh', '.\u212Aube']) assert.deepEqual([barredBy(name, folder), barredBy(name, { ...folder, isAtTop: true, extensions: true })], ['secret', 'secret'], name);
  for (const name of ['.git', '.GIT', '.g\u200Cit', '.Git\uFEFF']) for (const facts of [file, folder, { ...folder, extensions: true }]) assert.equal(barredBy(name, facts), 'git', JSON.stringify(name));
  for (const name of ['.gitignore', '.github', 'git', '.gitattributes']) assert.equal(barredBy(name, file), null, name);
  for (const name of ['.agents', '.agent', '.GEMINI', '.agent\u017F']) assert.deepEqual([barredBy(name, folder), barredBy(name, { ...folder, extensions: true }), barredBy(name, file)], ['extension', null, null], name);
  for (const name of ['_agents', '_agent']) assert.deepEqual([barredBy(name, { ...folder, isAtTop: true }), barredBy(name, folder), barredBy(name, { ...file, isAtTop: true })], ['extension', null, null], name);
  for (const name of ['a\nb', 'a\u202Eb', 'a\u0000', 'a\u2028', 'a\u2029', 'a\u007F', '\uD800']) assert.equal(barredBy(name, file), 'name', JSON.stringify(name));
});

test('extensions of the project get in only with the right to them, and older names count at the top alone', async (t) => {
  const { root, env } = projectOf(t, { '.agents/hooks.json': '{}', '_agents/x': 'x', 'pkg/_agents/y': 'y', 'pkg/.gemini/z': 'z' }, { isRepository: false });
  const without = await takeView(root, ALL, { target: null, env });
  assert.deepEqual([pathsOf(without), reasonsOf(without)], [['pkg/_agents/y'], { '.agents/': 'extension', '_agents/': 'extension', 'pkg/.gemini/': 'extension' }]);
  const approved = await takeView(root, { ...ALL, extensions: true }, { target: null, env });
  assert.deepEqual([pathsOf(approved), reasonsOf(approved)], [['.agents/hooks.json', '_agents/x', 'pkg/.gemini/z', 'pkg/_agents/y'], {}]);
});

test('what the request names is no exception for a secret, but one for an ignored file', async (t) => {
  const { root, target, env } = projectOf(t, { '.gitignore': 'dist/\n*.log\n', '.env': 'A=1', 'a.log': 'a', 'b.log': 'b', 'dist/x/one.js': '1', 'dist/x/a.log': 'a', 'dist/y/two.js': '2', 'dist/z': 'z', 'dist/.env': 'B=1' });
  const view = await takeView(root, { ...rightsTo('.env', 'a.log', 'dist/x/', '.git/'), extensions: true }, { target, env });
  assert.deepEqual([pathsOf(view), reasonsOf(view)], [['a.log', 'dist/x/a.log', 'dist/x/one.js'], { '.env': 'secret', '.git/': 'git' }]);
  const all = await takeView(root, rightsTo('./', 'dist/'), { target: null, env });
  assert.deepEqual([pathsOf(all), reasonsOf(all)], [['.gitignore', 'dist/x/a.log', 'dist/x/one.js', 'dist/y/two.js', 'dist/z'], { '.env': 'secret', '.git/': 'git', 'a.log': 'ignored', 'b.log': 'ignored', 'dist/.env': 'secret' }]);
  const part = await takeView(root, { ...ALL, named: ['dist/x/'] }, { target: null, env });
  assert.deepEqual([pathsOf(part), reasonsOf(part)], [['.gitignore', 'dist/x/a.log', 'dist/x/one.js'], { '.env': 'secret', '.git/': 'git', 'a.log': 'ignored', 'b.log': 'ignored', 'dist/.env': 'secret', 'dist/y/': 'ignored', 'dist/z': 'ignored' }]);
  // Who names a folder that is not ignored does not ask for the ignored files in it.
  fill(root, { 'src/c.js': 'c', 'src/c.log': 'c', 'a.log.txt': 't' });
  const source = await takeView(root, rightsTo('src/', 'a.log.txt'), { target: null, env });
  assert.deepEqual([pathsOf(source), reasonsOf(source)], [['a.log.txt', 'src/c.js'], { 'src/c.log': 'ignored' }]);
  const both = await takeView(root, { ...ALL, named: ['src/', 'src/c.log', 'a.log.txt'] }, { target: null, env });
  assert.deepEqual([pathsOf(both), reasonsOf(both)['a.log']], [['.gitignore', 'a.log.txt', 'src/c.js', 'src/c.log'], 'ignored']);
  // A right that a rule or a profile gives, and that the request did not name, opens no ignored file.
  const given = await takeView(root, { read: ['dist/', 'a.log', '.gitignore'], named: [], extensions: false }, { target: null, env });
  assert.deepEqual([pathsOf(given), reasonsOf(given)], [['.gitignore'], { 'a.log': 'ignored', 'dist/': 'ignored' }]);
});

test('a named folder opens ignored files only when a rule ignores the folder itself, whatever else it holds', async (t) => {
  // Git lists `src/` and `src/deep/` as ignored here, only because every file in them is.
  const { root, env } = projectOf(t, { '.gitignore': '*.private\n/out/*\n/dist/\n', 'src/a.private': 'a', 'src/deep/b.private': 'b', 'out/c': 'c', 'out/more/d': 'd', 'dist/e': 'e', 'dist/kept': 'k' });
  const answer = async (project, rights) => {
    const view = await takeView(project, rights, { target: null, env });
    return [pathsOf(view), reasonsOf(view)];
  };
  assert.deepEqual(await answer(root, rightsTo('src/')), [[], { 'src/a.private': 'ignored', 'src/deep/': 'ignored' }]);
  assert.deepEqual(await answer(root, rightsTo('src/deep/')), [[], { 'src/deep/b.private': 'ignored' }]);
  assert.deepEqual(await answer(root, rightsTo('src/a.private', 'src/deep/')), [['src/a.private'], { 'src/deep/b.private': 'ignored' }]);
  assert.deepEqual(await answer(join(root, 'src'), rightsTo('deep/')), [[], { 'deep/b.private': 'ignored' }]);
  assert.deepEqual(await answer(root, rightsTo('out/')), [[], { 'out/c': 'ignored', 'out/more/': 'ignored' }]);
  assert.deepEqual(await answer(root, rightsTo('out/more/')), [['out/more/d'], {}]);
  // A folder that a rule ignores is opened as a whole, also when git keeps a file in it.
  git(root, ['add', '--force', 'dist/kept'], env);
  assert.deepEqual(await answer(root, rightsTo('dist/')), [['dist/e', 'dist/kept'], {}]);
  assert.deepEqual(await answer(root, { read: ['dist/'], named: [], extensions: false }), [['dist/kept'], { 'dist/e': 'ignored' }]);
});

test('a project whose ignore rules git cannot read is not shown', async (t) => {
  const { base, root, env } = projectOf(t, { rules: '*.private\n', '.gitignore': { link: 'rules' }, 'b.private': 'b' });
  checkRefusal(await takeView(root, ALL, { target: null, env }), base, 'view_unavailable', NO_ANSWER);
  rmSync(join(root, '.gitignore'));
  assert.deepEqual(pathsOf(await takeView(root, ALL, { target: null, env })), ['b.private', 'rules']);
  checkRefusal(await takeView(root, ALL, { target: null, env: withAnswer(base, env, '*--others*', '"$REAL" "$@"; echo "warning: unable to access \'$PWD/.gitignore\'" >&2') }), base, 'view_unavailable', NO_ANSWER);
});

test('in a project that lies in an ignored folder every file counts as ignored', async (t) => {
  const { root, env } = projectOf(t, { '.gitignore': 'work/\n', 'work/p/a.js': 'a', 'work/p/src/b.js': 'b', 'work/p/src/c.js': 'c' });
  const project = join(root, 'work/p');
  assert.deepEqual(await takeView(project, ALL, { target: null, env }).then((view) => [pathsOf(view), reasonsOf(view)]), [[], { 'a.js': 'ignored', 'src/': 'ignored' }]);
  assert.deepEqual(await takeView(project, { ...ALL, named: ['src/b.js'] }, { target: null, env }).then((view) => [pathsOf(view), reasonsOf(view)]), [['src/b.js'], { 'a.js': 'ignored', 'src/c.js': 'ignored' }]);
  assert.deepEqual(await takeView(project, rightsTo('src/'), { target: null, env }).then((view) => [pathsOf(view), reasonsOf(view)]), [['src/b.js', 'src/c.js'], {}]);
  // The same when the project is the ignored folder itself.
  assert.deepEqual(reasonsOf(await takeView(join(root, 'work'), ALL, { target: null, env })), { 'p/': 'ignored' });
  // A repository of its own inside the ignored folder does not change that.
  git(join(project, 'src'), ['init', '-q'], env);
  assert.deepEqual(reasonsOf(await takeView(project, ALL, { target: null, env })), { 'a.js': 'ignored', 'src/': 'ignored' });
  // What git keeps in spite of its rule is not ignored.
  git(root, ['add', '--force', 'work/p/a.js'], env);
  assert.deepEqual(await takeView(project, ALL, { target: null, env }).then((view) => [pathsOf(view), reasonsOf(view)]), [['a.js'], { 'src/': 'ignored' }]);
});

test('a right that names nothing is reported once, and one that leads through a link is refused', async (t) => {
  const { base, root, target, env } = projectOf(t, { 'src/a.js': 'a', 'link.js': { link: 'src/a.js' }, linked: { link: 'src' } });
  const long = 'x'.repeat(300);
  const view = await takeView(root, rightsTo('src/a.js', 'gone.js', 'gone.js', 'gone/', 'src', 'src/a.js/', 'src/a.js/b', 'link.js', long), { target, env });
  assert.deepEqual(pathsOf(view), ['src/a.js']);
  assert.deepEqual(view.manifest.leftOut, [
    ...['gone.js', 'gone/'].map((path) => ({ path, reason: 'missing' })), { path: 'link.js', reason: 'link' }, ...['src', 'src/a.js/', 'src/a.js/b', long].map((path) => ({ path, reason: 'missing' })),
  ]);
  for (const entry of ['linked/', 'linked/a.js', 'linked/deep/']) checkRefusal(await takeView(root, rightsTo('src/', entry), { target: null, env }), base, 'view_unavailable', /^Entry 2 of the right to read leads through a link\.$/);
  // Some disks find a name in another letter case, but the right covers only the name as it is stored.
  for (const entry of ['SRC/', 'SRC/a.js', 'src/A.js']) {
    const loose = await takeView(root, rightsTo(entry), { target: null, env });
    assert.deepEqual([pathsOf(loose), reasonsOf(loose)], [[], { [entry]: 'missing' }], entry);
  }
  assert.deepEqual([foldersAbove('a/b/c.js'), foldersAbove('a/b/'), foldersAbove('a/'), foldersAbove('a')], [['a/', 'a/b/'], ['a/'], [], []]);
});

test('without git nothing counts as ignored; with a broken or missing git nothing is shown; an inner repository stays out', async (t) => {
  const files = { '.gitignore': '*.log\n', 'a.log': 'a', 'inner/.gitignore': 'private/\n', 'inner/private/x': 'x', 'inner/open': 'o' };
  const plain = projectOf(t, files, { isRepository: false });
  const view = await takeView(plain.root, ALL, { target: plain.target, env: plain.env });
  assert.deepEqual([pathsOf(view), view.manifest.usesGit], [['.gitignore', 'a.log', 'inner/.gitignore', 'inner/open', 'inner/private/x'], false]);
  git(join(plain.root, 'inner'), ['init', '-q'], plain.env);
  const inner = await takeView(plain.root, ALL, { target: null, env: plain.env });
  assert.deepEqual([pathsOf(inner), reasonsOf(inner), inner.manifest.usesGit], [['.gitignore', 'a.log'], { 'inner/': 'repository' }, false]);
  // It is a project of its own, with its own rules.
  const own = await takeView(join(plain.root, 'inner'), ALL, { target: null, env: plain.env });
  assert.deepEqual([pathsOf(own), reasonsOf(own), own.manifest.usesGit], [['.gitignore', 'open'], { '.git/': 'git', 'private/': 'ignored' }, true]);
  const { base, root, env } = projectOf(t, files);
  checkRefusal(await takeView(root, ALL, { target: null, env: { ...env, PATH: join(root, 'nowhere') } }), base, 'view_unavailable', NO_ANSWER);
  // The project is a folder inside the repository, whose rules lie above and in it.
  const below = await takeView(join(root, 'inner'), ALL, { target: null, env });
  assert.deepEqual([reasonsOf(below), below.manifest.usesGit], [{ 'private/': 'ignored' }, true]);
  writeFileSync(join(root, '.gitignore'), '*.log\n/inner/open\n');
  assert.deepEqual(reasonsOf(await takeView(join(root, 'inner'), ALL, { target: null, env })), { open: 'ignored', 'private/': 'ignored' });
  writeFileSync(join(root, '.git', 'HEAD'), 'broken');
  checkRefusal(await takeView(root, ALL, { target: null, env }), base, 'view_unavailable', /^Git does not say/);
});

test('the inner data of a repository stays out under any name', async (t) => {
  const { base, root, env } = projectOf(t, { 'code/a': 'a', 'refs/HEAD': 'h', 'refs/objects': 'o', empty: '' }, { isRepository: false });
  git(root, ['init', '-q', '--bare', 'mirror'], env);
  git(root, ['init', '-q', '--separate-git-dir', join(root, 'data'), 'code'], env);
  const view = await takeView(root, ALL, { target: null, env });
  assert.deepEqual([pathsOf(view), reasonsOf(view)], [['empty', 'refs/HEAD', 'refs/objects'], { 'code/': 'repository', 'data/': 'git', 'mirror/': 'git' }]);
  assert.deepEqual(await takeView(join(root, 'code'), ALL, { target: null, env }).then((own) => [pathsOf(own), reasonsOf(own)]), [['a'], { '.git': 'git' }]);
  checkRefusal(await takeView(join(root, 'mirror'), ALL, { target: null, env }), base, 'view_unavailable', /^The project folder holds the inner data of a repository\.$/);
  // Naming it does not help.
  assert.deepEqual(reasonsOf(await takeView(root, rightsTo('mirror/', 'data/config'), { target: null, env })), { 'data/': 'git', 'mirror/': 'git' });
  assert.deepEqual([isRepositoryData(['head', 'Objects', 'REFS', 'x']), isRepositoryData(['HEAD', 'objects']), isRepositoryData(['HEAD', 'refs']), isRepositoryData(['objects', 'refs'])], [true, false, false, false]);
});

test('an ignored name with accents stays out in both ways to write it', async (t) => {
  for (const [form, rule] of [['NFD', 'NFC'], ['NFC', 'NFD'], ['NFD', 'NFD']]) {
    const { root, env } = projectOf(t, { '.gitignore': `${'privé'.normalize(rule)}/\n`, [`${'privé'.normalize(form)}/x`]: 'x' });
    git(root, ['config', 'core.precomposeunicode', 'true'], env);
    const listed = git(root, ['ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z'], env);
    // Git itself decides whether its rule fits; whatever it lists must stay out.
    const view = await takeView(root, ALL, { target: null, env });
    assert.equal(pathsOf(view).some((path) => path.endsWith('/x')), listed === '', `${form} ${rule}`);
  }
  // WHY: only git on macOS writes a name in another way than the disk, so its answer is imitated for the other systems.
  const { base, root, env } = projectOf(t, { [`${'privé'.normalize('NFD')}/x`]: 'x', open: 'o' });
  const composing = withAnswer(base, env, '*--ignored*', "printf 'priv\\303\\251/\\000'");
  assert.deepEqual(await takeView(root, ALL, { target: null, env: composing }).then((view) => [pathsOf(view), reasonsOf(view)]), [['open'], { '.git/': 'git', [`${'privé'.normalize('NFD')}/`]: 'ignored' }]);
});

test('an unreadable file or folder is named and does not stop the others', async (t) => {
  const { base, root, target, env } = projectOf(t, { a: 'a', b: 'b', 'c/d': 'd' }, { isRepository: false });
  for (const code of ['EACCES', 'EPERM']) {
    const denied = (call, path) => ([join(root, 'b'), join(root, 'c')].includes(String(path).replace(/\/$/, '')) ? failing(code)() : call());
    const view = await whileDisk('openSync', denied, () => whileDisk('opendirSync', denied, () => takeView(root, ALL, { target, env })));
    assert.deepEqual([pathsOf(view), reasonsOf(view), filesBelow(target)], [['a'], { b: 'unreadable', 'c/': 'unreadable' }, ['a']]);
    rmSync(join(target, 'a'));
    // A folder that can be listed but not entered says nothing about its files.
    const shut = (call, path) => (String(path).replaceAll('//', '/').startsWith(join(root, 'c/')) ? failing(code)() : call());
    const named = await whileDisk('lstatSync', shut, () => takeView(root, rightsTo('a', 'c/d'), { target: null, env }));
    assert.deepEqual([pathsOf(named), reasonsOf(named)], [['a'], { 'c/': 'unreadable' }]);
  }
  const shutRoot = (call, path) => (String(path) === root ? failing('EACCES')() : call());
  checkRefusal(await whileDisk('opendirSync', shutRoot, () => takeView(root, ALL, { target: null, env })), base, 'view_unavailable', /\(EACCES\)/);
});

test('pipes, names that are no text and folders that lie too deep', async (t) => {
  const { base, root, env } = projectOf(t, { a: 'a' }, { isRepository: false });
  execFileSync('mkfifo', [join(root, 'pipe')]);
  assert.deepEqual(reasonsOf(await takeView(root, ALL, { target: null, env })), { pipe: 'special' });
  // WHY: macOS stores no such name, so the answer of the system is replaced.
  const strange = (names, folder) => (folder === root ? [...names, Buffer.from([0x62, 0xff])] : names);
  const present = (call, path) => (Buffer.isBuffer(path) && path.at(-1) === 0xff ? statSync(join(root, 'a'), { bigint: true }) : call());
  assert.deepEqual(reasonsOf(await whileListed(strange, () => whileDisk('lstatSync', present, () => takeView(root, ALL, { target: null, env })))), { 'b\uFFFD': 'name', pipe: 'special' });
  mkdirSync(join(root, ...Array(101).fill('d')), { recursive: true });
  checkRefusal(await takeView(root, ALL, { target: null, env }), base, 'view_too_large', /^More than 100 folders lie inside each other\.$/);
  rmSync(join(root, 'd'), { recursive: true });
  mkdirSync(join(root, ...Array(100).fill('d')), { recursive: true });
  assert.equal((await takeView(root, ALL, { target: null, env })).ok, true);
});

test('the limits count exactly, name the real numbers, and hold before anything is copied', async (t) => {
  const { base, root, target, env } = projectOf(t, { a: '12345', b: '12345', '.env': 'x'.repeat(100) }, { isRepository: false });
  const take = (limits, place = null) => takeView(root, ALL, { target: place, limits, env });
  assert.deepEqual([(await take({ files: 2 })).ok, (await take({ bytes: 10 })).ok, (await take({ entries: 3 })).ok], [true, true, true]);
  for (const limits of [{ files: 1 }, { bytes: 9 }]) checkRefusal(await take(limits, target), base, 'view_too_large', /are 2 with 10 bytes/);
  checkRefusal(await take({ entries: 2 }, target), base, 'view_too_large', /^The approved folders hold more than 2 entries\.$/);
  assert.deepEqual(readdirSync(target), []);
  assert.deepEqual(VIEW_LIMITS, { files: 8000, bytes: 201_326_592, entries: 200_000, repositories: 100, gitMs: 60_000 });
  // Without other limits the usual ones apply.
  writeFileSync(join(root, 'large'), '');
  truncateSync(join(root, 'large'), VIEW_LIMITS.bytes + 1);
  for (const call of [{ target, env }, { target, env, limits: { files: 5 } }]) checkRefusal(await takeView(root, ALL, call), base, 'view_too_large', /are 3 with 201326603 bytes together; a view holds at most \d+ with 201326592 bytes/);
});

test('a folder with very many entries is looked at like any other, and left at the limit', async (t) => {
  const { base, root, env } = projectOf(t, { a: 'a', link: { link: 'a' } }, { isRepository: false });
  const crowd = (count) => (names, folder) => (folder === root ? Array.from({ length: count }, () => Buffer.from('link')) : names);
  const view = await whileListed(crowd(150_000), () => takeView(root, ALL, { target: null, env }));
  assert.deepEqual([view.ok, view.manifest?.leftOut.length], [true, 150_000]);
  checkRefusal(await whileListed(crowd(200_001), () => takeView(root, ALL, { target: null, env })), base, 'view_too_large', /more than 200000 entries/);
});

test('the repositories in a project are counted once each', async (t) => {
  const { base, root, env } = projectOf(t, { 'one/a': 'a', 'two/b': 'b', 'three/c': 'c' });
  for (const name of ['one', 'two']) addSubmodule(root, env, name);
  assert.equal((await takeView(root, ALL, { target: null, env, limits: { repositories: 3 } })).ok, true);
  checkRefusal(await takeView(root, ALL, { target: null, env, limits: { repositories: 2 } }), base, 'view_too_large', /^The approved folders hold more than 2 repositories\.$/);
  // All answers of git share one time limit.
  const slow = withGit(base, env, 'sleep 0.1\nexec "$REAL" "$@"');
  assert.equal((await takeView(root, ALL, { target: null, env: slow, limits: { gitMs: 20_000 } })).ok, true);
  // Three repositories in two looks need six answers after each other, of at least 0.1 s each.
  checkRefusal(await takeView(root, ALL, { target: null, env: slow, limits: { gitMs: 500 } }), base, 'view_unavailable', NO_ANSWER);
});

test('the digest names the content of the view and nothing else', async (t) => {
  const { root, target, env } = projectOf(t, { a: 'a', 'b/c': 'c', 'b.txt': 't', 'b-d': 'd' }, { isRepository: false });
  const digest = async () => (await takeView(root, ALL, { target: null, env })).manifest.digest;
  const first = await takeView(root, ALL, { target, env });
  assert.deepEqual(pathsOf(first), ['a', 'b-d', 'b.txt', 'b/c'], 'in the order of the whole paths');
  assert.equal(first.manifest.digest, digestOf(first.manifest.files.map(({ path, bytes, sha256, executable }) => ({ path, bytes, sha256, executable }))));
  assert.equal(await digest(), first.manifest.digest, 'the same with and without copies');
  writeFileSync(join(root, '.env'), 'secret');
  assert.equal(await digest(), first.manifest.digest, 'what is not in the view does not count');
  const seen = new Set([first.manifest.digest]);
  for (const change of [() => writeFileSync(join(root, 'a'), 'b'), () => chmodSync(join(root, 'a'), 0o700), () => renameSync(join(root, 'a'), join(root, 'z')), () => writeFileSync(join(root, 'n'), '')]) {
    change();
    seen.add(await digest());
  }
  assert.equal(seen.size, 5);
});

test('the copy is private, keeps what can be run, and holds the exact bytes', async (t) => {
  const bytes = Buffer.from(Array.from({ length: 3_000_000 }, (_, index) => (index * 7919) % 256));
  const { root, target, env } = projectOf(t, { 'd/e/large': bytes, 'd/run': { run: '#!/bin/sh\n' }, empty: '' }, { isRepository: false });
  chmodSync(join(root, 'empty'), 0o444);
  const view = await takeView(root, ALL, { target, env });
  assert.equal(view.ok, true, view.reason);
  assert.ok(readFileSync(join(target, 'd/e/large')).equals(bytes));
  const modes = ['d', 'd/e', 'd/e/large', 'd/run', 'empty'].map((path) => (statSync(join(target, path)).mode & 0o777).toString(8));
  assert.deepEqual(modes, ['700', '700', '600', '700', '600']);
});

test('a missing project, a used target and places inside each other are refused, and no refusal names a path', async (t) => {
  const { base, root, target, env } = projectOf(t, { a: 'a' }, { isRepository: false });
  mkdirSync(join(root, 'inside'));
  fill(base, { file: 'f', 'used/foreign': 'f' });
  const cases = [
    [join(base, 'gone'), target, /project folder does not exist/], [join(root, 'a'), target, /project folder does not exist/],
    [root, join(base, 'gone'), /missing or not empty/], [root, join(base, 'file'), /missing or not empty/], [root, join(base, 'used'), /missing or not empty/],
    [root, base, /missing or not empty/], [root, join(root, 'inside'), /lies inside the project/], [join(root, 'inside'), join(root, 'inside'), /lies inside the project/],
  ];
  for (const [project, place, reason] of cases) checkRefusal(await takeView(project, ALL, { target: place, env }), base, 'view_unavailable', reason);
  assert.deepEqual(filesBelow(join(base, 'used')), ['foreign']);
});

test('a copy that the disk refuses gives no view, and is never taken for an unreadable file of the project', async (t) => {
  const inTarget = (target, code) => (call, path) => (String(path).startsWith(target) ? failing(code)() : call());
  for (const [step, code, reason] of [['openSync', 'EACCES', /\(EACCES\)/], ['openSync', 'ENOENT', /\(ENOENT\)/], ['mkdirSync', 'EPERM', /\(EPERM\)/], ['mkdirSync', 'EEXIST', /takes for one/], ['openSync', 'EEXIST', /takes for one/]]) {
    const { base, root, target, env } = projectOf(t, { 'a/b': 'b' }, { isRepository: false });
    checkRefusal(await whileDisk(step, inTarget(target, code), () => takeView(root, ALL, { target, env })), base, 'view_unavailable', reason);
  }
  for (const step of ['writeFileSync', 'fchmodSync']) {
    const { base, root, target, env } = projectOf(t, { a: 'a' }, { isRepository: false });
    checkRefusal(await whileDisk(step, failing('ENOSPC'), () => takeView(root, ALL, { target, env })), base, 'view_unavailable', /^A file or folder cannot be read or copied \(ENOSPC\)\.$/);
  }
});

test('a mistake in the program itself is no refusal', async (t) => {
  const { root, target, env } = projectOf(t, { a: 'a' }, { isRepository: false });
  const mistakes = [new TypeError('x'), Object.assign(new TypeError('x'), { code: 'ERR_INVALID_ARG_TYPE' })];
  for (const mistake of mistakes) for (const place of [null, target]) await assert.rejects(whileDisk('openSync', () => { throw mistake; }, () => takeView(root, ALL, { target: place, env })), mistake);
});
