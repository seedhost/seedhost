import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';
import { SeedHostApplication } from '../dist/src/core/application.js';
import { createIdentity } from '../dist/src/core/peer-transport.js';
import { RelayNode } from '../dist/src/core/relay.js';
import { materializeSnapshot } from '../dist/src/core/snapshots.js';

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
  const b = direct ? new SeedHostApplication(path.join(root, 'b'), await createIdentity(), {
    ...options, confirmIncomingHandoff: async () => { approvals++; return true; },
  }) : new RelayNode(path.join(root, 'b'), await createIdentity(), { log() {} });
  const wait = () => direct ? idle(b) : b.settled();
  t.after(async () => {
    await wait(); await a.close(); await b.close();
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
  return { root, a, b, wait, transfer, remote, store, source, approvals: () => approvals };
}

function loseAck(t, b, direct) {
  const method = direct ? 'considerIncoming' : 'receivePark';
  const receive = b[method].bind(b);
  let socket;
  const hook = t.mock.method(b, method, async (connection, ...args) => {
    socket = connection;
    const result = await receive(connection, ...args);
    if (direct && result) connection.destroy();
    return result;
  });
  const record = direct ? null : b.recordParkedHistory.bind(b);
  const after = direct ? null : t.mock.method(b, 'recordParkedHistory', (...args) => {
    socket.destroy();
    return record(...args);
  });
  return () => { after?.mock.restore(); hook.mock.restore(); };
}

for (const direct of [true, false]) for (const fault of ['flush', 'publication']) {
  test(`${direct ? 'Direct' : 'Park'}: same-size bad ${fault} before ownership, then lost ACK, then exact retry`, async t => {
    const f = await fixture(t, direct);
    const file = path.join(f.store, 'objects', digest);
    const open = fs.open, link = fs.link;
    let hits = 0;
    const isStage = name => name.startsWith(f.store + path.sep + '.transfer-') && path.basename(name) === digest;
    fs.open = async (name, ...args) => {
      const handle = await open(name, ...args);
      if (fault === 'flush' && isStage(String(name)) && args[0] === 'wx') {
        const sync = handle.sync.bind(handle);
        handle.sync = async () => { hits++; await handle.write(Buffer.from('X'), 0, 1, 0); await sync(); };
      }
      return handle;
    };
    fs.link = async (from, to) => {
      await link(from, to);
      if (fault === 'publication' && isStage(from) && to === file) {
        hits++;
        const handle = await open(to, 'r+');
        try { await handle.write(Buffer.from('Y'), 0, 1, 1); await handle.sync(); }
        finally { await handle.close(); }
      }
    };
    syncBuiltinESMExports();
    let result;
    try { result = await f.transfer().catch(error => error); await f.wait(); }
    finally { fs.open = open; fs.link = link; syncBuiltinESMExports(); }
    assert.equal(hits, 1);
    const first = await f.a.ledger().status();
    const received = await f.remote();
    const fresh = path.join(f.root, 'restore');
    const readback = await materializeSnapshot(f.store, first.snapshotId, fresh).then(() => 'ok', e => e.code || e.message);
    t.diagnostic(`precommit: sender=${first.state}, receiver=${received?.state ?? 'none'}, ACK=${!result}, restore=${readback}`);
    assert.ok(result instanceof Error);
    assert.equal(first.state, 'offered');
    assert.ok(!received);
    assert.equal(f.approvals(), 0);
    assert.equal(readback, 'ENOENT');
    const restore = loseAck(t, f.b, direct);
    try { await assert.rejects(f.transfer(), /fenced/); await f.wait(); }
    finally { restore(); }
    assert.deepEqual((await f.a.ledger().status()).offer, first.offer);
    const accepted = await f.b.ledger().status();
    assert.equal(accepted.state, 'owned');
    assert.equal(accepted.acceptedOfferId, first.offer.id);
    assert.equal(accepted.snapshotId, first.snapshotId);
    await f.transfer(); await f.wait();
    assert.equal((await f.a.ledger().status()).state, 'transferred');
    assert.deepEqual(await f.b.ledger().status(), accepted);
    assert.equal(f.approvals(), direct ? 1 : 0);
    await materializeSnapshot(f.store, accepted.snapshotId, fresh);
    assert.ok((await fs.readFile(path.join(fresh, 'level.dat'))).equals(marker));
    if (direct) assert.ok((await fs.readFile(path.join(f.b.activeServer().serverDir, 'level.dat'))).equals(marker));
    assert.ok((await fs.readFile(path.join(f.source, 'level.dat'))).equals(marker));
  });
}

test('Published object workers drain before failed transfer removes staging; retry keeps the exact offer', async t => {
  const f = await fixture(t, false);
  const link = fs.link, rm = fs.rm;
  const held = Promise.withResolvers(), failed = Promise.withResolvers(), release = Promise.withResolvers();
  let active = false, cleanupWhileWriting = false, linked = 0;
  fs.link = async (from, to) => {
    if (path.dirname(to) !== path.join(f.store, 'objects')) return link(from, to);
    const n = ++linked;
    if (n === 1) {
      active = true;
      held.resolve();
      try { await release.promise; return await link(from, to); }
      finally { active = false; }
    }
    if (n === 2) {
      await held.promise;
      failed.resolve();
      throw Object.assign(new Error('interrupted publication'), { code: 'EIO' });
    }
    return link(from, to);
  };
  fs.rm = async (name, ...args) => {
    if (active && path.dirname(name) === f.store && path.basename(name).startsWith('.transfer-')) cleanupWhileWriting = true;
    return rm(name, ...args);
  };
  syncBuiltinESMExports();
  try {
    const job = f.transfer().catch(error => error);
    await Promise.race([failed.promise, job.then(() => { throw new Error('missed publication'); })]);
    // Allow the receiver to react to one failed worker with another still in the filesystem.
    await Promise.race([job.then(() => f.wait()), delay(120)]);
    release.resolve();
    const result = await job;
    await f.wait();
    assert.match(result.message, /interrupted publication|fenced/i);
    assert.equal(cleanupWhileWriting, false);
  } finally { release.resolve(); fs.link = link; fs.rm = rm; syncBuiltinESMExports(); }
  assert.ok(!(await f.remote()));
  const offer = (await f.a.ledger().status()).offer;
  await f.transfer(); await f.wait();
  assert.equal((await f.b.ledger().status()).acceptedOfferId, offer.id);
  assert.equal((await fs.readdir(f.store)).some(n => n.startsWith('.transfer-')), false);
});

test('An existing verified object changed during a delta transfer is checked again before ownership', async t => {
  const f = await fixture(t, false);
  const objects = path.join(f.store, 'objects'), existing = path.join(objects, digest);
  await fs.mkdir(objects, { recursive: true });
  await fs.writeFile(existing, marker);
  const priorTime = new Date(Date.now() - 60_000);
  await fs.utimes(existing, priorTime, priorTime);
  const link = fs.link;
  let changed = false;
  fs.link = async (from, to) => {
    if (!changed && path.dirname(to) === objects && from.includes('.transfer-')) {
      changed = true;
      await fs.writeFile(existing, Buffer.alloc(marker.length, 66));
    }
    return link(from, to);
  };
  syncBuiltinESMExports();
  try { await assert.rejects(f.transfer(), /fenced|integrity/i); await f.wait(); }
  finally { fs.link = link; syncBuiltinESMExports(); }
  assert.ok(changed);
  assert.ok(!(await f.remote()));
  const offer = (await f.a.ledger().status()).offer;
  await f.transfer(); await f.wait();
  assert.equal((await f.b.ledger().status()).acceptedOfferId, offer.id);
  const dest = path.join(f.root, 'fresh');
  await materializeSnapshot(f.store, offer.snapshotId, dest);
  assert.ok((await fs.readFile(path.join(dest, 'level.dat'))).equals(marker));
});
for (const direct of [true, false]) {
  test(`${direct ? 'Direct' : 'Park'}: lost ACK with a damaged receiver manifest can be retried without a second acceptance`, async t => {
    const f = await fixture(t, direct);
    const restore = loseAck(t, f.b, direct);
    try { await assert.rejects(f.transfer(), /fenced/); await f.wait(); }
    finally { restore(); }
    const receipt = await f.b.ledger().status();
    const original = await f.a.ledger().status();
    assert.equal(receipt.acceptedOfferId, original.offer.id);
    const name = `${receipt.snapshotId}.json`;
    const manifest = path.join(f.store, 'snapshots', name);
    await fs.writeFile(manifest, '{truncated');
    const open = fs.open;
    let attempted = false;
    fs.open = async (filename, ...args) => {
      const handle = await open(filename, ...args);
      if (String(filename).startsWith(f.store + path.sep + '.transfer-') && path.basename(filename) === name && args[0] === 'wx') {
        handle.sync = async () => { attempted = true; throw Object.assign(new Error('disk full writing replacement'), { code: 'ENOSPC' }); };
      }
      return handle;
    };
    syncBuiltinESMExports();
    try { await assert.rejects(f.transfer(), /fenced/); await f.wait(); }
    finally { fs.open = open; syncBuiltinESMExports(); }
    assert.ok(attempted);
    assert.equal(await fs.readFile(manifest, 'utf8'), '{truncated');
    // A direct retry now records that a second completion may have been accepted (the fence that keeps an
    // unanswered offer from being withdrawn while the other PC could hold the world). Nothing else may change.
    if (direct) assert.equal(original.checkoutCompletions, 1);
    assert.deepEqual(await f.a.ledger().status(), direct ? { ...original, checkoutCompletions: 2 } : original);
    assert.deepEqual(await f.b.ledger().status(), receipt);
    await f.transfer(); await f.wait();
    const damaged = path.join(f.store, 'damaged');
    const evidence = (await fs.readdir(damaged)).filter(n => n.startsWith(name + '.'));
    assert.equal(evidence.length, 1);
    assert.equal(await fs.readFile(path.join(damaged, evidence[0]), 'utf8'), '{truncated');
    assert.equal((await f.a.ledger().status()).state, 'transferred');
    assert.deepEqual(await f.b.ledger().status(), receipt);
    assert.equal(f.approvals(), direct ? 1 : 0);
    const dest = path.join(f.root, 'fresh');
    await materializeSnapshot(f.store, receipt.snapshotId, dest);
    assert.ok((await fs.readFile(path.join(dest, 'level.dat'))).equals(marker));
  });
}

test('A failed object handle stat closes the file, keeps the transfer fenced and allows retry', async t => {
  const f = await fixture(t, true);
  const file = path.join(f.store, 'objects', digest);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, marker);
  let seen;
  const open = fs.open;
  fs.open = async (name, ...args) => {
    const handle = await open(name, ...args);
    if (name === file && !seen) {
      seen = handle;
      handle.stat = async () => { throw Object.assign(new Error('receiver object unavailable'), { code: 'EIO' }); };
    }
    return handle;
  };
  syncBuiltinESMExports();
  try {
    await assert.rejects(f.transfer(), /fenced/); await f.wait();
    assert.ok(seen);
    assert.equal(seen.fd, -1, 'receiver kept the object open after stat failed');
  } finally {
    if (seen && seen.fd !== -1) await seen.close();
    fs.open = open; syncBuiltinESMExports();
  }
  const offer = (await f.a.ledger().status()).offer;
  await f.transfer(); await f.wait();
  assert.equal((await f.remote()).acceptedOfferId, offer.id);
  assert.ok((await fs.readFile(path.join(f.b.activeServer().serverDir, 'level.dat'))).equals(marker));
});

