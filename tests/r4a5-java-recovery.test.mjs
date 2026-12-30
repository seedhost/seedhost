import assert from 'node:assert/strict';
import test from 'node:test';
import path from 'node:path';
import fs from 'node:fs/promises';
import { createHash } from 'node:crypto';
import child from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { ServerSetupClient, mojangRuntimePlatform } from '../dist/src/core/server-setup.js';

// All metadata and blobs are in memory. No Java or OS installer is ever executed.
const sha = bytes => createHash('sha1').update(bytes).digest('hex');
async function fixture(t) {
  const root = await fs.mkdtemp(path.join(process.env.TMPDIR, 'runtime-restore-'));
  const platform = mojangRuntimePlatform();
  const java = platform.startsWith('windows') ? 'bin/java.exe' : platform.startsWith('mac') ? 'jre.bundle/Contents/Home/bin/java' : 'bin/java';
  const component = 'fixture-runtime', home = path.join(root, component), executable = path.join(home, java);
  const marker = path.join(home, '.seedhost-runtime.json');
  const previous = Buffer.from('older, working Java'), next = Buffer.from('newer, working Java');
  await fs.mkdir(path.dirname(executable), { recursive: true });
  await fs.writeFile(executable, previous);
  await fs.writeFile(marker, JSON.stringify({ version: 1, java, component, platform }));
  await fs.writeFile(path.join(root, 'neighbor'), 'other runtime');
  const saved = { PATH: process.env.PATH, JAVA_HOME: process.env.JAVA_HOME };
  delete process.env.JAVA_HOME;
  process.env.PATH = '';
  const { execFile } = child, { rename } = fs;
  const hooks = {};
  child.execFile = (file, args, options, done) => {
    assert.ok(file.startsWith(root + path.sep));
    assert.deepEqual(args, ['-version']);
    void fs.readFile(file).then(bytes => {
      if (bytes.equals(previous)) return done(null, '', 'openjdk version "17.0.11"');
      if (bytes.equals(next) && (file !== executable || !hooks.failProbe)) return done(null, '', 'openjdk version "21.0.2"');
      done(Error('synthetic probe failed'));
    }, done);
  };
  fs.rename = async (from, to) => {
    if (to === home && path.basename(from).startsWith('.download-') && hooks.failPublish) {
      if (hooks.compete) {
        await fs.mkdir(home);
        await fs.writeFile(path.join(home, 'mine'), 'competing');
      }
      throw Object.assign(Error('synthetic rename failure'), { code: 'EIO' });
    }
    return rename(from, to);
  };
  syncBuiltinESMExports();
  t.after(async () => {
    child.execFile = execFile;
    fs.rename = rename;
    syncBuiltinESMExports();
    for (const [key, value] of Object.entries(saved)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
    assert.equal(await fs.readFile(path.join(root, 'neighbor'), 'utf8'), 'other runtime');
    await fs.rm(root, { recursive: true, force: true, maxRetries: 5 });
  });
  const manifest = Buffer.from(JSON.stringify({ files: { [java]: { type: 'file', executable: true,
    downloads: { raw: { url: 'https://piston-data.mojang.com/fixture', sha1: sha(next), size: next.length } } } } }));
  const client = new ServerSetupClient();
  client.bytes = async url => {
    if (url.endsWith('/all.json')) return Buffer.from(JSON.stringify({ [platform]: { [component]: [{ manifest: { url: 'https://piston-meta.mojang.com/test.json', sha1: sha(manifest) } }] } }));
    if (url.endsWith('/test.json')) return manifest;
    if (url.endsWith('/fixture')) { await hooks.before?.(); return next; }
    throw Error('unexpected fixture URL');
  };
  const start = () => client.ensureJava(root, 21, component, new AbortController().signal);
  return { root, java, marker, home, executable, previous, next, hooks, start };
}

for (const fault of ['failPublish', 'failProbe']) {
  test(`managed Java ${fault}: the previous runtime survives, and setup can retry`, async t => {
    const f = await fixture(t);
    f.hooks[fault] = true;
    await assert.rejects(f.start(), /rename failure|could not be verified/);
    assert.deepEqual(await fs.readFile(f.executable), f.previous);
    assert.deepEqual((await fs.readdir(f.root)).sort(), ['fixture-runtime', 'neighbor']);
    f.hooks[fault] = false;
    const runtime = await f.start();
    assert.equal(runtime.major, 21);
    assert.deepEqual(await fs.readFile(runtime.executable), f.next);
    assert.deepEqual((await fs.readdir(f.root)).sort(), ['fixture-runtime', 'neighbor']);
  });
}

test('never remove a new occupant to recover a failed Java publication', async t => {
  const f = await fixture(t);
  f.hooks.failPublish = f.hooks.compete = true;
  const err = await f.start().catch(error => error);
  assert.equal(await fs.readFile(path.join(f.home, 'mine'), 'utf8'), 'competing');
  const backup = (await fs.readdir(f.root)).find(item => err.message.includes(item) && item.startsWith('.'));
  assert.ok(backup, 'error identifies the retained original');
  assert.deepEqual(await fs.readFile(path.join(f.root, backup, f.java)), f.previous);
});

test('changing the selected Java directory during a download does not erase the replacement', async t => {
  const f = await fixture(t);
  f.hooks.before = async () => {
    await fs.rename(f.home, f.home + '-old');
    await fs.mkdir(f.home);
    await fs.writeFile(path.join(f.home, 'mine'), 'competing');
  };
  await assert.rejects(f.start(), /changed|existing|runtime folder/i);
  assert.equal(await fs.readFile(path.join(f.home, 'mine'), 'utf8'), 'competing');
});

test('a user folder with no managed runtime marker is not disposable', async t => {
  const f = await fixture(t);
  await fs.rm(f.marker);
  await assert.rejects(f.start(), /existing|managed|runtime folder/i);
  assert.deepEqual(await fs.readFile(f.executable), f.previous);
});

test('managed Java: a healthy update is reused without another download', async t => {
  const f = await fixture(t);
  let downloads = 0;
  f.hooks.before = () => downloads++;
  assert.equal((await f.start()).major, 21);
  assert.equal((await f.start()).major, 21);
  assert.equal(downloads, 1);
});

test('replacing a managed runtime with a different managed directory cannot be mistaken for permission to erase it', async t => {
  const f = await fixture(t);
  f.hooks.before = async () => {
    await fs.rename(f.home, f.home + '-old');
    await fs.cp(f.home + '-old', f.home, { recursive: true });
    await fs.writeFile(path.join(f.home, 'mine'), 'new world runtime');
  };
  await assert.rejects(f.start(), /changed|runtime folder/i);
  assert.equal(await fs.readFile(path.join(f.home, 'mine'), 'utf8'), 'new world runtime');
});

test('a replaced Java download directory is not populated, probed or removed', async t => {
  const f = await fixture(t);
  let incoming;
  f.hooks.before = async () => {
    incoming = path.join(f.root, (await fs.readdir(f.root)).find(item => item.startsWith('.download-')));
    await fs.rename(incoming, incoming + '-old');
    await fs.mkdir(incoming);
    await fs.writeFile(path.join(incoming, 'mine'), 'unrelated');
  };
  await assert.rejects(f.start(), /changed|runtime folder/i);
  assert.deepEqual(await fs.readdir(incoming), ['mine']);
  assert.deepEqual(await fs.readFile(f.executable), f.previous);
});

test('release metadata for another game cannot select the wrong Java on import', async t => {
  const f = await fixture(t);
  const client = new ServerSetupClient();
  const bytes = Buffer.from(JSON.stringify({ id: '1.19.2', javaVersion: { majorVersion: 17, component: 'fixture-runtime' } }));
  client.releases = async () => ({ versions: [{ id: '26.4', url: 'synthetic-release', sha1: sha(bytes) }] });
  client.bytes = async () => bytes;
  await assert.rejects(client.javaForRelease('26.4', f.root), /Java 25|metadata.*release/i);
  assert.deepEqual(await fs.readFile(f.executable), f.previous);
});
