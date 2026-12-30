import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { tmpdir } from 'node:os';
import fs from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { LocalDiskObjectStore } from '../dist/src/premium/storage.js';
import { DataBackups, restoreDataBackup } from '../dist/src/premium/data-backup.js';
import { DatabaseSync } from 'node:sqlite';
import { syncBuiltinESMExports } from 'node:module';

const index = 'backups/server-data/latest.json';
async function fixture(t, keep = 3) {
  const home = await fs.mkdtemp(path.join(tmpdir(), 'records-unchanged-'));
  const root = path.join(home, 'service'), cloud = path.join(root, 'cloud');
  await fs.mkdir(cloud, { recursive: true });
  const store = new LocalDiskObjectStore(path.join(home, 'bucket'));
  const key = randomBytes(32).toString('hex');
  const db = new DatabaseSync(path.join(root, 'premium.sqlite'));
  db.exec(`PRAGMA journal_mode=WAL; CREATE TABLE worlds(marker TEXT); INSERT INTO worlds VALUES ('A');`);
  const backups = [];
  function open() {
    const records = new DataBackups({ root, paths: ['premium.sqlite', 'cloud'], store, key, keep });
    backups.push(records);
    return records;
  }
  t.after(async () => {
    for (const records of backups) await records.close();
    db.close();
    await fs.rm(home, { recursive: true, force: true, maxRetries: 5 });
  });
  const write = async marker => {
    await fs.writeFile(path.join(cloud, 'cloud-groups.json'), marker);
    db.prepare('UPDATE worlds SET marker=?').run(marker);
  };
  const restore = async (expected, object) => {
    const target = await fs.mkdtemp(path.join(home, 'blank-'));
    const restored = await restoreDataBackup({ root: target, store, key, object });
    assert.equal(await fs.readFile(path.join(target, 'cloud/cloud-groups.json'), 'utf8'), expected);
    const copy = new DatabaseSync(path.join(target, 'premium.sqlite'), { readOnly: true });
    try { assert.equal(copy.prepare('SELECT marker FROM worlds').get().marker, expected); }
    finally { copy.close(); }
    return restored;
  };
  const latest = async () => JSON.parse((await store.getObject(index)).toString());
  await write('A');
  return { home, root, cloud, open, store, latest, write, restore, key };
}

for (const restarted of [false, true]) {
  for (const fault of ['missing', 'truncated', 'changed byte', 'stale valid archive', 'wrong index size', 'intact']) {
    test(`unchanged records, ${restarted ? 'new worker' : 'same worker'}: ${fault}`, async t => {
      const f = await fixture(t);
      let worker = f.open();
      const a = await worker.backupNow();
      await f.write('B');
      const b = await worker.backupNow();
      const bytes = await f.store.getObject(b.key);
      if (fault === 'missing') await f.store.deleteObject(b.key);
      if (fault === 'truncated') await f.store.putObject(b.key, bytes.subarray(0, -1));
      if (fault === 'changed byte') {
        bytes[bytes.length - 1] ^= 1;
        await f.store.putObject(b.key, bytes);
      }
      if (fault === 'stale valid archive') {
        const previous = await f.store.getObject(a.key);
        await f.store.putObject(b.key, previous);
        await f.store.putObject(index, Buffer.from(JSON.stringify({ ...await f.latest(), bytes: previous.length })));
      }
      if (fault === 'wrong index size') await f.store.putObject(index, Buffer.from(JSON.stringify({ ...await f.latest(), bytes: bytes.length + 1 })));
      if (restarted) { await worker.close(); worker = f.open(); }
      const result = await worker.backupNow();
      const recovered = await f.restore('B').catch(error => error);
      t.diagnostic(`uploaded=${result.uploaded}; recovered=${recovered instanceof Error ? recovered.message : 'B'}`);
      assert.equal(result.uploaded, fault !== 'intact');
      assert.equal(recovered.key, (await f.latest()).key);
      assert.equal((await worker.backupNow()).uploaded, false, 'do not keep republishing a healthy repair');
      await f.restore('A', a.key);
      assert.equal((await f.latest()).history.length, fault === 'intact' ? 2 : 3);
    });
  }
}

