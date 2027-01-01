// Actual service, job, relay, group move, ledger and restore in private scratch.
// Stand-ins: test identities, in-memory vault adapter, group budget, disk object provider.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { randomBytes } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import { syncBuiltinESMExports } from 'node:module';
import { RelayNode } from '../dist/src/core/relay.js';
import { AlwaysOnHost } from '../dist/src/core/always-on.js';
import { createIdentity } from '../dist/src/core/peer-transport.js';
import { loadIdentity } from '../dist/src/core/identity-store.js';
import { relayAlwaysOnStatus, relayKeepOnlineApprove, relayKeepOnlineRequest, receiveGroupHome, finishHomeMove } from '../dist/src/core/keep-online.js';
import { openRelayOperation } from '../dist/src/core/relay-client.js';
import { OwnershipLedger } from '../dist/src/core/ownership.js';
import { receiveSnapshot, sendSnapshot } from '../dist/src/core/transfers.js';
import { createSnapshot, loadManifest, materializeSnapshot } from '../dist/src/core/snapshots.js';
import { CloudHome } from '../dist/src/cloud/cloud-home.js';
import { LocalDiskObjectStore } from '../dist/src/premium/storage.js';
import { DataBackups, restoreDataBackup } from '../dist/src/premium/data-backup.js';
import { PremiumService } from '../dist/src/premium/server.js';

const loopback='127.0.0.1';
const get=async file=>JSON.parse(await fs.readFile(file,'utf8'));
const exists=async file=>fs.lstat(file).then(()=>true,e=>{if(e.code==='ENOENT')return false;throw e;});
const marker=revision=>Buffer.from(`A tiny synthetic world ${revision}.`);
async function serviceFixture(t, empty = false, diskOnly = false) {
  const root=await fs.mkdtemp(path.join(tmpdir(),'r7a4-service-'));
  const service=path.join(root,'operator'),bucket=path.join(root,'provider');
  const store=new LocalDiskObjectStore(bucket), key=randomBytes(32).toString('hex');
  const owner=await createIdentity(),group=await createIdentity(),fingerprint=group.fingerprint;
  const vaultValues=new Map();
  const vault={encrypt:value=>{const ref=randomBytes(16);vaultValues.set(ref.toString('hex'),value);return ref;},
    decrypt:ref=>vaultValues.get(ref.toString('hex'))};
  const log=[],closed=new Set(),active=[];
  const close=async target=>{if(!closed.has(target)){await target.close();closed.add(target);}};
  t.after(async()=>{
    try { for (const item of active.reverse()) await close(item); }
    finally { await fs.rm(root,{recursive:true,force:true,maxRetries:5}); }
  });
  // A production restart can prefer an earlier listener. These tests only ever allocate port zero.
  t.mock.method(AlwaysOnHost.prototype,'savedKeepOnlinePorts',async()=>({}));
  const start=async (at=service,releaseGraceMs=7*24*3600*1000)=>{
    const cloudRoot=path.join(at,'cloud');
    const identity=await loadIdentity(path.join(cloudRoot,'device'),vault);
    const cloud=new CloudHome(cloudRoot,{identity,vault,releaseGraceMs,suffix:'invalid',...(diskOnly ? {} : {objectStore:store}),uploadRetryMs:60000,log:line=>log.push(line),approvalTimeoutMs:6000});
    active.push(cloud);
    // Zero simulates a startup after expiry. A later policy change alone no longer
    // shortens the seven days promised in a previously committed receipt.
    const later = Date.now() + 8 * 24 * 3600 * 1000;
    const clock = releaseGraceMs === 0 ? t.mock.method(Date, 'now', () => later) : null;
    try { await cloud.open(); } finally { clock?.mock.restore(); }
    const api=new PremiumService({root:at,host:loopback,port:0,devMock:true,cloud});
    active.push(api);
    const endpoint=await api.start();
    assert.equal(endpoint.host,loopback);assert.ok(endpoint.port>0);
    const health=await fetch(endpoint.baseUrl+'/v1/health',{signal:AbortSignal.timeout(3000)});
    assert.equal((await health.json()).ok,true);
    cloud.useQuota(()=>1024*1024); // No accounts or providers are used.
    const worker=new DataBackups({vault,store,key,root:at,paths:['premium.sqlite','cloud'],keep:3});
    active.push(worker);
    const stop=async()=>{await close(api);await close(cloud);await close(worker);};
    const inspect=async()=>{
      const rows=await cloud.groups();assert.equal(rows.length,1);
      return rows[0];
    };
    return {cloud,api,worker,stop,inspect,at};
  };
  const first=await start();
  const old=path.join(root,'old-relay'),source=path.join(root,'source');
  const relay=new RelayNode(old,group,{log:()=>{},name:'Map'});active.push(relay);
  await relay.open();await relay.listen({host:loopback,port:0});
  await relay.trust('Synthetic owner',owner.fingerprint);await relay.setOwner(owner.fingerprint);
  await fs.mkdir(source);await fs.writeFile(path.join(source,'level.dat'),marker('A'));
  const a=await createSnapshot(source,path.join(old,'store'));
  if (!empty) await new OwnershipLedger(path.join(old,'ownership.sqlite'),fingerprint).initialize(a.id);
  const peer={fingerprint,...relay.endpoint};assert.equal(peer.host,loopback);
  const invite=await relay.createInvite({advertise:{host:loopback,port:peer.port}});
  const takeover=first.cloud.takeOver({invite:invite.code,label:'blue-hills',owner:'local'}).catch(e=>e);
  const end=Date.now()+5000;
  while(Date.now()<end){
    const view=await relayAlwaysOnStatus(owner,peer);
    if(view.request?.device===first.cloud.fingerprint) {await relayKeepOnlineApprove(owner,peer,first.cloud.fingerprint,true);break;}
    await wait(30);
  }
  const taken=await takeover;if(taken instanceof Error)throw taken;
  await close(relay);await first.cloud.flushUploads(5000);
  const row=await first.inspect();assert.equal(row.serving,true);assert.equal(row.custody,empty ? 'empty' : 'owned');
  const relative=path.relative(service,row.root);
  assert.equal(path.dirname(relative),path.join('cloud','groups'));
  const connect=async(current,op)=>{
    const ep=current.cloud.endpointOf(fingerprint);assert.equal(ep?.host,loopback);assert.ok(ep.port>0);
    return openRelayOperation(owner,{fingerprint,...ep},op);
  };
  const fetchCopy=async current=>{
    const local=await fs.mkdtemp(path.join(root,'copy-'));
    const socket=await connect(current,'fetch');
    let manifest;
    try {await receiveSnapshot(socket,fingerprint,local,async snap=>{manifest=snap;});}
    finally {socket.destroy();}
    assert.ok(manifest);
    const dest=path.join(await fs.mkdtemp(path.join(root,'view-')),'data');
    await materializeSnapshot(local,manifest.id,dest);
    return {manifest,bytes:await fs.readFile(path.join(dest,'level.dat'))};
  };
  const restore=async at=>restoreDataBackup({root:at,store,key});
  return {root,service,first,start,store,key,restore,fetchCopy,a,relative,fingerprint,owner,connect,log,vault};
}

