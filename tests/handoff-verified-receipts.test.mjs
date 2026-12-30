import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { setTimeout as pause } from 'node:timers/promises';
import { syncBuiltinESMExports } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import { SeedHostApplication } from '../dist/src/core/application.js';
import { createIdentity } from '../dist/src/core/peer-transport.js';
import { RelayNode } from '../dist/src/core/relay.js';
import { OwnershipLedger } from '../dist/src/core/ownership.js';
import { createSnapshot, loadManifest, materializeSnapshot } from '../dist/src/core/snapshots.js';
import { sharedDefaultStore } from '../dist/src/core/server-location.js';

const body=Buffer.alloc(278_103,65), newer=Buffer.alloc(body.length,72);
const sum=bytes=>createHash('sha256').update(bytes).digest('hex');
const read=async file=>JSON.parse(await fs.readFile(file,'utf8'));
const stateFile=app=>path.join(app.root,'state.json');
const secondary=app=>path.join(app.root,'state.last-good.json');
const wait=async app=>{
  for(let i=0;i<600;i++){
    if(!app.busy && !app.installs.size)return;
    await pause(10);
  }
  throw Error('fixture did not settle');
};
const put=async (dir,name,bytes)=>{const file=path.join(dir,name);await fs.mkdir(path.dirname(file),{recursive:true});await fs.writeFile(file,bytes);return file;};
const seed=async (root,app,name,bytes)=>{
  const source=path.join(root,'input',name);
  await put(source,'level.dat',bytes);
  await put(source,'server.properties','server-port=0\n');
  await put(source,'config/notes.txt','source:'+name);
  // The legacy unconfigured import's boolean confirms the source is stopped. No game or license is involved.
  await app.importExisting(source,true);
  return app.activeServer();
};
const assertReplica=async(f,entry,bytes=body)=>{
  const dir=path.join(f.root,'readback-'+randomUUID());
  await materializeSnapshot(entry.storeDir,entry.snapshotId,dir);
  assert.equal(sum(await fs.readFile(path.join(dir,'level.dat'))),sum(bytes));
  if(entry.serverDir)assert.equal(sum(await fs.readFile(path.join(entry.serverDir,'level.dat'))),sum(bytes));
  assert.ok((await fs.readFile(path.join(f.root,'input/World A/level.dat'))).equals(body));
};
async function fixture(t,mode='relay',extra={}){
  const root=await fs.mkdtemp(path.join(process.env.TMPDIR,'handoff-restart-'));
  const [aID,bID,relayID]=await Promise.all([createIdentity(),createIdentity(),createIdentity()]);
  const f={root,mode,approvals:0};
  const configure={groupHandbackCheckMs:0,groupDisbandCheckMs:0,confirmIncomingHandoff:async()=>{f.approvals++;return true;}};
  const make=(k)=>new SeedHostApplication(path.join(root,k),k==='a'?aID:bID,configure);
  f.a=make('a');f.b=make('b');
  f.relay=mode==='relay'?new RelayNode(path.join(root,'hub'),relayID,{log(){},...extra}):null;
  f.pin=mode==='relay'?relayID.fingerprint:bID.fingerprint;
  f.restart=async(k,beforeOpen=()=>{})=>{
    const old=f[k];await wait(old);await old.close();
    const app=f[k]=make(k);await beforeOpen(app);await app.open();await wait(app);return app;
  };
  f.connect=async()=>{
    if(!f.a.listener)await f.a.startPeerListener();
    if(!f.b.listener){
      if(!f.b.saved.peers.some(p=>p.fingerprint===aID.fingerprint))await f.b.addPeer({name:'Ada',fingerprint:aID.fingerprint,...(await f.a.getState()).peerEndpoint});
      await f.b.startPeerListener();
    }
    // Every bind is ephemeral, including a listener refresh after a peer address update.
    const listen=f.a.listen.bind(f.a);
    const hook=t.mock.method(f.a,'listen',()=>listen(0));
    try{await f.a.addPeer({name:'Bo',fingerprint:bID.fingerprint,...(await f.b.getState()).peerEndpoint});}
    finally{hook.mock.restore();}
  };
  t.after(async()=>{
    await Promise.all([wait(f.a),wait(f.b)]);
    await Promise.all([f.a.close(),f.b.close()]);
    if(f.relay){await f.relay.settled();await f.relay.close();}
    await fs.rm(root,{recursive:true,force:true,maxRetries:5});
  });
  await Promise.all([f.a.open(),f.b.open()]);
  await seed(root,f.a,'World A',body);
  if(f.relay){
    await f.relay.open();await f.relay.listen({host:'127.0.0.1',port:0});
    await f.relay.trust('Ada',aID.fingerprint);await f.relay.setOwner(aID.fingerprint);
    await f.a.addPeer({name:'Hub',fingerprint:f.pin,...f.relay.endpoint});
    await f.a.saveRelay({fingerprint:f.pin,parkOnStop:false});
  }else await f.connect();
  f.choose=path.join(root,'chosen-storage');await fs.mkdir(f.choose);
  f.join=async()=>f.b.joinHostingGroup({code:(await f.a.createInvite()).code,name:'Bo'});
  f.send=async()=>{try{return await (f.relay?f.a.parkAtRelay():f.a.handoff(f.pin));}finally{if(f.relay)await f.relay.settled();else await wait(f.b);}};
  f.lose=async()=>{
    const hub=f.relay;
    const hooks=[];
    if(hub){
      const receive=hub.receivePark.bind(hub),record=hub.recordParkedHistory.bind(hub);
      let saved;
      hooks.push(t.mock.method(hub,'receivePark',(s,...args)=>{saved=s;return receive(s,...args);}));
      hooks.push(t.mock.method(hub,'recordParkedHistory',async(...args)=>{await record(...args);saved.destroy();}));
    }else{
      const accept=f.b.considerIncoming.bind(f.b);
      hooks.push(t.mock.method(f.b,'considerIncoming',async(s,...args)=>{const result=await accept(s,...args);if(result)s.destroy();return result;}));
    }
    try{await assert.rejects(f.send(),/fenced/i);}finally{for(const h of hooks)h.mock.restore();}
    const pending=await f.a.ledger().status(), accepted=await (hub??f.b).ledger().status();
    assert.equal(pending.state,'offered');assert.equal(accepted.acceptedOfferId,pending.offer.id);
    await assert.rejects(f.a.ledger().startHosting());
    return pending.offer;
  };
  return f;
}

