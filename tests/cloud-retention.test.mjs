import test from 'node:test';
import { Readable } from 'node:stream';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { validateCall } from '../dist/src/core/ipc-policy.js';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { PremiumClient } from '../dist/src/core/premium-client.js';
import { PremiumService } from '../dist/src/premium/server.js';
import { PremiumStore } from '../dist/src/premium/store.js';
import { createSnapshot } from '../dist/src/core/snapshots.js';
import { uploadServerSnapshotToCloud, downloadCloudSnapshotToFolder } from '../dist/src/core/cloud-sync.js';

const world = 'a'.repeat(32), otherWorld = 'e'.repeat(32);
const gib = 1024 ** 3;
async function fixture(t, maxSnapshotBytes = 2 * gib) {
  const root = await mkdtemp(path.join(tmpdir(), 'sync-retention-'));
  const serviceRoot = path.join(root, 'service');
  const cloud = { held: 0, used: 0, useQuota() {}, ownerBytes() { return this.used; }, reservedBytes() { return this.held; } };
  const service = new PremiumService({ root: serviceRoot, cloud, port: 0, host: '127.0.0.1', maxSnapshotBytes, devMock: true });
  const { baseUrl } = await service.start();
  t.after(async () => { await service.close(); await rm(root, { recursive: true, force: true, maxRetries: 4 }); });
  const pc = (device = 'first') => new PremiumClient(path.join(root, device), { baseUrl });
  const client = pc();
  await client.signIn('fern', randomUUID());
  await client.checkout({ agent: 'none', cloudSync: 'sync_15gb' });
  const source = path.join(root, 'source'), storeDir = path.join(root, 'store');
  await mkdir(source);
  let revision = 0;
  const save = async (options = {}) => {
    const marker = `river ${++revision}`;
    await writeFile(path.join(source, 'level.dat'), marker);
    const { id } = await createSnapshot(source, storeDir);
    return uploadServerSnapshotToCloud({ client, serverId: world, game: 'minecraft', serverName: 'Fern', storeDir, snapshotId: id, ...options });
  };
  const list = () => client.listCloudSnapshots();
  return { service, cloud, root, serviceRoot, pc, client, list, save, store: service.store, objects: service.objectStore };
}

for (const reason of ['group world', 'in-flight handoff', 'per-backup limit']) {
  test(`Headroom includes the encrypted archive and ${reason} before sending any world bytes`, async t => {
    const f = await fixture(t, reason === 'per-backup limit' ? 40 : 2 * gib);
    if (reason === 'group world') f.cloud.used = 15 * gib - 40;
    if (reason === 'in-flight handoff') f.cloud.held = 15 * gib - 40;
    const upload = t.mock.method(f.client, 'uploadCloudSnapshot');
    const events = [];
    await assert.rejects(f.save({ transfer: { onProgress: event => events.push(event.stage) } }),
      reason === 'per-backup limit' ? /limit.*smaller|smaller.*limit/i : /free|remove|space/i);
    assert.ok(events.includes('packing'));
    assert.ok(!events.includes('encrypting'));
    assert.equal(upload.mock.callCount(), 0);
    assert.equal((await f.list()).snapshots.length, 0);
  });
}

