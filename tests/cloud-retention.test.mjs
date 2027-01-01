import test from 'node:test';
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
