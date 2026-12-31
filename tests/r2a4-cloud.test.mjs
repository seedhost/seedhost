import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
import { GroupStorage } from '../dist/src/cloud/group-storage.js';
import { LocalDiskObjectStore } from '../dist/src/premium/storage.js';
import { createSnapshot, materializeSnapshot } from '../dist/src/core/snapshots.js';

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(process.env.TMPDIR, 'r2a4-cloud-'));
  const local = path.join(root, 'store'), source = path.join(root, 'source');
  const dir = path.join(root, 'tier'), remote = path.join(root, 'objects');
  await fs.mkdir(source);
  const disk = new LocalDiskObjectStore(remote);
  const options = { objectStore: disk, prefix: 'groups/a/', dir, quota: () => 1024, retryMs: 60_000 };
  let tier;
  const reopen = async () => {
    await tier?.close();
    tier = new GroupStorage(options);
    await tier.open(local);
    return tier;
  };
  t.after(async () => { await tier?.close(); await fs.rm(root, { recursive: true, force: true, maxRetries: 4 }); });
  await reopen();
  let parent = null;
  const save = async text => {
    await fs.writeFile(path.join(source, 'level.dat'), text);
    const snapshot = await createSnapshot(source, local, parent);
    parent = snapshot.id;
    const hash = snapshot.files[0].hash;
    return { id: parent, hash, file: path.join(local, 'objects', hash), cloud: path.join(remote, options.prefix, 'objects', hash), text };
  };
  const commit = async text => {
    const rev = await save(text);
    await tier.ensure(rev.id);
    await tier.flush(5000);
    return rev;
  };
  const check = async rev => {
    const destination = path.join(root, 'restored', rev.id);
    await materializeSnapshot(local, rev.id, destination, { keepBackup: false });
    assert.equal(await fs.readFile(path.join(destination, 'level.dat'), 'utf8'), rev.text);
  };
  return { root, tier, reopen, options, disk, remote, dir, local, save, commit, check };
}

test('A same-length bad cache file is repaired from durable storage before handoff', async t => {
  const f = await fixture(t);
  const revision = await f.commit('map-A');
  await fs.writeFile(revision.file, 'wrong');
  const tier = await f.reopen();
  const release = await tier.hydrate(f.local, revision.id);
  try {
    assert.equal(await fs.readFile(revision.file, 'utf8'), 'map-A');
    await f.check(revision);
    assert.equal(await tier.evict(), 0);
  } finally { release(); }
  assert.equal(await tier.evict(), 5);
  await fs.writeFile(revision.cloud, 'wrong');
  await assert.rejects(tier.hydrate(f.local, revision.id), /failed its check/);
  await assert.rejects(fs.stat(revision.file), { code: 'ENOENT' });
  await fs.writeFile(revision.cloud, 'map-A');
  (await tier.hydrate(f.local, revision.id))();
  await f.check(revision);
});

test('The first handoff must not accept an unverified file if the cloud copy is unavailable', async t => {
  const f = await fixture(t);
  const revision = await f.save('world');
  await fs.writeFile(revision.file, 'wrong');
  await assert.rejects(f.tier.hydrate(f.local, revision.id), /missing|failed its check|damaged/);
  await fs.writeFile(revision.file, revision.text);
  (await f.tier.hydrate(f.local, revision.id))();
  await f.check(revision);
});

test('An eviction already removing a file cannot strand a new handoff that holds it', async t => {
  const f = await fixture(t);
  const revision = await f.commit('map-B');
  const started = Promise.withResolvers(), gate = Promise.withResolvers();
  const rm = fs.rm;
  fs.rm = async (file, ...args) => {
    if (file === revision.file) { started.resolve(); await gate.promise; }
    return rm(file, ...args);
  };
  syncBuiltinESMExports();
  let release;
  try {
    const evicting = f.tier.evict();
    await Promise.race([started.promise, evicting.then(() => { throw new Error('not evicted'); })]);
    const handoff = f.tier.hydrate(f.local, revision.id);
    // Cover both implementations: the old one returns early, the fixed one must await deletion.
    await Promise.race([handoff, new Promise(resolve => setTimeout(resolve, 100))]);
    gate.resolve();
    await evicting;
    release = await handoff;
    await f.check(revision);
    assert.equal(await f.tier.evict(), 0);
  } finally {
    gate.resolve();
    release?.();
    fs.rm = rm;
    syncBuiltinESMExports();
  }
  assert.equal(await f.tier.evict(), 5);
});

