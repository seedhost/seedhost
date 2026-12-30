import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { SeedHostApplication } from '../dist/src/core/application.js';
import { createIdentity } from '../dist/src/core/peer-transport.js';
import { RelayNode } from '../dist/src/core/relay.js';

for (const mode of ['direct', 'park']) test(`${mode}: missing manifest on retry cannot revoke an earlier durable acceptance`, async t => {
  const root = await mkdtemp(path.join(process.env.TMPDIR, 'fenced-'));
  const sender = new SeedHostApplication(path.join(root, 'a'), await createIdentity(), { groupHandbackCheckMs: 0 });
  let approvals = 0;
  const recipient = mode === 'park' ? new RelayNode(path.join(root, 'relay'), await createIdentity(), { log() {} })
    : new SeedHostApplication(path.join(root, 'b'), await createIdentity(), {
        groupHandbackCheckMs: 0, confirmIncomingHandoff: async () => { approvals++; return true; },
      });
  t.after(async () => {
    await sender.close(); await recipient.close(); await rm(root, { recursive: true, force: true, maxRetries: 5 });
  });
  await sender.open(); await recipient.open();
  const source = path.join(root, 'source');
  await mkdir(source); await writeFile(path.join(source, 'world.bin'), 'original');
  await writeFile(path.join(source, 'server.properties'), 'server-port=0\n');
  await sender.importExisting(source, true);
  const pin = recipient.identity.fingerprint;
  const hooks = [];
  if (mode === 'direct') {
    await sender.startPeerListener(); await recipient.startPeerListener();
    await sender.addPeer({ name: 'B', fingerprint: pin, ...(await recipient.getState()).peerEndpoint });
    await recipient.addPeer({ name: 'A', fingerprint: sender.identity.fingerprint, ...(await sender.getState()).peerEndpoint });
    const consider = recipient.considerIncoming.bind(recipient);
    hooks.push(t.mock.method(recipient, 'considerIncoming', async (socket, ...args) => {
      const accepted = await consider(socket, ...args);
      if (accepted) socket.destroy();
      return accepted;
    }));
  } else {
    await recipient.listen({ host: '127.0.0.1', port: 0 });
    await recipient.trust('Owner', sender.identity.fingerprint); await recipient.setOwner(sender.identity.fingerprint);
    await sender.addPeer({ name: 'Relay', fingerprint: pin, ...recipient.endpoint });
    await sender.saveRelay({ fingerprint: pin, parkOnStop: false });
    let connection;
    const receive = recipient.receivePark.bind(recipient), record = recipient.recordParkedHistory.bind(recipient);
    hooks.push(t.mock.method(recipient, 'receivePark', (socket, ...args) => { connection = socket; return receive(socket, ...args); }));
    hooks.push(t.mock.method(recipient, 'recordParkedHistory', (...args) => { connection.destroy(); return record(...args); }));
  }
  const transfer = () => mode === 'park' ? sender.parkAtRelay() : sender.handoff(pin);
  const settle = async () => {
    if (mode === 'park') return recipient.settled();
    for (let i = 0; i < 500; i++) { if (!(await recipient.getState()).busy) return; await delay(10); }
    throw Error('Receiver did not settle');
  };
  await assert.rejects(transfer(), /stays fenced/);
  await settle(); hooks.forEach(h => h.mock.restore());
  const accepted = await recipient.ledger().status(), pending = await sender.ledger().status();
  assert.equal(accepted.state, 'owned'); assert.equal(pending.state, 'offered');
  assert.equal(accepted.acceptedOfferId, pending.offer.id);
  const manifest = path.join(sender.activeServer().storeDir, 'snapshots', `${pending.snapshotId}.json`);
  await rename(manifest, manifest + '.hidden');
  const result = await transfer().catch(error => error);
  await settle();
  const retried = await sender.ledger().status();
  t.diagnostic(`${mode}: ${result?.message ?? 'success'}; sender=${retried.state} recipient=${(await recipient.ledger().status()).state}`);
  assert.equal(retried.state, 'offered');
  assert.equal(retried.offer.id, pending.offer.id);
  assert.match(result.message, /fenced|locked/i);
  await rename(manifest + '.hidden', manifest);
  await transfer(); await settle();
  assert.equal((await sender.ledger().status()).state, 'transferred');
  assert.deepEqual(await recipient.ledger().status(), accepted);
  if (mode === 'direct') {
    assert.equal(approvals, 1);
    assert.equal(await readFile(path.join((await recipient.getState()).server.serverDir, 'world.bin'), 'utf8'), 'original');
  }
});

