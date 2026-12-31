import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID, createHash } from 'node:crypto';
import { SeedHostApplication } from '../dist/src/core/application.js';
import { createIdentity } from '../dist/src/core/peer-transport.js';
import { RelayNode } from '../dist/src/core/relay.js';
import { OwnershipLedger } from '../dist/src/core/ownership.js';
import { materializeSnapshot } from '../dist/src/core/snapshots.js';

import { GroupStorage } from '../dist/src/cloud/group-storage.js';
import { LocalDiskObjectStore } from '../dist/src/premium/storage.js';

const body = Buffer.alloc(278_103,65), newer = Buffer.alloc(body.length,72), local = Buffer.from('unrelated later bytes');
const sum = bytes => createHash('sha256').update(bytes).digest('hex');
const read = async file => JSON.parse(await fs.readFile(file,'utf8'));
const state = app => read(path.join(app.root,'state.json'));
const put = async (dir,name,bytes) => {
  const file = path.join(dir,name);
  await fs.mkdir(path.dirname(file), {recursive:true});
  await fs.writeFile(file,bytes);
  return file;
};
async function seed(root,app,name,bytes) {
  const input = path.join(root,'input',name);
  await put(input,'level.dat',bytes);
  await put(input,'server.properties','server-port=0\n');
  await put(input,'config/notes.txt','source:'+name);
  await app.importExisting(input,true); // confirms an inert, stopped source; not a license flag
  return app.activeServer();
}
async function verify(root,entry,bytes) {
  const dir = path.join(root,'readback-'+randomUUID());
  await materializeSnapshot(entry.storeDir,entry.snapshotId,dir);
  assert.equal(sum(await fs.readFile(path.join(dir,'level.dat'))),sum(bytes));
  assert.equal(sum(await fs.readFile(path.join(entry.serverDir,'level.dat'))),sum(bytes));
  assert.ok((await fs.readFile(path.join(root,'input/World A/level.dat'))).equals(body));
  assert.equal(await fs.readFile(path.join(root,'input/World B/level.dat'),'utf8'),'unrelated earlier');
}
async function paired(t,tiered=false) {
  const root = await fs.mkdtemp(path.join(tmpdir(),'cross-claim-'));
  const [a,b,main,other] = await Promise.all(Array.from({length:4},()=>createIdentity()));
  const make = id => new SeedHostApplication(path.join(root,id),id==='a'?a:b,{groupHandbackCheckMs:0,groupDisbandCheckMs:0});
  const remote = new LocalDiskObjectStore(path.join(root,'remote'));
  const tier = tiered ? new GroupStorage({dir:path.join(root,'tier'),prefix:'local-test/',objectStore:remote,quota:()=>2_000_000}) : undefined;
  await tier?.open(path.join(root,'hub','store'));
  const f = {root,remote,tier,a:make('a'),b:make('b'),pin:main.fingerprint,chosen:path.join(root,'shared drive'),
    hub:new RelayNode(path.join(root,'hub'),main,{log(){},storageTier:tier}), side:new RelayNode(path.join(root,'side'),other,{log(){}})};
  t.after(async()=>{
    await f.a.close();await f.b.close();
    for(const relay of [f.hub,f.side]){await relay.settled();await relay.close();}
    await tier?.close();
    await fs.rm(root,{recursive:true,force:true,maxRetries:5});
  });
  f.restart = async (id,whileClosed=async()=>{}) => {
    await f[id].close();await whileClosed();f[id]=make(id);await f[id].open();
    await Promise.allSettled([...f[id].installs.values()]);
  };
  const prepare = async (app,relay,name,bytes) => {
    await relay.open();await relay.listen({host:'127.0.0.1',port:0});
    await app.open();await seed(root,app,name,bytes);
    await relay.trust(name,app.identity.fingerprint);await relay.setOwner(app.identity.fingerprint);
    const fingerprint=relay.identity.fingerprint;
    await app.addPeer({fingerprint,...relay.endpoint,name:name+' relay'});
    await app.saveRelay({fingerprint,parkOnStop:false});
  };
  await prepare(f.a,f.hub,'World A',body);
  await prepare(f.b,f.side,'World B',Buffer.from('unrelated earlier'));
  // Move B through two real custody cycles; a later generation in a different lineage is not fresher A.
  for (const bytes of [Buffer.from('unrelated middle'),local]) {
    await put(f.b.activeServer().serverDir,'level.dat',bytes);
    await f.b.parkAtRelay();await f.side.settled();
    await f.b.claimFromRelay();await f.side.settled();
  }
  const entry=structuredClone(f.b.activeServer()), held=await f.b.ledger().status();
  assert.equal(held.generation,4);
  f.local=entry;
  f.otherIntact=async()=>{
    const row=f.b.saved.servers.find(v=>v.id===entry.id);
    assert.equal(row.serverDir,entry.serverDir);assert.equal(row.snapshotId,entry.snapshotId);
    assert.deepEqual(await new OwnershipLedger(entry.ledgerFile,b.fingerprint).status(),held);
    await verify(root,row,local);
  };
  await fs.mkdir(f.chosen);
  await f.b.joinHostingGroup({code:(await f.a.createInvite()).code,name:'Bo'});
  return f;
}