test('A hydration write fault cannot publish damaged bytes; the durable copy is still usable on retry', async t => {
  const f = await fixture(t);
  const revision = await f.commit('map-C');
  await f.tier.evict();
  const open = fs.open;
  let hits = 0;
  fs.open = async (file, ...args) => {
    const handle = await open(file, ...args);
    if (args[0] === 'r+' && path.basename(file).startsWith('.hydrate-')) {
      const sync = handle.sync.bind(handle);
      handle.sync = async () => {
        await handle.write(Buffer.from('X'), 0, 1, 0);
        hits++;
        await sync();
      };
    }
    return handle;
  };
  syncBuiltinESMExports();
  try { await assert.rejects(f.tier.hydrate(f.local, revision.id), /failed its check/); }
  finally { fs.open = open; syncBuiltinESMExports(); }
  assert.equal(hits, 1);
  await assert.rejects(fs.access(revision.file), { code: 'ENOENT' });
  assert.equal((await fs.readdir(f.local)).some(n => n.startsWith('.hydrate-')), false);
  (await f.tier.hydrate(f.local, revision.id))();
  await f.check(revision);
});

test('A parseable damaged bookkeeping manifest cannot drive cloud deletion of the current map', async t => {
  const f = await fixture(t);
  const a = await f.commit('longer original map');
  f.options.quota = () => 5;
  const b = await f.save('new B');
  const manifest = path.join(f.dir, 'cloud-manifests', b.id + '.json');
  const read = fs.readFile;
  let damaged = false;
  fs.readFile = async (file, ...args) => {
    if (!damaged && file === manifest) {
      damaged = true;
      const data = JSON.parse(await read(file, 'utf8'));
      await fs.writeFile(file, JSON.stringify({ ...data, files: [] }));
    }
    return read(file, ...args);
  };
  syncBuiltinESMExports();
  try { await f.tier.ensure(b.id); await f.tier.flush(3000); }
  finally { fs.readFile = read; syncBuiltinESMExports(); }
  assert.ok(damaged);
  t.diagnostic(`old exists=${await fs.access(a.cloud).then(() => true, () => false)}, current exists=${await fs.access(b.cloud).then(() => true, () => false)}`);
  assert.equal(await fs.readFile(b.cloud, 'utf8'), b.text);
  assert.equal(await fs.readFile(a.cloud, 'utf8'), a.text);
  const tier = await f.reopen();
  await tier.evict();
  for (const rev of [a, b]) {
    (await tier.hydrate(f.local, rev.id))();
    await f.check(rev);
  }
});

test('Cloud retention preserves a revision being hydrated, then reclaims it after release', async t => {
  const f = await fixture(t);
  f.options.quota = () => 5;
  const a = await f.commit('map A');
  assert.equal(await f.tier.evict(), 5);
  const original = f.disk.openStream.bind(f.disk);
  const gate = Promise.withResolvers(), waiting = Promise.withResolvers();
  f.disk.openStream = async key => {
    if (key.endsWith(a.hash)) { waiting.resolve(); await gate.promise; }
    return original(key);
  };
  const handoff = f.tier.hydrate(f.local, a.id);
  await Promise.race([waiting.promise, handoff.then(() => { throw new Error('missed cloud restore'); })]);
  let b;
  try { b = await f.commit('map B'); }
  finally { gate.resolve(); }
  const release = await handoff;
  try {
    await f.check(a);
    await f.check(b);
    assert.equal(await fs.readFile(a.cloud, 'utf8'), a.text);
  } finally { release(); }
  await f.tier.flush(3000);
  assert.equal(f.tier.revisions, 1);
  await assert.rejects(fs.stat(a.cloud), { code: 'ENOENT' });
  await f.tier.evict();
  const tier = await f.reopen();
  (await tier.hydrate(f.local, b.id))();
  await f.check(b);
});

