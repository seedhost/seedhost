import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { createIdentity, listenPeer } from '../dist/src/core/peer-transport.js';
import { receiveSnapshot, sendSnapshotToPeer } from '../dist/src/core/transfers.js';
import { createSnapshot, materializeSnapshot } from '../dist/src/core/snapshots.js';
import { OwnershipLedger } from '../dist/src/core/ownership.js';

const level = Buffer.alloc(283_411, 83);
const hash = createHash('sha256').update(level).digest('hex');
async function setup(t, protocolVersion, cached) {
  const root = await fs.mkdtemp(path.join(tmpdir(), 'transfer-recheck-'));
  const a = await createIdentity(), b = await createIdentity();
  const ledger = (id, dir) => new OwnershipLedger(path.join(root, dir + '.sqlite'), id.fingerprint);
  const origin = ledger(a,'origin'), destination = ledger(b,'destination');
  const store = path.join(root,'sender'), replica = path.join(root,'receiver'), source = path.join(root,'source');
  const object = path.join(replica,'objects',hash);
  await fs.mkdir(source);
  await fs.writeFile(path.join(source,'level.dat'),level);
  await fs.writeFile(path.join(source,'notes.txt'),'payload B');
  const {id} = await createSnapshot(source,store);
  await origin.initialize(id);
  const offer = await origin.prepareTransfer(b.fingerprint,id);
  if (cached) {
    await fs.mkdir(path.dirname(object),{recursive:true});
    await fs.writeFile(object,level);
  }
  let calls=0, socketTask, fault, drop=false;
  const server = await listenPeer(b,[a.fingerprint], (socket,pin) => {
    socketTask = receiveSnapshot(socket,pin,replica,async (snapshot,source,incoming) => {
      calls++;
      assert.deepEqual(incoming,offer);
      if (!await destination.hasAccepted(offer.id)) await destination.acceptTransfer(incoming,source,snapshot.id);
      if (drop) socket.destroy();
      return true;
    },{expectedOffer:offer}).catch(error=>{fault=error;});
  },{host:'127.0.0.1',port:0});
  t.after(async()=>{
    await server.close();await socketTask;
    await fs.rm(root,{recursive:true,force:true,maxRetries:5});
  });
  const send=async(loseAck=false)=>{
    drop=loseAck;fault=undefined;
    const result=await sendSnapshotToPeer(a,{host:server.host,port:server.port,fingerprint:b.fingerprint},store,id,offer,{protocolVersion}).catch(e=>e);
    await socketTask;
    return {result,fault,calls};
  };
  const verify=async()=>{
    const dest=path.join(root,'restored');
    await materializeSnapshot(replica,id,dest);
    assert.ok((await fs.readFile(path.join(dest,'level.dat'))).equals(level));
    assert.equal(await fs.readFile(path.join(dest,'notes.txt'),'utf8'),'payload B');
    assert.ok((await fs.readFile(path.join(source,'level.dat'))).equals(level));
    assert.equal((await fs.readdir(replica)).filter(n=>n.startsWith('.transfer-')).length,0);
  };
  return {root,id,object,origin,destination,offer,replica,send,verify};
}

async function duringManifest(f,work) {
  const open=fs.open;
  let hit=0;
  fs.open=async (file,...args)=>{
    const handle=await open(file,...args);
    if (file.startsWith(f.replica+path.sep+'.transfer-') && file.endsWith(f.id+'.json') && args[0]==='wx') {
      const sync=handle.sync.bind(handle);
      handle.sync=async()=>{await sync();hit++;await work();};
    }
    return handle;
  };
  syncBuiltinESMExports();
  try { return await f.send(); } finally {fs.open=open;syncBuiltinESMExports();assert.equal(hit,1);}
}

