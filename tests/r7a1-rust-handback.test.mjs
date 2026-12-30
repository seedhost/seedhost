import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { tmpdir } from 'node:os';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { SeedHostApplication } from '../dist/src/core/application.js';
import { createIdentity } from '../dist/src/core/peer-transport.js';
import { OwnershipLedger } from '../dist/src/core/ownership.js';
import { materializeSnapshot, loadManifest } from '../dist/src/core/snapshots.js';
import { ServerProcess } from '../dist/src/core/launcher.js';
import { RelayNode } from '../dist/src/core/relay.js';
import { readRustConfig, writeRustConfig } from '../dist/src/core/rust-config.js';

const read = file => fs.readFile(file,'utf8').catch(err => { if (err.code !== 'ENOENT') throw err; return null; });
const put = async (dir, rel, bytes) => {
  const file = path.join(dir,rel);
  await fs.mkdir(path.dirname(file),{recursive:true});
  await fs.writeFile(file,bytes);
  return file;
};
async function hook(key, change, fn) {
  const original=fs[key];
  fs[key]=(...args)=>change(original,...args);syncBuiltinESMExports();
  try { return await fn(); } finally { fs[key]=original;syncBuiltinESMExports(); }
}

const config='oxide/config/Tides.json',plugin='oxide/plugins/Tides.cs',disabled='oxide/plugins-disabled/Tides.cs';
const blueprint='server/cove/player.blueprints.5.db',dataPath='oxide/data/Tides.json',lang='oxide/lang/it/Tides.json';
async function view(dir){
  const cfg=await readRustConfig(dir);
  const data={maxPlayers:cfg?.maxPlayers,worldSize:cfg?.worldSize};
  for(const [k,v] of Object.entries({config,plugin,disabled,blueprint,dataPath,lang}))data[k]=await read(path.join(dir,v));
  return data;
}
async function group(t,{framework='oxide',onCleanStop}={}){
  const root=await fs.mkdtemp(path.join(tmpdir(),'r7-shore-'));
  const relay=new RelayNode(path.join(root,'relay'),await createIdentity(),{log(){},name:'Coast'});
  const pin=relay.identity.fingerprint;
  const ids={a:await createIdentity(),b:await createIdentity()};
  const f={root,relay,pin,ids};
  f.reopen=async(name,period=0)=>{
    await f[name]?.close();
    const app=new SeedHostApplication(path.join(root,name),ids[name],{
      groupHandbackCheckMs:period,groupHandbackWaitMs:0,groupDisbandCheckMs:0,warmFileChecks(){},onCleanStop,
    });
    f[name]=app;await app.open();return app;
  };
  t.after(async()=>{
    try {await f.b?.close();} finally {try{await f.a?.close();}finally{
      await relay.close();await fs.rm(root,{recursive:true,force:true,maxRetries:5});
    }}
  });
  await relay.open();await relay.listen({host:'127.0.0.1',port:0});
  const a=await f.reopen('a'),b=await f.reopen('b');
  const {serverId:id}=await a.createRustServer({name:'Rolling Sea',identity:'cove',modFramework:framework,installNow:false,
    maxPlayers:39,seed:166,worldSize:3300});
  const dir=a.activeServer().serverDir;Object.assign(f,{id,dir});
  await a.installRustPlugin(id,{filename:'Tides.cs',code:'// low'});
  await a.writeRustPluginConfig(id,'Tides','{"tide":1}');
  await put(dir,blueprint,'initial research');await put(dir,lang,'player translation');await put(dir,dataPath,'player data A');
  await a.createSnapshot(id);f.original=a.activeServer().snapshotId;
  f.base=await view(dir);
  const join=async(app,serverId,name)=>{
    const offer=await relay.createInvite({advertise:relay.endpoint});
    await app.joinHostingGroup({code:offer.code,name,serverId,parkOnStop:true});
  };
  f.park=async app=>{await app.parkAtRelay();await relay.settled();};
  await join(a,id,'Owner');await relay.setOwner(ids.a.fingerprint);await f.park(a);await join(b,null,'Second');
  f.first=a.activeServer().snapshotId;
  f.check=async(app,revision=app.activeServer().snapshotId)=>{
    const out=path.join(await fs.mkdtemp(path.join(root,'copy-')),'restored');
    await materializeSnapshot(app.activeServer().storeDir,revision,out);
    return view(out);
  };
  assert.deepEqual(await f.check(a),f.base);
  return f;
}