for (const chosen of [false, true]) test(`interrupted acceptance preserves the verified replica after reopen: ${chosen ? 'chosen folder' : 'default'}`, async t => {
  const root = await mkdtemp(path.join(process.env.TMPDIR, 'ac-'));
  const device = await createIdentity();
  const make = () => new SeedHostApplication(path.join(root, 'b'), device, { groupHandbackCheckMs: 0 });
  let friend = make();
  const owner = new SeedHostApplication(path.join(root, 'a'), await createIdentity(), { groupHandbackCheckMs: 0 });
  const relay = new RelayNode(path.join(root, 'r'), await createIdentity(), { log() {} });
  t.after(async () => {
    await friend.close(); await owner.close(); await relay.close(); await rm(root, { recursive: true, force: true, maxRetries: 5 });
  });
  await relay.open(); await relay.listen({ host: '127.0.0.1', port: 0 });
  await owner.open(); await friend.open();
  const pin = relay.identity.fingerprint;
  await relay.trust('Owner', owner.identity.fingerprint); await relay.setOwner(owner.identity.fingerprint);
  await owner.addPeer({ name: 'Relay', fingerprint: pin, ...relay.endpoint });
  const source = path.join(root, 's'), destination = path.join(root, 'd');
  await mkdir(source); await mkdir(destination);
  await writeFile(path.join(source, 'world.bin'), 'A-saved');
  await writeFile(path.join(source, 'server.properties'), 'server-port=0\n');
  await owner.importExisting(source, true);
  await owner.saveRelay({ fingerprint: pin, parkOnStop: false });
  await friend.joinHostingGroup({ code: (await owner.createInvite()).code, name: 'Friend' });
  await owner.parkAtRelay(); await relay.settled();
  const current = await relay.custody();
  const persist = friend.persist.bind(friend);
  let fault = 0;
  const hook = t.mock.method(friend, 'persist', async () => {
    if (!fault && friend.activeServer()?.installPending && friend.saved.activation === null &&
        (await friend.ledger().statusOrNull())?.state === 'owned') {
      fault++;
      throw Error('fixture: interrupted state write after durable acceptance');
    }
    return persist();
  });
  const outcome = await friend.claimPendingGroup(pin, { location: chosen ? destination : null }).catch(error => error);
  hook.mock.restore(); await relay.settled();
  assert.equal(fault, 1, outcome?.message);
  assert.match(outcome.message, /interrupted state write/);
  const accepted = await friend.ledger().status();
  assert.equal(accepted.state, 'owned'); assert.equal(accepted.snapshotId, current.snapshotId);
  const pending = await relay.custody();
  assert.equal(pending.state, 'offered'); assert.equal(pending.pendingTarget, device.fingerprint);
  const { storeDir } = friend.activeServer();
  const hasManifest = await access(path.join(storeDir, 'snapshots', `${current.snapshotId}.json`)).then(() => true, () => false);
  await friend.close(); friend = make(); await friend.open();
  const install = await friend.finishPendingInstall().catch(error => error);
  const retry = await friend.claimFromRelay().catch(error => error); await relay.settled();
  t.diagnostic(`chosen=${chosen} accepted=${accepted.state} manifest=${hasManifest} install=${install?.message ?? 'ok'} retry=${retry?.message ?? 'ok'} relay=${(await relay.custody()).state}`);
  assert.equal(hasManifest, true);
  assert.equal(install, undefined); assert.equal(retry, undefined);
  assert.equal((await relay.custody()).owner, device.fingerprint);
  assert.deepEqual(await friend.ledger().status(), accepted);
  assert.equal(await readFile(path.join(friend.activeServer().serverDir, 'world.bin'), 'utf8'), 'A-saved');
});

