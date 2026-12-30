import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { setTimeout as pause } from 'node:timers/promises';
import { syncBuiltinESMExports } from 'node:module';
import { SeedHostApplication } from '../dist/src/core/application.js';
import { createIdentity } from '../dist/src/core/peer-transport.js';
import { RelayNode } from '../dist/src/core/relay.js';
import { loadManifest, materializeSnapshot } from '../dist/src/core/snapshots.js';
import { relayHostState, relayRecoveryStatus } from '../dist/src/core/relay-client.js';

const guest = 'world/playerdata/summit.dat';
const read = dir => fs.readFile(path.join(dir,guest),'utf8');
const write = async (dir,mark) => {
  await fs.mkdir(path.dirname(path.join(dir,guest)),{recursive:true});
  await fs.writeFile(path.join(dir,guest),mark);
};
const save = pc => path.join(pc.root,'state.json');
const fallback = pc => path.join(pc.root,'state.last-good.json');
const idle = async pc => {
  for(let n=0;n<800;n++) {
    if (!pc.busy && !pc.installs.size && !pc.handbackRun) return;
    await pause(10);
  }
  throw Error('fixture app did not become idle');
};
async function restore(root,store,id) {
  const dest=path.join(root,randomUUID());
  await materializeSnapshot(store,id,dest);
  return read(dest);
}
async function pair(t,relayOptions={}) {
  const root = await fs.mkdtemp(path.join(tmpdir(),'r7a2-twice-'));
  const [a,b,hub] = await Promise.all([createIdentity(),createIdentity(),createIdentity()]);
  const relay = new RelayNode(path.join(root,'coordinator'),hub,{log(){},...relayOptions});
  const group=hub.fingerprint;
  const make = (who,auto=0) => new SeedHostApplication(path.join(root,who),who==='a'?a:b,
    {groupHandbackCheckMs:auto,groupDisbandCheckMs:0});
  const f={root,relay,group,a:make('a'),b:make('b')};
  f.reopen = async (who,auto=0,afterClose=async()=>{}) => {
    await idle(f[who]);
    await f[who].close();
    await afterClose(f[who]);
    f[who]=make(who,auto);
    await f[who].open();
    await idle(f[who]);
    return f[who];
  };
  t.after(async()=>{
    try {
      for (const pc of [f.a,f.b]) { await idle(pc); await pc.close(); }
    } finally {
      await f.relay.settled(); await f.relay.close();
      await fs.rm(root,{recursive:true,force:true,maxRetries:5});
    }
  });
  await relay.open();
  await relay.listen({host:'127.0.0.1',port:0});
  await relay.trust('Aria',a.fingerprint); await relay.setOwner(a.fingerprint);
  await f.a.open(); await f.b.open();
  const source = path.join(root,'input','Ridgeline');
  await write(source,'summit A');
  await fs.writeFile(path.join(source,'server.properties'),'server-port=0\n');
  await fs.writeFile(path.join(source,'world/level.dat'),'summit world');
  await f.a.importExisting(source,true); // Confirmed stopped, not a license or a launch.
  await f.a.addPeer({name:'Cabin',fingerprint:group,...relay.endpoint});
  await f.a.saveRelay({fingerprint:group,parkOnStop:false});
  await f.b.joinHostingGroup({code:(await f.a.createInvite()).code,name:'Bea'});
  f.park = async pc=>{try{await pc.parkAtRelay();}finally{await f.relay.settled();}};
  f.claim = async pc=>{try{await pc.claimFromRelay();}finally{await f.relay.settled();}};
  f.restartHub=async()=>{
    await f.relay.settled();await f.relay.close();
    f.relay=new RelayNode(path.join(root,'coordinator'),hub,{log(){},...relayOptions});
    await f.relay.open();
    await f.relay.listen({host:'127.0.0.1',port:0});
    for(const pc of [f.a,f.b]) await pc.addPeer({name:'Cabin',fingerprint:group,...f.relay.endpoint});
  };
  return f;
}

async function gates(...pcs) {
  const result=[];
  const before = await Promise.all(pcs.map(pc=>pc.ledger().status()));
  try {
    // Only the local SQLite write gate; this never starts a process or a host session.
    for (const pc of pcs) result.push(await pc.ledger().startHosting().then(()=>true,e=>{
      assert.match(e.message,/Hosting blocked/); return false;
    }));
    return result;
  } finally {
    for (const [i,ok] of result.entries()) if(ok) await pcs[i].ledger().stopHosting(before[i].snapshotId);
  }
}