for(const mode of ['missing','damaged','newer owner','other snapshot during fetch','control']) {
  test(`a received ACK followed by install interruption and ${mode}`,{timeout:30000},async t=>{
    const f=await fixture(t);
    await f.join();await f.send();
    const fault=t.mock.method(f.b,'installServerCopy',async()=>{throw Error('fixture out of space after ACK');});
    try{await assert.rejects(f.b.claimPendingGroup(f.pin,{location:f.choose}),/after ACK/);}finally{fault.mock.restore();}
    await f.relay.settled();
    const entry=f.b.activeServer(),owner=await f.b.ledger().status(),receipt=await f.relay.ledger().status();
    assert.equal(receipt.state,'transferred');assert.equal(receipt.owner,f.b.identity.fingerprint);
    assert.equal(receipt.generation,owner.generation);assert.equal(receipt.snapshotId,entry.snapshotId);
    const object=path.join(entry.storeDir,'objects',sum(body));
    await f.restart('b',async()=>{
      if(mode==='control')return;
      if(mode==='damaged')await fs.writeFile(object,newer);
      else await fs.rm(object);
    });
    if(mode==='control'){
      await f.b.finishPendingInstall();assert.ok(!f.b.activeServer().installPending);
      await assertReplica(f,f.b.activeServer());return;
    }
    await assert.rejects(f.b.finishPendingInstall(),/missing or damaged/);
    const relayLedger=f.relay.ledger();
    let fetches=0;
    const fetch=f.relay.serveFetch.bind(f.relay);
    const observe=t.mock.method(f.relay,'serveFetch',async(...args)=>{
      fetches++;
      if(mode==='other snapshot during fetch') {
        // An actual later published head before fetch reaches its revision lookup. No invented wire reply.
        await relayLedger.recoverCustodyToRelay(receipt.owner,receipt.generation);
        const source=path.join(f.root,'next');await put(source,'level.dat',newer);
        const head=await createSnapshot(source,f.relay.store,receipt.snapshotId);
        await relayLedger.updateSnapshot(head.id);
      }
      return fetch(...args);
    });
    if(mode==='newer owner')await relayLedger.recoverCustodyToRelay(receipt.owner,receipt.generation);
    const retry=await f.b.claimFromRelay().catch(e=>e);
    await f.relay.settled();observe.mock.restore();
    t.diagnostic(`acked holder=${receipt.state}, retry=${retry?.message??'success'}, fetches=${fetches}, pending=${!!f.b.activeServer().installPending}`);
    assert.equal(f.b.activeServer().serverDir,entry.serverDir);
    assert.deepEqual(await f.b.ledger().status(),owner);
    if(mode==='newer owner'||mode==='other snapshot during fetch'){
      assert.ok(retry instanceof Error);assert.ok(f.b.activeServer().installPending);
      if(mode==='newer owner')assert.equal(fetches,0);
      if(mode==='other snapshot during fetch'&&fetches) {
        await assert.rejects(fs.lstat(path.join(entry.storeDir,'objects',sum(newer))),{code:'ENOENT'});
        assert.equal((await relayLedger.status()).generation,receipt.generation+1);
      }
      return;
    }
    assert.equal(retry,undefined,'the relay still has an independently verified copy of the exact revision');
    assert.deepEqual(await f.relay.ledger().status(),receipt);assert.equal(fetches,1);
    await f.restart('b');assert.ok(!f.b.activeServer().installPending);assert.equal(f.b.saved.servers.length,1);
    await assertReplica(f,f.b.activeServer());
  });
}