test('Chosen-drive Claim: bad publish then interrupted acceptance, reconnect to exact checkout after reopen', { timeout: 20000 }, async t => {
  const f = await fixture(t, false);
  const identity = await createIdentity();
  const make = () => new SeedHostApplication(path.join(f.root, 'c'), identity, { groupHandbackCheckMs: 0 });
  let friend = make();
  try {
    await friend.open();
    const local = path.join(f.root, 'local');
    await fs.mkdir(local);
    await fs.writeFile(path.join(local, 'level.dat'), 'unrelated B');
    await friend.importExisting(local, true);
    const unrelated = friend.activeServer(), prior = await friend.ledger().status();
    const drive = path.join(f.root, 'drive');
    await fs.mkdir(drive);
    const pin = f.b.identity.fingerprint;
    await friend.joinHostingGroup({ code: (await f.a.createInvite()).code, name: 'Friend' });
    await f.transfer(); await f.wait();
    const claim = () => friend.claimPendingGroup(pin, { location: drive });
    const link = fs.link;
    let hit = 0;
    fs.link = async (from, to) => {
      await link(from, to);
      if (!hit && to.startsWith(drive + path.sep) && path.basename(to) === digest) {
        hit++;
        await fs.writeFile(to, Buffer.alloc(marker.length, 67));
      }
    };
    syncBuiltinESMExports();
    let error;
    try { error = await claim().catch(e => e); await f.wait(); }
    finally { fs.link = link; syncBuiltinESMExports(); }
    assert.equal(hit, 1);
    const first = await f.b.ledger().status();
    t.diagnostic(`first claim: ${error?.message ?? 'ok'}, relay=${first.state}, receiver entries=${friend.saved.servers.length}`);
    assert.equal(first.state, 'offered');
    assert.equal(first.offer.target, identity.fingerprint);
    assert.equal(friend.saved.servers.length, 1);
    assert.equal(friend.saved.pendingGroups.length, 1);
    assert.deepEqual(await friend.ledger().status(), prior);
    assert.equal(await fs.readFile(path.join(unrelated.serverDir, 'level.dat'), 'utf8'), 'unrelated B');
    const persist = friend.persist.bind(friend);
    let denied = false;
    const hook = t.mock.method(friend, 'persist', async (...args) => {
      if (!denied && friend.activeServer()?.installPending && !friend.saved.activation &&
          (await friend.ledger().statusOrNull())?.acceptedOfferId === first.offer.id) {
        denied = true;
        throw Object.assign(new Error('interrupted acceptance journal'), { code: 'ENOSPC' });
      }
      return persist(...args);
    });
    try { await assert.rejects(claim(), /interrupted acceptance journal/); await f.wait(); }
    finally { hook.mock.restore(); }
    assert.ok(denied);
    const accepted = await friend.ledger().status();
    assert.equal(accepted.state, 'owned');
    assert.equal(accepted.acceptedOfferId, first.offer.id);
    assert.deepEqual((await f.b.ledger().status()).offer, first.offer);
    await friend.close(); friend = make(); await friend.open();
    await friend.finishPendingInstall();
    await friend.claimFromRelay(); await f.wait();
    const current = friend.activeServer();
    assert.ok(current.serverDir.startsWith(drive + path.sep));
    assert.equal((await f.remote()).owner, identity.fingerprint);
    assert.equal((await f.remote()).state, 'transferred');
    assert.deepEqual(await friend.ledger().status(), accepted);
    assert.equal(friend.saved.servers.length, 2);
    assert.equal(friend.saved.pendingGroups.length, 0);
    assert.ok((await fs.readFile(path.join(current.serverDir, 'level.dat'))).equals(marker));
    const dest = path.join(f.root, 'fresh-claim');
    await materializeSnapshot(current.storeDir, accepted.snapshotId, dest);
    assert.ok((await fs.readFile(path.join(dest, 'level.dat'))).equals(marker));
    assert.equal(await fs.readFile(path.join(unrelated.serverDir, 'level.dat'), 'utf8'), 'unrelated B');
    t.diagnostic('exact checkout reconciled; actual install and fresh restore match; unrelated B unchanged');
  } finally { await friend.close(); }
});

