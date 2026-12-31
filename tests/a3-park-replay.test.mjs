import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { once } from 'node:events';
import { connect, createServer } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { startHostGameGateway } from '../dist/src/core/game-gateway.js';
import { GroupStorage } from '../dist/src/cloud/group-storage.js';
import { SeedHostApplication } from '../dist/src/core/application.js';
import { createIdentity } from '../dist/src/core/peer-transport.js';
import { RelayNode } from '../dist/src/core/relay.js';
import { LocalDiskObjectStore } from '../dist/src/premium/storage.js';

const revisionA = Buffer.alloc(256 * 1024, 0x41);
const revisionB = Buffer.alloc(256 * 1024, 0x42);
const marker = async app => path.join((await app.getState()).server.serverDir, 'world.bin');

async function interruptedPark(t) {
  const root = await mkdtemp(path.join(process.env.TMPDIR, 'park-replay-'));
  const disk = new LocalDiskObjectStore(path.join(root, 'objects'));
  const plan = { bytes: 400 * 1024 }; // Room for either revision, not both.
  const tier = new GroupStorage({ objectStore: disk, prefix: 'groups/g/', dir: path.join(root, 'tier'), quota: () => plan.bytes });
  const relayDir = path.join(root, 'relay');
  const relay = new RelayNode(relayDir, await createIdentity(), { log() {}, storageTier: tier });
  const pin = relay.identity.fingerprint;
  // Drive the exact retry ourselves, without a background retry racing the disconnect.
  const app = async name => new SeedHostApplication(path.join(root, name), await createIdentity(), { groupHandbackCheckMs: 0 });
  const owner = await app('owner'), friend = await app('friend');
  t.after(async () => {
    await friend.close(); await owner.close(); await relay.close(); await tier.close();
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  });
  await tier.open(path.join(relayDir, 'store'));
  await relay.open(); await relay.listen({ host: '127.0.0.1', port: 0 });
  await owner.open(); await friend.open();
  await relay.trust('Owner', owner.identity.fingerprint);
  await relay.setOwner(owner.identity.fingerprint);
  await owner.addPeer({ name: 'Relay', fingerprint: pin, ...relay.endpoint });
  const source = path.join(root, 'original');
  await mkdir(source);
  await writeFile(path.join(source, 'server.properties'), 'server-port=0\n');
  await writeFile(path.join(source, 'world.bin'), revisionA);
  await owner.importExisting(source, true);
  await owner.saveRelay({ fingerprint: pin, parkOnStop: false });
  await friend.joinHostingGroup({ code: (await owner.createInvite()).code, name: 'Friend' });

  // Interrupt the actual TLS connection after durable acceptance, before its acknowledgement.
  const receive = relay.receivePark.bind(relay);
  let connection;
  const hook = t.mock.method(relay, 'receivePark', (socket, ...args) => {
    connection = socket;
    return receive(socket, ...args);
  });
  const committed = tier.committed.bind(tier);
  const drop = t.mock.method(tier, 'committed', (...args) => { committed(...args); connection.destroy(); });
  await assert.rejects(owner.parkAtRelay(), /stays fenced/);
  await relay.settled(); await tier.flush(5000);
  drop.mock.restore(); hook.mock.restore();
  assert.equal(drop.mock.callCount(), 1);
  assert.equal((await owner.ledger().status()).state, 'offered');
  const initial = await relay.custody();
  assert.equal(initial.state, 'owned');
  assert.equal(initial.owner, pin);
  assert.ok(await disk.getObject(`groups/g/snapshots/${initial.snapshotId}.json`));
  return { owner, friend, relay, pin, disk, tier, plan, initial, source };
}

test('a plan lapse after a lost Park acknowledgement must not restore ownership to the sender', async t => {
  const { owner, friend, relay, pin, plan, initial, tier } = await interruptedPark(t);
  plan.bytes = 0;
  const error = await owner.parkAtRelay().catch(err => err);
  await relay.settled();
  const state = await owner.ledger().status();
  t.diagnostic(`retry: ${error?.message ?? 'acknowledged'}; sender=${state.state}, relay=${(await relay.custody()).state}`);
  assert.equal(state.state, 'transferred');
  assert.equal(state.owner, pin);
  assert.equal(error, undefined);
  assert.deepEqual(await relay.custody(), initial);
  assert.equal(tier.problem, null);
  // A genuinely new park is still refused while the plan is inactive.
  await friend.claimPendingGroup(pin); await relay.settled();
  await writeFile(await marker(friend), revisionB);
  await assert.rejects(friend.parkAtRelay(), /declined/);
  assert.match(tier.problem, /not active/);
  assert.equal((await friend.ledger().status()).state, 'owned');
  assert.equal((await relay.custody()).owner, friend.identity.fingerprint);
});