test('Rust install receipt write failure keeps install pending for a safe retry', {timeout:45000}, async t => {
  const f=await group(t), b=f.b;
  let attempts=0;
  await hook('rename',async(rename,from,to)=>{
    if(path.basename(to)==='.seedhost-rust-install.json') {
      attempts++;
      throw Object.assign(Error('fixture receipt write failed'), {code:'ENOSPC'});
    }
    await rename(from,to);
  }, async()=>{
    await b.claimPendingGroup(f.pin).catch(()=>undefined);
    await f.relay.settled();
    await b.finishPendingInstall().catch(()=>undefined);
  });
  assert.ok(attempts>0);
  assert.equal((await b.ledger().status()).state,'owned');
  assert.ok(b.activeServer().installPending,'must not start editing without a saved install record');
  await b.finishPendingInstall();
  const row=b.activeServer();
  assert.ok(!row.installPending);
  assert.equal(JSON.parse(await read(path.join(row.serverDir,'.seedhost-rust-install.json'))).snapshotId,row.snapshotId);
  assert.deepEqual(await view(row.serverDir),f.base);
});

for(const mode of ['normal','primary unavailable','fallback missed','both faults','both faults, no edits']){
  test(`Rust activation recovery after a successful edit: ${mode}`,{timeout:45000},async t=>{
    const f=await group(t),b=f.b;
    const stale=mode==='fallback missed'||mode.startsWith('both faults');
    const fallback=mode==='primary unavailable'||mode.startsWith('both faults');
    const edited=!mode.endsWith('no edits');
    const primary=path.join(b.root,'state.json'),lastGood=path.join(b.root,'state.last-good.json');
    let blocked=0;
    // Simulate an ordinary failed best-effort recovery copy AFTER the install finished.
    await hook('rename',async(rename,from,to)=>{
      if(stale&&to===lastGood&&b.activeServer()&&!b.activeServer().installPending){
        blocked++;throw Object.assign(Error('recovery write failed'),{code:'ENOSPC'});
      }
      await rename(from,to);
    },async()=>{
      await b.claimPendingGroup(f.pin);await f.relay.settled();
      const id=b.activeServer().id;
      assert.ok(!b.activeServer().installPending);
      assert.equal((await b.ledger().status()).state,'owned');
      assert.deepEqual(await view(b.activeServer().serverDir),f.base);
      if(edited){
        const before=await b.readRustPluginConfig(id,'Tides');
        await b.writeRustPluginConfig(id,'Tides','{"tide":9}',before);
        await b.setRustPluginEnabled(id,'Tides',false);
      }
    });
    const expected=edited?{...f.base,config:'{"tide":9}',plugin:null,disabled:f.base.plugin}:f.base;
    const dir=b.activeServer().serverDir;
    assert.deepEqual(await view(dir),expected);
    const marker=await put(dir,'Bundles/local','installed here');
    const recoveryPending=JSON.parse(await read(lastGood)).servers.some(s=>s.installPending);
    if(stale)assert.ok(blocked>0);
    await b.close();f.b=undefined;
    if(fallback)await fs.writeFile(primary,'{');
    const second=await f.reopen('b');
    assert.equal(second.openedFromCopy,fallback);
    const finish=await second.finishPendingInstall().then(()=>null,e=>e);
    const after=await view(second.activeServer().serverDir);
    const held=await second.ledger().status();
    t.diagnostic(JSON.stringify({mode,blocked,recoveryPending,edited,after,held:held.state,finish:finish?.message}));
    assert.equal(held.state,'owned');assert.equal(await read(marker),'installed here');
    assert.equal((await f.a.ledger().status()).state,'transferred');
    if(finish){assert.ok(edited&&stale&&fallback);assert.match(finish.message,/kept|recover|folder|move/i);}
    else{
      await f.park(second);await f.a.claimFromRelay();await f.relay.settled();
      const received=await view(f.a.activeServer().serverDir);
      t.diagnostic(JSON.stringify({mode,received}));
      assert.deepEqual(received,expected,'the next host received stale plugin bytes after a confirmed edit');
      assert.deepEqual(await f.check(f.a),expected);
    }
    assert.deepEqual(after,expected,'an interrupted install must not overwrite a later successful edit');
  });
}

