import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';
const core = name => import(`../dist/src/core/${name}.js`);
const { SeedHostApplication } = await core('application');
const { createIdentity } = await core('peer-transport');
const { RelayNode } = await core('relay');
const { materializeSnapshot } = await core('snapshots');

const marker = Buffer.alloc(281_610, 65);
const digest = createHash('sha256').update(marker).digest('hex');
async function idle(app) {
  for (let i = 0; i < 500; i++) {
    if (!app.busy) return;
    await delay(10);
  }
  throw new Error('receiver did not settle');
}

async function fixture(t, direct) {
  const root = await fs.mkdtemp(path.join(process.env.TMPDIR, 'r3a4-'));
  const options = { groupHandbackCheckMs: 0 };
  const a = new SeedHostApplication(path.join(root, 'a'), await createIdentity(), options);
  let approvals = 0;
  const { GroupStorage } = await import('../dist/src/cloud/group-storage.js');
  const { LocalDiskObjectStore } = await import('../dist/src/premium/storage.js');
  const disk = new LocalDiskObjectStore(path.join(root, 'remote'));
  const storageTier = new GroupStorage({ dir: path.join(root, 'tier'), prefix: 'groups/test/', objectStore: disk, quota: () => 400_000 });
  await storageTier.open(path.join(root, 'b', 'store'));
  const b = direct ? new SeedHostApplication(path.join(root, 'b'), await createIdentity(), {
    ...options, confirmIncomingHandoff: async () => { approvals++; return true; },
  }) : new RelayNode(path.join(root, 'b'), await createIdentity(), { log() {}, storageTier });
  const wait = () => direct ? idle(b) : b.settled();
  t.after(async () => {
    await wait(); await a.close(); await b.close(); await storageTier.close();
    await fs.rm(root, { recursive: true, force: true, maxRetries: 5 });
  });
  await a.open(); await b.open();
  const source = path.join(root, 'source');
  await fs.mkdir(source);
  await fs.writeFile(path.join(source, 'level.dat'), marker);
  await fs.writeFile(path.join(source, 'server.properties'), 'server-port=0\n');
  await a.importExisting(source, true);
  const pin = b.identity.fingerprint;
  if (direct) {
    await a.startPeerListener(); await b.startPeerListener();
    await a.addPeer({ name: 'B', fingerprint: pin, ...(await b.getState()).peerEndpoint });
    await b.addPeer({ name: 'A', fingerprint: a.identity.fingerprint, ...(await a.getState()).peerEndpoint });
  } else {
    await b.listen({ host: '127.0.0.1', port: 0 });
    await b.trust('Owner', a.identity.fingerprint); await b.setOwner(a.identity.fingerprint);
    await a.addPeer({ name: 'Relay', fingerprint: pin, ...b.endpoint });
    await a.saveRelay({ fingerprint: pin, parkOnStop: false });
  }
  const transfer = () => direct ? a.handoff(pin) : a.parkAtRelay();
  const remote = () => direct ? (b.activeServer() ? b.ledger().statusOrNull() : null) : b.custody();
  const store = direct ? path.join(b.root, 'managed', 'store') : path.join(b.root, 'store');
  return { disk, storageTier, root, a, b, wait, transfer, remote, store, source, approvals: () => approvals };
}


for (const afterCommit of [true, false]) {
  test(`Relay notification survives lock cleanup failure ${afterCommit ? 'after' : 'before'} acceptance and reconnect`, async t => {
    const f = await fixture(t, false);
    const { OwnershipLedger } = await core('ownership');
    const accept = OwnershipLedger.prototype.acceptTransfer;
    let committed = false, denied = false;
    const hook = t.mock.method(OwnershipLedger.prototype, 'acceptTransfer', async function (...args) {
      if (!afterCommit) { denied = true; throw new Error('interrupted before acceptance'); }
      const result = await accept.apply(this, args);
      committed = true;
      return result;
    });
    const rm = fs.rm;
    fs.rm = async (file, ...args) => {
      await rm(file, ...args);
      if (committed && !denied && file === path.join(f.b.root, '.friends-mutation.lock')) {
        denied = true;
        throw Object.assign(new Error('uncertain lock cleanup'), { code: 'EIO' });
      }
    };
    syncBuiltinESMExports();
    try { await assert.rejects(f.transfer(), /fenced/); await f.wait(); }
    finally { fs.rm = rm; syncBuiltinESMExports(); hook.mock.restore(); }
    assert.ok(denied);
    const offer = (await f.a.ledger().status()).offer;
    const initial = await f.remote();
    if (afterCommit) assert.equal(initial.snapshotId, offer.snapshotId);
    else {
      assert.ok(!initial);
      assert.equal(f.storageTier.pendingUpload, false);
      assert.equal(f.storageTier.revisions, 0);
    }
    await f.transfer(); await f.wait();
    await f.storageTier.flush(3000);
    assert.equal((await f.a.ledger().status()).state, 'transferred');
    assert.equal((await f.b.ledger().status()).acceptedOfferId, offer.id);
    const archived = await f.disk.getObject('groups/test/objects/' + digest);
    t.diagnostic(`acknowledged=true, pending=${f.storageTier.pendingUpload}, revisions=${f.storageTier.revisions}, durable bytes=${archived?.length ?? 0}`);
    assert.ok(archived?.equals(marker), 'the current revision was acknowledged but never queued');
    assert.equal(f.storageTier.revisions, 1);
    await f.storageTier.evict();
    const release = await f.storageTier.hydrate(f.store, offer.snapshotId);
    try {
      await materializeSnapshot(f.store, offer.snapshotId, path.join(f.root, 'fresh'));
      assert.ok((await fs.readFile(path.join(f.root, 'fresh', 'level.dat'))).equals(marker));
    } finally { release(); }
  });
}