test('Backup origin and protection are explicit; a note cannot opt a manual copy into cleanup', async t => {
  const f = await fixture(t);
  const first = await f.save({ note: 'Auto-sync on server stop' });
  const second = await f.save({ automatic: true });
  const third = await f.save({ passphrase: 'test transfer phrase' });
  const inventory = await f.list();
  assert.equal(inventory.maxUploadBytes, 2 * gib);
  const modes = row => [row.automatic, row.keyMode];
  assert.deepEqual([first, second, third].map(r => modes(r.snapshot)), [[false, 'device'], [true, 'device'], [false, 'passphrase']]);
  assert.deepEqual(inventory.snapshots.map(modes), [[false, 'passphrase'], [true, 'device'], [false, 'device']]);
  assert.doesNotMatch(JSON.stringify([inventory, second]), /test transfer phrase|objectKey|autoSeries|users\//);
  assert.equal(inventory.worlds[0].automaticCount, 1);
  const target = path.join(f.root, 'portable-copy');
  const another = f.pc('another');
  await another.signIn('fern', randomUUID());
  const restore = passphrase => downloadCloudSnapshotToFolder({ client: another, cloudSnapshotId: third.snapshot.id, destinationDir: target, passphrase });
  await assert.rejects(restore('incorrect'), /passphrase/i);
  assert.equal((await restore('test transfer phrase')).fileCount, 1);
  assert.equal(await readFile(path.join(target, 'level.dat'), 'utf8'), 'river 3');
});

test('An upload with no new metadata stays manual and has unknown key mode after migration', async t => {
  const f = await fixture(t);
  const dbRoot = path.join(f.root, 'legacy');
  await mkdir(dbRoot);
  const previous = new DatabaseSync(path.join(dbRoot, 'premium.sqlite'));
  previous.exec(`CREATE TABLE cloud_snapshots (
    id TEXT PRIMARY KEY, username TEXT NOT NULL, server_id TEXT NOT NULL, server_name TEXT NOT NULL,
    game TEXT NOT NULL, snapshot_id TEXT NOT NULL, object_key TEXT NOT NULL, size_bytes INTEGER NOT NULL,
    sha256 TEXT NOT NULL, encrypted INTEGER NOT NULL DEFAULT 1, note TEXT, created_at INTEGER NOT NULL
  );`);
  previous.prepare('INSERT INTO cloud_snapshots VALUES(?,?,?,?,?,?,?,?,?,?,?,?)').run('b'.repeat(32), 'fern', world,
    'Fern', 'minecraft', 'c'.repeat(64), 'legacy', 170, 'd'.repeat(64), 1, 'Auto-sync on server stop', 100);
  previous.close();
  for (let i = 0; i < 2; i++) {
    const store = new PremiumStore(dbRoot);
    await store.open();
    try {
      const [old] = store.listCloudSnapshots('fern');
      assert.equal(old.keyMode, 'unknown');
      assert.equal(old.autoSeries, null);
      assert.equal(old.sizeBytes, 170);
    } finally { store.close(); }
  }
});

const policy = (keepAutomatic, serverId = world, game = 'minecraft') => ({ serverId, game, keepAutomatic });
const auto = { automatic: true };
const ids = async f => (await f.list()).snapshots.map(row => row.id);

test('Retention defaults off, is opt-in per world, game and PC key, and never removes manual or legacy copies', async t => {
  const f = await fixture(t);
  const first = await f.save(auto), second = await f.save(auto);
  const manual = await f.save({ note: 'Auto-sync on server stop' });
  const portable = await f.save({ passphrase: 'cross computer' });
  const other = await f.save({ ...auto, serverId: otherWorld });
  const rust = await f.save({ ...auto, game: 'rust' });
  const another = f.pc('another');
  await another.signIn('fern', randomUUID());
  const independent = await f.save({ ...auto, client: another });
  assert.deepEqual((await f.list()).retention, []);
  assert.equal((await ids(f)).length, 7);
  assert.deepEqual(await f.client.setCloudRetention(policy(2)), policy(2));
  assert.equal((await ids(f)).length, 7, 'no immediate deletion');
  const reopened = f.pc();
  assert.deepEqual((await reopened.listCloudSnapshots()).retention, [policy(2)]);
  const latest = await f.save({ ...auto, client: reopened });
  assert.equal(latest.cleanup.removed, 1);
  assert.equal((await ids(f)).includes(first.snapshot.id), false);
  const survivors = [latest, independent, rust, other, portable, manual, second].map(r => r.snapshot.id);
  assert.deepEqual(await ids(f), survivors);
  const target = path.join(f.root, 'readback');
  await downloadCloudSnapshotToFolder({ client: f.client, cloudSnapshotId: latest.snapshot.id, destinationDir: target });
  assert.equal(await readFile(path.join(target, 'level.dat'), 'utf8'), 'river 8');
  await f.client.setCloudRetention(policy(null));
  assert.deepEqual((await f.list()).retention, []);
  await f.save(auto);
  assert.deepEqual((await ids(f)).slice(1), survivors);
});

test('A retained copy requires a successful receipt and object read-back, not just a PUT acknowledgement', async t => {
  const f = await fixture(t);
  const old = await f.save(auto);
  await f.client.setCloudRetention(policy(1));
  const read = f.objects.openStream.bind(f.objects);
  const faulty = t.mock.method(f.objects, 'openStream', async () => Readable.from([Buffer.from('incomplete')], { objectMode: false }));
  const newer = await f.save(auto);
  assert.equal(faulty.mock.callCount(), 1);
  assert.match(newer.cleanup.warning, /kept|cleanup|older/i);
  assert.deepEqual(await ids(f), [newer.snapshot.id, old.snapshot.id]);
  faulty.mock.mockImplementation(read);
  const verified = await f.save(auto);
  assert.equal(verified.cleanup.removed, 2);
  assert.deepEqual(await ids(f), [verified.snapshot.id]);
});

test('Another policy decision during verification cancels pruning, even for a change away and back', async t => {
  const f = await fixture(t);
  const old = await f.save(auto);
  await f.client.setCloudRetention(policy(1));
  const read = f.objects.openStream.bind(f.objects);
  const hook = t.mock.method(f.objects, 'openStream', async key => {
    await f.client.setCloudRetention(policy(null));
    await f.client.setCloudRetention(policy(1));
    return read(key);
  });
  const fresh = await f.save(auto);
  assert.equal(hook.mock.callCount(), 1);
  assert.deepEqual(await ids(f), [fresh.snapshot.id, old.snapshot.id]);
});

test('The verified replacement cannot be deleted while automatic cleanup is removing its predecessor', async t => {
  const f = await fixture(t);
  const old = await f.save(auto);
  await f.client.setCloudRetention(policy(1));
  const remove = f.objects.deleteObject.bind(f.objects);
  let denied = false;
  t.mock.method(f.objects, 'deleteObject', async key => {
    const [head] = await ids(f);
    assert.notEqual(head, old.snapshot.id);
    await assert.rejects(f.client.deleteCloudSnapshot(head), /already|in use|finishing|cleanup/i);
    denied = true;
    return remove(key);
  });
  const latest = await f.save(auto);
  assert.equal(denied, true);
  assert.deepEqual(await ids(f), [latest.snapshot.id]);
  assert.equal(latest.usedBytes, latest.snapshot.sizeBytes);
});

test('An upload without headroom cannot prune first to make room, even when retention is one', async t => {
  const f = await fixture(t);
  const old = await f.save(auto);
  await f.client.setCloudRetention(policy(1));
  f.cloud.used = 15 * gib - old.snapshot.sizeBytes - 10;
  await assert.rejects(f.save(auto), /space|free/i);
  assert.deepEqual(await ids(f), [old.snapshot.id]);
});

test('World policy follows a verified rename, never a different login, and can be disabled after lapse', async t => {
  const f = await fixture(t);
  const account = 'f'.repeat(32);
  f.store.linkAccount(account, 'fern');
  await f.client.setCloudRetention(policy(5));
  f.store.moveAccount({ account, from: 'fern', to: 'river' });
  assert.deepEqual(f.store.cloudRetention('river'), [policy(5)]);
  assert.deepEqual(f.store.cloudRetention('fern'), []);
  const pc = f.pc('other-login');
  await pc.signIn('cedar', randomUUID());
  assert.deepEqual((await pc.listCloudSnapshots()).retention, []);
  await assert.rejects(pc.setCloudRetention(policy(5)), /active|plan|Cloud Sync/i);
  await f.client.signIn('river', randomUUID());
  f.store.upsertUserSubscription({ username: 'river', status: 'past_due', selection: { agent: 'none', cloudSync: 'sync_15gb' } });
  await assert.rejects(f.client.setCloudRetention(policy(2)), /active|plan|Cloud Sync/i);
  await f.client.setCloudRetention(policy(null));
  assert.deepEqual(f.store.cloudRetention('river'), []);
});

test('Retention policy fails closed on invalid counts and unexpected fields at both boundaries', async t => {
  const f = await fixture(t);
  const ipc = p => validateCall('cloudSyncSetRetention', p, 'file:///app', 'file:///app', { senderId: 1, expectedSenderId: 1, isMainFrame: true });
  const valid = { ...policy(3), username: 'fern' };
  assert.deepEqual(ipc(valid), valid);
  for (const bad of [policy(0), policy(-1), policy(31), policy('3'), policy(2.7), policy(2, 'unknown'), policy(1, world, 'other'), { ...policy(1), all: true }]) {
    assert.throws(() => ipc({ ...bad, username: 'fern' }));
    await assert.rejects(f.client.setCloudRetention(bad));
  }
  assert.deepEqual((await f.list()).retention, []);
});

for (const stage of ['after packing', 'after sealing']) {
  test(`Changing the staged archive ${stage} must not publish or displace the last good automatic backup`, async t => {
    const f = await fixture(t);
    const old = await f.save(auto);
    await f.client.setCloudRetention(policy(1));
    let work, changed = false;
    const edit = async file => {
      const bytes = await readFile(file);
      bytes[Math.floor(bytes.length / 2)] ^= 1;
      await writeFile(file, bytes);
      changed = true;
    };
    const make = fs.mkdtemp;
    fs.mkdtemp = async (prefix, ...args) => {
      const dir = await make(prefix, ...args);
      if (path.basename(prefix) === 'seedhost-cloud-') work = dir;
      return dir;
    };
    syncBuiltinESMExports();
    const send = f.client.uploadCloudSnapshot.bind(f.client);
    const capacity = f.client.checkCloudCapacity.bind(f.client);
    try {
      if (stage === 'after packing') t.mock.method(f.client, 'checkCloudCapacity', async (...args) => {
        await edit(path.join(work, 'world.zip'));
        return capacity(...args);
      });
      else t.mock.method(f.client, 'uploadCloudSnapshot', async (...args) => {
        await edit(args[1]);
        return send(...args);
      });
      await assert.rejects(f.save(auto), /integrity|verify|verification|changed/i);
    } finally { fs.mkdtemp = make; syncBuiltinESMExports(); }
    assert.equal(changed, true);
    assert.deepEqual(await ids(f), [old.snapshot.id]);
  });
}

test('Losing the upload receipt cannot authorize cleanup, even if the new row committed', async t => {
  const f = await fixture(t);
  const old = await f.save(auto);
  await f.client.setCloudRetention(policy(1));
  const insert = f.store.insertCloudSnapshot.bind(f.store);
  t.mock.method(f.store, 'insertCloudSnapshot', input => { insert(input); throw new Error('receipt interrupted'); });
  await assert.rejects(f.save(auto));
  const rows = await ids(f);
  assert.equal(rows.length, 2);
  assert.ok(rows.includes(old.snapshot.id));
});

for (const failure of ['bytes still present', 'lost removal receipt', 'wrong world', 'could not read back']) {
  test(`Automatic cleanup uses the same verified removal as manual delete: ${failure}`, async t => {
    const f = await fixture(t);
    const old = await f.save(auto);
    const row = f.store.getCloudSnapshot('fern', old.snapshot.id);
    await f.client.setCloudRetention(policy(1));
    const del = f.objects.deleteObject.bind(f.objects);
    const stream = f.objects.openStream.bind(f.objects);
    const tried = [];
    if (failure === 'wrong world') {
      const wrong = row.objectKey.replace(world, otherWorld);
      await f.objects.putObject(wrong, Buffer.from('other world'));
      f.store.db.prepare('UPDATE cloud_snapshots SET object_key = ? WHERE id = ?').run(wrong, row.id);
    }
    t.mock.method(f.objects, 'deleteObject', async key => {
      tried.push(key);
      if (failure === 'bytes still present') return;
      await del(key);
      if (failure === 'lost removal receipt') throw new Error('reply lost');
    });
    t.mock.method(f.objects, 'openStream', async key => {
      if (failure === 'could not read back' && key === row.objectKey) throw new Error('storage unavailable');
      return stream(key);
    });
    const next = await f.save(auto);
    const list = await f.list();
    assert.equal(list.snapshots[0].id, next.snapshot.id);
    if (failure === 'wrong world') {
      assert.deepEqual(tried, []);
      assert.equal((await f.objects.getObject(row.objectKey.replace(world, otherWorld))).toString(), 'other world');
    }
    if (failure === 'lost removal receipt') {
      assert.equal(next.cleanup.removed, 1);
      assert.equal(list.snapshotCount, 1);
      assert.equal(list.usedBytes, next.snapshot.sizeBytes);
    } else {
      assert.match(next.cleanup.warning, /kept|cleanup|older/i);
      assert.equal(list.snapshotCount, 2);
      assert.equal(list.usedBytes, next.snapshot.sizeBytes + old.snapshot.sizeBytes);
    }
  });
}
