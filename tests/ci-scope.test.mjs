import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { scopeOf } from '../tools/ci-scope.mjs';

const exec = promisify(execFile);
const workflow = (name) => readFile(new URL(`../.github/workflows/${name}`, import.meta.url), 'utf8');

test('only changes outside the app skip tests; anything unknown runs them all', () => {
  assert.equal(scopeOf(['README.md', 'docs/relay.md', 'packaging/windows/installer.iss', '.github/workflows/installer.yml', 'tools/package-installer.mjs']), 'light:');
  assert.equal(scopeOf(['CHANGELOG.md', 'tests/a-b.test.mjs', 'tests/c.test.ts']), 'light:a-b.test.mjs,c.test.ts');
  for (const file of ['src/core/relay.ts', 'apps/desktop/main.ts', 'apps/desktop/notes.md', 'package.json', 'package-lock.json', 'tsconfig.json', 'LICENSE', 'tools/run-tests.mjs', 'tools/package-windows.mjs',
    'tests/zip-fixture.mjs', 'tests/fixtures/x.test.mjs', 'tests/odd name.test.mjs', '.github/workflows/ci.yml', '.github/workflows/tests.yml', 'something-new']) assert.equal(scopeOf(['README.md', file]), 'full', file);
  assert.equal(scopeOf([]), 'full', 'an unknown change');
});

test('moving an app file into docs still counts as an app change, and an unknown commit runs everything', async (t) => {
  const root = await mkdtemp(path.join(process.env.TMPDIR, 'ci-scope-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const git = (...args) => exec('git', ['-c', 'user.name=t', '-c', 'user.email=t@localhost', '-c', 'commit.gpgsign=false', ...args], { cwd: root });
  const script = path.resolve('tools/ci-scope.mjs');
  const scope = async (base) => (await exec(process.execPath, [script, base], { cwd: root })).stdout.trim();
  await git('init', '-q'); await mkdir(path.join(root, 'src')); await mkdir(path.join(root, 'docs'));
  await writeFile(path.join(root, 'src/a.md'), 'the same text\n'.repeat(20)); await git('add', '-A'); await git('commit', '-qm', 'one');
  await git('mv', 'src/a.md', 'docs/a.md'); await git('commit', '-qm', 'two');
  assert.equal(await scope('HEAD^1'), 'full');
  await writeFile(path.join(root, 'docs/a.md'), 'new'); await git('commit', '-qam', 'three');
  assert.equal(await scope('HEAD^1'), 'light:');
  assert.equal(await scope('0'.repeat(40)), 'full'); assert.equal(await scope(''), 'full');
});

test('the parts together run every selected file exactly once', async (t) => {
  const root = await mkdtemp(path.join(process.env.TMPDIR, 'ci-shard-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  for (const dir of ['tools', 'dist/tests', 'tests']) await mkdir(path.join(root, dir), { recursive: true });
  await writeFile(path.join(root, 'package.json'), '{"type":"module"}');
  for (const name of ['run-tests.mjs', 'test-runner-args.mjs']) await writeFile(path.join(root, 'tools', name), await readFile(new URL(`../tools/${name}`, import.meta.url)));
  const add = (file, extra = '') => writeFile(path.join(root, file), `${extra}\nimport test from 'node:test'; test('ran:${path.basename(file).split('.')[0]}', () => {});`);
  await add('dist/tests/one.test.js'); await add('dist/tests/two.test.js'); await add('tests/three.test.mjs');
  await add('tests/four.test.mjs', '// README.md'); await add('tests/five.test.mjs', "import './three.test.mjs';");
  const env = { ...process.env }; delete env.NODE_TEST_CONTEXT;
  const ran = async (...args) => [...new Set([...(await exec(process.execPath, [path.join(root, 'tools/run-tests.mjs'), '--core', ...args], { cwd: root, env })).stdout.matchAll(/ran:(\w+)/g)].map((m) => m[1]))].sort();
  const all = ['five', 'four', 'one', 'three', 'two'];
  assert.deepEqual(await ran(), all);
  const parts = [await ran('--shard=1/2'), await ran('--shard=2/2')];
  assert.ok(parts.every((part) => part.length && part.length < all.length));
  assert.deepEqual([...new Set(parts.flat())].sort(), all);
  assert.deepEqual(await ran('--scope=light:'), ['four'], 'only the test that reads a non-app file');
  assert.deepEqual(await ran('--scope=light:three.test.mjs,two.test.ts'), ['five', 'four', 'three', 'two'], 'changed tests, and the test importing one');
  await assert.rejects(ran('--shard=0/2')); await assert.rejects(ran('--scope=docs'));
});

test('a release always runs every test and publishes only after they pass', async () => {
  const release = await workflow('release.yml'), tests = await workflow('tests.yml'), ci = await workflow('ci.yml');
  assert.match(release, /^ {2}publish:\n(?: {4}.*\n)*? {4}needs: \[tests, package\]$/m);
  assert.match(release, /uses: \.\/\.github\/workflows\/tests\.yml\n(?! {4}with:)/, 'no scope: the default is full');
  assert.match(tests, /default: full/); assert.match(tests, /os: \[windows-latest, ubuntu-latest\]/);
  assert.match(ci, /needs: \[scope, tests\]\n {4}if: always\(\)/, 'a failed or skipped part must not leave CI green');
});