test('A rewrite while reading a cached object cannot inherit the stamp of a successfully read version', async t => {
  const f = await fixture(t, false);
  const filename = path.join(f.store, 'objects', digest);
  await fs.mkdir(path.dirname(filename), { recursive: true });
  await fs.writeFile(filename, marker);
  const prior = new Date(Date.now() - 60_000);
  await fs.utimes(filename, prior, prior);
  const open = fs.open;
  let rewritten = false;
  fs.open = async (name, ...args) => {
    const handle = await open(name, ...args);
    if (name === filename && !rewritten) {
      const read = handle.createReadStream.bind(handle);
      handle.createReadStream = opts => {
        const stream = read(opts);
        return (async function* () {
          for await (const bytes of stream) yield bytes;
          await fs.writeFile(filename, Buffer.alloc(marker.length, 70));
          rewritten = true;
        })();
      };
    }
    return handle;
  };
  syncBuiltinESMExports();
  try { await assert.rejects(f.transfer(), /fenced/); await f.wait(); }
  finally { fs.open = open; syncBuiltinESMExports(); }
  assert.ok(rewritten);
  assert.ok(!(await f.remote()));
  const before = await f.a.ledger().status();
  await f.transfer(); await f.wait();
  assert.equal((await f.b.ledger().status()).acceptedOfferId, before.offer.id);
  const dest = path.join(f.root, 'fresh');
  await materializeSnapshot(f.store, before.snapshotId, dest);
  assert.ok((await fs.readFile(path.join(dest, 'level.dat'))).equals(marker));
});
