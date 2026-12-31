import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { tmpdir } from 'node:os';
import fs from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { LocalDiskObjectStore } from '../dist/src/premium/storage.js';
import { DataBackups, restoreDataBackup } from '../dist/src/premium/data-backup.js';
import { GroupStorage } from '../dist/src/cloud/group-storage.js';
import { createSnapshot, materializeSnapshot } from '../dist/src/core/snapshots.js';
import { syncBuiltinESMExports } from 'node:module';
import { Readable } from 'node:stream';

async function group(t, quota = 5) {
  const root = await fs.mkdtemp(path.join(tmpdir(), 'durable-group-'));
  const service = path.join(root, 'operator'), relative = 'cloud/groups/map';
  const dir = path.join(service, relative), local = path.join(dir, 'store'), world = path.join(root, 'live');
  const store = new LocalDiskObjectStore(path.join(root, 'bucket')), prefix = 'groups/map/';
  const state = path.join(dir, 'cloud-storage.json');
  const other = 'groups/other/objects/untouched';
  await store.putObject(other, Buffer.from('neighbor'));
  await fs.mkdir(world);
  const options = { dir, prefix, objectStore: store, retryMs: 60_000, quota: () => quota };
  const active = [];
  const open = async (at = dir) => {
    const tier = new GroupStorage({ ...options, dir: at });
    active.push(tier);
    await tier.open(path.join(at, 'store'));
    return tier;
  };
  t.after(async () => {
    for (const tier of active) await tier.close();
    try { assert.equal((await store.getObject(other)).toString(), 'neighbor'); }
    finally { await fs.rm(root, { recursive: true, force: true, maxRetries: 5 }); }
  });
  const tier = await open();
  let parent = null;
  const save = async text => {
    await fs.writeFile(path.join(world, 'level.dat'), text);
    const snap = await createSnapshot(world, local, parent);
    parent = snap.id;
    const hash = snap.files[0].hash;
    return { id: snap.id, text, hash, key: prefix + 'objects/' + hash, record: prefix + 'snapshots/' + snap.id + '.json',
      file: path.join(local, 'objects', hash), manifest: path.join(local, 'snapshots', snap.id + '.json') };
  };
  const commit = async text => {
    const r = await save(text);
    await tier.ensure(r.id);
    await tier.flush(5000);
    return r;
  };
  const confirm = async (instance, r, folder = local) => {
    const release = await instance.hydrate(folder, r.id);
    try {
      const dest = path.join(root, 'materialized', randomBytes(6).toString('hex'));
      await materializeSnapshot(folder, r.id, dest);
      assert.equal(await fs.readFile(path.join(dest, 'level.dat'), 'utf8'), r.text);
    } finally { release(); }
  };
  const copy = async key => (await store.getObject(key))?.toString();
  return { root, service, dir, local, state, relative, store, tier, open, commit, save, confirm, copy, options };
}

for (const failure of ['lost object', 'corrupt object', 'lost manifest', 'stale manifest', 'short read', 'read error', 'healthy']) {
  test(`one-map quota: ${failure} on the replacement`, async t => {
    const f = await group(t);
    const a = await f.commit('map A');
    await f.tier.evict();
    const b = await f.save('map B');
    const put = f.store.putFile.bind(f.store), write = f.store.putObject.bind(f.store), read = f.store.openStream.bind(f.store);
    let status = 'working';
    f.store.putFile = async (key, ...args) => {
      if (key === b.key && failure === 'lost object') return;
      if (key === b.key && failure === 'corrupt object') return write(key, Buffer.from('wrong'));
      return put(key, ...args);
    };
    f.store.putObject = async (key, data) => {
      if (key === b.record && failure === 'lost manifest') return;
      if (key === b.record && failure === 'stale manifest') return write(key, await f.store.getObject(a.record));
      return write(key, data);
    };
    f.store.openStream = async key => {
      if (key === b.key && failure === 'short read') return Readable.from([Buffer.from('ma')]);
      if (key === b.key && failure === 'read error') throw Error('fixture disk offline');
      return read(key);
    };
    await f.tier.ensure(b.id);
    status = await f.tier.flush(250).then(() => 'flushed', e => e.message);
    const old = await f.copy(a.key);
    t.diagnostic(`${failure}: ${status}, A=${old}, B=${await f.copy(b.key)}, pending=${f.tier.pendingUpload}`);
    if (failure !== 'healthy') {
      assert.match(status, /timed out/i);
      assert.equal(f.tier.pendingUpload, true);
      assert.equal(old, 'map A');
      assert.ok(await f.copy(a.record));
      await f.confirm(f.tier, a);
    } else assert.equal(status, 'flushed');
    await f.tier.close();
    f.store.putFile = put;
    f.store.putObject = write;
    f.store.openStream = read;
    const reopened = await f.open();
    await reopened.flush(5000);
    assert.equal(reopened.revisions, 1);
    assert.equal(reopened.cloudBytes, 5);
    assert.equal(await f.copy(a.key), undefined);
    assert.equal(await f.copy(b.key), 'map B');
    assert.equal(JSON.parse(await f.copy(b.record)).id, b.id);
    await reopened.evict();
    await f.confirm(reopened, b);
  });
}