test('Operator closes, restores at the original root and serves a fresh verified copy', {timeout:25000},async t=>{
  const f=await serviceFixture(t);
  const head=await f.first.inspect();
  assert.ok(await f.first.cloud.evictAll()>0);
  const archived=await f.first.worker.backupNow();
  await f.first.stop();
  await fs.rename(f.service,path.join(f.root,'offline'));
  const data=await f.restore(f.service);assert.equal(data.key,archived.key);
  const next=await f.start();const view=await next.inspect();
  t.diagnostic(JSON.stringify({serving:view.serving,owned:view.custody,rootMatches:view.root===head.root,bytes:view.cloudBytes}));
  const read=await f.fetchCopy(next);
  assert.deepEqual(read.manifest,f.a);assert.ok(read.bytes.equals(marker('A')));
  assert.equal(view.root,head.root);assert.equal(view.custody,'owned');
  await next.stop();
});

async function park(f,service,revision) {
  const local=path.join(f.root,'member'), files=path.join(local,'files');
  const ledger=new OwnershipLedger(path.join(local,'ownership.sqlite'),f.owner.fingerprint);
  const dir=path.join(local,'store');
  await fs.mkdir(local,{recursive:true});
  const socket=await f.connect(service,'claim');
  let base;
  try {
    await receiveSnapshot(socket,f.fingerprint,dir,async(snapshot,source,offer,verify)=>{
      assert.ok(offer);await verify();await ledger.acceptTransfer(offer,source,snapshot.id);base=snapshot;return true;
    });
  } finally {socket.destroy();}
  const end=Date.now()+3000;
  while ((await service.inspect()).custody!=='transferred') {
    assert.ok(Date.now()<end,'claim did not settle');await wait(15);
  }
  await fs.mkdir(files,{recursive:true});await fs.writeFile(path.join(files,'level.dat'),marker(revision));
  const result=await createSnapshot(files,dir,base.id);
  await ledger.updateSnapshot(result.id);
  const offer=await ledger.prepareTransfer(f.fingerprint,result.id);
  const sender=await f.connect(service,'park');
  try {
    const sent=await sendSnapshot(sender,dir,result.id,offer);
    assert.equal(sent.ownershipAccepted,true);await ledger.confirmTransfer(offer.id,f.fingerprint);
  } finally {sender.destroy();}
  await service.cloud.flushUploads(5000);
  assert.equal((await ledger.status()).state,'transferred');
  assert.equal((await service.inspect()).custody,'owned');
  return result;
}

for(const old of ['offline','newer']) {
  test(`Hold relocated service until reconciliation: previous root ${old}`,{timeout:25000},async t=>{
    const f=await serviceFixture(t);
    await f.first.cloud.evictAll();
    const archive=await f.first.worker.backupNow();
    let b;
    if(old==='newer') {
      b=await park(f,f.first,'B');
      const now=await f.fetchCopy(f.first);assert.deepEqual(now.manifest,b);assert.ok(now.bytes.equals(marker('B')));
      await f.first.cloud.evictAll();
    }
    await f.first.stop();
    if(old==='offline')await fs.rename(f.service,path.join(f.root,'offline'));
    const dest=path.join(f.root,'alternate');
    const recovered=await f.restore(dest);assert.equal(recovered.key,archive.key);
    const expected=path.join(dest,f.relative);
    assert.deepEqual(await loadManifest(path.join(expected,'store'),f.a.id),f.a);
    const object=await f.store.getObject(`groups/${f.fingerprint}/objects/${f.a.files[0].hash}`);
    assert.ok(object.equals(marker('A')),'A has not been retired');
    const ledger=new OwnershipLedger(path.join(expected,'ownership.sqlite'),f.fingerprint);
    assert.equal((await ledger.status()).snapshotId,f.a.id);
    // An archive can predate a newer holder. Without reconciliation, neither copy may be served.
    const stale=path.join(f.service,f.relative);
    await assert.rejects(f.start(dest),/restore.*original|reconcile/i);
    const oldExists=await exists(stale);
    assert.equal((await ledger.status()).snapshotId,f.a.id);
    if (b) assert.equal((await new OwnershipLedger(path.join(stale,'ownership.sqlite'),f.fingerprint).status()).snapshotId,b.id);
    // Positive control: the very same archive and provider at the original location.
    if(await exists(f.service))await fs.rename(f.service,path.join(f.root,'kept-stale'));
    await f.restore(f.service);const retry=await f.start();
    const good=await f.fetchCopy(retry);assert.deepEqual(good.manifest,f.a);assert.ok(good.bytes.equals(marker('A')));
    await retry.stop();
    if(old==='offline')assert.equal(oldExists,false,'must never initialize a group in the previous root');
  });
}