for(const [action,fault] of [['disable','before'],['disable','after'],['disable','readback'],['disable','none'],
  ['remove','before'],['remove','after'],['remove','none'],['config','after']]){
  test(`a ${action} ${fault} interruption must agree with what the next host receives`,{timeout:45000},async t=>{
    const f=await group(t),a=f.a;
    const source=path.join(f.dir,plugin),destination=path.join(f.dir,disabled),cfg=path.join(f.dir,config);
    let hit=false,moved=false;
    const fail=()=>{hit=true;throw Object.assign(Error('fixture storage reply lost'),{code:'EIO'});};
    const call=async()=>{
      if(action==='disable')return a.setRustPluginEnabled(f.id,'Tides',false);
      if(action==='remove')return a.removeRustPlugin(f.id,'Tides');
      return a.writeRustPluginConfig(f.id,'Tides','{"tide":8}',await a.readRustPluginConfig(f.id,'Tides'));
    };
    const answer=await hook('rename',async(rename,from,to)=>{
      const target=action==='disable'?from===source&&to===destination:action==='config'&&to===cfg;
      if(target&&!hit&&fault==='before')fail();
      await rename(from,to);
      if(target){moved=true;if(!hit&&fault==='after')fail();}
    },()=>hook('rm',async(rm,file,...args)=>{
      const target=action==='remove'&&file===source;
      if(target&&!hit&&fault==='before')fail();
      await rm(file,...args);
      if(target&&!hit&&fault==='after')fail();
    },()=>hook('lstat',async(stat,file,...args)=>{
      if(fault==='readback'&&file===destination&&moved&&!hit)fail();
      return stat(file,...args);
    },()=>call().catch(e=>e))));
    assert.equal(hit,fault!=='none');await f.relay.settled();
    const first=await view(a.activeServer().serverDir);
    assert.equal((await a.ledger().status()).state,'transferred');
    await f.b.claimPendingGroup(f.pin);await f.relay.settled();
    const second=await view(f.b.activeServer().serverDir);
    const status=await f.b.ledger().status();assert.equal(status.state,'owned');
    assert.equal(status.snapshotId,a.activeServer().snapshotId);
    assert.deepEqual(await f.check(f.b),second);assert.deepEqual(first,second);
    await f.park(f.b);await f.reopen('a');await f.a.claimFromRelay();await f.relay.settled();
    assert.deepEqual(await view(f.a.activeServer().serverDir),second);
    const error=answer instanceof Error?answer.message:null;
    const edited=action==='config'?{...f.base,config:'{"tide":8}'}:{...f.base,plugin:null,disabled:action==='disable'?f.base.plugin:null};
    const changed=!!(second.plugin!==f.base.plugin||second.config!==f.base.config);
    t.diagnostic(JSON.stringify({action,fault,hit,error,changed,second}));
    assert.deepEqual(second,changed?edited:f.base);
    if(fault==='before')assert.ok(error&&!changed);
    if(fault==='none')assert.ok(!error&&changed);
    // Re-check after a known failure; an already removed plugin must not be removed again.
    if(error&&!changed){
      const retry=f.a;
      if(action==='disable')await retry.setRustPluginEnabled(f.id,'Tides',false);
      if(action==='remove')await retry.removeRustPlugin(f.id,'Tides');
      if(action==='config')await retry.writeRustPluginConfig(f.id,'Tides','{"tide":8}',await retry.readRustPluginConfig(f.id,'Tides'));
      await f.park(retry);await f.b.claimFromRelay();await f.relay.settled();
      assert.deepEqual(await view(f.b.activeServer().serverDir),edited);
    }
    if(changed&&error)assert.doesNotMatch(error,/nothing was changed|unchanged/i);
    if(changed&&error)assert.match(error,/changed|already|saved|disabled|removed|verify|check.*plugin/i,
      'a bare failure concealed an edit published to other PCs');
    if(!error)assert.ok(changed,'a successful acknowledgement must name a real change');
  });
}