test('an old Park acknowledgement cannot mark revision A as latest after a friend saved B', async t => {
  const root = await mkdtemp(path.join(process.env.TMPDIR, 'ac-'));
  const device = await createIdentity();
  const make = () => new SeedHostApplication(path.join(root, 'b'), device, { groupHandbackCheckMs: 0 });
  const friend = make();
  const owner = new SeedHostApplication(path.join(root, 'a'), await createIdentity(), { groupHandbackCheckMs: 0 });
  const relay = new RelayNode(path.join(root, 'r'), await createIdentity(), { log() {} });
  t.after(async () => {
    await friend.close(); await owner.close(); await relay.close(); await rm(root, { recursive: true, force: true, maxRetries: 5 });
  });
  await relay.open(); await relay.listen({ host: '127.0.0.1', port: 0 });
  await owner.open(); await friend.open();
  const pin = relay.identity.fingerprint;
  await relay.trust('Owner', owner.identity.fingerprint); await relay.setOwner(owner.identity.fingerprint);
  await owner.addPeer({ name: 'Relay', fingerprint: pin, ...relay.endpoint });
  const source = path.join(root, 's');
  await mkdir(source);
  await writeFile(path.join(source, 'world.bin'), 'A-saved');
  await writeFile(path.join(source, 'server.properties'), 'server-port=0\n');
  await owner.importExisting(source, true);
  await owner.saveRelay({ fingerprint: pin, parkOnStop: false });
  await friend.joinHostingGroup({ code: (await owner.createInvite()).code, name: 'Friend' });
  let connection;
  const receive = relay.receivePark.bind(relay), record = relay.recordParkedHistory.bind(relay);
  const capture = t.mock.method(relay, 'receivePark', (socket, ...args) => { connection = socket; return receive(socket, ...args); });
  const disconnect = t.mock.method(relay, 'recordParkedHistory', (...args) => { connection.destroy(); return record(...args); });
  await assert.rejects(owner.parkAtRelay(), /stays fenced/); await relay.settled();
  capture.mock.restore(); disconnect.mock.restore();
  assert.equal((await owner.ledger().status()).state, 'offered');
  await friend.claimPendingGroup(pin); await relay.settled();
  await writeFile(path.join(friend.activeServer().serverDir, 'world.bin'), 'B-saved');
  await friend.parkAtRelay(); await relay.settled();
  const newest = await owner.checkRelay();
  const before = (await owner.getState()).server.groupCopy;
  assert.equal(before, 'behind');
  await owner.reconcileGroupHandbacks(); await relay.settled();
  assert.equal((await owner.ledger().status()).state, 'transferred');
  const after = (await owner.getState()).server;
  assert.notEqual(after.snapshotId, newest.snapshotId);
  assert.equal((await relay.custody()).snapshotId, newest.snapshotId);
  assert.equal(await readFile(path.join(after.serverDir, 'world.bin'), 'utf8'), 'A-saved');
  await owner.groupHostingOverview();
  const polled = (await owner.getState()).server.groupCopy;
  t.diagnostic(`before=${before}, after retry=${after.groupCopy}, after next overview=${polled}`);
  assert.equal(polled, 'behind');
  assert.equal(after.groupCopy, 'behind');
});

// A full drive can reject the candidate and its rollback. The error must reach the sender
// rather than hanging on a promise that can no longer be answered.
for (const kind of ['direct', 'group']) test(`${kind} handoff rejects promptly even when both journal writes fail`, async t => {
  const root = await mkdtemp(path.join(process.env.TMPDIR, 'claim-disk-'));
  const app = new SeedHostApplication(root, await createIdentity(), { groupHandbackCheckMs: 0 });
  t.after(async () => { await app.close(); await rm(root, { recursive: true, force: true, maxRetries: 5 }); });
  await app.open();
  const device = (await createIdentity()).fingerprint;
  await app.operation('receiveSnapshot', async token => {
    const fault = t.mock.method(app, 'persist', async () => { throw Object.assign(new Error('disk full'), { code: 'ENOSPC' }); });
    let finish;
    const settled = new Promise(resolve => { finish = resolve; });
    const snapshot = { id: 'e'.repeat(64), files: [] };
    const offer = { source: device, target: app.identity.fingerprint, snapshotId: snapshot.id };
    const args = kind === 'group' ? { approved: true, appendGroup: { fingerprint: device, parkOnStop: true } } : { approved: true };
    const decision = app.considerIncoming({}, token, snapshot, device, offer, p => { void p.then(finish, finish); }, args);
    const result = await Promise.race([
      decision.catch(e => e),
      settled.then(() => new Promise(resolve => setImmediate(() => resolve('no decision after activation ended')))),
    ]);
    assert.equal(fault.mock.callCount(), 2);
    fault.mock.restore();
    assert.equal(app.activeServer(), null);
    assert.equal(result?.code, 'ENOSPC', String(result));
  });
});