for(const phase of ['before operator scan','during operator scan']) {
  test(`Member parks B ${phase}, C after same-location recovery`,{timeout:25000},async t=>{
    const f=await serviceFixture(t);
    const dir=path.join(f.service,f.relative), budget=marker('A').length*2;
    f.first.cloud.useQuota(()=>budget);
    let b;
    const commit=async()=>{ b=await park(f,f.first,'B');await f.first.cloud.evictAll(); };
    if(phase.startsWith('before'))await commit();
    const read=fs.readdir;let reached=false;
    fs.readdir=async(folder,...args)=>{
      const names=await read(folder,...args);
      if(folder===path.join(dir,'cloud-manifests')&&!reached){
        reached=true;if(!b)await commit();
      }
      return names;
    };
    syncBuiltinESMExports();
    let archive;
    try {archive=await f.first.worker.backupNow();}
    finally {fs.readdir=read;syncBuiltinESMExports();}
    assert.ok(reached);assert.ok(b);assert.ok(archive.uploaded);
    await f.first.stop();
    await fs.rename(f.service,path.join(f.root,'offline'));
    await f.restore(f.service);
    const mirror=await exists(path.join(dir,'cloud-manifests',b.id+'.json'));
    const next=await f.start();next.cloud.useQuota(()=>budget);
    const stream=f.store.openStream.bind(f.store);let hit=false;
    t.mock.method(f.store,'openStream',async key=>{
      if(!hit&&key===`groups/${f.fingerprint}/objects/${b.files[0].hash}`){hit=true;throw Error('transient provider interruption');}
      return stream(key);
    });
    await assert.rejects(f.fetchCopy(next));assert.ok(hit);
    const retry=await f.fetchCopy(next);assert.deepEqual(retry.manifest,b);assert.ok(retry.bytes.equals(marker('B')));
    assert.equal((await next.inspect()).custody,'owned');
    const c=await park(f,next,'C');
    await next.cloud.evictAll();const current=await f.fetchCopy(next);
    assert.deepEqual(current.manifest,c);assert.ok(current.bytes.equals(marker('C')));
    const after=await next.inspect();
    t.diagnostic(JSON.stringify({mirror,after:after.cloudBytes,kept:after.revisions,budget,pending:after.pendingUpload,problem:after.problem,interruption:hit,bytes:[retry.bytes.toString(),current.bytes.toString()],log:f.log.slice(-2)}));
    await next.stop();
    assert.equal(after.revisions,2);assert.equal(after.cloudBytes,budget);
  });
}

for(const immediate of [false,true]) {
  test(`Released group records restored elsewhere, expiry due=${immediate}`,{timeout:25000},async t=>{
    const f=await serviceFixture(t);
    const peer={fingerprint:f.fingerprint,...f.first.cloud.endpointOf(f.fingerprint)};
    await relayKeepOnlineRequest(f.owner,peer,'address');
    await relayKeepOnlineApprove(f.owner,peer,f.owner.fingerprint,true);
    const home=await receiveGroupHome(f.owner,peer,path.join(f.root,'back-home'),f.vault);
    assert.equal(await finishHomeMove(f.owner,home.root),'serving');
    const file=path.join(f.service,'cloud','cloud-groups.json');
    const end=Date.now()+5000;
    while(!(await get(file)).groups[0]?.releasedAt){assert.ok(Date.now()<end,'waiting for release');await wait(20);}
    const backup=await f.first.worker.backupNow();assert.ok(backup.uploaded);
    await f.first.stop();
    // Simulate an operator retaining the original source for diagnosis after recovery to another disk.
    const original=path.join(f.service,f.relative), note=path.join(original,'post-archive-notes.txt');
    await fs.writeFile(note,'kept only on original disk');
    const dest=path.join(f.root,'alternate');await f.restore(dest);
    const recovered=path.join(dest,f.relative);
    assert.ok(await exists(recovered));assert.equal(await exists(path.join(recovered,path.basename(note))),false);
    const durable=`groups/${f.fingerprint}/objects/${f.a.files[0].hash}`;
    const held=await f.store.getObject(durable);
    await assert.rejects(f.start(dest,immediate?0:86400000),/restore.*original|reconcile/i);
    assert.deepEqual(await f.store.getObject(durable),held,'do not purge the shared provider either');
    const originalPresent=await exists(original),restoredPresent=await exists(recovered);
    const noteBytes=await fs.readFile(note,'utf8').catch(e=>e.code);
    t.diagnostic(JSON.stringify({originalPresent,restoredPresent,noteBytes}));
    // The user's handed-back world itself is independently intact.
    await materializeSnapshot(path.join(home.root,'store'),f.a.id,path.join(f.root,'returned'));
    assert.ok((await fs.readFile(path.join(f.root,'returned/level.dat'))).equals(marker('A')));
    assert.equal(noteBytes,'kept only on original disk');assert.ok(originalPresent);
    assert.ok(restoredPresent);
  });
}