// Exercise the real application approval, admission, snapshot and custody machinery.
// There is no child, executable, network game service, RCON client or public address.
function inertHost(t,app,dir){
  const stats={starts:0,stops:0};
  t.mock.method(app,'rustRuntimeIssue',async()=>null);
  t.mock.method(app,'startGroupSharedAddress',async()=>false);
  t.mock.method(app,'watchGroupAddressOnline',()=>{});
  t.mock.method(app,'startGameGateway',async()=>{});
  t.mock.method(ServerProcess.prototype,'start',async function(){
    assert.equal(this.profile.cwd,dir);
    assert.ok(this.profile.rustRcon);
    const args=this.profile.args;
    stats.maxPlayers=Number(args[args.indexOf('+server.maxplayers')+1]);
    stats.starts++;
    Object.defineProperty(this,'pid',{get:()=>this.currentState==='running'?2147483344:undefined});
    this.currentState='running';this.emit('state','running');
  });
  t.mock.method(ServerProcess.prototype,'stop',async function(){
    stats.stops++;
    await put(dir,blueprint,'research from stop');await put(dir,dataPath,'final player data');
    this.currentState='offline';this.emit('state','offline');
  });
  return stats;
}

for(const [exit,phase] of [['stop','normal'],['quit','normal'],['stop','before offer'],['quit','before offer'],
  ['stop','before confirmation'],['quit','before confirmation'],['stop','after confirmation'],['quit','after confirmation']]){
  test(`Rust ${exit} publication retry across ${phase}`,{timeout:45000},async t=>{
    const stopped=[];
    const f=await group(t,{onCleanStop:async revision=>{stopped.push(revision.snapshotId);}});
    const {a,b,pin,id,dir}=f;
    await a.updateRustConfig(id,{maxPlayers:63});await f.relay.settled();
    await f.reopen('a');const host=f.a;
    const stats=inertHost(t,host,dir);
    await host.startServerWithApproval(async choice=>choice.serverDir===dir);
    assert.equal(stats.starts,1);assert.equal(stats.maxPlayers,63);
    assert.equal((await host.ledger().status()).state,'hosting');
    assert.equal((await host.checkRelay()).owner,host.identity.fingerprint);
    await host.writeRustPluginConfig(id,'Tides','{"tide":5}',await host.readRustPluginConfig(id,'Tides'));
    const method=phase==='before offer'?'prepareTransfer':'confirmTransfer';
    const actual=OwnershipLedger.prototype[method];
    let hit=false;
    const fault=t.mock.method(OwnershipLedger.prototype,method,async function(...args){
      const target=!hit&&phase!=='normal'&&this.deviceId===host.identity.fingerprint&&args.includes(pin);
      if(target){hit=true;if(phase!=='after confirmation')throw new Error('before local record');}
      const result=await actual.apply(this,args);
      if(target)throw new Error('lost reply after local record');
      return result;
    });
    const finish=()=>exit==='stop'?host.stopServer():host.close();
    let first;
    try{first=await finish().then(()=>null,e=>e);}finally{fault.mock.restore();}
    await f.relay.settled();
    assert.equal(hit,phase!=='normal');assert.equal(stats.stops,1);assert.equal(stopped.length,1);
    const local=await host.ledger().status();
    const expected={...f.base,maxPlayers:63,config:'{"tide":5}',blueprint:'research from stop',dataPath:'final player data'};
    assert.deepEqual(await f.check(host,stopped[0]),expected);
    const retry=first?await finish().then(()=>null,e=>e):null;
    await f.relay.settled();
    const custody=await host.ledger().status();
    const remote=await host.checkRelay();
    t.diagnostic(JSON.stringify({exit,phase,hit,first:first?.message,retry:retry?.message,firstState:local.state,
      finalState:custody.state,remote:remote?.state,stops:stats.stops,original:stopped[0].slice(0,9),published:remote?.snapshotId.slice(0,9)}));
    assert.equal(remote.state,'owned');assert.equal(remote.snapshotId,custody.snapshotId);
    // If no offer was made, retry can publish a child with the same contents.
    if(remote.snapshotId!==stopped[0]){
      assert.equal(phase,'before offer');
      assert.equal((await loadManifest(host.activeServer().storeDir,remote.snapshotId)).parentId,stopped[0]);
    }
    if(exit==='quit'&&retry){
      // The app refused the ordinary second Quit. Verify a manual return route,
      // leaving no active application, without making a second server launch.
      if(custody.state==='transferred'&&remote.state==='owned'){
        await host.claimFromRelay();await f.relay.settled();await f.park(host);
      }
      await host.close();
    }
    if(exit==='quit')f.a=undefined;
    await f.reopen('a');
    assert.equal((await f.a.ledger().status()).state,'transferred');
    await b.claimPendingGroup(pin);await f.relay.settled();
    assert.deepEqual(await view(b.activeServer().serverDir),expected);
    assert.deepEqual(await f.check(b),expected);
    assert.equal((await b.ledger().status()).state,'owned');
    await f.park(b);
    assert.equal(stats.stops,1);assert.equal(stopped.length,1);
    if(phase==='normal')assert.equal(first,null);
    if(phase.startsWith('before'))assert.equal(first?.code,'GROUP_PUBLISH_PENDING');
    assert.equal(retry,null,'the recommended retry must complete or recognize already confirmed custody');
  });
}

