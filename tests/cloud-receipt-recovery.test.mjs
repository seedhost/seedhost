import { tmpdir } from 'node:os';
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs/promises';
import { PremiumService } from '../dist/src/premium/server.js';
import { PremiumClient } from '../dist/src/core/premium-client.js';
import { createSnapshot } from '../dist/src/core/snapshots.js';
import { downloadCloudSnapshotToFolder, uploadServerSnapshotToCloud } from '../dist/src/core/cloud-sync.js';

async function setup(t) {
  const dir = await fs.mkdtemp(path.join(tmpdir(), 'cloud-receipt-'));
  const root = path.join(dir, 'service'), source = path.join(dir, 'source'), storeDir = path.join(dir, 'snapshots');
  let service, client;
  async function start() {
    if (service) await service.close();
    service = new PremiumService({ root, devMock: true, host: '127.0.0.1', port: 0 });
    const { baseUrl } = await service.start();
    client = new PremiumClient(path.join(dir, 'client'), { baseUrl });
    await client.signIn('fixture', 'test-tmp-only');
  }
  t.after(async () => { await service?.close(); await fs.rm(dir, { recursive: true, force: true, maxRetries: 5 }); });
  await start();
  service.store.upsertUserSubscription({ username: 'fixture', status: 'active',
    selection: { agent: 'none', cloudSync: 'sync_15gb' }, cancelAtPeriodEnd: false });
  const serverId = '1'.repeat(32);
  await fs.mkdir(path.join(source, 'world'), { recursive: true });
  async function upload(contents) {
    await fs.writeFile(path.join(source, 'world', 'level.dat'), contents);
    const { id } = await createSnapshot(source, storeDir, null);
    return uploadServerSnapshotToCloud({ client, serverId, serverName: 'Example', game: 'minecraft', storeDir, snapshotId: id, passphrase: 'fixture-only' });
  }
  async function read(cloudSnapshotId) {
    const destinationDir = await fs.mkdtemp(path.join(dir, 'out-'));
    await downloadCloudSnapshotToFolder({ client, cloudSnapshotId, destinationDir, passphrase: 'fixture-only' });
    return fs.readFile(path.join(destinationDir, 'world', 'level.dat'), 'utf8');
  }
  return { service, client, start, upload, read, list: () => client.listCloudSnapshots(),
    remove: id => client.deleteCloudSnapshot(id), files: async () =>
      (await fs.readdir(path.join(root, 'objects'), { recursive: true })).filter(file => file.endsWith('.shsync')) };
}

for (const mode of ['record read failed', 'storage check unavailable', 'record committed then error']) {
  test(`Cloud Sync keeps the committed payload if ${mode}`, async t => {
    const f = await setup(t);
    const previous = await f.upload('before');
    const db = f.service.store;
    let fault = false;
    if (mode === 'record read failed') {
      t.mock.method(db, 'getCloudSnapshot', () => {
        fault = true;
        throw new Error('read failed after INSERT');
      }, { times: 1 });
    } else {
      const insert = db.insertCloudSnapshot.bind(db);
      t.mock.method(db, 'insertCloudSnapshot', input => {
        insert(input);
        fault = true;
        if (mode === 'storage check unavailable') {
          t.mock.method(db.db, 'prepare', () => { throw new Error('unavailable'); });
        }
        throw new Error('lost receipt');
      });
    }
    const response = await f.upload('after').catch(error => error);
    assert.ok(fault);
    t.mock.restoreAll();
    await f.start();
    const { snapshots, usedBytes } = await f.list();
    assert.equal(snapshots.length, 2);
    assert.equal(usedBytes, snapshots[0].sizeBytes + snapshots[1].sizeBytes);
    assert.equal((await f.files()).length, 2);
    assert.equal(await f.read(previous.snapshot.id), 'before');
    const latest = snapshots.find(row => row.id !== previous.snapshot.id);
    assert.equal(await f.read(latest.id), 'after');
    if (response instanceof Error) assert.match(response.message, /check.*cloud backups/i);
    else assert.equal(response.snapshot.id, latest.id);
  });
}