async function roundTrip(t,mode) {
  const f = await pair(t);
  const {a,b,relay,root} = f;
  const first = {...a.activeServer()};
  await f.park(a);
  await f.claim(b);
  assert.equal(await read(b.activeServer().serverDir),'summit A');
  await write(b.activeServer().serverDir,'summit B');
  await f.park(b);
  const parked=await relay.ledger().status();
  assert.equal(await restore(root,relay.store,parked.snapshotId),'summit B');
  assert.notEqual(first.snapshotId,parked.snapshotId);
  const old = await fs.readFile(fallback(a));
  const original = fs.rename;
  let missed=0;
  fs.rename = async (from,to,...opts)=>{
    if(mode!=='healthy' && to===fallback(a)) {
      missed++;
      throw Object.assign(Error('backup volume interrupted'),{code:'EIO'});
    }
    return original(from,to,...opts);
  };
  syncBuiltinESMExports();
  const receive=a.considerIncoming.bind(a);
  let dropped=0;
  if (mode==='lost acknowledgement') a.considerIncoming=async(socket,...args)=>{
    const accepted=await receive(socket,...args);
    if(accepted){dropped++;socket.destroy();}
    return accepted;
  };
  try {
    const result=await f.claim(a).catch(e=>e);
    if(mode==='lost acknowledgement') {
      assert.equal(dropped,1);
      const pending=await relay.ledger().status();
      assert.equal(pending.state,'offered');
      assert.equal(pending.offer.id,(await a.ledger().status()).acceptedOfferId);
      t.diagnostic(JSON.stringify({dropped,contact:result?.message??'returned',hub:pending.state}));
    } else if(result) throw result;
  } finally { delete a.considerIncoming; fs.rename=original; syncBuiltinESMExports(); }
  const installed = {...a.activeServer()};
  assert.equal(installed.ledgerFile,first.ledgerFile);
  assert.equal(installed.id,first.id);
  assert.notEqual(installed.serverDir,first.serverDir);
  assert.equal(await read(installed.serverDir),'summit B');
  assert.equal(await read(first.serverDir),'summit A');
  assert.equal(installed.snapshotId,parked.snapshotId);
  assert.equal((await a.ledger().status()).state,'owned');
  assert.equal((await b.ledger().status()).state,'transferred');
  if (mode!=='healthy') {
    assert.ok(missed>0);
    assert.deepEqual(await fs.readFile(fallback(a)),old);
  }
  if (['cleanup','app','world'].includes(mode)) await fs.writeFile(path.join(installed.serverDir,'world/independent-edit.dat'),'after delivery');
  const pc=await f.reopen('a',mode==='automatic'?2000:0,async oldPC=>{
    // Keep the exact pre-claim recovery copy. Simulate the primary disappearing, not a crafted ledger.
    if (mode!=='primary intact') await fs.rename(save(oldPC),path.join(root,'primary-aside'));
    if (mode==='old primary') await fs.copyFile(fallback(oldPC),save(oldPC));
  });
  assert.equal(pc.openedFromCopy,!['primary intact','old primary'].includes(mode));
  const seen=await read(pc.activeServer().serverDir).catch(e=>e.code);
  const sqlite=await pc.ledger().status();
  const backup=await restore(root,installed.storeDir,installed.snapshotId);
  t.diagnostic(JSON.stringify({mode,missed,seen,backup,sameLedger:pc.activeServer().ledgerFile===installed.ledgerFile,
    namesLatest:pc.activeServer().snapshotId===installed.snapshotId,local:sqlite.state,pending:Boolean(pc.activeServer().installPending)}));
  assert.equal(backup,'summit B');
  assert.equal(await read(path.join(root,'input/Ridgeline')),'summit A');
  return {f,installed,seen};
}