for (const fault of ['evicted', 'good cache', 'damaged remote']) {
  test(`operator backup overlaps initial park: reopen with ${fault}`, async t => {
    const f = await group(t);
    const current = await f.save('map A');
    const putting = Promise.withResolvers(), allow = Promise.withResolvers();
    const publish = f.store.putFile.bind(f.store);
    f.store.putFile = async (...args) => { putting.resolve(); await allow.promise; return publish(...args); };
    const key = randomBytes(32).toString('hex');
    const backups = new DataBackups({ root: f.service, paths: ['cloud'], store: f.store, key });
    let intercepted = false;
    const read = fs.readFile;
    try {
      await f.tier.ensure(current.id);
      await putting.promise;
      // The records worker has already read the pending state. Complete the upload
      // and free space before it reaches the store's object directory.
      fs.readFile = async (file, ...args) => {
        const bytes = await read(file, ...args);
        if (!intercepted && file === f.state) {
          intercepted = true;
          assert.deepEqual(JSON.parse(bytes).pending, [current.id]);
          allow.resolve();
          await f.tier.flush(4000);
          if (fault !== 'good cache') await f.tier.evict();
        }
        return bytes;
      };
      syncBuiltinESMExports();
      assert.equal((await backups.backupNow()).uploaded, true);
    } finally {
      fs.readFile = read; syncBuiltinESMExports();
      allow.resolve();
      await backups.close();
      await f.tier.close();
    }
    assert.ok(intercepted);
    const root = path.join(f.root, 'restored-service'), dir = path.join(root, f.relative), local = path.join(dir, 'store');
    await restoreDataBackup({ root, store: f.store, key });
    assert.equal(await f.copy(current.key), 'map A');
    const saved = JSON.parse(await fs.readFile(path.join(dir, 'cloud-storage.json')));
    const present = await fs.access(path.join(local, 'objects', current.hash)).then(() => true, () => false);
    t.diagnostic(`pending=${saved.pending.length}, local=${present}, uploadedCount=${Object.keys(saved.uploaded).length}`);
    assert.equal(present, fault === 'good cache', 'use the upload state captured in the records, not a newer version');
    if (fault === 'damaged remote') await f.store.putObject(current.key, Buffer.from('wrong'));
    const reopened = await f.open(dir);
    await reopened.ensure(current.id);
    if (fault === 'damaged remote') {
      await assert.rejects(reopened.flush(200), /Timed out/);
      assert.equal(reopened.pendingUpload, true);
      await assert.rejects(reopened.hydrate(local, current.id), /failed|missing/i);
      await f.store.putObject(current.key, Buffer.from('map A'));
    }
    await reopened.flush(1200);
    await reopened.evict();
    await f.confirm(reopened, current, local);
    assert.equal(reopened.pendingUpload, false);
    assert.equal(reopened.cloudBytes, 5);
  });
}