for(const phase of ['approval','direct journal','chosen journal','chosen journal stale','direct journal stale']) {
  test(`the handoff is not committed when the local record changes during ${phase}`,{timeout:30000},async t=>{
    const group=phase.startsWith('chosen');
    const f=await fixture(t,group?'relay':'direct');
    if(group){await f.join();await f.send();}
    const original=await fs.readFile(stateFile(f.b));
    let hit=false;
    const persist=f.b.persist.bind(f.b);
    const hook=t.mock.method(f.b,'persist',async(...args)=>{
      const entry=f.b.activeServer();
      if(hit&&phase.endsWith('stale')&&entry?.installPending&&!f.b.saved.activation)throw Error('interrupted journal clear');
      if(!hit&&phase!=='approval'&&entry?.installPending&&f.b.saved.activation) {
        hit=true;
        if(phase.endsWith('stale')) {
          const rename=fs.rename;
          let replaced=false;
          fs.rename=async(from,to,...tail)=>{
            await rename(from,to,...tail);
            if(to===stateFile(f.b)&&!replaced){replaced=true;await fs.writeFile(to,original);}
          };syncBuiltinESMExports();
          try{return await persist(...args);}finally{fs.rename=rename;syncBuiltinESMExports();assert.ok(replaced);}
        }
        await persist(...args);
        if(group)await fs.rm(path.join(entry.storeDir,'snapshots',entry.snapshotId+'.json'));
        else await fs.writeFile(path.join(entry.storeDir,'objects',sum(body)),newer);
        return;
      }
      return persist(...args);
    });
    if(phase==='approval')f.b.options.confirmIncomingHandoff=async()=>{
      if(hit)return true; // Fault once; the fixture reuses its options across reopen.
      hit=true;
      await fs.rm(path.join(sharedDefaultStore(f.b.root),'objects',sum(body)));
      return true;
    };
    const send=()=>group?f.b.claimPendingGroup(f.pin,{location:f.choose}):f.send();
    const result=await send().catch(e=>e);hook.mock.restore();
    if(group)await f.relay.settled();
    const origin=await (group?f.relay:f.a).ledger().status();
    t.diagnostic(`fault=${hit}, source=${origin.state}, pending=${!!f.b.activeServer()?.installPending}, answer=${result?.message??'success'}`);
    assert.ok(hit);
    if(phase.endsWith('stale')){
      const rows=[];
      for (const name of (await fs.readdir(f.b.root)).filter(s=>s.startsWith('ownership-')&&s.endsWith('.sqlite'))) {
        const ledger=new OwnershipLedger(path.join(f.b.root,name),f.b.identity.fingerprint);
        const row=await ledger.statusOrNull();if(row)rows.push(row);
      }
      t.diagnostic(`visible in primary=${(await read(stateFile(f.b))).servers.length}; accepted on disk=${rows.length}`);
      assert.equal(rows.length,0,'silent stale primary followed by a failed journal clear stranded authority outside the library');
    }
    assert.equal(origin.state,'offered','publishing the receipt first gave authority to an unverified copy');
    assert.equal(f.b.saved.servers.length,0);assert.equal(f.b.saved.activation,null);
    assert.ok(result instanceof Error);
    await f.restart('b');await f.restart('a');
    if(!group)await f.connect();
    await send();if(group)await f.relay.settled();
    assert.equal((await (group?f.relay:f.a).ledger().status()).state,'transferred');
    assert.equal((await f.b.ledger().status()).acceptedOfferId,origin.offer.id);
    assert.equal(f.b.saved.servers.length,1);
    await assertReplica(f,f.b.activeServer());
  });
}

for(const fault of ['missing authority','different stored snapshot','different stored generation','none']) {
  test(`a finished direct install must not re-acknowledge from an id alone: ${fault}`,{timeout:30000},async t=>{
    const f=await fixture(t,'direct');
    const offer=await f.lose();
    const b=f.b.activeServer(),before=await f.b.ledger().status();
    assert.ok(!b.installPending);
    const edit=await put(b.serverDir,'after.txt','personal');
    const alter=restore=>{
      const db=new DatabaseSync(b.ledgerFile);
      try {
        if(fault==='missing authority') {
          if(!restore)db.exec('DELETE FROM ownership');
          else db.prepare('INSERT INTO ownership(id,data) VALUES(1,?)').run(JSON.stringify(before));
        }else if(fault!=='none') {
          const detail=restore?offer:fault==='different stored snapshot'?{...offer,snapshotId:'3'.repeat(64)}:{...offer,generation:offer.generation+2};
          db.prepare('UPDATE accepted_offer_details SET data=? WHERE id=?').run(JSON.stringify(detail),offer.id);
        }
      } finally {db.close();}
    };
    await f.restart('b',async()=>alter(false));await f.restart('a');
    await f.connect();
    const retry=await f.send().catch(e=>e);
    const sender=await f.a.ledger().status();
    t.diagnostic(`sender=${sender.state}, outcome=${retry?.message??'success'}, receiver record=${(await f.b.ledger().status().catch(()=>null))?.state??'missing'}`);
    if(fault!=='none') {
      assert.equal(sender.state,'offered','a missing or inconsistent receipt must leave the pending sender fenced');
      assert.deepEqual(sender.offer,offer);assert.match(retry.message,/fenced/i);
      alter(true);await f.send();
    }
    assert.equal((await f.a.ledger().status()).state,'transferred');
    assert.deepEqual(await f.b.ledger().status(),before);
    assert.equal(await fs.readFile(edit,'utf8'),'personal');
    assert.equal(f.approvals,1);
    await assertReplica(f,f.b.activeServer());
  });
}

for(const damage of ['missing object','bad manifest','intact']) {
  test(`reopen and use Start listener for an exact direct retry after interrupted install (${damage})`,{timeout:30000},async t=>{
    const f=await fixture(t,'direct');
    const never=t.mock.method(f.b,'installServerCopy',async()=>{throw Error('fixture destination full');});
    let offer;
    try {offer=await f.lose();} finally {never.mock.restore();}
    const entry=f.b.activeServer(),accepted=await f.b.ledger().status();
    assert.ok(entry.installPending);
    const blob=path.join(entry.storeDir,'objects',sum(body));
    const manifest=path.join(entry.storeDir,'snapshots',offer.snapshotId+'.json');
    await f.restart('b',async()=>{
      if(damage==='missing object')await fs.rm(blob);
      if(damage==='bad manifest')await fs.writeFile(manifest,'broken');
    });
    await f.restart('a');
    assert.deepEqual((await f.a.ledger().status()).offer,offer);
    assert.deepEqual(await f.b.ledger().status(),accepted);
    const open=await f.connect().catch(e=>e);
    t.diagnostic(`after reopen: pending=${!!f.b.activeServer().installPending}; endpoint=${!!f.b.listener}; action=${open?.message ?? 'listening'}`);
    assert.equal(open,undefined,'the recipient must be able to start a listener to receive the missing bytes');
    assert.ok(f.b.listener);
    await f.send();
    assert.equal(f.approvals,1);
    assert.equal((await f.a.ledger().status()).state,'transferred');
    assert.deepEqual(await f.b.ledger().status(),accepted);
    assert.equal(f.b.activeServer().id,entry.id);
    assert.equal(f.b.saved.servers.length,1);
    assert.ok(!f.b.activeServer().installPending);
    await assertReplica(f,f.b.activeServer());
    await put(f.b.activeServer().serverDir,'after-retry.txt','mine');
    await f.restart('b');
    assert.equal(await fs.readFile(path.join(f.b.activeServer().serverDir,'after-retry.txt'),'utf8'),'mine');
    await assertReplica(f,f.b.activeServer());
  });
}