for(const mode of ['healthy','primary intact','manual','automatic','cleanup','app','world','lost acknowledgement','old primary']) {
  test(`returning claimant after a missed recovery-copy write: ${mode}`,{timeout:45_000},async t=>{
    const {f,installed,seen}=await roundTrip(t,mode);
    const {a,b,relay,root}=f;
    if(['cleanup','app','world'].includes(mode)) {
      let cleanup;
      if(mode==='cleanup') cleanup=await a.cleanUp().catch(e=>e);
      else {
        const pc=await f.reopen('a');
        assert.equal(pc.openedFromCopy,false,'normal second open, no longer marked as fallback');
        const {validateCall}=await import('../dist/src/core/ipc-policy.js');
        const validate=(name,p)=>validateCall(name,p,'file:///fixture','file:///fixture',{senderId:1,expectedSenderId:1,isMainFrame:true});
        const scan=await pc.scanStorage(validate('scanStorage',{scope:mode}));
        const categories=scan.categories.filter(v=>v.selected && v.items>0).map(v=>v.id);
        cleanup=categories.length ? await pc.freeUpSpace(validate('freeUpSpace',{scope:mode,categories})).catch(e=>e):{};
        t.diagnostic(JSON.stringify({scope:mode,categories,old:scan.categories.find(row=>row.id==='old-server-copies'),freedBytes:cleanup.freedBytes}));
      }
      const unique=await fs.readFile(path.join(installed.serverDir,'world/independent-edit.dat'),'utf8').catch(e=>e.code);
      t.diagnostic(JSON.stringify({cleanup:cleanup.message??'completed',unique}));
      assert.equal(unique,'after delivery','cleanup destroyed the previously active working copy');
      return;
    }
    if(mode==='automatic') {
      // Use the real open-time check, not a call into the worker. Observe at most two timer intervals.
      for (let i=0;i<160 && (await relay.ledger().status()).state!=='owned';i++) await pause(25);
      await idle(a);
      await relay.settled();
    } else {
      if (mode==='lost acknowledgement') {
        const retry=await f.claim(a).catch(e=>e);
        const hub=await relay.ledger().status();
        t.diagnostic(JSON.stringify({retry:retry?.message??'returned',hub:hub.state,active:await read(a.activeServer().serverDir)}));
        if(retry) {
          assert.equal(hub.state,'offered');
          assert.equal(await restore(root,relay.store,hub.snapshotId),'summit B');
          return;
        }
      }
      const result = await f.park(a).catch(e=>e);
      if (result) t.diagnostic(result.message);
    }
    const hub=await relay.ledger().status();
    const groupBytes=await restore(root,relay.store,hub.snapshotId);
    const gate=await gates(a,b,relay);
    t.diagnostic(JSON.stringify({hub:hub.state,groupBytes,gate}));
    if(hub.state==='owned') {
      assert.deepEqual(gate,[false,false,true]);
      await f.claim(b);
      await f.reopen('b');
      const holder=f.b.activeServer();
      const activeBytes=await read(holder.serverDir);
      const backupBytes=await restore(root,holder.storeDir,holder.snapshotId);
      assert.deepEqual(await gates(a,f.b,relay),[false,true,false]);
      t.diagnostic(JSON.stringify({activeBytes,backupBytes}));
      assert.equal(activeBytes,'summit B','the returning member received the superseded world');
      assert.equal(backupBytes,'summit B');
    } else {
      assert.ok(['manual','automatic','lost acknowledgement','old primary'].includes(mode));
      assert.ok(a.activeServer().installPending || gate[0]===false || seen==='summit B','an unresolved stale install cannot be treated as ready');
    }
    assert.equal(groupBytes,'summit B');
  });
}

const revision = ({generation,snapshotId,lineage}) => ({generation,snapshotId,lineage,reservation:randomUUID()});
const admit = (pc,action,rev) => relayHostState(pc.identity,pc.requireRelay(),action,rev);

async function failAcceptedInstall(f) {
  const {b,relay}=f;
  const install=b.installServerCopy.bind(b);
  let damaged=false;
  b.installServerCopy=async server=>{
    const manifest=await loadManifest(server.storeDir,server.snapshotId);
    const item=manifest.files.find(file=>file.path===guest);
    assert.ok(item);
    await fs.rm(path.join(server.storeDir,'objects',item.hash));
    damaged=true;
    return install(server);
  };
  try { await assert.rejects(f.claim(b),/missing or damaged|install/i); }
  finally { delete b.installServerCopy; }
  assert.ok(damaged);
  assert.equal(b.activeServer().installPending,true);
  const remote=await relay.ledger().status(), local=await b.ledger().status();
  assert.equal(remote.state,'transferred');
  assert.equal(remote.owner,b.identity.fingerprint);
  assert.equal(local.generation,remote.generation);
  assert.equal(local.snapshotId,remote.snapshotId);
  assert.equal(local.state,'owned');
  assert.equal(await restore(f.root,relay.store,remote.snapshotId),'summit B');
  return {local,remote};
}