for(const chosen of [true,false]) {
  test(`lost claim ACK and damaged ${chosen?'chosen':'default'} replica: recover one install beside a higher-generation world`,{timeout:30000},async t=>{
    const f=await paired(t);
    await f.a.parkAtRelay();await f.hub.settled();
    const head=await f.hub.ledger().status();
    const persist=f.b.persist.bind(f.b);
    let interrupted=false;
    const hook=t.mock.method(f.b,'persist',async(...args)=>{
      const server=f.b.activeServer();
      if(!interrupted&&server?.snapshotId===head.snapshotId&&server.installPending&&!f.b.saved.activation&&
          (await f.b.ledger().statusOrNull())?.state==='owned'){
        interrupted=true;
        throw Object.assign(Error('interrupted final journal'),{code:'EIO'});
      }
      return persist(...args);
    });
    const location=chosen?f.chosen:null;
    try{await assert.rejects(f.b.claimPendingGroup(f.pin,{location}),/interrupted final journal/);}
    finally{hook.mock.restore();}
    await f.hub.settled();assert.ok(interrupted);
    const entry=structuredClone(f.b.activeServer()), held=await f.b.ledger().status(), pending=await f.hub.ledger().status();
    assert.equal(held.state,'owned');assert.equal(held.generation,2);
    assert.equal(pending.state,'offered');assert.equal(held.acceptedOfferId,pending.offer.id);
    const expectedRoot=chosen?f.chosen:f.b.root;
    assert.ok(entry.serverDir.startsWith(expectedRoot+path.sep));
    assert.ok(entry.storeDir.startsWith(expectedRoot+path.sep));
    await f.otherIntact();
    await f.restart('b',async()=>{
      if(chosen)await fs.writeFile(path.join(entry.storeDir,'snapshots',entry.snapshotId+'.json'),'damaged');
      else await fs.writeFile(path.join(entry.storeDir,'objects',sum(body)),newer);
    });
    await assert.rejects(f.b.finishPendingInstall(),/missing or damaged/);
    await f.b.selectServer(f.local.id);
    await assert.rejects(f.b.claimPendingGroup(f.pin,{location}),/select its server/i);
    assert.equal((await f.b.getState()).server.id,f.local.id);
    await f.otherIntact();
    await f.b.selectServer(entry.id);
    await f.restart('a');
    await assert.rejects(f.a.claimFromRelay(),/pending checkout/i);
    await assert.rejects(f.a.ledger().startHosting());
    assert.deepEqual((await f.hub.ledger().status()).offer,pending.offer);
    // Re-enter through the group action, not the original claim method.
    const pair=await Promise.allSettled([f.b.claimFromRelay(),f.b.claimPendingGroup(f.pin,{location})]);
    await f.hub.settled();
    assert.equal(pair.filter(x=>x.status==='fulfilled').length,1,JSON.stringify(pair));
    assert.match(pair.find(x=>x.status==='rejected').reason.message,/progress|already/);
    assert.equal((await f.hub.custody()).state,'transferred');
    assert.equal((await f.hub.custody()).owner,f.b.identity.fingerprint);
    await f.restart('b');
    const now=f.b.activeServer(), disk=await state(f.b);
    assert.equal(now.id,entry.id);assert.equal(now.serverDir,entry.serverDir);assert.equal(now.storeDir,entry.storeDir);
    assert.deepEqual(await f.b.ledger().status(),held);
    assert.equal(disk.servers.length,2);assert.equal(disk.pendingGroups.length,0);assert.ok(!disk.activation);
    assert.ok(!disk.servers.some(s=>s.installPending));
    assert.equal(disk.servers.filter(s=>s.group?.fingerprint===f.pin).length,1);
    await verify(f.root,now,body);await f.otherIntact();
    t.diagnostic(`A generation=${held.generation}; unrelated B generation=4; restored A=${sum(body).slice(0,12)}; receipt unchanged, single install, both stores verified`);
  });
}