test('A queued revision can reuse an older cloud object even if cache eviction overlaps the prior commit', async t => {
  const f = await fixture(t);
  f.options.quota = () => 5;
  const a = await f.commit('map A');
  const b = await f.save('map B');
  const c = await f.save('map A');
  assert.equal(a.hash, c.hash);
  assert.notEqual(a.id, c.id);
  const original = f.disk.putObject.bind(f.disk);
  const gate = Promise.withResolvers(), waiting = Promise.withResolvers();
  f.disk.putObject = async (...args) => {
    if (args[0].endsWith(b.id + '.json')) { waiting.resolve(); await gate.promise; }
    return original(...args);
  };
  await f.tier.ensure(b.id);
  await waiting.promise;
  try {
    await f.tier.ensure(c.id);
    await f.tier.evict();
  } finally { gate.resolve(); }
  await f.tier.flush(1500).catch(error => t.diagnostic(error.message));
  t.diagnostic(`pending=${f.tier.pendingUpload}, latest local=${await fs.access(c.file).then(() => true, () => false)}, latest cloud=${await fs.access(c.cloud).then(() => true, () => false)}`);
  assert.equal(f.tier.pendingUpload, false);
  assert.equal(await fs.readFile(c.cloud, 'utf8'), c.text);
  await f.tier.evict();
  const tier = await f.reopen();
  (await tier.hydrate(f.local, c.id))();
  await f.check(c);
  assert.equal(tier.revisions, 1);
});

test('A missing latest manifest is not a superseded upload: keep pending across reopen and retry', async t => {
  const f = await fixture(t);
  const a = await f.commit('map A');
  const b = await f.save('map B');
  const filename = path.join(f.local, 'snapshots', b.id + '.json');
  await fs.rename(filename, filename + '.offline');
  await f.tier.ensure(b.id);
  const result = await f.tier.flush(150).catch(error => error);
  t.diagnostic(`pending=${f.tier.pendingUpload}, flush reported success=${!result}`);
  assert.equal(f.tier.pendingUpload, true);
  assert.match(result.message, /Timed out/);
  assert.equal(await fs.readFile(a.cloud, 'utf8'), a.text);
  await f.tier.close();
  await fs.rename(filename + '.offline', filename);
  const tier = await f.reopen();
  await tier.flush(3000);
  assert.equal(await fs.readFile(b.cloud, 'utf8'), b.text);
  await tier.evict();
  (await tier.hydrate(f.local, b.id))();
  await f.check(b);
});

for (const stage of ['queued', 'committed', 'pruned']) {
  test(`Cloud ${stage} state publication fails: durable prior revision, explicit retry, no false flush success`, async t => {
    const f = await fixture(t);
    f.options.quota = () => 5;
    const a = await f.commit('map A');
    const b = await f.save('map B');
    const state = path.join(f.dir, 'cloud-storage.json');
    const rename = fs.rename;
    let blocked = 0;
    fs.rename = async (from, to) => {
      if (to === state) {
        const data = JSON.parse(await fs.readFile(from, 'utf8'));
        const savingB = data.revisions.some(r => r.id === b.id);
        const deny = stage === 'queued' ? data.pending.includes(b.id) : savingB && data.revisions.length === (stage === 'committed' ? 2 : 1);
        if (deny) {
          blocked++;
          throw Object.assign(new Error('state disk full'), { code: 'ENOSPC' });
        }
      }
      return rename(from, to);
    };
    syncBuiltinESMExports();
    try {
      if (stage === 'queued') await assert.rejects(f.tier.ensure(b.id), /state disk full/);
      else {
        await f.tier.ensure(b.id);
        const result = await f.tier.flush(200).catch(error => error);
        t.diagnostic(`interrupted ${stage}: flush reported success=${!result}, pending=${f.tier.pendingUpload}, revisions=${f.tier.revisions}`);
        assert.match(result?.message ?? '', /Timed out|state disk full/);
      }
      assert.ok(blocked);
      assert.equal(await fs.readFile(a.cloud, 'utf8'), a.text);
      assert.ok(JSON.parse(await fs.readFile(state, 'utf8')).revisions.some(r => r.id === a.id));
    } finally { fs.rename = rename; syncBuiltinESMExports(); }
    await f.tier.ensure(b.id);
    await f.tier.flush(3000);
    assert.equal(f.tier.pendingUpload, false);
    assert.equal(f.tier.revisions, 1);
    assert.equal((await fs.readdir(f.dir)).some(name => name.endsWith('.tmp')), false);
    await f.tier.evict();
    const next = await f.reopen();
    await next.flush(3000);
    assert.equal(next.revisions, 1);
    (await next.hydrate(f.local, b.id))();
    await f.check(b);
    await assert.rejects(fs.stat(a.cloud), { code: 'ENOENT' });
  });
}