for (const phase of ['queue save', 'queue held']) {
  test(`Cloud never advertises a closed or unready game endpoint: ${phase}`, {timeout: 30000}, async t => {
    const f = await serviceFixture(t);
    const head = await f.first.inspect();
    await f.first.stop();
    // A restart with local files saved but an upload not yet queued.
    const stateFile = path.join(head.root, 'cloud-storage.json');
    await fs.rename(stateFile, path.join(f.root, 'preserved-before-start'));
    // The first queue checkpoint precedes the mirror and all remote PUTs.
    // A surviving mirror instead signals a lost inventory (separate case below).
    await fs.rename(path.join(head.root, 'cloud-manifests'), path.join(f.root, 'preserved-mirrors'));
    await fs.rename(path.join(f.root, 'provider', 'groups'), path.join(f.root, 'preserved-provider'));
    assert.deepEqual(await fs.readFile(path.join(head.root, 'store', 'objects', f.a.files[0].hash)), marker('A'));
    const original = fs.rename;
    let hit = false, during, unpause;
    const blocked = new Promise(resolve => { unpause = resolve; });
    const restore = CloudHome.prototype.open;
    let instance;
    t.mock.method(CloudHome.prototype, 'open', async function (...args) {
      instance = this;
      return restore.apply(this, args);
    });
    fs.rename = async (from, to, ...args) => {
      if (to === stateFile && !hit) {
        hit = true;
        during = instance.resolve(head.label);
        if (phase === 'queue save') throw Object.assign(new Error('test storage interrupted'), {code: 'EIO'});
        await blocked;
      }
      return original(from, to, ...args);
    };
    syncBuiltinESMExports();
    let opened;
    try {
      const ready = f.start();
      if (phase === 'queue held') {
        const end = Date.now() + 10000;
        while (!hit && Date.now() < end) await wait(10);
        unpause();
      }
      opened = await ready;
    } finally { unpause(); fs.rename = original; syncBuiltinESMExports(); }
    assert.ok(hit, 'interrupted the actual storage checkpoint');
    const info = await opened.inspect();
    const [owner] = await opened.cloud.ownerGroups(head.owner);
    const route = opened.cloud.resolve(head.label);
    t.diagnostic(JSON.stringify({phase, during, route, serving:info.serving, owner:owner.state, problem:owner.problem}));
    if (phase === 'queue save') {
      assert.equal(info.serving, false, 'the worker closed, not a live destination');
      assert.notEqual(owner.state, 'serving');
      assert.equal(route, null);
      assert.equal(opened.cloud.endpointOf(f.fingerprint), null);
      assert.match(owner.problem ?? '', /could not start|couldn.t start|not ready/i);
    } else {
      assert.equal(info.serving, true);
      await opened.cloud.flushUploads(5000);
    }
    await opened.stop();
    const recovered = await f.start();
    await recovered.cloud.flushUploads(5000);
    assert.deepEqual(await f.store.getObject(`groups/${f.fingerprint}/objects/${f.a.files[0].hash}`), marker('A'));
    const copy = await f.fetchCopy(recovered);
    assert.deepEqual(copy.manifest, f.a);
    assert.ok(copy.bytes.equals(marker('A')));
    assert.equal(during, null, 'a page refresh may happen before the startup checkpoint finishes');
  });
}

test('Cloud holds a missing inventory with prior uploads until the matching record returns', {timeout: 30000}, async t => {
  const f = await serviceFixture(t);
  const head = await f.first.inspect();
  assert.ok(await f.first.cloud.evictAll() > 0);
  await f.first.stop();
  const state = path.join(head.root, 'cloud-storage.json');
  const saved = path.join(f.root, 'detached');
  await fs.rename(state, saved);
  const opened = await f.start();
  assert.equal((await opened.inspect()).serving, false);
  assert.equal(opened.cloud.resolve(head.label), null);
  assert.equal(opened.cloud.endpointOf(f.fingerprint), null);
  const [owner] = await opened.cloud.ownerGroups(head.owner);
  assert.notEqual(owner.state, 'serving');
  assert.match(owner.problem ?? '', /could not start|couldn.t start|not ready/i);
  assert.equal(await exists(state), false);
  assert.deepEqual(await f.store.getObject(`groups/${f.fingerprint}/objects/${f.a.files[0].hash}`), marker('A'));
  await opened.stop();
  await fs.rename(saved, state);
  const recovered = await f.start();
  const copy = await f.fetchCopy(recovered);
  assert.deepEqual(copy.manifest, f.a);
  assert.ok(copy.bytes.equals(marker('A')));
});

for (const kind of ['group','device','other valid key','vault disabled']) {
  test(`Keep a good point when the ${kind} identity is damaged or unavailable`,{timeout:35000},async t=>{
    const f=await serviceFixture(t); const index='backups/server-data/latest.json';
    await f.first.cloud.evictAll();const point=await f.first.worker.backupNow();await f.first.stop();
    const target=path.join(f.service,kind==='device'?'cloud/device':f.relative,'identity.json');
    const record=await get(target);
    if (kind!=='vault disabled') {
      record.encryptedKey=kind==='other valid key'?(await get(path.join(f.service,'cloud/device/identity.json'))).encryptedKey:'damaged';
      await fs.writeFile(target,JSON.stringify(record));
    }
    const vault=kind==='vault disabled'?undefined:f.vault;
    const worker=new DataBackups({vault,root:f.service,store:f.store,key:f.key,paths:['premium.sqlite','cloud'],keep:1});
    try {await assert.rejects(worker.backupNow(),/vault|identity/i);}finally{await worker.close();}
    assert.equal(JSON.parse(await f.store.getObject(index)).key,point.key);
    await fs.rename(f.service,path.join(f.root,'old-service'));await f.restore(f.service);
    const r=await f.start();const copy=await f.fetchCopy(r);assert.deepEqual(copy.bytes,marker('A'));await r.stop();
  });
}