test('a late Park retry cannot evict a friend’s newer cloud revision after the relay cache emptied', async t => {
  const { owner, friend, relay, pin, disk, tier, initial, source } = await interruptedPark(t);
  await friend.claimPendingGroup(pin); await relay.settled();
  assert.ok((await readFile(await marker(friend))).equals(revisionA));
  await writeFile(await marker(friend), revisionB);
  await friend.parkAtRelay(); await relay.settled(); await tier.flush(5000);
  const newest = await relay.custody();
  assert.equal(newest.state, 'owned');
  assert.equal(newest.generation, initial.generation + 2);
  assert.notEqual(newest.snapshotId, initial.snapshotId);
  const manifest = id => disk.getObject(`groups/g/snapshots/${id}.json`);
  assert.ok(await manifest(newest.snapshotId));
  assert.equal(await manifest(initial.snapshotId), null);
  assert.ok(await tier.evict() >= revisionB.length);

  // Owner reconnects after the friend's turn and retries the original, unacknowledged offer.
  await owner.parkAtRelay(); await relay.settled(); await tier.flush(5000);
  assert.deepEqual(await relay.custody(), newest);
  assert.equal((await owner.ledger().status()).state, 'transferred');
  assert.equal((await friend.ledger().status()).state, 'transferred');
  const current = await manifest(newest.snapshotId), stale = await manifest(initial.snapshotId);
  t.diagnostic(`generation=${newest.generation}; cloud current=${!!current}, old=${!!stale}`);
  await owner.claimFromRelay(); await relay.settled();
  assert.ok(current, 'the newest manifest must still be in object storage');
  assert.equal(stale, null, 'a retry is not another commit');
  assert.equal((await relay.custody()).owner, owner.identity.fingerprint);
  assert.equal((await owner.ledger().status()).snapshotId, newest.snapshotId);
  assert.ok((await readFile(await marker(owner))).equals(revisionB));
  assert.ok((await readFile(path.join(source, 'world.bin'))).equals(revisionA));
});

// A loopback responder stands in for the game. Tunnel control, custody and player forwarding are real.
async function checkRoute(t, relay, holder, observer, label) {
  const target = createServer(socket => {
    socket.on('error', () => {});
    socket.once('data', bytes => socket.write(`${label}:${bytes}`));
  });
  const peer = { ...relay.endpoint, fingerprint: relay.identity.fingerprint };
  const held = await holder.ledger().status();
  assert.equal(held.state, 'owned');
  assert.equal((await relay.custody()).owner, holder.identity.fingerprint);
  target.listen(0, '127.0.0.1');
  await once(target, 'listening');
  let gateway, client;
  try {
    gateway = await startHostGameGateway(holder.identity, peer, target.address().port, { expectedRoute: held });
    const end = Date.now() + 10_000;
    let status;
    do {
      status = await observer.checkGameGateway();
      if (status.ready) break;
      await delay(25);
    } while (Date.now() < end);
    assert.equal(status.ready, true, status.detail);
    assert.deepEqual({ host: status.host, port: status.port }, relay.gameEndpoint);
    client = connect(status.port, status.host);
    client.setTimeout(5000, () => client.destroy(Error('gateway timeout')));
    client.write('probe');
    assert.equal(String((await once(client, 'data'))[0]), `${label}:probe`);
    t.diagnostic(`gateway ${status.host}:${status.port} -> ${label}:${target.address().port}, generation ${held.generation}`);
    return status.port;
  } finally {
    client?.destroy();
    await gateway?.close();
    await new Promise(resolve => target.close(resolve));
  }
}

test('a restarted sender reconciles a lost Park acknowledgement; one address follows both holders', async t => {
  const { owner, friend, relay, pin, tier, plan, initial } = await interruptedPark(t);
  await relay.setAlwaysOn(owner.identity.fingerprint, 'address');
  await relay.listenGame({ host: '127.0.0.1', port: 0 });
  await owner.close();
  const reopened = new SeedHostApplication(owner.root, owner.identity, { groupHandbackCheckMs: 0 });
  try {
    await reopened.open();
    plan.bytes = 0;
    await reopened.reconcileGroupHandbacks(); await relay.settled();
    assert.equal((await reopened.ledger().status()).state, 'transferred');
    assert.deepEqual(await relay.custody(), initial);
    plan.bytes = 400 * 1024;
    await friend.claimPendingGroup(pin); await relay.settled();
    assert.ok((await readFile(await marker(friend))).equals(revisionA));
    const address = await checkRoute(t, relay, friend, reopened, 'friend');
    await writeFile(await marker(friend), revisionB);
    await friend.parkAtRelay(); await relay.settled(); await tier.flush(5000);
    assert.equal((await reopened.checkGameGateway()).ready, false);
    assert.equal((await friend.ledger().status()).state, 'transferred');
    await reopened.claimFromRelay(); await relay.settled();
    assert.ok((await readFile(await marker(reopened))).equals(revisionB));
    assert.equal(await checkRoute(t, relay, reopened, friend, 'owner'), address);
  } finally { await reopened.close(); }
});