for (const answer of [false,true]) {
  test(`direct retry after the receiver reopens a pre-acceptance library: would approve=${answer}`, {timeout:30000},async t=>{
    const f=await fixture(t,'direct');
    const prior=await fs.readFile(stateFile(f.b));
    assert.equal(JSON.parse(prior).servers.length,0);
    const offer=await f.lose();
    const accepted=f.b.activeServer();
    const edit=await put(accepted.serverDir,'after.txt','newer player edit');
    const good=await fs.readFile(stateFile(f.b));
    assert.equal(JSON.parse(good).servers[0].id,accepted.id);
    await f.restart('b',async app=>{
      await fs.writeFile(stateFile(app),prior);
      app.options.confirmIncomingHandoff=async()=>{f.approvals++;return answer;};
    });
    await f.restart('a');await f.connect();
    const retry=await f.send().catch(e=>e);
    const sender=await f.a.ledger().status();
    const original=new OwnershipLedger(accepted.ledgerFile,f.b.identity.fingerprint);
    const active=f.b.activeServer();
    const ledgers=[f.a.ledger(),original];
    if (active&&active.ledgerFile!==accepted.ledgerFile)ledgers.push(f.b.ledger());
    const writers=await Promise.allSettled(ledgers.map(l=>l.startHosting()));
    t.diagnostic(`gate order: old sender, accepted, new (if any)=${writers.map(w=>w.status).join(',')}, approvals=${f.approvals}, previous entry active=${active?.id===accepted.id}, outcome=${retry?.message??'success'}`);
    for(const [i,outcome] of writers.entries())if(outcome.status==='fulfilled')await ledgers[i].stopHosting(offer.snapshotId);
    assert.equal(writers.filter(w=>w.status==='fulfilled').length,1,'same handoff now has two independent hosting authorities');
    assert.equal(writers[1].status,'fulfilled');
    assert.ok(!active||active.id===accepted.id);
    assert.equal(f.approvals,1,'must not present a second approval for the same accepted handoff');
    assert.equal(await fs.readFile(edit,'utf8'),'newer player edit');
    if (sender.state==='offered') {
      assert.deepEqual(sender.offer,offer);
      // Model restoring the correct library from backup, not manufacturing a new receipt.
      await f.restart('b',app=>fs.writeFile(stateFile(app),good));await f.connect();await f.send();
    }
    assert.equal((await f.a.ledger().status()).state,'transferred');
    assert.equal(f.b.activeServer().id,accepted.id);
    assert.equal(await fs.readFile(edit,'utf8'),'newer player edit');
    await assertReplica(f,f.b.activeServer());
  });
}

test('a fresh direct decline with no prior receipt still restores the sender',async t=>{
  const f=await fixture(t,'direct');
  f.b.options.confirmIncomingHandoff=async()=>{f.approvals++;return false;};
  await assert.rejects(f.send(),/declined/);
  assert.equal(f.approvals,1);
  assert.equal((await f.a.ledger().status()).state,'owned');
  assert.equal(f.b.saved.servers.length,0);
  await assertReplica(f,f.a.activeServer());
});

for(const sameRoot of [false,true]) {
  test(`a stale pre-claim library cannot append the same accepted offer twice; same root=${sameRoot}`, {timeout:30000},async t=>{
    const f=await fixture(t);
    const local=await seed(f.root,f.b,'World B','other bytes');
    await f.join();await f.send();
    const prior=await fs.readFile(stateFile(f.b));
    assert.equal(JSON.parse(prior).pendingGroups.length,1);
    const persist=f.b.persist.bind(f.b);
    const hook=t.mock.method(f.b,'persist',async(...args)=>{
      if(f.b.activeServer()?.installPending&&!f.b.saved.activation)throw Error('journal interrupted after acceptance');
      return persist(...args);
    });
    try {await assert.rejects(f.b.claimPendingGroup(f.pin,{location:f.choose}),/journal interrupted/);}finally{hook.mock.restore();}
    await f.relay.settled();
    const original=f.b.activeServer(),accepted=await f.b.ledger().status();
    const oldLedger=new OwnershipLedger(original.ledgerFile,f.b.identity.fingerprint);
    const priorOffer=(await f.relay.ledger().status()).offer;
    assert.equal(accepted.acceptedOfferId,priorOffer.id);
    await f.restart('b');await f.b.finishPendingInstall();
    const good=await fs.readFile(stateFile(f.b));
    const edit=await put(original.serverDir,'after.txt','new player edit');
    await f.restart('b',app=>fs.writeFile(stateFile(app),prior));
    await f.restart('a');
    const result=await f.b.claimPendingGroup(f.pin,{location:sameRoot?f.choose:null}).catch(e=>e);
    await f.relay.settled();
    const active=f.b.activeServer();
    const authorities=[oldLedger];
    if(active.id!==original.id&&active.id!==local.id)authorities.push(f.b.ledger());
    const writers=await Promise.allSettled(authorities.map(l=>l.startHosting()));
    t.diagnostic(`new entry=${authorities.length>1}, same receipt=${(await f.b.ledger().status()).acceptedOfferId===accepted.acceptedOfferId}, gates=${writers.map(w=>w.status).join(',')}, reply=${result?.message??'success'}`);
    for(const [i,outcome] of writers.entries())if(outcome.status==='fulfilled')await authorities[i].stopHosting(accepted.snapshotId);
    assert.equal(writers.filter(w=>w.status==='fulfilled').length,1,'replayed claim must not create a second writable ledger');
    if (active.id===local.id) {
      assert.ok(result instanceof Error);
      assert.deepEqual((await f.relay.ledger().status()).offer,priorOffer);
      await f.restart('b',app=>fs.writeFile(stateFile(app),good));await f.b.claimFromRelay();await f.relay.settled();
    }
    assert.equal(f.b.activeServer().id,original.id);
    assert.equal(f.b.activeServer().serverDir,original.serverDir);
    assert.equal(await fs.readFile(edit,'utf8'),'new player edit');
    assert.equal(await fs.readFile(path.join(local.serverDir,'level.dat'),'utf8'),'other bytes');
    assert.deepEqual(await f.b.ledger().status(),accepted);
    await assert.rejects(f.a.ledger().startHosting());
    await assertReplica(f,f.b.activeServer());
  });
}

