import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createIdentity } from '../dist/src/core/peer-transport.js';
import { SeedHostApplication } from '../dist/src/core/application.js';
import { RelayNode } from '../dist/src/core/relay.js';
import { AlwaysOnRunner } from '../dist/src/core/keep-online.js';

// A group world never gets stuck: not on a damaged file one PC still has a good copy of, not on a hand-off the other
// side refused, and an always-on PC doesn't restart a crashing world for ever. Real relay, ledgers and transfers;
// stand-in server processes (not Minecraft).
const server = (...more) => ({ executable: process.execPath, args: [path.resolve('tools/fake-java-server.mjs'), '--lifetime-ms=60000', ...more] });
const bytes = Buffer.alloc(300_000, 7), hash = createHash('sha256').update(bytes).digest('hex');

async function group(t, { park = true } = {}) {
  const root = await mkdtemp(path.join(process.env.TMPDIR, 'group-selfheal-')), f = { root, launch: server() };
  const relay = new RelayNode(path.join(root, 'relay'), await createIdentity(), { log() {}, name: 'Friends' }), apps = [];
  const make = async (name) => { const app = new SeedHostApplication(path.join(root, name), await createIdentity(), { resolveGroupLaunchProfile: async () => f.launch, groupHandbackCheckMs: 0 }); apps.push(app); await app.open(); return app; };
  const owner = await make('owner'), friend = await make('friend');
  t.after(async () => { for (const app of apps) await app.close().catch(() => {}); await relay.close(); await rm(root, { recursive: true, force: true, maxRetries: 5 }); });
  await relay.open(); await relay.listen();
  await relay.trust('Owner', owner.identity.fingerprint); await relay.setOwner(owner.identity.fingerprint);
  await owner.addPeer({ name: relay.name, fingerprint: relay.identity.fingerprint, ...relay.endpoint });
  const source = path.join(root, 'source'); await mkdir(source);
  for (const [name, data] of Object.entries({ 'world.bin': 'day 1', 'big.bin': bytes, 'eula.txt': 'eula=true\n', 'server.properties': 'server-port=0\n' })) await writeFile(path.join(source, name), data);
  await owner.importExisting(source, true);
  await owner.saveRelay({ fingerprint: relay.identity.fingerprint, parkOnStop: false });
  await friend.joinHostingGroup({ code: (await owner.createInvite()).code, name: 'moe' });
  if (park) { await owner.parkAtRelay(); await relay.settled(); }
  const pin = relay.identity.fingerprint, local = async (app) => (await app.getState()).server;
  return Object.assign(f, { relay, owner, friend, pin, local, start: (app) => app.startGroup(pin, true) });
}
const damage = async (store) => { const file = path.join(store, 'objects', hash); await chmod(file, 0o666); await writeFile(file, Buffer.alloc(bytes.length)); };

test('a damaged file on the always-on PC is replaced by a member’s good copy', async (t) => {
  const f = await group(t);
  await f.start(f.friend); await f.friend.stopServer();
  await damage(path.join(f.root, 'relay', 'store'));
  await writeFile(path.join((await f.local(f.owner)).serverDir, 'world.bin'), 'unused');
  // The friend holds the same revision, so nothing has to come from the damaged store until the friend hands back.
  await f.start(f.friend);
  await writeFile(path.join((await f.local(f.friend)).serverDir, 'world.bin'), 'day 2');
  await f.friend.stopServer(); await f.relay.settled();
  await f.start(f.owner);
  const { serverDir } = await f.local(f.owner);
  assert.equal(await readFile(path.join(serverDir, 'world.bin'), 'utf8'), 'day 2');
  assert.ok(bytes.equals(await readFile(path.join(serverDir, 'big.bin'))));
  assert.ok((await readdir(path.join(f.root, 'relay', 'store', 'damaged'))).some((name) => name.startsWith(hash)), 'the damaged file is kept aside');
  await f.owner.stopServer();
});

test('a damaged file on a member’s PC is replaced by the group’s good copy', async (t) => {
  const f = await group(t);
  await f.start(f.friend); await f.friend.stopServer();
  await f.start(f.owner); await writeFile(path.join((await f.local(f.owner)).serverDir, 'world.bin'), 'day 2'); await f.owner.stopServer();
  await damage((await f.local(f.friend)).storeDir);
  await f.start(f.friend);
  const { serverDir } = await f.local(f.friend);
  assert.ok(bytes.equals(await readFile(path.join(serverDir, 'big.bin'))));
  assert.equal(await readFile(path.join(serverDir, 'world.bin'), 'utf8'), 'day 2');
  await f.friend.stopServer();
});