for (const restart of [false, true]) {
  test(`temporary archive read failure does not advance history or delete A (restart=${restart})`, async t => {
    const f = await fixture(t, 1);
    let worker = f.open();
    const a = await worker.backupNow();
    if (restart) { await worker.close(); worker = f.open(); }
    const get = f.store.getObject.bind(f.store), stream = f.store.openStream.bind(f.store);
    const fail = original => async key => { if (key === a.key) throw Error('disk is offline'); return original(key); };
    f.store.getObject = fail(get);
    f.store.openStream = fail(stream);
    await assert.rejects(worker.backupNow(), /offline/);
    f.store.getObject = get;
    f.store.openStream = stream;
    assert.equal((await worker.backupNow()).uploaded, false);
    assert.equal((await f.restore('A')).key, a.key);
  });
}

for (const fault of ['short write', 'same size', 'interrupted', 'healthy', 'short first index']) {
  test(`local records index publication: ${fault} before replacement`, async t => {
    const f = await fixture(t, 1), worker = f.open();
    const a = fault === 'short first index' ? null : await worker.backupNow();
    await f.write('B');
    const open = fs.open;
    let hit = false;
    fs.open = async (file, flags, ...args) => {
      const handle = await open(file, flags, ...args);
      if (flags !== 'wx' || !file.startsWith(path.join(f.home, 'bucket'))) return handle;
      const write = handle.writeFile.bind(handle);
      handle.writeFile = async data => {
        if (data[0] !== 123 || !data.includes('contentSha256')) return write(data);
        hit = true;
        if (fault.startsWith('short')) return write(data.subarray(0, -1));
        if (fault === 'same size') {
          const wrong = Buffer.from(data);
          wrong[0] = 32;
          return write(wrong);
        }
        if (fault === 'interrupted') throw Error('out of space');
        return write(data);
      };
      return handle;
    };
    syncBuiltinESMExports();
    let outcome;
    try { outcome = await worker.backupNow().catch(e => e); }
    finally { fs.open = open; syncBuiltinESMExports(); await worker.close(); }
    assert.equal(hit, true);
    const latest = await f.latest().catch(e => e.name);
    if (!a) assert.equal(await f.store.getObject(index), null);
    const restart = f.open();
    const result = await restart.backupNow().catch(e => e);
    t.diagnostic(`write=${outcome.message ?? 'ok'} index=${a && latest.key === a.key ? 'A' : latest.key ? 'B' : latest} retry=${result.message ?? result.uploaded}`);
    if (fault === 'healthy') {
      assert.equal(latest.key, outcome.key);
      assert.equal(result.uploaded, false);
    } else {
      assert.ok(outcome instanceof Error);
      if (a) assert.equal(latest.key, a.key);
      assert.equal(result.uploaded, true);
    }
    await f.restore('B');
    if (a) assert.equal(await f.store.getObject(a.key), null);
    const entries = await fs.readdir(path.join(f.home, 'bucket/backups/server-data'));
    assert.ok(!entries.some(name => name.endsWith('.tmp')));
  });
}

for (const suffix of ['-wal', '-shm', '-journal']) {
  test(`operator restore refuses late SQLite ${suffix} even after publishing the primary`, async t => {
    const f = await fixture(t);
    const a = await f.open().backupNow();
    const root = path.join(f.home, 'restored'), primary = path.join(root, 'premium.sqlite');
    const sidecar = primary + suffix;
    const rename = fs.rename;
    let fired = false;
    fs.rename = async (from, to) => {
      await rename(from, to);
      if (to === path.join(root, 'cloud')) {
        fired = true;
        await fs.writeFile(sidecar, 'late local records', { flag: 'wx' });
      }
    };
    syncBuiltinESMExports();
    let outcome;
    try { outcome = await restoreDataBackup({ root, store: f.store, key: f.key }).catch(e => e); }
    finally { fs.rename = rename; syncBuiltinESMExports(); }
    assert.ok(fired);
    t.diagnostic(`restore reported success=${!!outcome.key}`);
    assert.equal(await fs.readFile(sidecar, 'utf8'), 'late local records');
    assert.ok(outcome instanceof Error);
    assert.match(outcome.message, /service stopped|rollback/i);
    await fs.access(primary); // The database may be live: never move it away from its journal.
    await assert.rejects(fs.access(path.join(root, 'cloud')), { code: 'ENOENT' });
    await f.restore('A', a.key);
  });
}