async function failFinalBytes(root,work) {
  const open=fs.open;
  let hit=0;
  fs.open=async(file,...args)=>{
    const handle=await open(file,...args);
    if(!hit&&file.startsWith(root+path.sep)&&path.basename(file)==='level.dat'&&path.basename(path.dirname(file)).startsWith('.seedhost-staging-')&&args[0]==='r+'){
      const sync=handle.sync.bind(handle);
      handle.sync=async()=>{hit++;await handle.write(Buffer.from('!'),0,1,0);await sync();};
    }
    return handle;
  };
  syncBuiltinESMExports();
  try{return await work().catch(e=>e);}finally{fs.open=open;syncBuiltinESMExports();assert.equal(hit,1);}
}

test('a damaged final write during materialization must not displace a usable copy',async t=>{
  const root=await fs.mkdtemp(path.join(process.env.TMPDIR,'mat-flush-'));
  t.after(()=>fs.rm(root,{force:true,recursive:true,maxRetries:5}));
  const original=path.join(root,'before'), next=path.join(root,'input'), store=path.join(root,'store');
  await put(original,'level.dat',newer);await put(next,'level.dat',body);
  const manifest=await createSnapshot(next,store);
  const outcome=await failFinalBytes(root,()=>materializeSnapshot(store,manifest.id,original));
  const actual=await fs.readFile(path.join(original,'level.dat'));
  t.diagnostic(`result=${outcome?.message??'success'}, matches original=${actual.equals(newer)}, matches backup=${actual.equals(body)}`);
  assert.ok(outcome instanceof Error);
  assert.ok(actual.equals(newer));
  await materializeSnapshot(store,manifest.id,original);
  assert.ok((await fs.readFile(path.join(original,'level.dat'))).equals(body));
});

test('cache seeding cannot assign a verified digest to later same-size bytes',async t=>{
  const root=await fs.mkdtemp(path.join(process.env.TMPDIR,'mat-cache-'));
  t.after(()=>fs.rm(root,{force:true,recursive:true,maxRetries:5}));
  const dir=path.join(root,'working'), next=path.join(root,'input'), store=path.join(root,'store');
  await put(next,'level.dat',body);
  const manifest=await createSnapshot(next,store);
  const rename=fs.rename;
  let changed=false;
  fs.rename=async(from,to,...args)=>{
    await rename(from,to,...args);
    if(!changed&&to===dir){
      const dest=path.join(dir,'level.dat');
      const time=(await fs.stat(dest)).mtime;
      await fs.writeFile(dest,newer);
      await fs.utimes(dest,time,time);changed=true;
    }
  };
  syncBuiltinESMExports();
  try{await materializeSnapshot(store,manifest.id,dir);}finally{fs.rename=rename;syncBuiltinESMExports();}
  assert.ok(changed);
  const backup=await createSnapshot(dir,store,manifest.id);
  const result=path.join(root,'fresh');await materializeSnapshot(store,backup.id,result);
  const actual=await fs.readFile(path.join(result,'level.dat'));
  t.diagnostic(`working=${sum(await fs.readFile(path.join(dir,'level.dat'))).slice(0,12)}, backup=${sum(actual).slice(0,12)}, incoming=${sum(body).slice(0,12)}`);
  assert.ok(actual.equals(newer),'the next backup lost the post-install edit');
});

test('claim: an interrupted final write is visibly pending, and Finish retries exact bytes locally', {timeout:30000},async t=>{
  const f=await fixture(t);
  await f.join();await f.send();
  const attempt=await failFinalBytes(f.choose,()=>f.b.claimPendingGroup(f.pin,{location:f.choose}));
  await f.relay.settled();await wait(f.b);
  const entry=f.b.activeServer();
  const disk=(await read(stateFile(f.b))).servers.find(s=>s.id===entry.id);
  const bytes=await fs.readFile(path.join(entry.serverDir,'level.dat')).catch(()=>null);
  t.diagnostic(`claim=${attempt?.message??'success'}, pending=${!!disk.installPending}, disk=${bytes?sum(bytes).slice(0,12):'none'}, offered=${sum(body).slice(0,12)}`);
  assert.ok(attempt instanceof Error);
  assert.equal(disk.installPending,true);
  const owned=await f.b.ledger().status();
  assert.equal(owned.state,'owned');assert.equal((await f.relay.custody()).owner,f.b.identity.fingerprint);
  await f.b.finishPendingInstall();await f.restart('b');
  assert.deepEqual(await f.b.ledger().status(),owned);
  assert.ok(!f.b.activeServer().installPending);
  await assertReplica(f,f.b.activeServer());
});