for (const phase of ['unchanged','cancel','settings during confirmation','settings during final guard']) {
  test(`reviewed Rust launch matches current non-seed settings: ${phase}`,{timeout:45000},async t=>{
    const f=await group(t,{framework:'vanilla'});
    const {a,dir,b}=f;
    const stats=inertHost(t,a,dir);
    const approvals=[];
    let edited=false,checked=0;
    const change=async()=>{
      await writeRustConfig(dir,{...await readRustConfig(dir),maxPlayers:73,worldSize:3875});
      edited=true;
    };
    a.options.beforeServerStart=async()=>{if(++checked===2&&phase==='settings during final guard')await change();};
    const start=()=>a.startServerWithApproval(async choice=>{
      assert.equal(choice.serverDir,dir);
      const args=choice.profile.args;
      approvals.push(Number(args[args.indexOf('+server.maxplayers')+1]));
      if(!edited&&phase==='settings during confirmation')await change();
      return phase!=='cancel';
    });
    const answer=await start().then(()=>null,e=>e);
    const launched=stats.starts?stats.maxPlayers:null;
    const initialApprovals=[...approvals];
    const live=(await readRustConfig(dir)).maxPlayers;
    if(stats.starts)await a.stopServer();
    else await a.reconcileGroupHandbacks();
    await f.relay.settled();
    assert.equal((await a.ledger().status()).state,'transferred');
    await b.claimPendingGroup(f.pin);await f.relay.settled();
    const remote=await view(b.activeServer().serverDir);
    t.diagnostic(JSON.stringify({phase,edited,checked,initialApprovals,launched,live,peer:remote.maxPlayers,answer:answer?.message}));
    assert.equal(remote.maxPlayers,live);assert.equal(remote.lang,f.base.lang);
    if(phase==='cancel'){assert.equal(launched,null);assert.deepEqual(remote,f.base);return;}
    if(phase==='unchanged'){assert.equal(answer,null);assert.equal(launched,f.base.maxPlayers);return;}
    assert.ok(edited);assert.equal(live,73);
    // A fresh approval on the same owner should see the new settings, without a stale retry.
    await f.park(b);await start();assert.equal(stats.maxPlayers,73);await a.stopServer();
    if(launched!==null){
      assert.equal(launched,live,'the launch would have used old flags despite a newer saved config');
      assert.equal(initialApprovals.at(-1),live);
    }else assert.ok(answer instanceof Error);
  });
}

