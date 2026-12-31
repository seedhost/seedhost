import assert from 'node:assert/strict';
import test from 'node:test';
import { tmpdir } from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { createHash } from 'node:crypto';
import child from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { ServerSetupClient, mojangRuntimePlatform } from '../dist/src/core/server-setup.js';

// All metadata and blobs are in memory. No Java or OS installer is ever executed.
const sha = bytes => createHash('sha1').update(bytes).digest('hex');
async function fixture(t) {
  const root = await fs.mkdtemp(path.join(tmpdir(), 'r6a2-runtime-'));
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
  const hooks = { published: 0, reads: 0 };
  child.execFile = (file, args, options, done) => {
    assert.ok(file.startsWith(root + path.sep));
    assert.deepEqual(args, ['-version']);
    void fs.readFile(file).then(bytes => {
      if (bytes.equals(previous)) return done(null, '', 'openjdk version "17.0.11"');
      if (bytes.equals(next) && file === executable) { hooks.published++; hooks.duringProbe?.(); }
      if (bytes.equals(next)) return done(null, '', 'openjdk version "21.0.2"');
      done(Error('synthetic probe failed'));
    }, done);
  };
  fs.rename = async (from, to) => {
    const phase = from === home && path.basename(to).startsWith('.previous-') ? 'park'
      : to === home && path.basename(from).startsWith('.download-') ? 'publish' : '';
    await rename(from, to);
    if (phase && phase === hooks.fault) {
      hooks.fault = null;
      if (hooks.compete) {
        await fs.mkdir(home);
        await fs.writeFile(path.join(home, 'keep'), 'new occupant');
      }
      throw Object.assign(new Error(`lost ${phase} acknowledgement`), {code:'EIO'});
    }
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
    if (url.endsWith('/fixture')) { hooks.reads++; await hooks.before?.(); return next; }
    throw Error('unexpected fixture URL');
  };
  const start = (signal = new AbortController().signal) => client.ensureJava(root, 21, component, signal);
  return { root, java, marker, home, executable, previous, next, hooks, start };
}

for (const fault of ['park', 'publish', 'timeout during final probe']) {
  test(`interrupted Java update restores the original in place: ${fault}`, async t => {
    const f = await fixture(t), active = new AbortController();
    const marker = await fs.readFile(f.marker);
    f.hooks.fault = fault;
    if (fault.startsWith('timeout')) f.hooks.duringProbe = () => active.abort(Error('setup expired'));
    const err = await f.start(active.signal).catch(e => e);
    assert.match(err.message ?? '', /lost .*acknowledgement|setup expired/);
    assert.equal(f.hooks.published, fault.startsWith('timeout') ? 1 : 0);
    assert.deepEqual(await fs.readFile(f.executable), f.previous);
    assert.deepEqual(await fs.readFile(f.marker), marker);
    assert.deepEqual((await fs.readdir(f.root)).sort(), ['fixture-runtime', 'neighbor']);
    delete f.hooks.duringProbe;
    assert.equal((await f.start()).major, 21);
    assert.deepEqual(await fs.readFile(f.executable), f.next);
    assert.deepEqual((await fs.readdir(f.root)).sort(), ['fixture-runtime', 'neighbor']);
  });
}

test('an ambiguous Java park must identify the surviving backup and not touch a competing folder', async t => {
  const f = await fixture(t);
  f.hooks.fault = 'park';
  f.hooks.compete = true;
  const err = await f.start().catch(e => e);
  const backup = (await fs.readdir(f.root)).find(p => p.startsWith('.previous-'));
  assert.deepEqual(await fs.readFile(path.join(f.root, backup, f.java)), f.previous);
  assert.equal(await fs.readFile(path.join(f.home,'keep'),'utf8'), 'new occupant');
  assert.ok(err.message.includes(path.join(f.root, backup)), 'error identifies retained runtime');
});

for (const abort of ['owner', 'waiter', 'neither']) {
  test(`two Java requests sharing a download, expire ${abort}`, async t => {
    const f = await fixture(t);
    const first = new AbortController(), second = new AbortController();
    let waiting;
    f.hooks.before = () => {
      delete f.hooks.before;
      waiting = f.start(second.signal).catch(e => e);
      if (abort === 'owner') first.abort(Error('first expired'));
      if (abort === 'waiter') second.abort(Error('second expired'));
    };
    const left = await f.start(first.signal).catch(e => e);
    const right = await waiting;
    assert.equal(left.message ?? left.major, abort === 'owner' ? 'first expired' : 21);
    assert.equal(right.message ?? right.major, abort === 'waiter' ? 'second expired' : 21);
    assert.equal(f.hooks.reads, abort === 'owner' ? 2 : 1);
    assert.equal(f.hooks.published, 1);
    assert.deepEqual(await fs.readFile(f.executable), f.next);
    assert.deepEqual((await fs.readdir(f.root)).sort(), ['fixture-runtime', 'neighbor']);
  });
}

test('a real shared download error is propagated once; only explicit retry starts another flight',async t=>{
  const f = await fixture(t);
  let waiting;
  f.hooks.before = () => {
    delete f.hooks.before;
    waiting = f.start().catch(e=>e);
    throw Error('synthetic transfer failure');
  };
  await assert.rejects(f.start(),/transfer failure/);
  assert.match((await waiting).message,/transfer failure/);
  assert.equal(f.hooks.reads,1);
  assert.deepEqual(await fs.readFile(f.executable),f.previous);
  assert.equal((await f.start()).major,21);
  assert.equal(f.hooks.reads,2);
});

test('interrupted first Java publish leaves no unverified active directory; clean retry succeeds',async t=>{
  const f = await fixture(t);
  await fs.rm(f.home,{recursive:true});
  f.hooks.fault='publish';
  await assert.rejects(f.start(),/lost publish acknowledgement/);
  assert.equal(f.hooks.published,0);
  assert.deepEqual(await fs.readdir(f.root),['neighbor']);
  assert.equal((await f.start()).major,21);
  assert.deepEqual(await fs.readFile(f.executable),f.next);
});