for(const mode of ['no previous admission','cancelled','stopped','current pending']) {
  test(`repair missing acknowledged checkout after a previous reservation: ${mode}`,{timeout:45_000},async t=>{
    const f=await pair(t);
    const {a,b,relay,root}=f;
    await f.park(a);
    await f.claim(a);
    const before=revision(await a.ledger().status());
    if(mode==='cancelled' || mode==='stopped') {
      await admit(a,'host-start',before);
      await admit(a,mode==='cancelled'?'host-cancel':'host-stopped',before);
      assert.equal((await relayRecoveryStatus(a.identity,a.requireRelay())).observation.state,mode);
    }
    await write(a.activeServer().serverDir,'summit B');
    await f.park(a);
    const {local,remote}=await failAcceptedInstall(f);
    assert.ok(before.generation<remote.generation);
    const pc=await f.reopen('b');
    const selected=pc.activeServer();
    assert.equal(selected.installPending,true);
    const current=revision(remote);
    await assert.rejects(admit(a,'host-start',current),/latest|held|refused/i);
    if(mode==='current pending') {
      await admit(pc,'host-start',current);
      await assert.rejects(f.claim(pc),/pending|changed|handoff/i);
      assert.equal(pc.activeServer().installPending,true);
      await assert.rejects(admit(pc,'host-cancel',revision(remote)),/mismatch|reservation/i);
      assert.equal((await relayRecoveryStatus(pc.identity,pc.requireRelay())).observation.state,'starting');
      await admit(pc,'host-cancel',current);
    }
    const observe=await relayRecoveryStatus(pc.identity,pc.requireRelay()).catch(e=>e);
    const repaired=await f.claim(pc).catch(e=>e);
    await f.reopen('b');
    const again=f.b.activeServer().installPending ? await f.claim(f.b).catch(e=>e) : null;
    const entry=f.b.activeServer();
    t.diagnostic(JSON.stringify({mode,priorGeneration:before.generation,currentGeneration:remote.generation,
      observation:observe.message??observe.observation?.state??'none',first:repaired?.message??'ok',second:again?.message??'not needed',pending:Boolean(entry.installPending)}));
    assert.deepEqual(await relay.ledger().status(),remote);
    assert.deepEqual(await f.b.ledger().status(),local);
    assert.equal(entry.id,selected.id);
    assert.equal(entry.serverDir,selected.serverDir);
    assert.ok(!entry.installPending,'a closed older reservation must not strand current exact-custody repair');
    assert.equal(await read(entry.serverDir),'summit B');
    assert.equal(await restore(root,entry.storeDir,entry.snapshotId),'summit B');
    assert.deepEqual(await gates(a,f.b,relay),[false,true,false]);
    await f.park(f.b);
    await f.claim(a);
    assert.equal(await read(a.activeServer().serverDir),'summit B');
    assert.deepEqual(await gates(a,f.b,relay),[true,false,false]);
  });
}

for (const mode of ['active group','other world selected','same holder previous session']) {
  test(`Start must repair the intended group before runtime selection: ${mode}`,{timeout:45_000},async t=>{
    const f=await pair(t);
    const {a,b,relay,root}=f;
    await f.park(a);
    await f.claim(b);
    const before=revision(await b.ledger().status());
    if (mode==='same holder previous session') {
      await admit(b,'host-start',before);
      await admit(b,'host-stopped',before);
    }
    await f.park(b);
    await f.claim(a);
    await write(a.activeServer().serverDir,'summit B');
    await f.park(a);
    const target = b.activeServer().id;
    const otherSource=path.join(root,'input','Side map');
    await write(otherSource,'not this one');
    await b.importExisting(otherSource,true);
    const other={...b.activeServer()};
    await b.selectServer(target);
    const {local,remote}=await failAcceptedInstall(f);
    if(mode==='other world selected') await b.selectServer(other.id);
    const pc=await f.reopen('b');
    const found=pc.saved.servers.find(s=>s.id===target);
    assert.equal(found.installPending,true);
    assert.equal(pc.activeServer().id,mode==='other world selected'?other.id:target);
    let checks=0,launched=0;
    const atProfile=[];
    pc.busyPort=async()=>{checks++;return null;};
    pc.options.resolveGroupLaunchProfile=async dir=>{
      atProfile.push(await read(dir).catch(e=>e.code));
      throw Error('fixture stopped before selecting a runtime');
    };
    pc.launchInsideOperation=async()=>{launched++;throw Error('fixture cannot launch');};
    const start = () => (mode==='same holder previous session' ? pc.startServerWithApproval(async()=>false)
      : pc.startGroupWithApproval(f.group,async()=>false)).catch(e=>e);
    const one=await start();
    const firstPending=!!found.installPending;
    const firstMaterial=atProfile.slice();
    const two=firstPending?await start():null;
    await relay.settled();
    t.diagnostic(JSON.stringify({mode,generations:[before.generation,remote.generation],first:one.message,firstMaterial,firstPending,
      second:two?.message,pending:!!found.installPending,atProfile,checks,launched}));
    assert.equal(launched,0);
    assert.equal(await read(other.serverDir),'not this one');
    assert.equal(await restore(root,other.storeDir,other.snapshotId),'not this one');
    assert.deepEqual(await relay.ledger().status(),remote);
    assert.deepEqual(await pc.ledger().status(),local);
    assert.equal(await restore(root,relay.store,remote.snapshotId),'summit B');
    assert.deepEqual(firstMaterial,['summit B'],'only verified current bytes may reach profile selection on the first retry');
    assert.equal(firstPending,false);
    await f.reopen('b');
    assert.equal(await read(f.b.activeServer().serverDir),'summit B');
  });
}