for(const fault of ['second refused','short backup','damaged backup','short publication','damaged publication','manual before failure','success']){
  test(`Rust picker rollback keeps the first disabled source on group handback: ${fault}`,{timeout:45000},async t=>{
    const f=await group(t),a=f.a;
    await a.setRustPluginEnabled(f.id,'Tides',false);await f.relay.settled();
    const first=await put(f.root,'picked/Tides.cs','// new tides');
    const other=await put(f.root,'picked/Bridges.cs','// new bridges');
    const pick=()=>a.installRustPluginFiles(f.id,[first,other],a.rustRevision(f.id));
    const dest=path.join(f.dir,disabled),next=path.join(f.dir,'oxide/plugins/Bridges.cs');
    let saved=false,failed=false,badStage=false;
    const publication=fault.endsWith('publication');
    const result=await hook('open',async(open,file,...args)=>{
      const h=await open(file,...args);
      if(publication&&!badStage&&args[0]==='wx'&&String(file).startsWith(dest+'.')){
        const write=h.writeFile.bind(h);
        h.writeFile=async(data,...opts)=>{
          badStage=true;
          return write(fault==='short publication'?Buffer.from(data).subarray(0,2):Buffer.alloc(Buffer.byteLength(data),89),...opts);
        };
      }
      if(!saved&&args[0]==='wx'&&path.basename(file).startsWith('.seedhost-rust-config-Tides.cs-')&&String(file).includes('.old.')){
        const write=h.writeFile.bind(h);
        h.writeFile=async(data,...opts)=>{
          saved=true;
          if(fault==='short backup')return write(Buffer.from(data).subarray(0,2),...opts);
          if(fault==='damaged backup')return write(Buffer.alloc(Buffer.byteLength(data),88),...opts);
          return write(data,...opts);
        };
      }
      return h;
    },()=>hook('rename',async(rename,from,to)=>{
      if(!publication&&!failed&&to===next&&fault!=='success'){
        failed=true;
        if(fault==='manual before failure')await fs.writeFile(dest,'// local change');
        throw Object.assign(Error('second source refused'),{code:'EIO'});
      }
      return rename(from,to);
    },()=>pick().catch(e=>e)));
    await f.relay.settled();
    assert.equal(await read(first),'// new tides');assert.equal(await read(other),'// new bridges');
    const local=await view(f.dir),succeeded=fault==='success';
    await f.b.claimPendingGroup(f.pin);await f.relay.settled();
    const remote=await view(f.b.activeServer().serverDir);
    const second=await read(path.join(f.b.activeServer().serverDir,'oxide/plugins/Bridges.cs'));
    assert.deepEqual(remote,local);assert.deepEqual(await f.check(f.b),remote);
    t.diagnostic(JSON.stringify({fault,saved,failed,badStage,message:result.message,first:remote.disabled,second}));
    if(publication)assert.ok(badStage);
    assert.ok(saved);
    assert.equal(result instanceof Error,!succeeded);
    if(!succeeded){
      await f.park(f.b);await a.claimFromRelay();await f.relay.settled();
      await pick();await f.park(a);await f.b.claimFromRelay();await f.relay.settled();
      assert.equal((await view(f.b.activeServer().serverDir)).disabled,'// new tides');
      assert.equal(await read(path.join(f.b.activeServer().serverDir,'oxide/plugins/Bridges.cs')),'// new bridges');
    }
    assert.equal(second,succeeded?'// new bridges':null);
    const old=fault==='manual before failure'?'// local change':f.base.plugin;
    assert.deepEqual(remote,{...f.base,plugin:null,disabled:succeeded?'// new tides':old});
  });
}

