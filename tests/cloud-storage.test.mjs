import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { readdir, readFile, writeFile, mkdtemp, rm } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { LocalDiskObjectStore } from '../dist/src/premium/storage.js';
import { relayKeepOnlineRequest, relayKeepOnlineApprove, receiveGroupHome, finishHomeMove } from '../dist/src/core/keep-online.js';
import { fixture, eventually, vault } from './cloud-fixture.mjs';

// R2 as the main store for worlds resting in SeedHost Cloud (docs/cloud-groups.md). A disk-backed stand-in for R2
// that can fail or be corrupted on demand; relays, ledgers and transfers are real.
async function fakeR2(t) {
  const dir = await mkdtemp(path.join(process.env.TMPDIR, 'fake-r2-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5 }));
  const disk = new LocalDiskObjectStore(dir);
  const r2 = { failing: false, puts: 0, gets: 0, dir,
    keys: async (prefix) => { const out = []; const walk = async (d, rel) => { for (const e of await readdir(d, { withFileTypes: true }).catch(() => [])) { const r = rel ? `${rel}/${e.name}` : e.name; if (e.isDirectory()) await walk(path.join(d, e.name), r); else out.push(r); } }; await walk(dir, ''); return out.filter(k => k.startsWith(prefix)); } };
  const guard = () => { if (r2.failing) throw new Error('R2 is unreachable (test)'); };
  r2.putFile = async (k, f, d) => { guard(); r2.puts++; return disk.putFile(k, f, d); };
  r2.putObject = async (k, b, c) => { guard(); r2.puts++; return disk.putObject(k, b, c); };
  r2.openStream = async (k) => { guard(); r2.gets++; return disk.openStream(k); };
  r2.getObject = async (k) => { guard(); r2.gets++; return disk.getObject(k); };
  r2.deleteObject = async (k) => { guard(); return disk.deleteObject(k); };
  return r2;
}
const objectsIn = async (dir) => (await readdir(path.join(dir, 'store', 'objects')).catch(() => [])).filter(n => /^[a-f0-9]{64}$/.test(n));

test('a world resting in SeedHost Cloud is copied to R2, and evicted files come back verified when a friend starts', async (t) => {
  const r2 = await fakeR2(t);
  const f = await fixture(t, { objectStore: r2, quotaFor: () => 15 * 1024 ** 3 });
  const { cloud } = await f.openCloud();
  const { group } = await f.takeOver(cloud);
  await cloud.flushUploads();
  const stored = await r2.keys(`groups/${group}/objects/`);
  assert.ok(stored.length >= 3, 'every file of the current world is in R2');
  const [view] = await cloud.groups();
  assert.equal(view.pendingUpload, false);
  assert.ok(view.cloudBytes > 0);
  const freed = await cloud.evictAll();
  assert.ok(freed > 0, 'the server\'s disk is only a cache');
  const root = (await cloud.groups())[0].root;
  assert.equal((await objectsIn(root)).length, 0);
  await f.friend.startGroup(f.peer.fingerprint, true);
  const dir = (await f.friend.getState()).server.serverDir;
  assert.equal(await readFile(path.join(dir, 'world.bin'), 'utf8'), 'the owner built a castle');
  await writeFile(path.join(dir, 'world.bin'), 'pugsy added a moat');
  await f.friend.stopServer();
  await cloud.flushUploads();
  const after = (await cloud.groups())[0];
  assert.equal(after.custody, 'owned');
  assert.equal(after.revisions, 2, 'R2 keeps the older revision while it fits the plan');
});

test('a world bigger than the owner\'s plan is not taken: it stays on the host\'s PC until it fits', async (t) => {
  const r2 = await fakeR2(t);
  let quota = 15 * 1024 ** 3;
  const f = await fixture(t, { objectStore: r2, quotaFor: () => quota });
  const { cloud } = await f.openCloud();
  await f.takeOver(cloud);
  await f.friend.startGroup(f.peer.fingerprint, true);
  const dir = (await f.friend.getState()).server.serverDir;
  await writeFile(path.join(dir, 'big.bin'), Buffer.alloc(64 * 1024, 7));
  quota = 32 * 1024;
  await f.friend.stopServer().catch(() => {});
  const state = (await f.friend.getState()).server;
  assert.equal(state.ownership.state, 'owned', 'the friend\'s PC keeps the world');
  const [view] = await cloud.groups();
  assert.match(view.problem ?? '', /Cloud Sync plan/);
  assert.notEqual(view.custody, 'owned');
  quota = 15 * 1024 ** 3;
  await f.friend.parkAtRelay();
  await cloud.flushUploads();
  assert.equal((await cloud.groups())[0].custody, 'owned');
  assert.equal((await cloud.groups())[0].problem, null);
});

test('R2 drops older revisions to fit the plan, never the current one', async (t) => {
  const r2 = await fakeR2(t);
  let quota = 15 * 1024 ** 3;
  const f = await fixture(t, { objectStore: r2, quotaFor: () => quota });
  const { cloud } = await f.openCloud();
  await f.takeOver(cloud);
  await f.friend.startGroup(f.peer.fingerprint, true);
  const dir = (await f.friend.getState()).server.serverDir;
  await writeFile(path.join(dir, 'big.bin'), Buffer.alloc(40 * 1024, 1));
  await f.friend.stopServer();
  await cloud.flushUploads();
  quota = 60 * 1024; // room for one 40 KiB world, not two different ones
  await f.friend.startGroup(f.peer.fingerprint, true);
  await writeFile(path.join(dir, 'big.bin'), Buffer.alloc(40 * 1024, 2));
  await f.friend.stopServer();
  await cloud.flushUploads();
  const [view] = await cloud.groups();
  assert.equal(view.revisions, 1);
  assert.ok(view.cloudBytes <= quota);
  await cloud.evictAll();
  await f.friend.startGroup(f.peer.fingerprint, true);
  assert.deepEqual(await readFile(path.join((await f.friend.getState()).server.serverDir, 'big.bin')), Buffer.alloc(40 * 1024, 2));
});

test('a damaged file in R2 is never handed to a friend; the world stays safely in the cloud', async (t) => {
  const r2 = await fakeR2(t);
  const f = await fixture(t, { objectStore: r2, quotaFor: () => 15 * 1024 ** 3 });
  const { cloud } = await f.openCloud();
  const { group } = await f.takeOver(cloud);
  await cloud.flushUploads();
  await cloud.evictAll();
  const victims = await r2.keys(`groups/${group}/objects/`);
  const saved = new Map();
  for (const key of victims) { const file = path.join(r2.dir, ...key.split('/')); saved.set(file, await readFile(file)); await writeFile(file, 'bit rot'); }
  await assert.rejects(f.friend.startGroup(f.peer.fingerprint, true));
  assert.equal((await cloud.groups())[0].custody, 'owned', 'the cloud still holds the world');
  for (const [file, data] of saved) await writeFile(file, data);
  await f.friend.startGroup(f.peer.fingerprint, true);
  assert.equal(await readFile(path.join((await f.friend.getState()).server.serverDir, 'world.bin'), 'utf8'), 'the owner built a castle');
});

test('an R2 outage delays the copy but never loses it, across a restart; nothing is evicted before R2 has it', async (t) => {
  const r2 = await fakeR2(t);
  r2.failing = true;
  const f = await fixture(t, { objectStore: r2, quotaFor: () => 15 * 1024 ** 3, uploadRetryMs: 100 });
  let { cloud } = await f.openCloud();
  const { group } = await f.takeOver(cloud);
  await new Promise(r => setTimeout(r, 300));
  assert.equal((await cloud.groups())[0].pendingUpload, true);
  assert.equal(await cloud.evictAll(), 0, 'files R2 does not have yet stay on the server');
  for (const c of f.closers.splice(0)) await c.close();
  r2.failing = false;
  ({ cloud } = await f.openCloud());
  await cloud.flushUploads();
  assert.equal((await cloud.groups())[0].pendingUpload, false);
  assert.ok((await r2.keys(`groups/${group}/objects/`)).length >= 3);
});

test('turning it off moves the group back to the owner\'s PC with the whole world, then SeedHost Cloud lets go', async (t) => {
  const r2 = await fakeR2(t);
  const f = await fixture(t, { objectStore: r2, quotaFor: () => 15 * 1024 ** 3, releaseGraceMs: 0 });
  const { cloud } = await f.openCloud();
  const { group } = await f.takeOver(cloud);
  await cloud.flushUploads();
  assert.ok(await cloud.evictAll() > 0, 'the world is only in R2 when the move back starts');
  const peer = { fingerprint: group, ...cloud.endpointOf(group) };
  // "Move to this PC" on the owner's PC: the same verified home move, in the other direction.
  await relayKeepOnlineRequest(f.owner.identity, peer, 'address');
  await relayKeepOnlineApprove(f.owner.identity, peer, f.owner.identity.fingerprint, true);
  const received = await receiveGroupHome(f.owner.identity, peer, path.join(f.root, 'back-home'), vault);
  assert.equal(await finishHomeMove(f.owner.identity, received.root), 'serving');
  // Every file of every stored revision arrived intact; the castle is there.
  const store = path.join(received.root, 'store');
  const manifests = (await readdir(path.join(store, 'snapshots'))).filter(n => n.endsWith('.json'));
  assert.ok(manifests.length >= 1);
  let castle = false;
  for (const name of manifests) {
    const manifest = JSON.parse(await readFile(path.join(store, 'snapshots', name), 'utf8'));
    for (const file of manifest.files) {
      const data = await readFile(path.join(store, 'objects', file.hash));
      assert.equal(createHash('sha256').update(data).digest('hex'), file.hash);
      if (file.path === 'world.bin' && data.toString() === 'the owner built a castle') castle = true;
    }
  }
  assert.ok(castle);
  await eventually(async () => (await cloud.groups()).length === 0, 'SeedHost Cloud let go of the group');
  assert.equal(cloud.resolve('moss-island'), null, 'the address stops');
  // The group leaves the list as soon as the move commits; its record stays until the R2 delete finishes.
  await eventually(async () => (await r2.keys(`groups/${group}/`)).length === 0, 'the R2 copy is deleted once the owner has the group');
});

test('when Cloud Sync ends, parks are declined with a plain reason and the world stays with whoever played', async (t) => {
  const r2 = await fakeR2(t);
  let quota = 15 * 1024 ** 3;
  const f = await fixture(t, { objectStore: r2, quotaFor: () => quota });
  const { cloud } = await f.openCloud();
  await f.takeOver(cloud);
  await f.friend.startGroup(f.peer.fingerprint, true);
  quota = 0;
  await f.friend.stopServer().catch(() => {});
  assert.equal((await f.friend.getState()).server.ownership.state, 'owned');
  const [view] = await cloud.groups();
  assert.match(view.problem, /Cloud Sync is not active/);
  assert.match(view.problem, /move the group back/i);
});

test('a group released by a move back is not served again after a restart; its R2 copy is kept until the grace ends', async (t) => {
  const r2 = await fakeR2(t);
  const f = await fixture(t, { objectStore: r2, quotaFor: () => 15 * 1024 ** 3, releaseGraceMs: 60 * 60 * 1000 });
  let { cloud } = await f.openCloud();
  const { group } = await f.takeOver(cloud);
  await cloud.flushUploads();
  const peer = { fingerprint: group, ...cloud.endpointOf(group) };
  await relayKeepOnlineRequest(f.owner.identity, peer, 'address');
  await relayKeepOnlineApprove(f.owner.identity, peer, f.owner.identity.fingerprint, true);
  const received = await receiveGroupHome(f.owner.identity, peer, path.join(f.root, 'back-home'), vault);
  assert.equal(await finishHomeMove(f.owner.identity, received.root), 'serving');
  await eventually(async () => (await cloud.groups()).length === 0, 'released');
  assert.ok((await r2.keys(`groups/${group}/`)).length > 0, 'kept during the grace period');
  for (const c of f.closers.splice(0)) await c.close();
  ({ cloud } = await f.openCloud());
  assert.equal(cloud.resolve('moss-island'), null);
  assert.equal((await cloud.groups()).length, 0);
  assert.equal(cloud.suggestLabel('moss island'), 'moss-island', 'the name is free again');
});

test('while the owner\'s plan is paused or ended (quota 0), R2 never drops any revision', async (t) => {
  // A dispute can pause Premium between the relay admitting a revision and its upload finishing; the owner chose
  // "worlds are always kept", so retention must not shrink history to fit a zero quota.
  const { GroupStorage } = await import('../dist/src/cloud/group-storage.js');
  const { createSnapshot } = await import('../dist/src/core/snapshots.js');
  const r2 = await fakeR2(t);
  const dir = await mkdtemp(path.join(process.env.TMPDIR, 'paused-tier-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5 }));
  const src = path.join(dir, 'src'), store = path.join(dir, 'store'), tier = path.join(dir, 'tier');
  const { mkdir } = await import('node:fs/promises');
  await mkdir(src); await mkdir(store); await mkdir(tier);
  let quota = 15 * 1024 ** 3;
  const storage = new GroupStorage({ objectStore: r2, prefix: 'groups/g/', dir: tier, quota: () => quota });
  await storage.open(store);
  let parent = null;
  for (const text of ['one', 'two']) {
    await writeFile(path.join(src, 'world.bin'), text.repeat(1000));
    parent = (await createSnapshot(src, store, parent)).id;
    storage.committed(store, parent);
    await storage.flush();
  }
  assert.equal(storage.revisions, 2);
  quota = 0;
  await writeFile(path.join(src, 'world.bin'), 'three'.repeat(1000));
  storage.committed(store, (await createSnapshot(src, store, parent)).id);
  await storage.flush();
  assert.equal(storage.revisions, 3, 'nothing is deleted while the plan is paused');
  await storage.close();
});