for (const [version, fault, cached] of [[2,'removed',false],[3,'rewritten',false],[4,'replaced',true]]) {
  test(`protocol ${version}: an object ${fault} during manifest publication cannot grant custody`,{timeout:30000},async t=>{
    const f=await setup(t,version,cached);
    const broken=await duringManifest(f,async()=>{
      if(fault==='removed')await fs.rm(f.object);
      if(fault==='rewritten')await fs.writeFile(f.object,Buffer.alloc(level.length,77));
      if(fault==='replaced'){
        await fs.writeFile(f.object+'.other',Buffer.alloc(level.length,90));
        await fs.rename(f.object+'.other',f.object);
      }
    });
    const owner=await f.destination.statusOrNull();
    t.diagnostic(`after publication: callback=${broken.calls}, accepted=${broken.result.ownershipAccepted}, destination=${owner?.state ?? 'none'}, failure=${broken.fault?.message ?? 'none'}`);
    assert.equal(broken.calls,0,'cannot grant ownership from a replica that no longer has the verified bytes');
    assert.equal(owner,undefined);
    assert.ok(broken.result instanceof Error);
    assert.ok(broken.fault);
    assert.deepEqual((await f.origin.status()).offer,f.offer);
    await assert.rejects(f.origin.startHosting());
    const retry=await f.send();
    assert.equal(retry.result.ownershipAccepted,true);
    await f.origin.confirmTransfer(f.offer.id,f.offer.target);
    assert.equal((await f.origin.status()).state,'transferred');
    assert.equal((await f.destination.status()).acceptedOfferId,f.offer.id);
    await f.verify();
  });
}

for(const version of [2,3,4]) {
  test(`protocol ${version}: valid delta, missing ACK, exact retry and fresh byte restore`,{timeout:30000},async t=>{
    const f=await setup(t,version,true);
    const lost=await f.send(true);
    assert.ok(lost.result instanceof Error);
    const first=await f.destination.status();
    assert.equal(first.acceptedOfferId,f.offer.id);
    assert.deepEqual((await f.origin.status()).offer,f.offer);
    await assert.rejects(f.origin.startHosting());
    const replay=await f.send();
    assert.equal(replay.result.ownershipAccepted,true);
    assert.equal(replay.result.bytesSent,0);
    assert.equal(replay.result.filesSent,0);
    await f.origin.confirmTransfer(f.offer.id,f.offer.target);
    assert.deepEqual(await f.destination.status(),first);
    await assert.rejects(f.origin.startHosting());
    await f.verify();
  });
}

test('a healthy concurrent replacement with the right content is still usable',async t=>{
  const f=await setup(t,4,true);
  const delivery=await duringManifest(f,async()=>{
    await fs.writeFile(f.object+'.repaired',level);
    await fs.rename(f.object+'.repaired',f.object);
  });
  assert.equal(delivery.result.ownershipAccepted,true);
  assert.equal(delivery.result.bytesSent,Buffer.byteLength('payload B'));
  await f.verify();
});

for(const file of ['manifest','object']) {
  test(`published ${file} replaced while reading back the published manifest must not grant ownership`,{timeout:30000},async t=>{
    const f=await setup(t,3,true);
    const manifest=path.join(f.replica,'snapshots',f.id+'.json');
    const read=fs.readFile;
    let replaced=false;
    fs.readFile=async (name,...args)=>{
      const bytes=await read(name,...args);
      if (name===manifest&&!replaced) {
        replaced=true;
        const target=file==='manifest'?manifest:f.object;
        await fs.writeFile(target+'.other',Buffer.alloc(file==='manifest'?Buffer.byteLength(bytes):level.length,81));
        await fs.rename(target+'.other',target);
      }
      return bytes;
    };
    syncBuiltinESMExports();
    let broken;
    try {broken=await f.send();}finally{fs.readFile=read;syncBuiltinESMExports();}
    assert.ok(replaced);
    assert.equal(broken.calls,0);
    assert.ok(broken.result instanceof Error);
    assert.equal(await f.destination.statusOrNull(),undefined);
    assert.deepEqual((await f.origin.status()).offer,f.offer);
    const retry=await f.send();
    assert.equal(retry.result.ownershipAccepted,true);
    assert.equal((await f.destination.status()).acceptedOfferId,f.offer.id);
    await f.verify();
  });
}