for(const fault of ['normal','write refused','short cfg','short json']){
  test(`Rust settings cannot park a damaged portable pair after ${fault}`,{timeout:45000},async t=>{
    const f=await group(t),{a,b,dir,id}=f;
    // Give the second PC a known-good backup before A's edit.
    await b.claimPendingGroup(f.pin);await f.relay.settled();
    const old=b.activeServer().snapshotId;
    await f.park(b);await a.claimFromRelay();await f.relay.settled();
    const cfg='server/cove/cfg/server.cfg';
    await fs.appendFile(path.join(dir,cfg),'// harbor policy\nserver.radiation false\n');
    await f.park(a);
    const which=fault==='short cfg'?cfg:'seedhost-rust.json',prefix=path.join(dir,which)+'.';
    let hit=false;
    const answer=await hook('open',async(open,file,...args)=>{
      const h=await open(file,...args);
      if(fault!=='normal'&&!hit&&args[0]==='wx'&&String(file).startsWith(prefix)){
        const write=h.writeFile.bind(h);
        h.writeFile=async(data,...opts)=>{
          hit=true;
          if(fault==='write refused')throw Object.assign(Error('storage refused write'),{code:'EIO'});
          // The staging call returns normally; a one-byte file is not a successful update.
          return write(Buffer.from(data).subarray(0,1),...opts);
        };
      }
      return h;
    },()=>a.updateRustConfig(id,{maxPlayers:58}).catch(e=>e));
    await f.relay.settled();assert.equal(hit,fault!=='normal');
    const first=await a.ledger().status();
    const max=async folder=>readRustConfig(folder).then(c=>c?.maxPlayers??null,()=>null);
    const rule=async folder=>(await read(path.join(folder,cfg)))?.includes('server.radiation false')??false;
    const local=await max(dir),localRule=await rule(dir);
    const blocked=[];
    const rejected=where=>e=>{blocked.push(where+': '+e.message.slice(0,155));return false;};
    const claimed=await b.claimFromRelay().then(()=>true,rejected('claim'));
    await f.relay.settled();
    let peer=b,retry=true,recovered=true,handedBack=true;
    if(!claimed){
      peer=await f.reopen('b');
      assert.deepEqual(await f.check(peer,old),f.base,'prior backup must still be intact');
      retry=await peer.finishPendingInstall().then(()=>true,rejected('retry'));
      recovered=await peer.restoreSnapshot(old).then(()=>true,rejected('restore'));
    }
    const status=await peer.ledger().status(),installed=peer.activeServer();
    const peerMax=await max(installed.serverDir),peerRule=await rule(installed.serverDir);
    if(status.state==='owned')handedBack=await f.park(peer).then(()=>true,rejected('return'));
    const shared=await a.checkRelay();
    t.diagnostic(JSON.stringify({fault,hit,success:!(answer instanceof Error),holder:first.state,local,localRule,claimed,
      pending:!!installed.installPending,peerMax,peerRule,peerState:status.state,retry,recovered,handedBack,shared:shared.state,blocked}));
    assert.equal(answer instanceof Error,fault!=='normal');
    assert.equal(local,fault==='normal'?58:f.base.maxPlayers,'the settings publisher damaged its own JSON');
    assert.ok(localRule,'server.cfg lost the existing operator rule');
    assert.ok(claimed&&retry&&recovered&&handedBack);
    assert.equal(peerMax,local);assert.ok(peerRule);
    await a.claimFromRelay();await f.relay.settled();
    if(fault!=='normal')await a.updateRustConfig(id,{maxPlayers:58});
    assert.equal(await max(a.activeServer().serverDir),58);
    await f.park(a);
  });
}

