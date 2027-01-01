import { tmpdir } from 'node:os';
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { createHash } from 'node:crypto';
import { LocalDiskObjectStore } from '../dist/src/premium/storage.js';
import { PremiumService } from '../dist/src/premium/server.js';
import { PremiumClient } from '../dist/src/core/premium-client.js';
import { createSnapshot } from '../dist/src/core/snapshots.js';
import { downloadCloudSnapshotToFolder, uploadServerSnapshotToCloud } from '../dist/src/core/cloud-sync.js';
import { PremiumStore } from '../dist/src/premium/store.js';
import { UploadCleanup } from '../dist/src/premium/upload-cleanup.js';

test('a failed retry at a reused object key cannot replace known good world bytes', async t => {
  const root = await fs.mkdtemp(path.join(tmpdir(), 'object-retry-'));
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const file = path.join(root, 'copy'), store = new LocalDiskObjectStore(path.join(root, 'objects'));
  const digest = createHash('sha256').update('good A').digest('hex');
  const key = 'groups/example/objects/' + digest;
  await fs.writeFile(file, 'good A'); await store.putFile(key, file, digest);
  await fs.writeFile(file, 'bad! B');
  await store.putFile(key, file, digest).catch(error => assert.match(error.message, /verify|verification|integrity|damaged/i));
  assert.equal((await store.getObject(key)).toString(), 'good A');
});

// Real client -> ephemeral loopback service -> SQLite and LocalDiskObjectStore. No checkout or external directory.
for (const mode of ['disk damage on write', 'disk damage after rename', 'record rejected', 'normal']) {
  test(`local Cloud Sync publication: ${mode} preserves the earlier backup and has a usable retry`, async t => {
    const dir = await fs.mkdtemp(path.join(tmpdir(), 'cloud-verify-'));
    const root = path.join(dir, 'service'), source = path.join(dir, 'source'), storeDir = path.join(dir, 'snapshots');
    const service = new PremiumService({ root, devMock: true, host: '127.0.0.1', port: 0 });
    t.after(async () => { await service.close(); await fs.rm(dir, { recursive: true, force: true, maxRetries: 5 }); });
    const { baseUrl } = await service.start();
    const client = new PremiumClient(path.join(dir, 'client'), { baseUrl });
    await client.signIn('fixture', 'test-tmp-only');
    service.store.upsertUserSubscription({ username: 'fixture', status: 'active',
      selection: { agent: 'none', cloudSync: 'sync_15gb' }, cancelAtPeriodEnd: false });
    const serverId = '1'.repeat(32);
    const upload = snapshotId => uploadServerSnapshotToCloud({
      client, serverId, serverName: 'Example', game: 'minecraft', storeDir, snapshotId,
    });
    const read = async (cloudSnapshotId, target) => {
      const destinationDir = path.join(dir, target);
      await downloadCloudSnapshotToFolder({ client, cloudSnapshotId, destinationDir });
      return fs.readFile(path.join(destinationDir, 'world', 'level.dat'), 'utf8');
    };
    await fs.mkdir(path.join(source, 'world'), { recursive: true });
    const map = path.join(source, 'world', 'level.dat');
    await fs.writeFile(map, 'initial A');
    const first = await createSnapshot(source, storeDir, null);
    const good = await upload(first.id);
    await fs.writeFile(map, 'updated A');
    const next = await createSnapshot(source, storeDir, first.id);
    const open = fs.open, rename = fs.rename;
    let fault = false;
    if (mode === 'record rejected') t.mock.method(service.store, 'insertCloudSnapshot', () => {
      fault = true; throw Error('record disk full');
    }, { times: 1 });
    if (mode === 'disk damage on write') fs.open = async (file, ...args) => {
      const handle = await open(file, ...args);
      if (path.dirname(file) === root && path.basename(file).startsWith('incoming-') && args[0] === 'wx') {
        const write = handle.writeFile.bind(handle);
        handle.writeFile = async bytes => {
          const damaged = Buffer.from(bytes);
          if (!fault) { fault = true; damaged[0] ^= 1; }
          return write(damaged);
        };
      }
      return handle;
    };
    if (mode === 'disk damage after rename') fs.rename = async (from, to) => {
      await rename(from, to);
      if (path.dirname(from) === root && to.endsWith('.shsync')) {
        fault = true;
        const bytes = await fs.readFile(to); bytes[0] ^= 1; await fs.writeFile(to, bytes);
      }
    };
    syncBuiltinESMExports();
    let result;
    try { result = await upload(next.id).catch(error => error); }
    finally { fs.open = open; fs.rename = rename; syncBuiltinESMExports(); }
    const listed = await client.listCloudSnapshots(serverId);
    const probe = result.snapshot ? await read(result.snapshot.id, 'probe').catch(error => error.message) : 'no new record';
    t.diagnostic(`${mode}: upload=${result.message || 'success'}, listed=${listed.snapshots.length}, restore=${probe}`);
    assert.equal(await read(good.snapshot.id, 'before'), 'initial A');
    if (mode !== 'normal') {
      assert.ok(fault);
      assert.ok(result instanceof Error, 'the caller must not report a usable backup');
      assert.match(result.message, /verify|verification|disk full|integrity|damaged/i);
      assert.equal(listed.snapshots.length, 1);
      assert.equal(listed.usedBytes, good.usedBytes);
      result = await upload(next.id);
    }
    assert.equal(result.snapshot.snapshotId, next.id);
    assert.equal(await read(result.snapshot.id, 'after'), 'updated A');
    assert.equal((await client.listCloudSnapshots(serverId)).snapshots.length, 2);
    assert.equal((await fs.readdir(root)).filter(n => n.startsWith('incoming-')).length, 0);
    const all = await fs.readdir(path.join(root, 'objects'), { recursive: true });
    assert.equal(all.filter(file => file.endsWith('.shsync')).length, 2);
  });
}

