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
  const b = direct ? new SeedHostApplication(path.join(root, 'b'), await createIdentity(), {
    ...options, confirmIncomingHandoff: async () => { approvals++; return true; },
  }) : new RelayNode(path.join(root, 'b'), await createIdentity(), { log() {} });
  const wait = () => direct ? idle(b) : b.settled();
  t.after(async () => {
    await wait(); await idle(a);
    await Promise.all([a.close(), b.close()]);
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

const getSaved = async b => JSON.parse(await fs.readFile(path.join(b.root, 'state.json'), 'utf8'));
const verifyDisk = async (f, server) => {
  const dest = path.join(f.root, 'fresh');
  await materializeSnapshot(server.storeDir, server.snapshotId, dest);
  assert.ok((await fs.readFile(path.join(dest, 'level.dat'))).equals(marker));
  assert.ok((await fs.readFile(path.join(server.serverDir, 'level.dat'))).equals(marker));
  assert.ok((await fs.readFile(path.join(f.source, 'level.dat'))).equals(marker));
};

for (const chosen of [false, true]) for (const fault of ['install state', 'lost ACK + bad local replica']) {
  test(`Claim${chosen ? ' chosen' : ' default'}: ${fault}, receiver restart and retry`, { timeout: 60000 }, async t => {
    const f = await fixture(t, false);
    const id = await createIdentity();
    const opts = { groupHandbackCheckMs: 0 };
    const make = () => new SeedHostApplication(path.join(f.root, 'c'), id, opts);
    let friend = make();
    // Close the extra application before fixture cleanup (Node after-hooks run in registration order).
    const close = f.a.close.bind(f.a);
    f.a.close = async () => { await friend.close(); await close(); };
    await friend.open();
    const old = path.join(f.root, 'local-only');
    await fs.mkdir(old); await fs.writeFile(path.join(old, 'level.dat'), 'unrelated local');
    await friend.importExisting(old, true);
    const untouched = friend.activeServer();
    const dest = path.join(f.root, 'drive'); await fs.mkdir(dest);
    const pin = f.b.identity.fingerprint;
    await friend.joinHostingGroup({code:(await f.a.createInvite()).code, name:'Friend'});
    await f.transfer(); await f.wait();
    const revision = (await f.remote()).snapshotId;
    const persist = friend.persist.bind(friend);
    let hit = 0;
    const hook = t.mock.method(friend, 'persist', async (...args) => {
      const active = friend.activeServer();
      if (!hit && active?.snapshotId === revision && !friend.saved.activation &&
          Boolean(active.installPending) === (fault !== 'install state') &&
          (await friend.ledger().statusOrNull())?.state === 'owned') {
        hit++;
        throw Object.assign(new Error('fixture: publication disk full'), { code: 'ENOSPC' });
      }
      return persist(...args);
    });
    const error = await friend.claimPendingGroup(pin, { location: chosen ? dest : null }).catch(error => error);
    hook.mock.restore(); await f.wait();
    assert.equal(hit,1);
    assert.match(error.message, /disk full/);
    const receiver = await friend.ledger().status();
    assert.equal(receiver.state, 'owned');
    const current = friend.activeServer();
    const pathToBlob = path.join(current.storeDir, 'objects', digest);
    const disk = (await getSaved(friend)).servers.find(s => s.id === current.id);
    const pendingBefore = !!current.installPending;
    const relayState = (await f.remote()).state;
    assert.equal(disk.installPending, true);
    if (fault === 'install state') {
      // A retry that reports success must have durably published the completed install.
      await friend.finishPendingInstall();
      const pendingAfter = !!(await getSaved(friend)).servers.find(s => s.id === current.id).installPending;
      t.diagnostic(`relay=${relayState}, memory pending=${pendingBefore}, disk pending after successful retry=${pendingAfter}`);
      await verifyDisk(f, current);
      // A locally edited file after a reported successful retry must not be replaced on restart.
      const localEdit = path.join(current.serverDir, 'notes.txt');
      await fs.writeFile(localEdit, 'after retry');
      await friend.close(); friend = make(); await friend.open(); await friend.finishPendingInstall();
      assert.equal((await friend.ledger().status()).acceptedOfferId, receiver.acceptedOfferId);
      const edit = await fs.readFile(localEdit, 'utf8').catch(() => null);
      t.diagnostic(`post-retry edit at active path after reopen=${edit ?? 'missing'}`);
      assert.equal(edit, 'after retry');
      assert.equal(pendingAfter, false);
    } else {
      assert.equal(relayState, 'offered');
      await friend.close();
      await fs.writeFile(pathToBlob, Buffer.alloc(marker.length, 90));
      friend = make(); await friend.open();
      await assert.rejects(friend.finishPendingInstall(), error => {
        assert.doesNotMatch(error.message, /nothing was lost|is safe on disk/i);
        assert.match(error.message, /hand.off|handoff|claim/i);
        return true;
      });
      // A damaged copy must not trap the user on this world. Selecting B never repairs, discards or starts A.
      await friend.selectServer(untouched.id);
      assert.equal((await friend.getState()).server.id, untouched.id);
      assert.equal(await fs.readFile(path.join(untouched.serverDir, 'level.dat'), 'utf8'), 'unrelated local');
      await friend.selectServer(current.id);
      assert.equal(friend.activeServer().installPending, true);
      const retry = await friend.claimFromRelay().catch(error => error);
      await f.wait();
      const after = await f.remote();
      t.diagnostic(`relay=${after.state}, local owned=${(await friend.ledger().status()).state}, retry=${retry?.message ?? 'ok'}`);
      assert.equal(retry, undefined);
      assert.equal(after.state, 'transferred');
      assert.deepEqual(await friend.ledger().status(), receiver);
      await verifyDisk(f, friend.activeServer());
    }
    assert.equal(await fs.readFile(path.join(untouched.serverDir, 'level.dat'), 'utf8'), 'unrelated local');
    assert.equal(friend.saved.servers.length,2);
  });
}

test('A direct transfer with rejected SQLite acceptance is not installed without authority; retry stays on the first offer', async t => {
  const f = await fixture(t, true);
  const { OwnershipLedger } = await core('ownership');
  const accept = OwnershipLedger.prototype.acceptTransfer;
  let hit = false;
  const hook = t.mock.method(OwnershipLedger.prototype, 'acceptTransfer', async function (...args) {
    if (this.deviceId === f.b.identity.fingerprint && !hit) {
      hit = true;
      throw new Error('fixture: ledger busy before acceptance');
    }
    return accept.apply(this, args);
  });
  try { await assert.rejects(f.transfer(), /fenced/); await f.wait(); }
  finally { hook.mock.restore(); }
  assert.ok(hit);
  const { offer } = await f.a.ledger().status();
  assert.ok(!(await f.remote()));
  const before = f.b.activeServer();
  const retry = await f.transfer().catch(error => error);
  await f.wait();
  const authority = await f.remote();
  const installed = before && await fs.access(path.join(before.serverDir,'level.dat')).then(() => true, () => false);
  t.diagnostic(`retry=${retry?.message || 'ok'}, installed before acceptance=${installed}, receiver authority=${authority?.state || 'none'}`);
  assert.equal(retry, undefined);
  assert.ok(!installed, 'a refused first activation was never materialized before a fresh commit');
  assert.equal(authority.acceptedOfferId, offer.id);
  assert.equal((await f.a.ledger().status()).state, 'transferred');
  assert.equal(f.b.saved.servers.length, 1);
  await verifyDisk(f, f.b.activeServer());
});

test('Direct: lost ACK plus interrupted install and a missing replica must be repairable by the exact handoff retry', async t => {
  const f = await fixture(t, true);
  const restore = loseAck(t, f.b, true);
  const error = t.mock.method(f.b, 'installServerCopy', async () => { throw new Error('disk full after acceptance'); });
  try { await assert.rejects(f.transfer(), /fenced/); await f.wait(); }
  finally { restore(); error.mock.restore(); }
  const accepted = await f.remote();
  assert.equal(accepted.state, 'owned');
  assert.equal(f.b.activeServer().installPending, true);
  const before = await f.a.ledger().status();
  assert.equal(before.offer.id, accepted.acceptedOfferId);
  await fs.rm(path.join(f.store, 'objects', digest));
  const retry = await f.transfer().catch(error => error);
  await f.wait();
  t.diagnostic(`direct retry=${retry?.message || 'ok'}, sender=${(await f.a.ledger().status()).state}, receiver=${(await f.remote()).state}`);
  assert.equal(retry, undefined);
  assert.deepEqual(await f.remote(), accepted);
  assert.equal(f.approvals(), 1);
  assert.equal((await f.a.ledger().status()).state, 'transferred');
  await verifyDisk(f, f.b.activeServer());
});

for(const established of [false,true]) test(`a failed ownership commit never installs an unaccepted world, returning=${established}`, async t=>{
  const f=await fixture(t,true);
  if (established) {
    f.a.options.confirmIncomingHandoff = async () => true;
    await f.transfer();await f.wait();
    await f.b.handoff(f.a.identity.fingerprint);await idle(f.a);
    await fs.writeFile(path.join(f.a.activeServer().serverDir, 'revision-B.txt'),'changed');
    await f.a.createSnapshot();
  }
  const original = f.b.activeServer();
  const {OwnershipLedger}=await core('ownership');
  const accept=OwnershipLedger.prototype.acceptTransfer;
  let blocked=false;
  const fault=t.mock.method(OwnershipLedger.prototype,'acceptTransfer',async function(...args) {
    if(this.deviceId===f.b.identity.fingerprint){blocked=true;throw Error('fixture: acceptance not written');}
    return accept.apply(this,args);
  });
  try{await assert.rejects(f.transfer(),/fenced/);await f.wait();}finally{fault.mock.restore();}
  assert.ok(blocked);
  const candidate=f.b.activeServer();
  const finish=await f.b.finishPendingInstall().catch(error=>error);
  const name=established?'revision-B.txt':'level.dat';
  const installed=candidate&&await fs.access(path.join(candidate.serverDir,name)).then(()=>true,()=>false);
  t.diagnostic(`installed=${!!installed}, attempted=${finish?.message??'ok'}`);
  assert.ok(!installed,'do not install when authority never committed');
  if (established) assert.equal(f.b.activeServer().snapshotId,original.snapshotId);
  await f.transfer(); await f.wait();
  assert.equal((await f.remote()).state,'owned');
  assert.equal((await f.a.ledger().status()).state,'transferred');
  if(established)assert.equal(await fs.readFile(path.join(f.b.activeServer().serverDir,name),'utf8'),'changed');
  else await verifyDisk(f,f.b.activeServer());
});

for(const change of ['generation','receipt unavailable','revision']) test(`recovery does not substitute a different acceptance: ${change}`,async t=>{
  const f=await fixture(t,true);
  const lost=loseAck(t,f.b,true);
  const install=t.mock.method(f.b,'installServerCopy',async()=>{throw Error('fixture: destination failed');});
  try{await assert.rejects(f.transfer(),/fenced/);await f.wait();}finally{lost();install.mock.restore();}
  const before=await f.remote(), previous=f.b.activeServer();
  const {offer}=await f.a.ledger().status();
  assert.ok(previous.installPending);
  const {OwnershipLedger}=await core('ownership');
  const altered=change==='receipt unavailable'?t.mock.method(OwnershipLedger.prototype,'acceptedOfferDetails',async()=>null):null;
  const pending=[];
  const adj={...offer};
  if(change==='generation')adj.generation++;
  if(change==='revision')adj.snapshotId='f'.repeat(64);
  const refusal=await f.b.considerIncoming({},Symbol('test'),{id:adj.snapshotId},offer.source,adj,task=>pending.push(task)).then(value=>value===false,()=>true);
  altered?.mock.restore();
  await Promise.allSettled(pending);
  assert.equal(refusal,true);
  assert.equal(pending.length,0);
  assert.equal(previous.installPending,true);
  assert.deepEqual(await f.remote(),before);
  await f.transfer();await f.wait();
  assert.equal(f.approvals(),1);
  await verifyDisk(f,f.b.activeServer());
});