test('operator records omit in-flight copies but retain actual pending and similarly named records', async t => {
  const f = await group(t);
  const pending = await f.save('map A');
  const suffix = 'c0d5131f-b59b-44ff-b016-e95dc1738330';
  const internal = [`.upload-${suffix}`, `store/.hydrate-${suffix}`, `store/.transfer-ABC123/objects/${pending.hash}`, `store/.staging-${suffix}/manifest.json`];
  const retained = ['.upload-report', 'store/.hydrate-later', 'store/.transfer-notes.txt', 'store/notes/.upload-' + suffix];
  for (const name of [...internal, ...retained]) {
    const file = path.join(f.dir, name);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, 'record');
  }
  const key = randomBytes(32).toString('hex');
  const worker = new DataBackups({ root: f.service, paths: ['cloud'], store: f.store, key });
  try { await worker.backupNow(); } finally { await worker.close(); }
  const root = path.join(f.root, 'fresh'), restored = path.join(root, f.relative);
  await restoreDataBackup({ root, store: f.store, key });
  assert.equal(await fs.readFile(path.join(restored, 'store/objects', pending.hash), 'utf8'), 'map A');
  for (const file of retained) assert.equal(await fs.readFile(path.join(restored, file), 'utf8'), 'record');
  for (const file of internal) await assert.rejects(fs.access(path.join(restored, file)), { code: 'ENOENT' });
});

for (const when of ['prune checkpoint', 'removing old manifest']) {
  test(`late park reusing evicted A during ${when} survives restart`, async t => {
    const f = await group(t);
    const a = await f.commit('map A'), b = await f.save('map B'), c = await f.save('map A');
    assert.equal(a.hash, c.hash);
    assert.notEqual(a.id, c.id);
    assert.equal(await f.tier.evict(), 5);
    let queued;
    const rename = fs.rename, remove = f.store.deleteObject.bind(f.store);
    fs.rename = async (from, to) => {
      if (!queued && when === 'prune checkpoint' && to === f.state) {
        const state = JSON.parse(await fs.readFile(from));
        if (state.revisions.length === 1 && state.revisions[0].id === b.id) queued = f.tier.ensure(c.id);
      }
      return rename(from, to);
    };
    f.store.deleteObject = async key => {
      if (!queued && when === 'removing old manifest' && key === a.record) queued = f.tier.ensure(c.id);
      return remove(key);
    };
    syncBuiltinESMExports();
    try {
      await f.tier.ensure(b.id);
      await f.tier.flush(1200).catch(e => t.diagnostic(e.message));
      assert.ok(queued, 'inject after retention began');
      await queued;
    } finally { fs.rename = rename; syncBuiltinESMExports(); f.store.deleteObject = remove; }
    await f.tier.close();
    const reopened = await f.open();
    t.diagnostic(`pending=${reopened.pendingUpload} latest bytes=${await f.copy(c.key)}`);
    await reopened.flush(1200);
    await f.confirm(reopened, c);
    assert.equal(reopened.revisions, 1);
    assert.equal(await f.copy(a.record), undefined);
    assert.equal(await f.copy(b.key), undefined);
    assert.equal(await f.copy(c.key), c.text);
  });
}

for (const fault of ['absent', 'changed', 'intact']) {
  test(`eviction rechecks the durable copy after restart: ${fault}`, async t => {
    const f = await group(t);
    const a = await f.commit('map A');
    await f.tier.close();
    if (fault === 'absent') await f.store.deleteObject(a.key);
    if (fault === 'changed') await f.store.putObject(a.key, Buffer.from('wrong'));
    const reopened = await f.open();
    const freed = await reopened.evict();
    t.diagnostic(`freed=${freed} durable=${await f.copy(a.key)}`);
    assert.equal(freed, fault === 'intact' ? 5 : 0);
    await f.confirm(reopened, a);
    await f.store.putObject(a.key, Buffer.from(a.text));
    assert.equal(await reopened.evict(), 5);
    await f.confirm(reopened, a);
  });
}

for (const stage of ['queued', 'committed', 'pruned']) {
  test(`stale disk state at ${stage} cannot falsely acknowledge B or drop A`, async t => {
    const f = await group(t);
    const a = await f.commit('map A');
    await f.tier.evict();
    const b = await f.save('map B');
    const rename = fs.rename;
    let fired = false;
    fs.rename = async (from, to) => {
      if (to === f.state) {
        const data = JSON.parse(await fs.readFile(from));
        const hit = stage === 'queued' ? data.pending.includes(b.id) && !data.uploaded[b.hash]
          : data.revisions.at(-1)?.id === b.id && data.revisions.length === (stage === 'committed' ? 2 : 1);
        if (hit) {
          fired = true;
          await fs.copyFile(to, from); // acknowledged replacement contains only the prior valid state
        }
      }
      return rename(from, to);
    };
    syncBuiltinESMExports();
    try {
      const outcome = await f.tier.ensure(b.id).then(() => stage === 'queued' ? undefined : f.tier.flush(250)).catch(e => e);
      const state = JSON.parse(await fs.readFile(f.state));
      t.diagnostic(`${stage}: success=${!outcome}, saved revisions=${state.revisions.length}, old=${await f.copy(a.key)}`);
      assert.ok(fired);
      assert.ok(outcome instanceof Error);
      assert.equal(await f.copy(a.key), a.text);
    } finally { fs.rename = rename; syncBuiltinESMExports(); }
    await f.tier.flush(4000);
    await f.tier.evict();
    await f.tier.close();
    const reopened = await f.open();
    assert.equal(reopened.pendingUpload, false);
    assert.equal(reopened.revisions, 1);
    assert.equal(await f.copy(a.key), undefined);
    await f.confirm(reopened, b);
  });
}