test('failed upload cleanup waits before hashing the same object again, and stays charged', async t => {
  const dir = await fs.mkdtemp(path.join(tmpdir(), 'upload-backoff-'));
  const store = new PremiumStore(dir); await store.open();
  t.after(async () => { store.close(); await fs.rm(dir, { recursive: true, force: true, maxRetries: 5 }); });
  const objects = new LocalDiskObjectStore(path.join(dir, 'objects'));
  const cleanup = new UploadCleanup(store, objects); await cleanup.open(dir);
  const bytes = Buffer.from('rejected world'), sha256 = createHash('sha256').update(bytes).digest('hex');
  const serverId = '1'.repeat(32), snapshotId = '2'.repeat(64);
  const upload = cleanup.begin('fixture', { objectKey: `users/fixture/worlds/${serverId}/${snapshotId}-00000000-0000-4000-8000-000000000000.shsync`, serverId, snapshotId, sizeBytes: bytes.length, sha256 });
  await objects.putObject(upload.objectKey, bytes);
  cleanup.end(upload);
  const remove = objects.deleteObject.bind(objects), open = objects.openStream.bind(objects);
  let reads = 0;
  objects.openStream = async (...args) => { reads++; return open(...args); };
  objects.deleteObject = async () => { throw Error('provider refuses'); };
  assert.equal(await cleanup.rejected(upload, false), false);
  const afterFailure = reads;
  await cleanup.retry(true);
  assert.equal(reads, afterFailure, 'no immediate re-download after a refused delete');
  assert.equal(store.pendingCloudUploads('', Date.now() + 24 * 60 * 60_000).length, 1);
  objects.deleteObject = remove;
  const later = Date.now() + 60 * 60_000 + 1;
  t.mock.method(Date, 'now', () => later);
  await cleanup.retry(true);
  assert.equal(await objects.getObject(upload.objectKey), null);
  assert.equal(store.pendingCloudUploads('', later).length, 0);
});