// A local checkpoint and the later automatic return use different ledger writes.
for (const fault of ['none','reject local','reject return','reject both','lost return reply','lost final confirmation']) {
  test(`Rust edit and returning it to the relay are separate outcomes: ${fault}`,{timeout:45000},async t=>{
    const f=await group(t),{a}=f;
    const update=OwnershipLedger.prototype.updateSnapshot,confirm=OwnershipLedger.prototype.confirmTransfer;
    let local=0,returns=0,final=0,attempt=0;
    const checkpoint=t.mock.method(OwnershipLedger.prototype,'updateSnapshot',async function(id){
      if(this.deviceId===a.identity.fingerprint){
        attempt++;
        if(attempt===1&&(fault==='reject local'||fault==='reject both')){local++;throw Error('local checkpoint blocked');}
        if(attempt===2&&(fault==='reject return'||fault==='reject both')){returns++;throw Error('group checkpoint blocked');}
        if(attempt===2&&fault==='lost return reply'){returns++;await update.call(this,id);throw Error('group checkpoint acknowledgement lost');}
      }
      return update.call(this,id);
    });
    const ack=t.mock.method(OwnershipLedger.prototype,'confirmTransfer',async function(offer,target){
      await confirm.call(this,offer,target);
      if(!final&&this.deviceId===a.identity.fingerprint&&target===f.pin&&fault==='lost final confirmation'){
        final++;throw Error('final confirmation interrupted');
      }
    });
    let answer;
    try{answer=await a.updateRustConfig(f.id,{maxPlayers:68,worldSize:3500}).catch(e=>e);}
    finally{ack.mock.restore();checkpoint.mock.restore();}
    await f.relay.settled();
    const custody=await a.ledger().status(),status=await a.checkRelay();
    const published=status.state==='owned'&&status.snapshotId===custody.snapshotId&&custody.state==='transferred';
    const next=local?f.base:{...f.base,maxPlayers:68,worldSize:3500};
    const live=await view(a.activeServer().serverDir);
    assert.equal(local,Number(['reject local','reject both'].includes(fault)));
    assert.equal(returns,Number(['reject return','reject both','lost return reply'].includes(fault)));
    assert.equal(final,Number(fault==='lost final confirmation'));
    assert.deepEqual(live,next);
    if(!published){
      assert.equal(custody.state,'owned');assert.equal(status.owner,a.identity.fingerprint);
      assert.ok(answer instanceof Error);
      if(!local)assert.equal(answer.code,'GROUP_PUBLISH_PENDING');
    }
    // Reopen with the automatic checker enabled. Join the first real check, not a timer guess.
    const again=await f.reopen('a',2000);await again.reconcileGroupHandbacks();await f.relay.settled();
    const latest=await again.checkRelay();
    assert.equal(latest.state,'owned');assert.equal((await again.ledger().status()).state,'transferred');
    await f.b.claimPendingGroup(f.pin);await f.relay.settled();
    assert.equal(f.b.activeServer().snapshotId,latest.snapshotId);
    const received=await view(f.b.activeServer().serverDir);
    assert.deepEqual(received,next);assert.deepEqual(await f.check(f.b),next);
    await f.park(f.b);
    t.diagnostic(JSON.stringify({fault,local,returns,final,published,answer:answer.message??'success',received:received.maxPlayers}));
    if(fault==='none')assert.ok(!(answer instanceof Error));
    if(local)assert.ok(answer instanceof Error);
    if(published)assert.notEqual(answer.code,'GROUP_PUBLISH_PENDING','the group held the exact committed edit before restart');
  });
}

for(const route of ['owner with local custody','owner after normal Stop','owner after following Start advice']) {
  test(`Rust full wipe should work for a stopped group ${route}`,{timeout:45000},async t=>{
    const f=await group(t),{a,id,dir}=f;
    const stats=inertHost(t,a,dir);
    const wipe=()=>a.wipeRustServer(id,{mode:'full',worldSize:3950}).catch(e=>e);
    if(route==='owner with local custody'){
      // Core-only positive control: not a claim that the desktop offers this button.
      await a.claimFromRelay();await f.relay.settled();
    }else{
      await a.startServerWithApproval(async choice=>choice.serverDir===dir);
      await a.stopServer();await f.relay.settled();
    }
    const before=await view(dir);
    const initial=(await a.ledger().status()).state;
    let result=await wipe();
    const first=result.message;
    let running;
    if(route==='owner after following Start advice'&&first&&/Start server/i.test(first)){
      await a.startServerWithApproval(async choice=>choice.serverDir===dir);
      running=(await wipe()).message;
      assert.ok(running);await a.stopServer();await f.relay.settled();
      result=await wipe();
    }
    const later=await view(dir);
    const succeeded=!(result instanceof Error);
    if((await a.ledger().status()).state==='owned')await f.park(a);
    await f.relay.settled();
    await f.b.claimPendingGroup(f.pin);await f.relay.settled();
    const peer=await view(f.b.activeServer().serverDir);
    t.diagnostic(JSON.stringify({route,initial,starts:stats.starts,first,running,final:result.message??'completed',bp:peer.blueprint}));
    assert.deepEqual(peer,later);
    assert.deepEqual(later,succeeded?{...before,worldSize:3950,blueprint:null}:before);
    await f.park(f.b);
    if(succeeded){
      assert.deepEqual(await f.check(a,result.safetySnapshotId),before);
      await a.restoreSnapshot(result.safetySnapshotId);await f.relay.settled();
      await f.b.claimFromRelay();await f.relay.settled();assert.deepEqual(await view(f.b.activeServer().serverDir),before);
    }
    assert.ok(succeeded,'an owner cannot reach a stopped, held Rust world by following the Start instruction');
  });
}