for (const fault of ['missing database', 'empty database', 'short SQLite image', 'cloud disabled']) {
  test(`operator records cannot replace a complete archive with ${fault}`, async t => {
    const f = await fixture(t, 1);
    const a = await f.open().backupNow();
    const root = path.join(f.home, 'other-root');
    await fs.mkdir(root);
    const file = path.join(root, 'premium.sqlite');
    if (fault !== 'cloud disabled') {
      await fs.mkdir(path.join(root, 'cloud'));
      await fs.writeFile(path.join(root, 'cloud/cloud-groups.json'), 'B');
    }
    if (fault === 'empty database') await fs.writeFile(file, '');
    if (fault === 'short SQLite image' || fault === 'cloud disabled') {
      const db = new DatabaseSync(file);
      try { db.exec(`CREATE TABLE worlds(marker TEXT); INSERT INTO worlds VALUES ('B');`); }
      finally { db.close(); }
    }
    const read = fs.readFile;
    let hit = false;
    if (fault === 'short SQLite image') {
      fs.readFile = async (name, ...args) => {
        if (!hit && name.startsWith(file + '.backup-')) { hit = true; await fs.truncate(name, 1024); }
        return read(name, ...args);
      };
      syncBuiltinESMExports();
    }
    const worker = new DataBackups({root, paths: ['premium.sqlite', 'cloud'], store: f.store, key: f.key, keep: 1});
    let outcome;
    try { outcome = await worker.backupNow().catch(e => e); }
    finally { fs.readFile = read; syncBuiltinESMExports(); await worker.close(); }
    if (fault === 'short SQLite image') assert.equal(hit, true);
    const restored = path.join(f.home, 'blank');
    await restoreDataBackup({root: restored, key: f.key, store: f.store});
    const marker = await (async () => {
      const db = new DatabaseSync(path.join(restored, 'premium.sqlite'), { readOnly: true });
      try { return db.prepare('SELECT marker FROM worlds').get().marker; }
      finally { db.close(); }
    })().catch(e => e.message);
    t.diagnostic(`published=${!!outcome.uploaded}, A retained=${!!await f.store.getObject(a.key)}, marker=${marker}`);
    if (fault === 'cloud disabled') {
      assert.equal(outcome.uploaded, true);
      assert.equal(marker, 'B');
    } else {
      assert.ok(outcome instanceof Error);
      assert.equal((await f.latest()).key, a.key);
      assert.equal(marker, 'A');
    }
  });
}

test('interrupted unchanged repair retains the prior good archive through a later retry', async t => {
  const f = await fixture(t);
  const worker = f.open();
  const a = await worker.backupNow();
  await f.write('B');
  const b = await worker.backupNow();
  const pointer = await f.latest();
  await f.store.deleteObject(b.key);
  const put = f.store.putObject.bind(f.store);
  f.store.putObject = async (name, ...args) => {
    if (name === index) throw Error('fixture index offline');
    return put(name, ...args);
  };
  try { await assert.rejects(worker.backupNow(), /offline/); }
  finally { f.store.putObject = put; await worker.close(); }
  assert.deepEqual(await f.latest(), pointer);
  await f.restore('A', a.key);
  const retry = f.open();
  assert.equal((await retry.backupNow()).uploaded, true);
  await f.restore('B');
  await f.restore('A', a.key);
  assert.equal((await retry.backupNow()).uploaded, false);
});