test('a change to an earlier staged file before the final swap cannot displace a working folder',async t=>{
  const root=await fs.mkdtemp(path.join(process.env.TMPDIR,'mat-swap-'));
  t.after(()=>fs.rm(root,{force:true,recursive:true,maxRetries:5}));
  const original=path.join(root,'before'), next=path.join(root,'input'), store=path.join(root,'store');
  await put(original,'level.dat',newer);await put(next,'level.dat',body);
  const manifest=await createSnapshot(next,store);
  const stat=fs.lstat;
  let changed=false;
  fs.lstat=async(file,...args)=>{
    const info=await stat(file,...args);
    if(!changed&&file===original){
      const stage=(await fs.readdir(root)).find(n=>n.startsWith('.seedhost-staging-'));
      if(stage){await fs.writeFile(path.join(root,stage,'level.dat'),Buffer.alloc(body.length,82));changed=true;}
    }
    return info;
  };
  syncBuiltinESMExports();
  let result;
  try{result=await materializeSnapshot(store,manifest.id,original).catch(e=>e);}finally{fs.lstat=stat;syncBuiltinESMExports();}
  assert.ok(changed);assert.ok(result instanceof Error);
  assert.ok((await fs.readFile(path.join(original,'level.dat'))).equals(newer));
});

for(const loss of ['legacy detail','later holder','stale custody','detail mismatch']) {
  test(`a false acknowledgement cannot give the sender a second copy of custody: ${loss}`,{timeout:30000},async t=>{
    const f=await fixture(t);
    await f.join();
    const offer=await f.lose();
    if(loss==='later holder'){
      await f.b.claimPendingGroup(f.pin,{location:f.choose});await f.relay.settled();
      await assertReplica(f,f.b.activeServer());
      await put(f.b.activeServer().serverDir,'level.dat',newer);await f.b.createSnapshot();
    }
    const original=await f.relay.ledger().status();
    const file=path.join(f.relay.root,'ownership.sqlite');
    const db=new DatabaseSync(file);
    try {
      if(loss==='stale custody')db.exec('DELETE FROM ownership');
      else if(loss==='detail mismatch')db.prepare('UPDATE accepted_offer_details SET data=? WHERE id=?').run(JSON.stringify({...offer,generation:offer.generation+1}),offer.id);
      else db.exec('DROP TABLE accepted_offer_details');
    } finally {db.close();}
    await f.restart('a');
    const retry=await f.send().catch(e=>e);
    const now=await f.a.ledger().status();
    if(loss==='stale custody')await assert.rejects(f.relay.ledger().status(),e=>e.code==='ENOENT');
    const other=loss==='stale custody'?null:await (loss==='later holder'?f.b:f.relay).ledger().status();
    t.diagnostic(`after retry ${loss}: sender=${now.state}; other=${other?.state ?? 'unknown'}; message=${retry?.message}`);
    if(loss==='later holder') {
      // SQLite ownership admission only; never invoke the game, app start or an executable.
      const [a,b]=await Promise.allSettled([f.a.ledger().startHosting(),f.b.ledger().startHosting()]);
      t.diagnostic(`SQLite writer gates: previous=${a.status}, current=${b.status}`);
      if(a.status==='fulfilled')await f.a.ledger().stopHosting(now.snapshotId);
      if(b.status==='fulfilled')await f.b.ledger().stopHosting(other.snapshotId);
      assert.equal(b.status,'fulfilled');assert.equal(a.status,'rejected','two SQLite writer gates opened for the same lineage');
    }
    assert.equal(now.state,'offered','a rejected historical replay is NOT proof that the target never accepted it');
    assert.deepEqual(now.offer,offer);
    await assert.rejects(f.a.ledger().startHosting());
    assert.match(retry.message,/fenced|pending|confirm/i);
    if(loss==='later holder')await assertReplica(f,f.b.activeServer(),newer);
    const restore=new DatabaseSync(file);
    try{
      restore.exec('CREATE TABLE IF NOT EXISTS accepted_offer_details(id TEXT PRIMARY KEY, data TEXT NOT NULL) STRICT');
      restore.prepare('INSERT OR REPLACE INTO accepted_offer_details (id,data) VALUES (?,?)').run(offer.id,JSON.stringify(offer));
      if(loss==='stale custody')restore.prepare('INSERT INTO ownership(id,data) VALUES (1,?)').run(JSON.stringify(original));
    }finally{restore.close();}
    await f.send();
    assert.equal((await f.a.ledger().status()).state,'transferred');
    assert.deepEqual(await f.relay.ledger().status(),original);
  });
}