test('an older unacknowledged Park cannot replace a newer tiered revision across both profile restarts',{timeout:30000},async t=>{
  const f=await paired(t,true);
  const record=f.hub.recordParkedHistory.bind(f.hub);
  const interrupt=t.mock.method(f.hub,'recordParkedHistory',async(...args)=>{
    await record(...args);
    throw Error('after durable history, before ACK');
  });
  try {await assert.rejects(f.a.parkAtRelay(),/fenced/i);} finally {interrupt.mock.restore();}
  await f.hub.settled();await f.tier.flush(10000);
  const first=await f.a.ledger().status();
  assert.equal(first.state,'offered');
  assert.equal((await f.hub.ledger().status()).acceptedOfferId,first.offer.id);
  assert.ok((await f.remote.getObject('local-test/objects/'+sum(body))).equals(body));
  await f.b.claimPendingGroup(f.pin,{location:f.chosen});await f.hub.settled();
  const incoming=f.b.activeServer();await verify(f.root,incoming,body);
  await put(incoming.serverDir,'level.dat',newer);
  await f.b.parkAtRelay();await f.hub.settled();await f.tier.flush(10000);
  const tip=await f.hub.ledger().status();
  assert.equal(tip.generation,3);assert.notEqual(tip.snapshotId,first.snapshotId);
  const manifest=path.join(f.a.activeServer().storeDir,'snapshots',first.snapshotId+'.json');
  await f.b.selectServer(f.local.id);
  await f.restart('b');await f.restart('a',()=>fs.rename(manifest,manifest+'.offline'));
  assert.equal((await f.b.getState()).server.id,f.local.id);
  await f.a.reconcileGroupHandbacks();await f.hub.settled();
  assert.deepEqual((await f.a.ledger().status()).offer,first.offer);
  await assert.rejects(f.a.ledger().startHosting());
  await fs.rename(manifest+'.offline',manifest);
  await f.a.parkAtRelay();await f.hub.settled();await f.tier.flush(10000);
  const view=(await f.a.getState()).server;
  assert.equal(view.groupCopy,'behind');assert.equal(view.snapshotId,first.snapshotId);
  assert.deepEqual(await f.hub.ledger().status(),tip);
  const cloud=await read(path.join(f.root,'tier/cloud-storage.json'));
  assert.deepEqual(cloud.revisions.map(r=>r.id),[first.snapshotId,tip.snapshotId]);
  assert.ok((await f.remote.getObject('local-test/objects/'+sum(newer))).equals(newer));
  await f.tier.evict(); // Claim must hydrate the right object, not an old cache hit.
  await f.a.claimFromRelay();await f.hub.settled();
  await f.restart('a');
  const final=await f.a.ledger().status();
  assert.equal(final.generation,4);assert.equal(final.snapshotId,tip.snapshotId);
  assert.equal((await f.hub.custody()).owner,f.a.identity.fingerprint);
  const previous=new OwnershipLedger(incoming.ledgerFile,f.b.identity.fingerprint);
  await assert.rejects(previous.startHosting());
  await verify(f.root,f.a.activeServer(),newer);await f.otherIntact();
  t.diagnostic(`old retry=${view.groupCopy}; two durable tier revisions; current=${sum(newer).slice(0,12)}, generation=${final.generation}; old writer blocked`);
});

test('interrupted activation with a damaged ownership row retains the chosen entry, not a fresh duplicate',{timeout:30000},async t=>{
  const { DatabaseSync } = await import('node:sqlite');
  const f=await paired(t);
  await f.a.parkAtRelay();await f.hub.settled();
  const head=await f.hub.ledger().status();
  const original=f.b.persist.bind(f.b);
  const block=t.mock.method(f.b,'persist',async(...args)=>{
    if(f.b.activeServer()?.snapshotId===head.snapshotId&&!f.b.saved.activation&&f.b.activeServer().installPending)throw Error('interrupted journal');
    return original(...args);
  });
  try{await assert.rejects(f.b.claimPendingGroup(f.pin,{location:f.chosen}),/interrupted journal/);}finally{block.mock.restore();}
  await f.hub.settled();
  const entry=f.b.activeServer(),confirmed=await f.b.ledger().status();
  const write=restore=>{
    const db=new DatabaseSync(entry.ledgerFile);
    try {
      if(restore)db.prepare('INSERT INTO ownership(id,data) VALUES(1,?)').run(JSON.stringify(confirmed));
      else db.exec('DELETE FROM ownership');
    }finally{db.close();}
  };
  assert.equal(confirmed.state,'owned');
  await f.restart('b',async()=>write(false));
  const interrupted=await state(f.b);
  t.diagnostic(`after row loss: retained=${interrupted.servers.some(s=>s.id===entry.id)}, journal=${!!interrupted.activation}, pending groups=${interrupted.pendingGroups.length}`);
  assert.equal(interrupted.activation?.serverId,entry.id,'do not mistake a partially damaged acceptance for an unused journal');
  assert.equal(interrupted.servers.find(s=>s.id===entry.id).serverDir,entry.serverDir);
  assert.equal(interrupted.pendingGroups.length,0);
  await assert.rejects(f.b.finishPendingInstall());
  await assert.rejects(f.a.ledger().startHosting());
  await assert.rejects(f.hub.ledger().startHosting());
  await f.otherIntact();
  // Restore only the fixture's exact lost row to model repairing the drive; never infer authority.
  await f.restart('b',async()=>write(true));
  await f.b.finishPendingInstall();await f.b.claimFromRelay();await f.hub.settled();
  assert.equal(f.b.saved.servers.length,2);assert.equal(f.b.activeServer().id,entry.id);
  assert.equal(f.b.activeServer().serverDir,entry.serverDir);
  assert.deepEqual(await f.b.ledger().status(),confirmed);
  await verify(f.root,f.b.activeServer(),body);await f.otherIntact();
});