for (const mode of ['no-op', 'lost receipt', 'cannot verify', 'retained elsewhere', 'normal']) {
  test(`Cloud Sync confirms removal before forgetting a backup: ${mode}`, async t => {
    const f = await setup(t);
    const kept = (await f.upload('keep')).snapshot;
    const receipt = (await f.upload('remove')).snapshot;
    assert.ok(!Object.hasOwn(receipt, 'objectKey'), 'provider keys stay server-side');
    const target = f.service.store.getCloudSnapshot('fixture', receipt.id);
    const objects = f.service.objectStore;
    const del = objects.deleteObject.bind(objects);
    let seen = false, shared;
    if (mode === 'retained elsewhere') shared = f.service.store.insertCloudSnapshot(target);
    t.mock.method(objects, 'deleteObject', async key => {
      seen = true;
      assert.equal(key, target.objectKey);
      if (mode === 'no-op') return;
      await del(key);
      if (mode === 'lost receipt') throw new Error('connection lost');
    });
    if (mode === 'cannot verify') t.mock.method(objects, 'openStream', async () => { throw new Error('read offline'); });
    const result = await f.remove(target.id).catch(error => error);
    t.mock.restoreAll();
    await f.start();
    assert.equal(seen, !shared);
    assert.equal(await f.read(kept.id), 'keep');
    if (mode === 'no-op' || mode === 'cannot verify') {
      assert.ok(result instanceof Error, 'no positive receipt while outcome is uncertain');
      assert.match(result.message, /delet.*confirm|confirm.*delet/i);
      assert.equal((await f.list()).usedBytes, kept.sizeBytes + target.sizeBytes);
      if (mode === 'no-op') assert.equal(await f.read(target.id), 'remove');
      assert.equal((await f.remove(target.id)).deleted, true);
    } else {
      assert.equal(result.deleted, true);
      assert.equal(result.usedBytes, (await f.list()).usedBytes);
    }
    if (shared) {
      assert.equal(await f.read(shared.id), 'remove');
      await f.remove(shared.id);
    }
    assert.deepEqual((await f.list()).snapshots.map(row => row.id), [kept.id]);
    assert.equal((await f.files()).length, 1);
  });
}

test('Cloud Sync delete receipt includes bytes held for groups just like the listing', async t => {
  const f = await setup(t);
  const target = (await f.upload('remove')).snapshot;
  f.service.options.cloud = { ownerBytes: name => name === 'fixture' ? 43 : 0 };
  assert.equal((await f.list()).usedBytes, target.sizeBytes + 43);
  const receipt = await f.remove(target.id);
  assert.equal(receipt.usedBytes, (await f.list()).usedBytes);
  assert.equal(receipt.usedBytes, 43);
});


for (const change of ['name', 'remaining space']) {
  test(`Cloud Sync rechecks ${change} before publishing a slow upload`, async t => {
    const f = await setup(t);
    const previous = (await f.upload('previous')).snapshot;
    const { store, objectStore } = f.service;
    const put = objectStore.putFile.bind(objectStore);
    let moved = false;
    t.mock.method(objectStore, 'putFile', async (...args) => {
      await put(...args);
      if (change === 'name') store.moveAccount({ from: 'fixture', to: 'renamed' });
      else f.service.options.cloud = { ownerBytes: () => store.getEntitlements('fixture').cloudSyncQuotaBytes - previous.sizeBytes };
      moved = true;
    });
    const reply = await f.upload('second').catch(error => error);
    assert.ok(moved);
    assert.deepEqual(store.listCloudSnapshots('fixture').map(r => r.id), change === 'name' ? [] : [previous.id]);
    if (change === 'name') assert.equal(store.getCloudSnapshot('renamed', previous.id).sha256, previous.sha256);
    assert.equal((await f.files()).length, 1);
    assert.ok(reply instanceof Error);
    assert.match(reply.message, change === 'name' ? /account changed|sign in/i : /quota|storage/i);
  });
}

test('a name change after a confirmed deletion does not strand the receipt under the new name', async t => {
  const f = await setup(t);
  const keep = (await f.upload('keep')).snapshot, remove = (await f.upload('remove')).snapshot;
  const { store, objectStore } = f.service;
  const del = objectStore.deleteObject.bind(objectStore);
  t.mock.method(objectStore, 'deleteObject', async key => {
    await del(key);
    store.moveAccount({ from: 'fixture', to: 'renamed' });
  });
  const reply = await f.remove(remove.id).catch(error => error);
  assert.equal((await f.files()).length, 1);
  assert.deepEqual(store.listCloudSnapshots('renamed').map(r => r.id), [keep.id]);
  assert.ok(reply instanceof Error);
  assert.match(reply.message, /account changed|sign in/i);
});

test('a misdirected solo receipt cannot delete a different world file', async t => {
  const f = await setup(t);
  const receipt = (await f.upload('remove')).snapshot;
  assert.ok(!Object.hasOwn(receipt, 'objectKey'));
  const { store, objectStore } = f.service;
  const target = store.getCloudSnapshot('fixture', receipt.id);
  const wrong = target.objectKey.replace(target.serverId, '2'.repeat(32));
  await objectStore.putObject(wrong, Buffer.from('another world'));
  store.db.prepare('UPDATE cloud_snapshots SET object_key = ? WHERE id = ?').run(wrong, target.id);
  const result = await f.remove(target.id).catch(error => error);
  assert.equal((await objectStore.getObject(wrong))?.toString(), 'another world');
  assert.ok(result instanceof Error);
  assert.equal((await f.list()).snapshots.length, 1);
});