for(const retry of [false,true]) {
  test(`a real space refusal on a ${retry?'retried':'fresh'} checkout can hand back after freeing space`,{timeout:30000},async t=>{
    let blocked=false, commits=0;
    const tier={admit:async()=>blocked?'fixture storage full':null,committed:()=>{commits++;},hydrate:async()=>()=>{}};
    const f=await fixture(t,'relay',{storageTier:tier});
    await f.send();await f.a.claimFromRelay();await f.relay.settled();
    await put(f.a.activeServer().serverDir,'level.dat',newer);
    if(retry){
      const drop=t.mock.method(f.relay,'receivePark',async socket=>{socket.destroy();});
      try{await assert.rejects(f.send(),/fenced/i);}finally{drop.mock.restore();}
      assert.equal((await f.a.ledger().status()).state,'offered');
    }
    blocked=true;await assert.rejects(f.send(),/declined|restored/i);
    assert.equal((await f.a.ledger().status()).state,'owned');
    assert.equal((await f.relay.ledger().status()).state,'transferred');
    assert.equal(commits,1);
    blocked=false;await f.send();
    assert.equal((await f.a.ledger().status()).state,'transferred');
    const held=await f.relay.ledger().status();
    assert.equal(held.state,'owned');assert.equal(commits,2);
    await assertReplica(f,{snapshotId:held.snapshotId,storeDir:f.relay.store},newer);
  });
}

for(const variant of ['intact','stale primary','stale fallback','silent replacement']) {
  test(`post-retry edit remains in the active chosen install with ${variant}`,{timeout:30000},async t=>{
    const f=await fixture(t);
    const local=await seed(f.root,f.b,'World B','B earlier');
    await f.join();await f.send();
    const revision=(await f.relay.ledger().status()).snapshotId;
    const persist=f.b.persist.bind(f.b);
    let fault=false;
    const hook=t.mock.method(f.b,'persist',async(...args)=>{
      const server=f.b.activeServer();
      if(!fault&&server?.snapshotId===revision&&!server.installPending){fault=true;throw Object.assign(Error('fixture library write interrupted'),{code:'ENOSPC'});}
      return persist(...args);
    });
    try{await assert.rejects(f.b.claimPendingGroup(f.pin,{location:f.choose}),/interrupted/);}finally{hook.mock.restore();}
    await f.relay.settled();assert.ok(fault);
    const entry=f.b.activeServer(), accepted=await f.b.ledger().status();
    const stale=await fs.readFile(stateFile(f.b),'utf8');
    assert.ok(JSON.parse(stale).servers.find(v=>v.id===entry.id).installPending);
    assert.equal(accepted.state,'owned');assert.equal((await f.relay.custody()).state,'transferred');
    assert.ok(entry.serverDir.startsWith(f.choose+path.sep));
    const rename=fs.rename;
    let suppressed=false;
    if(variant==='silent replacement') {
      fs.rename=async(from,to,...args)=>{
        await rename(from,to,...args);
        if(!suppressed&&to===stateFile(f.b)){suppressed=true;await fs.writeFile(to,stale);}
      };syncBuiltinESMExports();
    }
    let retry;
    try{retry=await f.b.finishPendingInstall().catch(e=>e);}
    finally{fs.rename=rename;syncBuiltinESMExports();}
    if(variant==='silent replacement') {
      assert.ok(suppressed);
      t.diagnostic(`retry=${retry?.message??'success'}; disk pending=${!!(await read(stateFile(f.b))).servers.find(v=>v.id===entry.id).installPending}`);
      assert.ok(retry instanceof Error,'the retry claimed success although state.json was still pending');
      assert.ok(entry.installPending);
      await f.b.finishPendingInstall();
    }else assert.equal(retry,undefined);
    const primary=await read(stateFile(f.b));
    assert.ok(!primary.servers.find(v=>v.id===entry.id).installPending);
    const edit=await put(entry.serverDir,'player-after-success.txt','do not discard this');
    await put(entry.serverDir,'level.dat',newer);
    await f.restart('b',async app=>{
      if(variant==='stale primary')await fs.writeFile(stateFile(app),stale);
      if(variant==='stale fallback'){
        await fs.writeFile(secondary(app),stale);
        await fs.writeFile(stateFile(app),'incomplete');
      }
    });
    const after=f.b.activeServer();
    const current=await fs.readFile(edit,'utf8').catch(()=>null);
    t.diagnostic(`restart pending=${!!after.installPending}; fallback=${f.b.openedFromCopy}; post-success edit visible=${!!current}; active version=${sum(await fs.readFile(path.join(after.serverDir,'level.dat')))===sum(newer)?'player edit':'pre-retry'}`);
    assert.equal(after.id,entry.id);assert.equal(after.serverDir,entry.serverDir);
    assert.equal(current,'do not discard this','reopening an already-installed world must not supplant subsequent player edits');
    assert.equal(sum(await fs.readFile(path.join(after.serverDir,'level.dat'))),sum(newer));
    assert.deepEqual(await f.b.ledger().status(),accepted);
    assert.equal(f.b.saved.servers.length,2);
    assert.equal(await fs.readFile(path.join(local.serverDir,'level.dat'),'utf8'),'B earlier');
    await assertReplica(f,{storeDir:after.storeDir,snapshotId:after.snapshotId});
    if(variant.startsWith('stale')) {
      assert.equal(after.installPending,true,'an ambiguous modified destination needs explicit recovery');
      await assert.rejects(f.b.finishPendingInstall(),/kept|changed|move/i);
      await f.b.selectServer(local.id);await f.b.selectServer(after.id);
      const kept=path.join(f.root,'player-kept');
      await fs.rename(after.serverDir,kept);
      await f.b.finishPendingInstall();await f.restart('b');
      assert.equal(await fs.readFile(path.join(kept,'player-after-success.txt'),'utf8'),'do not discard this');
      assert.equal(sum(await fs.readFile(path.join(kept,'level.dat'))),sum(newer));
      assert.equal(f.b.activeServer().id,entry.id);
      assert.equal(f.b.activeServer().serverDir,entry.serverDir);
      assert.ok(!f.b.activeServer().installPending);
      await assertReplica(f,f.b.activeServer());
    }
  });
}