test('S04: an offline or released group still reserves its actual storage through failed purge and restart', {timeout:45_000}, async t=>{
  const f=await serviceFixture(t);
  const durable=`groups/${f.fingerprint}/objects/${f.a.files[0].hash}`;
  const held=await f.store.getObject(durable);
  assert.deepEqual(held,marker('A'));
  const reserved=cloud=>{
    assert.equal(cloud.ownerBytes('local'),held.length);
    assert.equal(cloud.ownerBytes('other'),0);
    assert.equal(cloud.ownerBytes('local',f.fingerprint),0);
  };
  reserved(f.first.cloud);
  const peer={fingerprint:f.fingerprint,...f.first.cloud.endpointOf(f.fingerprint)};
  await relayKeepOnlineRequest(f.owner,peer,'address');
  await relayKeepOnlineApprove(f.owner,peer,f.owner.fingerprint,true);
  const home=await receiveGroupHome(f.owner,peer,path.join(f.root,'back-home'),f.vault);
  assert.equal(await finishHomeMove(f.owner,home.root),'serving');
  const file=path.join(f.service,'cloud','cloud-groups.json');
  const end=Date.now()+5000;
  while(!(await get(file)).groups[0]?.releasedAt){assert.ok(Date.now()<end,'waiting for release');await wait(20);}
  reserved(f.first.cloud); await f.first.stop();
  const expiry=await f.start();
  assert.equal(expiry.cloud.endpointOf(f.fingerprint),null);
  reserved(expiry.cloud);await expiry.stop();
  const remove=f.store.deleteObject.bind(f.store);
  let failed=0;
  f.store.deleteObject=async key=>{
    if (key===durable) {failed++;throw new Error('Fixture provider unavailable');}
    return remove(key);
  };
  for(let attempt=1;attempt<=2;attempt++){
    const offline=await f.start(f.service,0);
    assert.equal(failed,attempt);
    assert.deepEqual(await f.store.getObject(durable),held);
    assert.equal((await get(file)).groups.length,1);
    reserved(offline.cloud);await offline.stop();
  }
  f.store.deleteObject=remove;
  const done=await f.start(f.service,0);
  assert.equal(done.cloud.ownerBytes('local'),0);
  assert.equal(await f.store.getObject(durable),null);
  assert.equal((await get(file)).groups.length,0);
  await done.stop();
});

test('S04: a group that cannot open still reserves its stored world across service restarts', {timeout:35000}, async t=>{
  const f=await serviceFixture(t);
  await f.first.stop();
  const file=path.join(f.service,f.relative,'identity.json');
  const original=await fs.readFile(file);
  const expected=marker('A');
  const durable=`groups/${f.fingerprint}/objects/${f.a.files[0].hash}`;
  await fs.writeFile(file,'{}');
  const refused=await f.start();
  assert.equal(refused.cloud.endpointOf(f.fingerprint),null);
  assert.deepEqual(await f.store.getObject(durable),expected);
  assert.equal(refused.cloud.ownerBytes('local'),expected.length);
  assert.equal((await refused.inspect()).cloudBytes,expected.length);
  assert.equal((await refused.cloud.ownerGroups('local'))[0].cloudBytes,expected.length);
  await refused.stop();
  await fs.writeFile(file,original);
  const restarted=await f.start();
  assert.equal(restarted.cloud.ownerBytes('local'),expected.length);
  assert.deepEqual((await f.fetchCopy(restarted)).bytes,expected);
  await restarted.stop();
});

test('S04: group and account storage views agree, even after a world moves back to its owner', {timeout:35_000}, async t=>{
  const f=await serviceFixture(t);
  const {token}=f.first.api.store.createSession('local');
  const seen=async()=>{
    const call=async route=>{
      const response=await fetch(f.first.api.baseUrl+route,{headers:{authorization:'Bearer '+token}});
      assert.equal(response.status,200);
      return response.json();
    };
    const status=await call('/v1/cloud/groups');
    assert.equal(status.usedBytes,marker('A').length);
    assert.equal((await call('/v1/subscription')).cloudSync.usedBytes,status.usedBytes);
  };
  await seen();
  const peer={fingerprint:f.fingerprint,...f.first.cloud.endpointOf(f.fingerprint)};
  await relayKeepOnlineRequest(f.owner,peer,'address');
  await relayKeepOnlineApprove(f.owner,peer,f.owner.fingerprint,true);
  const home=await receiveGroupHome(f.owner,peer,path.join(f.root,'back-home'),f.vault);
  assert.equal(await finishHomeMove(f.owner,home.root),'serving');
  const file=path.join(f.service,'cloud','cloud-groups.json');
  const end=Date.now()+5000;
  while(!(await get(file)).groups[0]?.releasedAt){assert.ok(Date.now()<end,'waiting for release');await wait(20);}
  await seen();
  assert.deepEqual(await f.first.cloud.ownerGroups('local'),[]);
  await f.first.stop();
});

async function returnAndStop(f, current) {
  const peer = {fingerprint: f.fingerprint, ...current.cloud.endpointOf(f.fingerprint)};
  await relayKeepOnlineRequest(f.owner, peer, 'address');
  await relayKeepOnlineApprove(f.owner, peer, f.owner.fingerprint, true);
  const home = await receiveGroupHome(f.owner, peer, path.join(f.root, 'home-again'), f.vault);
  assert.equal(await finishHomeMove(f.owner, home.root), 'serving');
  const catalog = path.join(f.service, 'cloud/cloud-groups.json');
  const end = Date.now() + 12_000;
  while (!(await get(catalog)).groups[0]?.releasedAt) { assert.ok(Date.now() < end, 'return'); await wait(20); }
  await current.stop();
  return {home, catalog};
}

