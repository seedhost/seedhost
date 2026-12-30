// Cloud tier + real local relay: deliver an already accepted park a second time after a newer completed park.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs/promises';
const mod = name => import('../dist/src/' + name + '.js');
const { SeedHostApplication } = await mod('core/application');
const { createIdentity } = await mod('core/peer-transport');
const { RelayNode } = await mod('core/relay');
const { relayRequest } = await mod('core/relay-client');
const { sendSnapshotToPeer } = await mod('core/transfers');
const { OwnershipLedger } = await mod('core/ownership');
const { materializeSnapshot, readSnapshot } = await mod('core/snapshots');
const { GroupStorage } = await mod('cloud/group-storage');
const { LocalDiskObjectStore } = await mod('premium/storage');

test('Acknowledging a delayed duplicate park must not evict the newer cloud map', { timeout: 30000 }, async t => {
  const root = await fs.mkdtemp(path.join(process.env.TMPDIR, 'r2a4-retry-'));
  const dir = path.join(root, 'relay'), local = path.join(dir, 'store');
  const prefix = 'groups/fixture/';
  const disk = new LocalDiskObjectStore(path.join(root, 'durable'));
  const tier = new GroupStorage({ dir, objectStore: disk, prefix, quota: () => 160000 });
  const owner = new SeedHostApplication(path.join(root, 'owner'), await createIdentity(), { groupHandbackCheckMs: 0 });
  const relay = new RelayNode(dir, await createIdentity(), { name: 'Map group', log() {}, storageTier: tier });
  t.after(async () => { await owner.close(); await relay.close(); await tier.close(); await fs.rm(root, { recursive: true, force: true, maxRetries: 4 }); });
  await tier.open(local);
  await relay.open();
  await relay.listen({ host: '127.0.0.1', port: 0 });
  await owner.open();
  const target = { ...relay.endpoint, fingerprint: relay.identity.fingerprint };
  await relay.trust('Owner', owner.identity.fingerprint);
  await relay.setOwner(owner.identity.fingerprint);
  await owner.addPeer({ name: relay.name, ...target });
  const src = path.join(root, 'source');
  await fs.mkdir(src);
  await fs.writeFile(path.join(src, 'level.dat'), Buffer.alloc(100000, 'A'));
  await owner.importExisting(src, true);
  await owner.saveRelay({ fingerprint: target.fingerprint, parkOnStop: false });
  let first;
  const prepare = OwnershipLedger.prototype.prepareTransfer;
  OwnershipLedger.prototype.prepareTransfer = async function (...args) {
    const offer = await prepare.apply(this, args);
    first ??= offer;
    return offer;
  };
  try { await owner.parkAtRelay(); }
  finally { OwnershipLedger.prototype.prepareTransfer = prepare; }
  await relay.settled(); await tier.flush(5000);
  const a = (await owner.getState()).server;
  assert.equal(first.snapshotId, a.snapshotId);
  await owner.claimFromRelay(); await relay.settled();
  await fs.writeFile(path.join((await owner.getState()).server.serverDir, 'level.dat'), Buffer.alloc(100000, 'B'));
  await owner.parkAtRelay(); await relay.settled(); await tier.flush(5000);
  const latest = await relay.custody();
  assert.notEqual(latest.snapshotId, a.snapshotId);
  assert.equal(tier.revisions, 1);
  const b = await readSnapshot(local, latest.snapshotId);
  const bPath = prefix + 'objects/' + b.files.find(f => f.path === 'level.dat').hash;
  assert.equal((await disk.getObject(bPath))?.[0], 66);
  await tier.evict();
  // Re-deliver exactly the original accepted offer; no new transfer is requested.
  const res = await sendSnapshotToPeer(owner.identity, target, a.storeDir, first.snapshotId, first, { preface: relayRequest('park') });
  await relay.settled(); await tier.flush(5000);
  assert.equal(res.ownershipAccepted, true);
  assert.equal((await relay.custody()).snapshotId, latest.snapshotId);
  const newer = await disk.getObject(bPath);
  t.diagnostic(`custody=B, durable B bytes after duplicate=${newer?.length ?? 0}, old manifest restored=${!!(await disk.getObject(prefix + 'snapshots/' + first.snapshotId + '.json'))}`);
  const release = await tier.hydrate(local, latest.snapshotId);
  try {
    const dest = path.join(root, 'restore');
    await materializeSnapshot(local, latest.snapshotId, dest);
    assert.ok((await fs.readFile(path.join(dest, 'level.dat'))).equals(Buffer.alloc(100000, 'B')));
  } finally { release(); }
});