for(const mode of ['active','other','other IPC','repaired before start']) {
  test(`failed Start must not publish a partial pending installation: ${mode}`,{timeout:45_000},async t=>{
    const f=await pair(t);
    const {root,a,b,group,relay}=f;
    const sibling=path.join(root,'input','Lakeside');
    await write(sibling,'side map');
    await b.importExisting(sibling,true);
    const other={...b.activeServer()};
    if (mode==='other IPC') {
      const {versionJar}=await import('./zip-fixture.mjs');
      await fs.writeFile(path.join(a.activeServer().serverDir,'server.jar'),versionJar('1.21.4'));
    }
    await f.park(a);
    // The downloaded files reached disk; simulate loss of the final library rename only.
    const rename=fs.rename;
    let failed=0;
    fs.rename=async (from,to,...opts)=>{
      if (!failed && to===save(b) && b.activeServer()?.group && !b.activeServer()?.installPending) {
        failed++;
        throw Object.assign(Error('interrupted final library write'),{code:'EIO'});
      }
      return rename(from,to,...opts);
    };
    syncBuiltinESMExports();
    try { await assert.rejects(b.claimPendingGroup(group),/interrupted final/i); }
    finally { fs.rename=rename;syncBuiltinESMExports();await relay.settled(); }
    assert.equal(failed,1);
    const held=b.activeServer();
    assert.equal(held.installPending,true);
    assert.equal(await read(held.serverDir),'summit A');
    const previous=await relay.ledger().status();
    assert.equal(previous.state,'transferred');
    assert.equal(previous.owner,b.identity.fingerprint);
    // Interrupted local volume sync removes one nested file, leaving level.dat intact.
    const aside=path.join(root,'held-aside.dat');
    await fs.rename(path.join(held.serverDir,guest),aside);
    if(mode!=='active') await b.selectServer(other.id);
    const pc=await f.reopen('b',2000);
    const pending=pc.saved.servers.find(s=>s.id===held.id);
    assert.ok(pending.installPending);
    if(mode==='repaired before start') {
      await fs.rename(aside,path.join(held.serverDir,guest));
      await pc.finishPendingInstall(held.id);
      assert.ok(!pending.installPending);
    }
    const profile=[];
    let launched=0;
    pc.busyPort=async()=>null;
    pc.options.resolveGroupLaunchProfile=async (dir,local)=>{
      profile.push(await read(dir).catch(e=>e.code));
      if(mode==='other IPC') {
        const {resolveGroupLaunch}=await import('../dist/src/core/group-launch.js');
        return resolveGroupLaunch(dir,local,{
          runtimeRoot:path.join(root,'no-runtime'),discover:async()=>[],probe:async()=>{throw Error('No local runtime');},
          javaForRelease:async game=>{throw Error('offline stand-in: no Java for '+game);},
        });
      }
      throw Error('fixture profile unavailable');
    };
    pc.launchInsideOperation=async()=>{launched++;throw Error('fixture cannot launch');};
    let result;
    if(mode==='other IPC') {
      const {validateCall}=await import('../dist/src/core/ipc-policy.js');
      const main=await fs.readFile(new URL('../dist/apps/desktop/main.js',import.meta.url),'utf8');
      const begin=main.indexOf("case 'startGroup':"),end=main.indexOf("case 'claimPendingGroup':",begin);
      assert.ok(begin>=0 && end>begin);
      const call=new Function('backend','p',"return (async()=>{switch('startGroup'){"+main.slice(begin,end)+'}})()');
      const p=validateCall('startGroup',{fingerprint:group},'file:///fixture','file:///fixture',{senderId:1,expectedSenderId:1,isMainFrame:true});
      result=await call(pc,p).catch(e=>e);
    } else result=await pc.startGroupWithApproval(group,async()=>false).catch(e=>e);
    await idle(pc);await relay.settled();
    assert.equal(launched,0);
    assert.equal(await read(other.serverDir),'side map');
    assert.equal(await restore(root,other.storeDir,other.snapshotId),'side map');
    const current=await relay.ledger().status();
    const contents=await restore(root,relay.store,current.snapshotId).catch(e=>e.code??e.message);
    const stale=await restore(root,relay.store,previous.snapshotId);
    let next=null;
    if(current.state==='owned') {
      await f.claim(a);
      await f.reopen('a');
      next=await read(f.a.activeServer().serverDir).catch(e=>e.code);
    }
    t.diagnostic(JSON.stringify({mode,profile,launched,reason:result?.message,hub:current.state,retained:stale,contents,next,
      changed:current.snapshotId!==previous.snapshotId,pending:Boolean(pending.installPending)}));
    assert.equal(stale,'summit A');
    assert.equal(contents,'summit A','failed Start handed the group a partial pending folder');
    if(mode!=='repaired before start') {
      assert.deepEqual(profile,[]);
      assert.deepEqual(current,previous);
      assert.ok(pending.installPending);
      await fs.rename(aside,path.join(held.serverDir,guest));
      await pc.finishPendingInstall(held.id);
      assert.equal(await read(held.serverDir),'summit A');
    } else {
      assert.deepEqual(profile,['summit A']);
      assert.equal(next,'summit A');
    }
  });
}