for (const restart of [true, false]) {
  for (const fault of ['missing', 'damaged', 'missing both', 'intact']) {
    test(`manifest retry with ${fault} prior progress (restart=${restart})`, async t => {
      const f = await group(t);
      const a = await f.commit('map A');
      await f.tier.evict();
      const b = await f.save('map B');
      const publish = f.store.putObject.bind(f.store), put = f.store.putFile.bind(f.store);
      let tries = 0, repairs = 0;
      f.store.putObject = async (key, ...args) => {
        if (key === b.record) { tries++; throw Error('records offline'); }
        return publish(key, ...args);
      };
      await f.tier.ensure(b.id);
      await assert.rejects(f.tier.flush(200), /timed out/i);
      assert.ok(tries > 0);
      assert.equal(JSON.parse(await fs.readFile(f.state)).uploaded[b.hash], 5);
      if (restart) await f.tier.close();
      f.store.putObject = publish;
      f.store.putFile = async (...args) => { repairs++; return put(...args); };
      if (fault.startsWith('missing')) await f.store.deleteObject(b.key);
      if (fault === 'damaged') await publish(b.key, Buffer.from('wrong'));
      if (fault === 'missing both') await fs.rm(b.file);
      const tier = restart ? await f.open() : f.tier;
      const result = await tier.flush(fault === 'missing both' ? 250 : 4000).catch(e => e);
      t.diagnostic(`ack=${!result}, A=${await f.copy(a.key)}, B=${await f.copy(b.key)}, repairs=${repairs}`);
      if (fault === 'missing both') {
        assert.match(result?.message ?? '', /timed out/i);
        assert.equal(tier.pendingUpload, true);
        assert.equal(await f.copy(a.key), a.text);
        await fs.writeFile(b.file, b.text);
        await tier.flush(4000);
      } else assert.equal(result, undefined);
      assert.equal(await f.copy(b.key), b.text);
      assert.equal(repairs, fault === 'intact' ? 0 : 1);
      assert.equal(await f.copy(a.key), undefined);
      await tier.evict();
      await f.confirm(tier, b);
    });
  }
}

for (const remote of ['verified', 'also damaged']) {
  test(`a damaged cache in an older pending bundle can use only a verified durable copy: ${remote}`, async t => {
    const f = await group(t);
    const a = await f.save('map A');
    // Simulate a restored pending record whose object PUT landed before the server failed.
    await f.tier.close();
    await fs.writeFile(f.state, JSON.stringify({version: 1, uploaded: {}, revisions: [], pending: [a.id], problem: null}));
    await f.store.putObject(a.key, Buffer.from(remote === 'verified' ? a.text : 'wrong'));
    await fs.writeFile(a.file, 'wrong');
    const reopened = await f.open();
    if (remote === 'also damaged') {
      await assert.rejects(reopened.flush(200), /timed out/i);
      assert.equal(reopened.pendingUpload, true);
      await assert.rejects(reopened.hydrate(f.local, a.id), /missing|failed/i);
      await f.store.putObject(a.key, Buffer.from(a.text));
    }
    await reopened.flush(1200);
    await f.confirm(reopened, a);
  });
}

test('an unrelated legacy cloud-storage.json is a record, not upload state', async t => {
  const f = await group(t);
  const key = randomBytes(32).toString('hex');
  const worker = new DataBackups({ root: f.service, paths: ['cloud'], store: f.store, key });
  await fs.writeFile(path.join(f.service, 'cloud/cloud-storage.json'), 'old records');
  try { await worker.backupNow(); } finally { await worker.close(); }
  const root = path.join(f.root, 'recovery');
  await restoreDataBackup({ root, store: f.store, key });
  assert.equal(await fs.readFile(path.join(root, 'cloud/cloud-storage.json'), 'utf8'), 'old records');
});