async function reclaim(f, current, home, custody) {
  const group = await loadIdentity(home.root, f.vault);
  assert.equal(group.fingerprint, f.fingerprint);
  const previous = new RelayNode(home.root, group, {log: () => {}, name: 'Map'});
  try {
    await previous.open(); await previous.listen({host: loopback, port: 0});
    const peer = {fingerprint: f.fingerprint, ...previous.endpoint};
    const invite = await previous.createInvite({advertise: {host: loopback, port: peer.port}});
    const pending = current.cloud.takeOver({invite: invite.code, label: 'blue-hills', owner: 'local', approvalTimeoutMs: 12_000}).catch(e => e);
    const end = Date.now() + 12_000;
    while (Date.now() < end) {
      const view = await relayAlwaysOnStatus(f.owner, peer);
      if (view.request?.device === current.cloud.fingerprint) {
        await relayKeepOnlineApprove(f.owner, peer, current.cloud.fingerprint, true);
        break;
      }
      await wait(30);
    }
    const answer = await pending;
    if (answer instanceof Error) throw answer;
    assert.equal(answer.group, f.fingerprint);
    await current.cloud.flushUploads(12_000);
    const row = await current.inspect();
    assert.equal(row.serving, true);
    assert.equal(row.custody, custody);
  } finally { await previous.close(); }
}

test('S04: an empty group can return to the owner, expire and move to Cloud again', {timeout: 45_000}, async t => {
  const f = await serviceFixture(t, true);
  const {home, catalog} = await returnAndStop(f, f.first);
  const restarted = await f.start(f.service, 0);
  assert.deepEqual((await get(catalog)).groups, [], f.log.join(' '));
  await reclaim(f, restarted, home, 'empty');
  assert.equal(restarted.cloud.ownerBytes('local'), 0);
});

for (const diskOnly of [true, false]) test(`S01: a confirmed empty group does not block backups (${diskOnly ? 'disk only' : 'tiered'})`, {timeout: 35000}, async t => {
  const f = await serviceFixture(t, true, diskOnly);
  await f.first.worker.backupNow();
  await f.first.stop();
  await fs.rename(f.service, path.join(f.root, 'disconnected'));
  await f.restore(f.service);
  const restart = await f.start();
  const group = await restart.inspect();
  assert.equal(group.custody, 'empty');
  assert.equal(group.serving, true);
  assert.equal(group.cloudBytes, 0);
  const snap = await firstPark(f, restart);
  const read = await f.fetchCopy(restart);
  assert.deepEqual(read.manifest, snap);
  assert.deepEqual(read.bytes, marker('first park'));
});

test('S01: an empty receipt cannot substitute for another group or override conflicting records', { timeout: 35_000 }, async t => {
  const f = await serviceFixture(t, true);
  const {root} = await f.first.inspect();
  await f.first.stop();
  const file = path.join(root, 'ownership.sqlite');
  const {DatabaseSync} = await import('node:sqlite');
  const setId = fingerprint => {
    const db = new DatabaseSync(file, { readOnly: false });
    try { assert.equal(db.prepare('UPDATE empty_group SET fingerprint=?').run(fingerprint).changes, 1); }
    finally { db.close(); }
  };
  const offline = new DataBackups({vault: f.vault, store: f.store, key: f.key, root: f.service, paths: ['premium.sqlite', 'cloud']});
  try {
    setId('f'.repeat(64));
    await assert.rejects(offline.backupNow(), /ownership|missing/i);
    setId(f.fingerprint);
    const tierPath = path.join(root, 'cloud-storage.json');
    const tier = await get(tierPath);
    await fs.writeFile(tierPath, JSON.stringify({...tier, uploaded: {['c'.repeat(64)]: 13}}));
    await assert.rejects(offline.backupNow(), /conflicting storage/i);
    await fs.unlink(tierPath);
    await assert.rejects(offline.backupNow(), /missing/i);
    await fs.writeFile(tierPath, JSON.stringify(tier));
    await offline.backupNow();
    await fs.rename(file, path.join(f.root, 'missing-receipt'));
    await assert.rejects(offline.backupNow(), /ownership|missing/i);
  } finally { await offline.close(); }
});

async function firstPark(f, current) {
  const local = path.join(f.root, 'member'), files = path.join(local, 'files');
  const ledger = new OwnershipLedger(path.join(local, 'ownership.sqlite'), f.owner.fingerprint);
  const dir = path.join(local, 'store');
  await fs.mkdir(files, {recursive: true});
  await fs.writeFile(path.join(files, 'level.dat'), marker('first park'));
  const snap = await createSnapshot(files, dir);
  await ledger.initialize(snap.id);
  const offer = await ledger.prepareTransfer(f.fingerprint, snap.id);
  const sender = await f.connect(current, 'park');
  try {
    assert.equal((await sendSnapshot(sender, dir, snap.id, offer)).ownershipAccepted, true);
    await ledger.confirmTransfer(offer.id, f.fingerprint);
  } finally { sender.destroy(); }
  assert.equal((await ledger.status()).state, 'transferred');
  await current.cloud.flushUploads(12_000);
  assert.equal((await current.inspect()).custody, 'owned');
  return snap;
}

test('S01: the first park supersedes an empty group; lost custody is never treated as empty', {timeout: 45_000}, async t => {
  const f = await serviceFixture(t, true);
  const snap = await firstPark(f, f.first);
  const head = await f.first.inspect();
  const committed = await f.first.worker.backupNow();
  await f.first.stop();
  const ledger = path.join(head.root, 'ownership.sqlite');
  const {DatabaseSync} = await import('node:sqlite');
  const inspect = new DatabaseSync(ledger);
  try {
    assert.equal(inspect.prepare('SELECT count(*) AS n FROM empty_group').get().n, 0);
    assert.equal(inspect.prepare('DELETE FROM ownership WHERE id=1').run().changes, 1);
  } finally { inspect.close(); }
  const offline = new DataBackups({vault: f.vault, store: f.store, key: f.key, root: f.service, paths: ['premium.sqlite', 'cloud']});
  try {
    await assert.rejects(offline.backupNow(), /ownership|missing/i);
    await fs.rename(ledger, path.join(f.root, 'missing-ledger'));
    await assert.rejects(offline.backupNow(), /ownership|missing/i);
  } finally { await offline.close(); }
  await fs.rename(f.service, path.join(f.root, 'offline'));
  assert.equal((await f.restore(f.service)).key, committed.key);
  const restart = await f.start();
  const read = await f.fetchCopy(restart);
  assert.deepEqual(read.manifest, snap);
  assert.deepEqual(read.bytes, marker('first park'));
});