for(const fault of ['plain object','tier object','tier manifest','tier damaged','equivalent replacement','normal']) {
  test(`the relay must verify its copy after admission, before acknowledging a Park: ${fault}`,{timeout:45_000},async t=>{
    const staged=[],commits=[];
    let intervene;
    const storageTier={
      async admit(store,snapshot){ if(intervene) await intervene(store,snapshot);return null; },
      committed(_store,id){commits.push(id);},
      async hydrate(){return ()=>{};},
    };
    const f=await pair(t,fault==='plain object'?{}:{storageTier});
    const {root,relay,a,b}=f;
    await f.park(a);
    await f.claim(a);
    const previous=await relay.ledger().status();
    await write(a.activeServer().serverDir,'summit B');
    intervene=async(store,snapshot)=>{
      if(staged.length) return;
      const object=snapshot.files.find(v=>v.path===guest);
      const file=fault==='tier manifest' ? path.join(store,'snapshots',snapshot.id+'.json') : path.join(store,'objects',object.hash);
      const bytes=await fs.readFile(file);
      const aside=path.join(root,'volume-copy');
      staged.push({file,aside});
      if(fault==='normal') return;
      if(fault==='tier damaged') await fs.writeFile(file,'damaged!');
      else {
        await fs.rename(file,aside);
        if(fault==='equivalent replacement') await fs.writeFile(file,bytes);
      }
    };
    if(fault==='plain object') {
      const check=relay.requireNoPendingStart.bind(relay);
      relay.requireNoPendingStart=async(...args)=>{
        await check(...args);
        const custody=await a.ledger().status();
        if(custody.state==='offered') await intervene(relay.store,await loadManifest(relay.store,custody.snapshotId));
      };
    }
    const attempt=await f.park(a).catch(e=>e);
    delete relay.requireNoPendingStart;
    intervene=null;
    assert.equal(staged.length,1);
    const hub=await relay.ledger().status(), sender=await a.ledger().status();
    const received=await restore(root,relay.store,hub.snapshotId).catch(e=>e.code??e.message);
    const source=await restore(root,a.activeServer().storeDir,sender.snapshotId);
    let claim=null,retry=null,rescue=null;
    if(hub.state==='owned' && received!=='summit B') {
      claim=await f.claim(b).then(()=> 'claimed',e=>e.message);
      retry=await f.park(a).then(()=> 'parked',e=>e.message);
      rescue=await (async()=>{
        await f.reopen('a');
        await f.claim(f.a);
        assert.equal(await read(f.a.activeServer().serverDir),'summit B');
        await f.park(f.a);
        await f.claim(b);
        await f.reopen('b');
        return read(f.b.activeServer().serverDir);
      })().catch(e=>e.message);
    }
    t.diagnostic(JSON.stringify({fault,reply:attempt?.message??'success',sender:sender.state,relay:hub.state,source,
      received,announced:commits.includes(sender.snapshotId),claim,retry,rescue}));
    assert.equal(source,'summit B');
    assert.equal(await restore(root,relay.store,previous.snapshotId),'summit A');
    if(['normal','equivalent replacement'].includes(fault)) {
      assert.equal(attempt,undefined);
    } else {
      assert.ok(attempt instanceof Error,'Park reported success without a usable destination');
      assert.deepEqual(hub,previous,'unverified publication advanced custody');
      assert.equal(commits.includes(sender.snapshotId),false);
      assert.ok(['offered','owned'].includes(sender.state));
      await f.reopen('a');
      await f.park(f.a);
    }
    await f.claim(b);
    await f.reopen('b');
    assert.equal(await read(f.b.activeServer().serverDir),'summit B');
    assert.deepEqual(await gates(f.a,f.b,relay),[false,true,false]);
  });
}

// Intercept only the acceptance reply, after the real Park transaction and prune.
async function cutPark(f) {
  const hub=f.relay, receive=hub.receivePark.bind(hub), prune=hub.pruneParkedStore.bind(hub);
  let socket,acks=0;
  hub.receivePark=(s,...args)=>{socket=s;return receive(s,...args);};
  hub.pruneParkedStore=async(...args)=>{await prune(...args);acks++;socket.destroy();};
  try { await assert.rejects(f.park(f.a),/fenced/i); }
  finally { delete hub.receivePark;delete hub.pruneParkedStore; }
  assert.equal(acks,1);
  const pending=await f.a.ledger().status(), remote=await f.relay.ledger().status();
  assert.equal(pending.state,'offered');
  assert.equal(remote.acceptedOfferId,pending.offer.id);
  assert.equal(remote.state,'owned');
  return pending.offer;
}

async function cutRecoveryReadback(f) {
  const hub=f.relay, handle=hub.handle.bind(hub), ledger=hub.ledger.bind(hub);
  let socket,reads=0;
  hub.handle=(s,source)=>{if(source===f.a.identity.fingerprint) socket=s;return handle(s,source);};
  hub.ledger=()=>{
    const current=ledger(),withdraw=current.withdrawIncoming.bind(current);
    current.withdrawIncoming=async (...args)=>{
      const result=await withdraw(...args);
      assert.equal(result.disposition,'accepted');
      if(++reads===2) socket.destroy();
      return result;
    };
    return current;
  };
  try { await assert.rejects(f.a.recoverStopped(true)); }
  finally { delete hub.handle;delete hub.ledger; }
  assert.equal(reads,2,'stop between real first acceptance confirmation and its readback');
}