test('a damaged backup file on the sending PC is made again from its world, and the hand-off goes through', async (t) => {
  const f = await group(t, { park: false });
  await damage((await f.local(f.owner)).storeDir);
  await f.owner.parkAtRelay(); await f.relay.settled();
  await f.start(f.friend);
  assert.ok(bytes.equals(await readFile(path.join((await f.local(f.friend)).serverDir, 'big.bin'))));
  await f.friend.stopServer();
});

test('a first hand-off the group can’t take leaves the world with its owner, not locked', async (t) => {
  const f = await group(t, { park: false });
  const { storeDir, serverDir } = await f.local(f.owner);
  // Unsendable for good: the backup's copy is damaged and the world's own file is gone while the hand-off runs.
  const send = f.owner.ledger.bind(f.owner);
  f.owner.ledger = () => { const ledger = send(), prepare = ledger.prepareTransfer.bind(ledger); ledger.prepareTransfer = async (...args) => { const offer = await prepare(...args); await rm(path.join(storeDir, 'snapshots', `${offer.snapshotId}.json`)); return offer; }; return ledger; };
  await assert.rejects(f.owner.parkAtRelay(), /still on this PC/i);
  f.owner.ledger = send;
  assert.equal((await f.local(f.owner)).ownership.state, 'owned');
  await writeFile(path.join(serverDir, 'world.bin'), 'fixed');
  await f.owner.parkAtRelay(); await f.relay.settled();
  await f.start(f.friend);
  assert.equal(await readFile(path.join((await f.local(f.friend)).serverDir, 'world.bin'), 'utf8'), 'fixed');
  await f.friend.stopServer();
});

test('an always-on PC slows down on a world that keeps crashing, says so, and starts fresh once someone else hosted it', async (t) => {
  const f = await group(t);
  await f.relay.setAlwaysOn(f.owner.identity.fingerprint, 'server');
  let now = 1_000_000_000_000;
  const runner = new AlwaysOnRunner(f.owner, f.relay, { settleMs: 0, now: () => now });
  t.after(() => runner.stop());
  f.launch = { executable: process.execPath, args: [path.resolve('tools/fake-java-server.mjs'), '--lifetime-ms=150', '--exit-code=1'] };
  const gone = async () => { while ((await f.owner.getState()).server.processAlive || (await f.owner.getState()).busy) await new Promise((r) => setTimeout(r, 25)); await f.owner.recoverStopped(true).catch(() => {}); await f.owner.parkAtRelay().catch(() => {}); };
  let starts = 0;
  for (let i = 0; i < 40; i++) { if (await runner.tick() === 'started') { starts++; await gone(); } now += 15_000; } // Ten minutes.
  assert.ok(starts >= 3 && starts <= 7, `${starts} starts in ten minutes`);
  assert.match(runner.lastError, /crash/i);
  assert.match(runner.lastError, /try again/i);
  f.launch = server();
  await f.start(f.friend);
  assert.equal(await runner.tick(), 'someone-else');
  await f.friend.stopServer(); await f.relay.settled();
  assert.equal(await runner.tick(), 'started', 'no waiting left');
  assert.equal(runner.lastError, null);
  await f.owner.stopServer();
});

test('a group world that can’t start any more is brought back from a backup, and shared again', async (t) => {
  const f = await group(t);
  await f.start(f.owner);
  await writeFile(path.join((await f.local(f.owner)).serverDir, 'world.bin'), 'cut off by a crash');
  await f.owner.stopServer(); await f.relay.settled();
  assert.equal((await f.local(f.owner)).ownership.state, 'transferred', 'it rests with the group, as after every Stop');
  const good = [];
  for (const row of await f.owner.listSnapshots()) if (!row.current) good.push(row.id);
  await f.owner.restoreSnapshot(good.at(-1));
  await f.relay.settled();
  assert.equal((await f.local(f.owner)).ownership.state, 'transferred', 'given back to the group');
  await f.start(f.friend);
  assert.equal(await readFile(path.join((await f.local(f.friend)).serverDir, 'world.bin'), 'utf8'), 'day 1');
  // While somebody plays, and for members the owner hasn't allowed to reset the world, nothing changes.
  await assert.rejects(f.owner.restoreSnapshot(good.at(-1)), /hosting/i);
  await f.friend.stopServer(); await f.relay.settled();
  const theirs = (await f.friend.listSnapshots())[0].id;
  await assert.rejects(f.friend.restoreSnapshot(theirs), /owner/i);
  assert.equal((await f.local(f.friend)).ownership.state, 'transferred');
});