test('A full cache drive before hydration starts releases the source stream and allows retry', async t => {
  const f = await fixture(t);
  const rev = await f.commit('map D');
  await f.tier.evict();
  const original = f.disk.openStream.bind(f.disk);
  let source;
  f.disk.openStream = async key => (source = await original(key));
  const open = fs.open;
  fs.open = async (name, ...args) => {
    if (args[0] === 'wx' && path.basename(name).startsWith('.hydrate-')) {
      throw Object.assign(new Error('cache drive full'), { code: 'ENOSPC' });
    }
    return open(name, ...args);
  };
  syncBuiltinESMExports();
  try {
    await assert.rejects(f.tier.hydrate(f.local, rev.id), { code: 'ENOSPC' });
    assert.ok(!source || source.destroyed, 'the cloud download remained open after failing to start the local write');
  } finally {
    source?.destroy();
    fs.open = open;
    syncBuiltinESMExports();
  }
  assert.equal(await fs.readFile(rev.cloud, 'utf8'), rev.text);
  (await f.tier.hydrate(f.local, rev.id))();
  await f.check(rev);
});

test('A queue retry firing during a second failure cannot strand both pending cloud copies', async t => {
  const f = await fixture(t);
  const a = await f.save('map A'), b = await f.save('map B');
  const gate = Promise.withResolvers(), started = Promise.withResolvers();
  const upload = f.disk.putFile.bind(f.disk);
  f.disk.putFile = async (...args) => {
    f.disk.putFile = upload;
    started.resolve();
    await gate.promise;
    throw new Error('upload interrupted');
  };
  const timers = [];
  const schedule = globalThis.setTimeout, rename = fs.rename;
  await f.tier.ensure(a.id);
  await started.promise;
  globalThis.setTimeout = (fn, ms, ...args) => {
    const handle = schedule(fn, ms, ...args);
    if (ms === f.options.retryMs) timers.push(() => { clearTimeout(handle); fn(...args); });
    return handle;
  };
  fs.rename = async (from, to) => {
    if (to === path.join(f.dir, 'cloud-storage.json')) throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
    return rename(from, to);
  };
  syncBuiltinESMExports();
  try {
    await assert.rejects(f.tier.ensure(b.id), /disk full/);
    assert.equal(timers.length, 1);
    timers[0](); // The queue timer fires while the earlier upload is still in progress.
    gate.resolve();
    await f.tier.running;
    assert.equal(timers.length, 2, 'the failed upload needs a fresh timer after the first one fired');
  } finally {
    gate.resolve();
    fs.rename = rename;
    syncBuiltinESMExports();
    globalThis.setTimeout = schedule;
  }
  timers[1]();
  await f.tier.running;
  assert.equal(f.tier.pendingUpload, false);
  assert.equal(await fs.readFile(a.cloud, 'utf8'), a.text);
  assert.equal(await fs.readFile(b.cloud, 'utf8'), b.text);
});

test('A refusal for an oversized world survives another upload failing to save its progress', async t => {
  const f = await fixture(t), rev = await f.save('map-A');
  const tier = f.tier, save = tier.save.bind(tier);
  const big = { id: 'b'.repeat(64), files: [{ path: 'big', hash: 'c'.repeat(64), size: 4096 }] };
  let answer, asked = false;
  t.mock.method(tier, 'save', async (...args) => {
    if (!asked && tier.state.revisions.some(r => r.id === rev.id)) {
      asked = true;
      answer = tier.admit(f.local, big);
      throw Object.assign(new Error('fixture disk interrupted'), { code: 'EIO' });
    }
    return save(...args);
  });
  await tier.ensure(rev.id);
  await tier.flush(5000).catch(() => undefined);
  assert.ok(answer, 'the second group asked during the failed save');
  assert.match(await answer, /larger than the owner/);
});