for(const second of ['lost receipt readback','lost replay response','ordinary retry']) {
  test(`historical Park cannot displace a newer reservation: ${second}`,{timeout:45_000},async t=>{
    const f=await pair(t,{keepRevisions:1});
    const {relay,root,b}=f;
    const original=await cutPark(f);
    await f.claim(b);
    await write(b.activeServer().serverDir,'summit B');
    await f.park(b);
    await f.claim(b);
    const held=await relay.ledger().status(), reservation=revision(held);
    assert.ok(held.generation>original.generation);
    assert.equal(held.owner,b.identity.fingerprint);
    await admit(b,'host-start',reservation);
    await f.reopen('a');
    if(second==='lost receipt readback') await cutRecoveryReadback(f);
    if(second==='lost replay response') {
      const prune=relay.pruneParkedStore.bind(relay),receive=relay.receivePark.bind(relay);
      let socket,replays=0;
      relay.receivePark=(s,...args)=>{socket=s;return receive(s,...args);};
      relay.pruneParkedStore=async(id,replay,...args)=>{
        await prune(id,replay,...args);
        if(replay && id===original.snapshotId){replays++;socket.destroy();}
      };
      try { await assert.rejects(f.park(f.a),/fenced/i); }
      finally { delete relay.pruneParkedStore; delete relay.receivePark; }
      assert.equal(replays,1);
    }
    await f.reopen('a');
    assert.deepEqual((await f.a.ledger().status()).offer,original);
    assert.deepEqual(await gates(f.a,b,relay),[false,true,false]);
    await assert.rejects(admit(f.a,'host-start',revision(held)),/latest|held|refused/i);
    await assert.rejects(admit(b,'host-start',revision(held)),/pending|reservation|start/i);
    const tries=await Promise.allSettled([f.a.parkAtRelay(),f.a.parkAtRelay()]);
    await relay.settled();
    assert.equal(tries.filter(x=>x.status==='fulfilled').length,1);
    assert.match(tries.find(x=>x.status==='rejected').reason.message,/progress|busy/i);
    assert.equal((await f.a.ledger().status()).state,'transferred');
    const current=await relayRecoveryStatus(b.identity,b.requireRelay());
    assert.equal(current.observation.state,'starting');
    assert.equal(current.observation.reservation,reservation.reservation);
    assert.deepEqual(current.custody,held);
    await assert.rejects(f.park(b),/pending/i);
    const before=await restore(root,relay.store,held.snapshotId);
    assert.equal(before,'summit B');
    await admit(b,'host-cancel',reservation);
    await f.park(b);
    await f.claim(f.a);
    await f.a.cleanUp();
    await f.reopen('a');await f.reopen('b');
    const now=await relay.ledger().status();
    await assert.rejects(admit(f.b,'host-start',revision(now)),/latest|held|refused/i);
    const fresh=revision(now);
    await admit(f.a,'host-start',fresh);
    await assert.rejects(admit(f.b,'host-cancel',reservation),/latest|held|refused/i);
    assert.equal((await relayRecoveryStatus(f.a.identity,f.a.requireRelay())).observation.reservation,fresh.reservation);
    await admit(f.a,'host-cancel',fresh);
    const winner=f.a.activeServer();
    assert.equal(await read(winner.serverDir),'summit B');
    assert.equal(await restore(root,winner.storeDir,winner.snapshotId),'summit B');
    const actual=await gates(f.a,f.b,relay);
    assert.deepEqual(actual,[true,false,false]);
    t.diagnostic(JSON.stringify({second,generations:[original.generation,held.generation,now.generation],
      before,attempts:tries.map(x=>x.status),after:await read(winner.serverDir),actual}));
  });
}