// Reverting one region to an older value can reuse an object from a *non-current*
// revision. It must not consume the only good revision on the strength of an old flag.
for (const latest of [false, true]) for (const restart of [false, true]) for (const fault of ['intact', 'remote missing', 'remote changed', 'both missing']) {
  test(`replacement reuses an older asset at quota: ${fault}, reopen=${restart}, latest=${latest}`, async t => {
    const f = await group(t, 10);
    const first = await f.commit(latest ? 'map A' : 'old X');
    const second = await f.commit(latest ? 'old X' : 'map A');
    const [current, old] = latest ? [first, second] : [second, first];
    await f.tier.evict();
    const world = path.join(f.root, 'live');
    await fs.writeFile(path.join(world, 'level.dat'), 'map B');
    await fs.writeFile(path.join(world, 'region.bin'), 'old X');
    const b = await createSnapshot(world, f.local, second.id);
    assert.equal(b.files.length, 2);
    assert.equal((await fs.readFile(old.file, 'utf8')), 'old X');
    if (fault === 'remote changed') await f.store.putObject(old.key, Buffer.from('other'));
    else if (fault !== 'intact') await f.store.deleteObject(old.key);
    if (fault === 'both missing') await fs.rm(old.file);
    if (restart) await f.tier.close();
    const tier = restart ? await f.open() : f.tier;
    let repaired = 0;
    const put = f.store.putFile.bind(f.store);
    f.store.putFile = async (key,...args) => { if (key === old.key) repaired++; return put(key, ...args); };
    await tier.ensure(b.id);
    const saved = await tier.flush(fault === 'both missing' ? 350 : 8000).then(() => 'saved', err => err.message);
    t.diagnostic(JSON.stringify({ fault, saved, pending:tier.pendingUpload, repaired, old:await f.copy(old.key), current:await f.copy(current.key) }));
    if (fault === 'both missing') {
      assert.match(saved, /timed out/i);
      assert.equal(tier.pendingUpload, true);
      assert.equal(await f.copy(current.key), 'map A');
      await f.confirm(tier, current);
      await fs.writeFile(old.file, 'old X');
      await tier.flush(8000);
    } else assert.equal(saved, 'saved');
    assert.equal(repaired, Number(fault !== 'intact'));
    assert.equal(await f.copy(old.key), 'old X');
    assert.equal(await f.copy(current.key), undefined);
    // When X was the immediately preceding revision, keeping it costs zero extra bytes.
    assert.equal(tier.revisions, latest ? 2 : 1);
    assert.deepEqual(JSON.parse(await fs.readFile(f.state, 'utf8')).revisions.map(r => r.id), latest ? [old.id, b.id] : [b.id]);
    assert.equal(tier.cloudBytes, 10);
    await tier.evict();
    await tier.close();
    const clean = await f.open();
    const release = await clean.hydrate(f.local, b.id);
    try {
      const dest = path.join(f.root, 'verified');
      await materializeSnapshot(f.local, b.id, dest);
      assert.equal(await fs.readFile(path.join(dest, 'level.dat'), 'utf8'), 'map B');
      assert.equal(await fs.readFile(path.join(dest, 'region.bin'), 'utf8'), 'old X');
    } finally { release(); }
  });
}

test('a common large asset is not downloaded again on every quota rotation', async t => {
  const bytes = 1024 * 512;
  const f = await group(t, bytes + 5);
  const world = path.join(f.root, 'live');
  await fs.writeFile(path.join(world, 'common.bin'), Buffer.alloc(bytes, 9));
  await f.commit('map A');
  let largeReads = 0;
  const fetch = f.store.openStream.bind(f.store);
  f.store.openStream = async key => {
    const readable = await fetch(key);
    if (readable && (await f.store.getObject(key)).length >= bytes) largeReads++;
    return readable;
  };
  await f.commit('map B');
  await f.commit('map C');
  assert.equal(f.tier.revisions, 1);
  assert.equal(largeReads, 0);
  assert.equal(f.tier.cloudBytes, bytes + 5);
});