// A single group may live on a larger volume. The archive still uses logical
// service-relative paths, never a link that would reach into the source disk.
async function linkedGroup(t, {cached = false} = {}) {
  const f = await serviceFixture(t);
  const dir = path.join(f.service, f.relative);
  if (!cached) await f.first.cloud.evictAll();
  await f.first.stop();
  const external = path.join(f.root, 'second-volume');
  await fs.rename(dir, external);
  await fs.symlink(external, dir, 'junction');
  const key = `groups/${f.fingerprint}/objects/${f.a.files[0].hash}`;
  const backups = new DataBackups({root: f.service, paths: ['premium.sqlite', 'cloud'], vault: f.vault, key: f.key, store: f.store});
  return {...f, dir, external, backups, worldKey: key};
}

for (const cached of [false, true]) test(`S01: back up a configured linked home (${cached ? 'cache only' : 'remote only'}) and recover without either volume`, {timeout: 45_000}, async t => {
  const f = await linkedGroup(t, {cached});
  const cache = path.join(f.external, 'store', 'objects', f.a.files[0].hash);
  assert.deepEqual(await f.store.getObject(f.worldKey), marker('A'));
  if (cached) {
    assert.deepEqual(await fs.readFile(cache), marker('A'));
    await f.store.deleteObject(f.worldKey);
  } else await assert.rejects(fs.stat(cache), {code: 'ENOENT'});
  let point;
  try { point = await f.backups.backupNow(); } finally { await f.backups.close(); }
  assert.ok(point.uploaded);
  await fs.rename(f.service, path.join(f.root, 'offline'));
  await fs.rename(f.external, path.join(f.root, 'lost-volume'));
  await fs.rename(path.join(f.root, 'provider', 'groups'), path.join(f.root, 'lost-bucket'));
  assert.equal((await f.restore(f.service)).key, point.key);
  assert.equal((await fs.lstat(f.dir)).isDirectory(), true);
  const next = await f.start();
  assert.equal((await next.inspect()).serving, true, f.log.join(' '));
  const read = await f.fetchCopy(next);
  assert.deepEqual(read.manifest, f.a);
  assert.deepEqual(read.bytes, marker('A'));
});

test('S01: the link exception is only for an unchanged catalogued group; a nested, swapped, unknown or broken link stops backup', {timeout: 45_000}, async t => {
  const f = await linkedGroup(t);
  const index = 'backups/server-data/latest.json';
  const away = path.join(f.root, 'other');
  await fs.mkdir(away);
  const other = await loadIdentity(away, f.vault);
  assert.notEqual(other.fingerprint, f.fingerprint);
  const redirect = async target => { await fs.unlink(f.dir); await fs.symlink(target, f.dir, 'junction'); };
  const read = fs.readdir;
  let switched = false, switchOnRead = false, visitedOther = false;
  fs.readdir = async function (dir, ...args) {
    const actual = await fs.realpath(dir);
    if (actual === await fs.realpath(away)) visitedOther = true;
    const files = await read(dir, ...args);
    if (switchOnRead && !switched && actual === await fs.realpath(f.external)) {
      switched = true;
      await redirect(away);
    }
    return files;
  };
  syncBuiltinESMExports();
  try {
    const point = await f.backups.backupNow();
    const unchanged = async () => assert.equal(JSON.parse(await f.store.getObject(index)).key, point.key);
    const nested = path.join(f.external, 'other');
    await fs.symlink(away, nested, 'junction');
    await assert.rejects(f.backups.backupNow(), /link|folder/i);
    await unchanged(); await fs.unlink(nested);
    const unknown = path.join(path.dirname(f.dir), 'unknown');
    await fs.symlink(away, unknown, 'junction');
    await assert.rejects(f.backups.backupNow(), /link|group/i);
    await unchanged(); await fs.unlink(unknown);
    await redirect(path.join(f.root, 'absent'));
    await assert.rejects(f.backups.backupNow(), /missing|link|folder|ENOENT/i);
    await unchanged(); await redirect(away);
    await assert.rejects(f.backups.backupNow(), /identity|group/i);
    await unchanged(); await redirect(f.external);
    switchOnRead = true;
    await assert.rejects(f.backups.backupNow(), /identity|group|link|folder/i);
    assert.equal(switched, true);
    assert.equal(visitedOther, false, 'never enumerate the unrelated target');
    await unchanged(); await redirect(f.external);
    assert.equal((await f.backups.backupNow()).uploaded, false);
    await unchanged();
  } finally { fs.readdir = read; syncBuiltinESMExports(); await f.backups.close(); }
});

test('S01: linked groups directory admits only configured identities and no stray folders', {timeout: 45_000}, async t => {
  const f = await serviceFixture(t);
  await f.first.stop();
  const parent = path.join(f.service, 'cloud', 'groups'), target = path.join(f.root, 'group-disk');
  await fs.rename(parent, target);
  await fs.symlink(target, parent, 'junction');
  const worker = new DataBackups({root: f.service, paths: ['premium.sqlite', 'cloud'], vault: f.vault, key: f.key, store: f.store});
  try {
    const point = await worker.backupNow();
    assert.ok(point.uploaded);
    const unknown = path.join(target, 'private');
    await fs.mkdir(unknown);
    await fs.writeFile(path.join(unknown, 'unrelated'), 'never collect');
    await assert.rejects(worker.backupNow(), /link|folder|group/i);
    assert.equal(JSON.parse(await f.store.getObject('backups/server-data/latest.json')).key, point.key);
  } finally { await worker.close(); }
  await fs.rename(f.service, path.join(f.root, 'offline'));
  await fs.rename(target, path.join(f.root, 'lost-group-disk'));
  await f.restore(f.service);
  const restart = await f.start();
  assert.deepEqual((await f.fetchCopy(restart)).bytes, marker('A'));
  await assert.rejects(fs.stat(path.join(parent, 'private')), {code: 'ENOENT'});
});