for(const route of ['overview','group','claim']) {
  test(`a real ${route} entry point can finish the exact damaged pending checkout after reopen`,{timeout:30000},async t=>{
    const f=await fixture(t);
    await f.join();await f.send();
    const save=f.b.persist.bind(f.b);
    const fault=t.mock.method(f.b,'persist',async(...args)=>{
      if(f.b.activeServer()?.installPending&&!f.b.saved.activation)throw Error('fixture interrupted after acceptance');
      return save(...args);
    });
    try{await assert.rejects(f.b.claimPendingGroup(f.pin,{location:f.choose}),/interrupted after acceptance/);}
    finally{fault.mock.restore();}
    await f.relay.settled();
    const entry=f.b.activeServer(),owner=await f.b.ledger().status();
    assert.equal((await f.relay.ledger().status()).offer.id,owner.acceptedOfferId);
    let resolved=0,launched=0;
    await f.restart('b',async app=>{
      await fs.rm(path.join(entry.storeDir,'objects',sum(body)));
      // Keep all process, port and Java effects out of the fixture. Stop right at profile preparation.
      app.options.resolveGroupLaunchProfile=async()=>{resolved++;throw Error('fixture stopped before Java selection');};
      app.busyPort=async()=>false;
      app.launchInsideOperation=async()=>{launched++;throw Error('a process must never be started');};
    });
    assert.ok(f.b.activeServer().installPending);
    const never=async()=>false;
    const result=await (route==='claim'?f.b.claimFromRelay():route==='group'?f.b.startGroupWithApproval(f.pin,never):f.b.startServerWithApproval(never)).catch(e=>e);
    await f.relay.settled();
    const relay=await f.relay.custody();
    t.diagnostic(`${route}: pending=${!!f.b.activeServer().installPending}, relay=${relay.state}, result=${result?.message??'success'}`);
    assert.equal(launched,0);
    if(route!=='claim')assert.equal(resolved,1,'the ordinary Start action never reached the already-available repair path');
    assert.equal(relay.state,'transferred');assert.equal(relay.owner,f.b.identity.fingerprint);
    assert.deepEqual(await f.b.ledger().status(),owner);
    assert.equal(f.b.activeServer().serverDir,entry.serverDir);
    assert.ok(!f.b.activeServer().installPending);
    await assertReplica(f,f.b.activeServer());
  });
}

// An older fallback is valid JSON, but not proof that unlisted worlds were deleted.
for (const action of ['auto claim', 'app', 'world', 'cleanUp', 'delete remaining']) {
  test(`an older recovered library must preserve the unlisted world during ${action}`, {timeout: 45000}, async t => {
    const f = await fixture(t);
    // A local world on the receiving PC. Its old, fully valid library was the last successful fallback.
    const b = await seed(f.root, f.b, 'Local B', 'earlier');
    await f.join();
    const fallback = await fs.readFile(stateFile(f.b));
    const hidden = await seed(f.root, f.b, 'Local C', 'unlisted');
    const later = await put(hidden.serverDir, 'player-edits.txt', 'not in any backup');
    assert.equal(hidden.storeDir, b.storeDir);
    await f.restart('b', async app => {
      await fs.writeFile(secondary(app), fallback);
      await fs.writeFile(stateFile(app), 'truncated');
    });
    assert.equal(f.b.activeServer().id, b.id);
    assert.equal(f.b.saved.servers.length, 1);
    assert.equal((await new OwnershipLedger(hidden.ledgerFile, f.b.identity.fingerprint).status()).state, 'owned');
    if (action === 'auto claim') {
      await f.send();
      await f.b.claimPendingGroup(f.pin);
      await f.relay.settled();
      // Exercise the real sweep again after changing the active files on this PC.
      const first = f.b.activeServer();
      await f.b.parkAtRelay(); await f.relay.settled();
      await put(first.serverDir, 'local.txt', 'needs a new folder');
      await f.b.claimFromRelay(); await f.relay.settled();
      assert.notEqual(first.serverDir, f.b.activeServer().serverDir);
      await assertReplica(f, f.b.activeServer());
    } else if (action === 'delete remaining') {
      await f.b.deleteServer(b.id, null);
      assert.equal(f.b.saved.servers.length, 0);
    } else if (action === 'cleanUp') {
      const result = await f.b.cleanUp().catch(e => e);
      t.diagnostic(result?.message ?? JSON.stringify(result));
      if (result instanceof Error) assert.match(result.message, /librar|unlisted|restore|missing/i);
    } else {
      const before = await f.b.scanStorage({ scope: action });
      const result = await f.b.freeUpSpace({ scope: action, categories: ['old-server-copies', 'old-backups', 'unfinished'] });
      t.diagnostic(JSON.stringify({ listed: before.categories.find(row => row.id === 'old-server-copies'), result }));
      assert.equal(result.freedBytes, 0);
    }
    assert.equal(await fs.readFile(later, 'utf8'), 'not in any backup');
    const restored = path.join(f.root, 'recover-c');
    await materializeSnapshot(hidden.storeDir, hidden.snapshotId, restored);
    assert.equal(await fs.readFile(path.join(restored, 'level.dat'), 'utf8'), 'unlisted');
    await f.restart('b');
    assert.equal(await fs.readFile(later, 'utf8'), 'not in any backup');
    assert.equal(await fs.readFile(path.join(f.root, 'input', 'Local B', 'level.dat'), 'utf8'), 'earlier');
  });
}