for (const damaged of [false,true]) {
  test(`a concurrent valid manifest publication wins without quarantine or false failure, old damaged=${damaged}`,{timeout:30000},async t=>{
    const f=await setup(t,4,false);
    const target=path.join(f.replica,'snapshots',f.id+'.json');
    const correct=await fs.readFile(path.join(f.root,'sender','snapshots',f.id+'.json'));
    if(damaged){await fs.mkdir(path.dirname(target),{recursive:true});await fs.writeFile(target,'damaged');}
    const read=fs.readFile;
    let repaired=false;
    fs.readFile=async(name,...args)=>{
      const bytes=await read(name,...args);
      if(!repaired&&name===target) {
        repaired=true;
        await fs.writeFile(target+'.repaired',correct);
        await fs.rename(target+'.repaired',target);
      }
      return bytes;
    };
    syncBuiltinESMExports();
    let outcome;
    try{outcome=await f.send();}finally{fs.readFile=read;syncBuiltinESMExports();}
    assert.ok(repaired);
    const moved=await fs.readdir(path.join(f.replica,'damaged')).catch(error=>{if(error.code!=='ENOENT')throw error;return [];});
    assert.deepEqual(moved,[],'a new verified file should not be set aside as damaged');
    assert.equal(outcome.result.ownershipAccepted,true,outcome.fault?.message);
    await f.verify();
  });
}

test('a bad repair stream cannot displace a concurrent good repair at the same digest', {timeout:30000},async t=>{
  const f=await setup(t,4,true);
  await fs.writeFile(f.object,'damaged');
  const open=fs.open;
  let changed=false;
  fs.open=async(file,...args)=>{
    const h=await open(file,...args);
    if(!changed&&file.startsWith(f.replica+path.sep+'.transfer-')&&path.basename(file)===hash&&args[0]==='wx'){
      const sync=h.sync.bind(h);
      h.sync=async()=>{
        changed=true;
        await h.write(Buffer.from('!'),0,1,0);
        await sync();
        // Another receiver has meanwhile repaired the same hash.
        await fs.writeFile(f.object+'.good',level);await fs.rename(f.object+'.good',f.object);
      };
    }
    return h;
  };
  syncBuiltinESMExports();
  let first;
  try{first=await f.send();}finally{fs.open=open;syncBuiltinESMExports();}
  assert.ok(changed);
  assert.ok((await fs.readFile(f.object)).equals(level),'repair invalidated the other receiver’s usable object');
  if(first.result instanceof Error) {
    assert.equal(first.calls,0);assert.equal(await f.destination.statusOrNull(),undefined);
    assert.equal((await f.send()).result.ownershipAccepted,true);
  } else assert.equal(first.result.ownershipAccepted,true);
  await f.verify();
});

test('a healthy concurrent object repair is not mislabeled as damaged',async t=>{
  const f=await setup(t,3,true);
  await fs.writeFile(f.object,'bad');
  const open=fs.open;
  let hit=false;
  fs.open=async(file,...args)=>{
    const h=await open(file,...args);
    if(!hit&&file.startsWith(f.replica+path.sep+'.transfer-')&&path.basename(file)===hash&&args[0]==='wx'){
      hit=true;await fs.writeFile(f.object,level);
    }
    return h;
  };
  syncBuiltinESMExports();
  let result;
  try{result=await f.send();}finally{fs.open=open;syncBuiltinESMExports();}
  assert.ok(hit);assert.equal(result.result.ownershipAccepted,true);
  const quarantined=await fs.readdir(path.join(f.replica,'damaged')).catch(e=>{if(e.code==='ENOENT')return [];throw e;});
  assert.deepEqual(quarantined,[]);
  await f.verify();
});

for (const kind of ['object', 'manifest']) {
  test(`a repair arriving during ${kind} quarantine setup must not be moved to damaged`, {timeout:30000}, async t=>{
    const f=await setup(t,4,true);
    const target=kind==='object'?f.object:path.join(f.replica,'snapshots',f.id+'.json');
    const correct=kind==='object'?level:await fs.readFile(path.join(f.root,'sender','snapshots',f.id+'.json'));
    await fs.mkdir(path.dirname(target),{recursive:true});
    await fs.writeFile(target,'damaged');
    const directory=path.join(f.replica,'damaged');
    const mkdir=fs.mkdir;
    let changed=false;
    fs.mkdir=async(name,...args)=>{
      const r=await mkdir(name,...args);
      if(!changed&&name===directory) {
        changed=true;
        await fs.writeFile(target+'.repaired',correct);
        await fs.rename(target+'.repaired',target);
      }
      return r;
    };
    syncBuiltinESMExports();
    let result;
    try{result=await f.send();}finally{fs.mkdir=mkdir;syncBuiltinESMExports();}
    assert.ok(changed);
    assert.deepEqual(await fs.readdir(directory),[],'another receiver published a verified repair');
    assert.equal(result.result.ownershipAccepted,true,result.fault?.message);
    await f.verify();
  });
}