test('S01: replacing a nested directory after listing it cannot redirect a read into another home', {timeout: 45_000}, async t => {
  const f = await linkedGroup(t, {cached: true});
  const snapshots = path.join(f.external, 'store', 'snapshots');
  const other = path.join(f.root, 'other-home');
  await fs.cp(snapshots, other, {recursive: true});
  const victim = path.join(other, `${f.a.id}.json`);
  const actual = await fs.realpath(victim);
  const list = fs.readdir, read = fs.readFile;
  let switched = false, redirected = false;
  fs.readdir = async (dir, ...args) => {
    const entries = await list(dir, ...args);
    if (!switched && path.relative(snapshots, await fs.realpath(dir)) === '') {
      switched = true;
      await fs.rename(snapshots, path.join(f.root, 'saved-manifests'));
      await fs.symlink(other, snapshots, 'junction');
    }
    return entries;
  };
  fs.readFile = async (file, ...args) => {
    if (switched && typeof file === 'string' && file.endsWith(`${f.a.id}.json`)
      && await fs.realpath(file).catch(() => null) === actual) redirected = true;
    return read(file, ...args);
  };
  syncBuiltinESMExports();
  try {
    const outcome = await f.backups.backupNow().catch(error => error);
    assert.equal(switched, true);
    assert.equal(redirected, false, 'did not follow a newly introduced link');
    assert.ok(outcome instanceof Error && /changed|link|folder/i.test(outcome.message));
    assert.equal(await f.store.getObject('backups/server-data/latest.json'), null);
  } finally { fs.readFile = read; fs.readdir = list; syncBuiltinESMExports(); await f.backups.close(); }
});

async function releaseToOwner(f) {
  const current = await f.start(f.service);
  const {home, catalog} = await returnAndStop(f, current);
  return {home, catalog};
}

test('S04: a released linked group is cleared, its link removed, and it can move back', {timeout: 45_000}, async t => {
  const f = await linkedGroup(t, {cached: true});
  await f.backups.close();
  const neighbour = path.join(f.root, 'neighbour.txt');
  await fs.writeFile(neighbour, 'unrelated');
  const {home, catalog} = await releaseToOwner(f);
  const next = await f.start(f.service, 0);
  assert.deepEqual((await get(catalog)).groups, [], f.log.join(' '));
  await assert.rejects(fs.lstat(f.dir), {code: 'ENOENT'});
  assert.deepEqual(await fs.readdir(f.external), []);
  assert.equal(await fs.readFile(neighbour, 'utf8'), 'unrelated');
  await reclaim(f, next, home, 'owned');
});

for (const replaced of [false, true]) test(`S04: interrupted local removal ${replaced ? 'never extends to a replacement folder' : 'is finished after a restart'}`, {timeout: 45_000}, async t => {
  const f = await serviceFixture(t);
  const dir = path.join(f.service, f.relative);
  await f.first.stop();
  const {catalog} = await releaseToOwner(f);
  const remove = fs.rm, removeDir = fs.rmdir;
  let interrupted = false;
  const same = target => path.relative(dir, String(target)) === '';
  fs.rm = async (target, ...args) => {
    if (!interrupted && same(target)) { interrupted = true; await fs.unlink(path.join(dir, 'identity.json')); throw new Error('disk interrupted'); }
    return remove(target, ...args);
  };
  fs.rmdir = async (target, ...args) => {
    if (!interrupted && same(target)) { interrupted = true; throw new Error('disk interrupted'); }
    return removeDir(target, ...args);
  };
  syncBuiltinESMExports();
  let second;
  try { second = await f.start(f.service, 0); }
  finally { fs.rm = remove; fs.rmdir = removeDir; syncBuiltinESMExports(); }
  assert.equal(interrupted, true);
  assert.equal((await get(catalog)).groups.length, 1);
  await second.stop();
  if (replaced) {
    await fs.rename(dir, path.join(f.root, 'original'));
    await fs.mkdir(dir);
    await fs.writeFile(path.join(dir, 'private.txt'), 'someone else');
  }
  await f.start(f.service, 0);
  if (replaced) {
    assert.equal(await fs.readFile(path.join(dir, 'private.txt'), 'utf8'), 'someone else');
    assert.equal((await get(catalog)).groups.length, 1);
  } else {
    assert.deepEqual((await get(catalog)).groups, [], f.log.join(' '));
    await assert.rejects(fs.lstat(dir), {code: 'ENOENT'});
  }
});

test('S01: service backups keep running after the last group under a linked groups folder is purged', {timeout: 45_000}, async t => {
  const f = await serviceFixture(t);
  await f.first.stop();
  const parent = path.join(f.service, 'cloud', 'groups'), target = path.join(f.root, 'group-disk');
  await fs.rename(parent, target);
  await fs.symlink(target, parent, 'junction');
  const {catalog} = await releaseToOwner(f);
  await (await f.start(f.service, 0)).stop();
  assert.deepEqual((await get(catalog)).groups, []);
  const worker = new DataBackups({root: f.service, paths: ['premium.sqlite', 'cloud'], vault: f.vault, key: f.key, store: f.store});
  try {
    assert.ok((await worker.backupNow()).uploaded);
    await fs.mkdir(path.join(target, 'private'));
    await assert.rejects(worker.backupNow(), /link|folder|group/i);
  } finally { await worker.close(); }
});