test('two missed Claim acknowledgements across relay restarts: deny removal until the one holder returns the save',
  {timeout:45_000},async t=>{
    const f=await pair(t);
    const chosen=path.join(f.root,'archive volume');
    await fs.mkdir(chosen);
    const member=f.b.identity.fingerprint;
    await f.park(f.a);
    let offer,entry;
    for(const attempt of [1,2]) {
      const receive=f.b.considerIncoming.bind(f.b);
      let cut=0;
      f.b.considerIncoming=async (socket,...args)=>{
        const answer=await receive(socket,...args);
        if(answer){cut++;socket.destroy();}
        return answer;
      };
      try {
        const action=attempt===1?f.b.claimPendingGroup(f.group,{location:chosen}):f.claim(f.b);
        await assert.rejects(action,/retry|disconnected/i);
      } finally { delete f.b.considerIncoming; await f.relay.settled(); }
      assert.equal(cut,1);
      await f.reopen('a');await f.reopen('b');await f.restartHub();
      const hub=await f.relay.ledger().status(),mine=await f.b.ledger().status();
      assert.equal(hub.state,'offered');
      assert.equal(mine.acceptedOfferId,hub.offer.id);
      assert.equal(hub.offer.target,member);
      offer??=hub.offer;entry??=f.b.activeServer();
      assert.deepEqual(hub.offer,offer);
      assert.equal(f.b.activeServer().serverDir,entry.serverDir);
      assert.equal(f.b.saved.servers.length,1);
      assert.equal(await read(entry.serverDir),'summit A');
      assert.equal(await restore(f.root,entry.storeDir,entry.snapshotId),'summit A');
      await assert.rejects(f.a.removeFriend(member),/possible|checkout|retry/i);
      await assert.rejects(f.claim(f.a),/pending checkout/i);
      await assert.rejects(admit(f.b,'host-start',revision(mine)),/latest|held|refused/i);
      assert.deepEqual(await gates(f.a,f.b,f.relay),[false,true,false]);
      t.diagnostic(JSON.stringify({attempt,checkout:hub.state,completions:hub.checkoutCompletions,member:mine.state,rows:f.b.saved.servers.length}));
    }
    await f.claim(f.b);
    const checkedOut=await f.relay.ledger().status();
    assert.equal(checkedOut.state,'transferred');
    assert.equal(checkedOut.owner,member);
    await assert.rejects(f.a.removeFriend(member),/hand.*back/i);
    await write(entry.serverDir,'summit C');
    await f.park(f.b);
    await f.a.removeFriend(member);
    await f.reopen('a');await f.reopen('b');await f.restartHub();
    assert.ok(!(await f.a.listFriends()).members.some(m=>m.fingerprint===member));
    await assert.rejects(f.claim(f.b),/relay|refused|removed|member/i);
    await f.claim(f.a);
    await f.a.cleanUp();
    await f.reopen('a');
    const installed=f.a.activeServer();
    assert.equal(await read(installed.serverDir),'summit C');
    assert.equal(await restore(f.root,installed.storeDir,installed.snapshotId),'summit C');
    assert.deepEqual(await gates(f.a,f.b,f.relay),[true,false,false]);
    t.diagnostic('removal refused during offer and checkout; allowed after Park. Removed claimant refused; A restored summit C.');
  });

for(const mode of ['same folder','folder changed']) {
  test(`owner made another local backup before losing the primary library: ${mode}`,{timeout:45_000},async t=>{
    const f=await pair(t);
    const {a,b,relay,root}=f;
    await f.park(a);await f.claim(b);
    await write(b.activeServer().serverDir,'summit B');
    await f.park(b);
    if(mode==='same folder') await f.claim(a);
    const stored=await fs.readFile(fallback(a));
    const original=fs.rename;
    let missed=0;
    fs.rename=async(from,to,...opts)=>{
      if(to===fallback(a)){missed++;throw Object.assign(Error('backup path unavailable'),{code:'EIO'});}
      return original(from,to,...opts);
    };
    syncBuiltinESMExports();
    try {
      if(mode==='folder changed') await f.claim(a);
      await write(a.activeServer().serverDir,'summit C');
      await a.createSnapshot();
    } finally { fs.rename=original;syncBuiltinESMExports(); }
    assert.ok(missed);
    assert.deepEqual(await fs.readFile(fallback(a)),stored);
    const actual=a.activeServer(),ledger=await a.ledger().status();
    const accepted=(await a.ledger().acceptedOfferDetails(ledger.acceptedOfferId)).offer;
    assert.notEqual(accepted.snapshotId,ledger.snapshotId);
    assert.equal(await restore(root,actual.storeDir,ledger.snapshotId),'summit C');
    const pc=await f.reopen('a',0,old=>fs.rename(save(old),path.join(root,'latest-aside')));
    assert.equal(pc.openedFromCopy,true);
    const recovered=pc.activeServer();
    const latest=recovered.snapshotId===ledger.snapshotId;
    const seen=await read(recovered.serverDir).catch(e=>e.code);
    const parked=await f.park(pc).catch(e=>e);
    const head=await relay.ledger().status();
    const restored=await restore(root,relay.store,head.snapshotId);
    t.diagnostic(JSON.stringify({mode,missed,latest,seen,
      samePath:actual.serverDir===recovered.serverDir,park:parked?.message??'ok',restored}));
    if(parked){
      assert.equal(mode,'folder changed');
      assert.equal(head.owner,a.identity.fingerprint);
      assert.equal(await read(actual.serverDir),'summit C');
      return;
    }
    assert.equal(restored,'summit C');
    await f.claim(b);await f.reopen('b');
    assert.equal(await read(f.b.activeServer().serverDir),'summit C');
    assert.deepEqual(await gates(pc,f.b,relay),[false,true,false]);
  });
}
