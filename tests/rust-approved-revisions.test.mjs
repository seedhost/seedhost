import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs, { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { SeedHostApplication } from '../dist/src/core/application.js';
import { createIdentity } from '../dist/src/core/peer-transport.js';
import { AgenticHelper } from '../dist/src/core/agentic-helper.js';
import { RelayNode } from '../dist/src/core/relay.js';
import { OwnershipLedger } from '../dist/src/core/ownership.js';
import { readRustConfig, writeRustConfig, RUST_CONFIG_FILE } from '../dist/src/core/rust-config.js';

async function fixture(t, parked=true) {
  const root = await mkdtemp(path.join(process.env.TMPDIR, 'r5a2-custody-'));
  const make = async name => new SeedHostApplication(path.join(root,name),await createIdentity(),{groupHandbackCheckMs:0});
  const a=await make('a'), b=await make('b');
  const relay = new RelayNode(path.join(root,'relay'),await createIdentity(),{log(){},name:'Coast'});
  const pin = relay.identity.fingerprint;
  t.after(async()=>{
    try { await b.close(); await a.close(); }
    finally { await relay.close(); await rm(root,{recursive:true,force:true,maxRetries:5}); }
  });
  await a.open(); await b.open();
  const {serverId:id}=await a.createRustServer({ name:'Harbor', seed:74, modFramework:'oxide', installNow:false });
  await a.installRustPlugin(id,{filename:'Lights.cs',code:'// chosen'});
  await a.writeRustPluginConfig(id,'Lights','{"count":41}');
  const dir=(await a.getState()).server.serverDir;
  await writeFile(path.join(dir,'server/seedhost/coast.sav'),'lake world');
  await a.createSnapshot();
  if(parked){
    await relay.open();await relay.listen({host:'127.0.0.1',port:0});
    const host = await relay.createInvite({advertise:relay.endpoint});
    const friend = await relay.createInvite({advertise:relay.endpoint});
    await a.joinHostingGroup({code:host.code,name:'Host',serverId:id,parkOnStop:true});
    await a.parkAtRelay();await relay.settled();
    await b.joinHostingGroup({code:friend.code,name:'Peer',serverId:null});
    assert.equal((await a.getState()).server.ownership.state,'transferred');
  }
  const observe = async app => {
    const server=(await app.getState()).server;
    const plugins=await app.listRustPlugins(server.id);
    const at = rel=>path.join(server.serverDir,rel);
    const lights=plugins.find(p=>p.name==='Lights');
    return {state:server.ownership.state, contents:lights?await readFile(at(lights.enabled?'oxide/plugins/Lights.cs':'oxide/plugins-disabled/Lights.cs'),'utf8'):null,
      enabled:lights?.enabled,count:JSON.parse((await app.readRustPluginConfig(server.id,'Lights')).content).count,
      seed:(await readRustConfig(server.serverDir)).seed,world:await readFile(at('server/seedhost/coast.sav'),'utf8')};
  };
  const verify = async () => {
    const after = await observe(a);
    if(parked) {
      assert.equal(after.state,'transferred');
      await b.claimPendingGroup(pin);
      const seen=await observe(b);
      assert.equal(seen.state,'owned');
      await b.parkAtRelay();await relay.settled();
      assert.deepEqual({...seen,state:after.state},after);
    }
    assert.equal(after.world,'lake world');
    return after;
  };
  return {a,b,relay,pin,id,dir,root,verify,observe};
}

for(const parked of [false,true]) for(const fault of ['empty second file','write failure']) {
  test(`multi-file Add failure keeps first plugin intact (${fault}, parked=${parked})`,async t=>{
    const {a,id,root,verify}=await fixture(t,parked);
    const first=path.join(root,'Lights.cs'), second=path.join(root,'New.cs');
    await writeFile(first,'// overwritten');await writeFile(second,fault==='write failure'?'// second':'');
    const rename=fs.rename;
    let reached=false;
    fs.rename = async (from,to)=>{
      if(fault==='write failure' && path.basename(to)==='New.cs'){reached=true;throw Object.assign(Error('write interrupted'),{code:'EIO'});}
      return rename(from,to);
    };
    syncBuiltinESMExports();
    let result;
    try { result=await a.installRustPluginFiles(id,[first,second],a.rustRevision(id)).then(()=>null,e=>e.message); }
    finally { fs.rename=rename;syncBuiltinESMExports(); }
    assert.match(result,/non-empty|interrupted/i);
    if(fault==='write failure')assert.ok(reached);
    const observed = await verify();
    console.log({parked,fault,result,observed});
    assert.equal(observed.count,41);
    assert.equal(observed.contents,'// chosen');
  });
}

for(const [name,params] of [['toggle_rust_plugin',{enabled:false}],['remove_rust_plugin',{}],['edit_rust_plugin_config',{jsonContent:'{"count":42}'}]]) {
  test(`Engineer approval after confirmed park: ${name}`,async t=>{
    const {a,verify}=await fixture(t);
    const helper=new AgenticHelper(a,{async chatAgent(){return {content:'',model:'fixture',quota:null,toolCalls:[{id:'one',type:'function',function:{name,arguments:JSON.stringify({...params,pluginName:'Lights',reason:'fixture'})}}]};}});
    const proposal=(await helper.sendUserMessage('Apply the specific user choice')).reply.proposals?.[0];
    assert.ok(proposal);
    const result=await helper.approveProposal(proposal.id);
    const seen=await verify();
    console.log({name,status:result.status,message:result.resultMessage,seen});
    assert.equal(result.status,'applied');
    if(name==='toggle_rust_plugin')assert.equal(seen.enabled,false);
    if(name==='remove_rust_plugin')assert.equal(seen.contents,null);
    if(name==='edit_rust_plugin_config')assert.equal(seen.count,42);
  });
}

test('a refused parked plugin settings save cannot reach the next custodian as a successful edit',async t=>{
  const {a,id,verify}=await fixture(t);
  const revision=await a.readRustPluginConfig(id,'Lights');
  let fired=false;
  const rename=fs.rename;
  fs.rename=async(from,to)=>{
    await rename(from,to);
    if(!fired && String(to).endsWith(path.join('oxide','config','Lights.json')) && (await readFile(to,'utf8'))==='{"count":88}'){
      fired=true;
      throw Object.assign(Error('confirmation failed'),{code:'EIO'});
    }
  };
  syncBuiltinESMExports();
  try { await assert.rejects(a.writeRustPluginConfig(id,'Lights','{"count":88}',revision), /confirmation failed/); }
  finally {fs.rename=rename;syncBuiltinESMExports();}
  assert.ok(fired);
  const observed=await verify();
  console.log({afterFailedSave:observed});
  assert.equal(observed.count,41);
});

for(const phase of ['flushing','peer advances']) {
  test('delayed Engineer edit of a parked world: '+phase,async t=>{
    const {a,b,relay,pin,verify,observe}=await fixture(t);
    const helper=new AgenticHelper(a,{async chatAgent(){return {content:'',model:'fixture',quota:null,toolCalls:[{id:'one',type:'function',function:{name:'edit_rust_plugin_config',arguments:JSON.stringify({pluginName:'Lights',jsonContent:'{"count":55}',reason:'fixture'})}}]};}});
    const proposal=(await helper.sendUserMessage('Update the count')).reply.proposals?.[0];
    assert.ok(proposal);
    let fired=false;
    const open=fs.open;
    if(phase==='flushing'){
      fs.open=async(file,...args)=>{
        const h=await open(file,...args);
        if(!fired && path.basename(String(file)).startsWith('Lights.json.') && String(file).endsWith('.tmp')){
          const sync=h.sync.bind(h);
          h.sync=async()=>{await sync();if(await readFile(file,'utf8')==='{"count":55}'){fired=true;helper.resetConversation();}};
        }
        return h;
      };
      syncBuiltinESMExports();
    }else{
      await b.claimPendingGroup(pin);
      const otherId=(await b.getState()).server.id;
      await b.writeRustPluginConfig(otherId,'Lights','{"count":77}');
      await b.parkAtRelay();await relay.settled();
    }
    let result;
    try { result=await helper.approveProposal(proposal.id).catch(e=>({status:'refused',resultMessage:e.message})); }
    finally {fs.open=open;syncBuiltinESMExports();}
    assert.notEqual(result.status,'applied');
    if(phase==='flushing'){
      assert.ok(fired);
      assert.equal((await verify()).count,41);
    }else{
      await a.claimFromRelay();await relay.settled();
      const actual=await observe(a);
      await a.parkAtRelay();await relay.settled();
      assert.equal(actual.count,77);
    }
    console.log({phase,status:result.status,reason:result.resultMessage});
  });
}

for(const parked of [false,true]) {
  test('cancelled Engineer Rust setting must not be saved while final storage waits: parked='+parked,async t=>{
    const {a,verify}=await fixture(t,parked);
    const helper=new AgenticHelper(a,{async chatAgent(){return {content:'',model:'fixture',quota:null,toolCalls:[{id:'one',type:'function',function:{name:'edit_rust_config',arguments:JSON.stringify({patch:{seed:99},reason:'fixture'})}}]};}});
    const proposal=(await helper.sendUserMessage('Update the seed')).reply.proposals?.[0];
    assert.ok(proposal);
    const open=fs.open;
    let fired=false,result;
    fs.open=async(file,...args)=>{
      const h=await open(file,...args);
      if(!fired && path.basename(String(file)).startsWith('seedhost-rust.json.') && String(file).endsWith('.tmp')){
        const sync=h.sync.bind(h);
        h.sync=async()=>{await sync();if(JSON.parse(await readFile(file,'utf8')).config.seed===99){fired=true;helper.resetConversation();}};
      }
      return h;
    };
    syncBuiltinESMExports();
    try {result=await helper.approveProposal(proposal.id).catch(e=>({status:'refused',resultMessage:e.message}));}
    finally {fs.open=open;syncBuiltinESMExports();}
    assert.ok(fired);
    const observed=await verify();
    console.log({parked,status:result.status,observed});
    assert.equal(observed.seed,74);
    assert.notEqual(result.status,'applied');
  });
}

test('a concurrent admin save between application read and publish must survive a seed-only edit',async t=>{
  const root=await mkdtemp(path.join(process.env.TMPDIR,'r5a2-admin-'));
  const identity=await createIdentity();
  let app;
  const reopen=async()=>{
    await app?.close();
    app=new SeedHostApplication(root,identity,{groupHandbackCheckMs:0});
    await app.open();
  };
  t.after(async()=>{try{await app?.close();}finally{await rm(root,{recursive:true,force:true,maxRetries:5});}});
  await reopen();
  const {serverId:id}=await app.createRustServer({name:'Harbor',seed:61,installNow:false});
  const {serverDir}= (await app.getState()).server;
  const original=await readRustConfig(serverDir);
  let fired=false,result;
  const open=fs.open;
  fs.open=async(file,...args)=>{
    const handle=await open(file,...args);
    if(!fired && file===path.join(serverDir,RUST_CONFIG_FILE)){
      const close=handle.close.bind(handle);
      handle.close=async()=>{
        await close();
        if(!fired){ fired=true;await writeRustConfig(serverDir,{...original,hostname:'Operator title'}); }
      };
    }
    return handle;
  };
  syncBuiltinESMExports();
  try{ result=await app.updateRustConfig(id,{seed:67}).then(()=> 'saved',e=>e.message); }
  finally{fs.open=open;syncBuiltinESMExports();}
  assert.ok(fired);
  await reopen();
  const current=await readRustConfig(serverDir);
  console.log({result,seed:current.seed,title:current.hostname});
  assert.equal(current.hostname,'Operator title');
  if(result!=='saved')await app.updateRustConfig(id,{seed:67});
  const final=await readRustConfig(serverDir);
  assert.deepEqual([final.hostname,final.seed],['Operator title',67]);
});

for (const operation of ['settings','restore']) for (const phase of ['before','after']) {
  test(`Rust ${operation} interruption ${phase} library rename keeps a truthful recoverable view`,async t=>{
    const root=await mkdtemp(path.join(process.env.TMPDIR,'r5a2-reopen-'));
    const identity=await createIdentity();
    let app;
    const reopen=async()=>{
      await app?.close();
      app=new SeedHostApplication(root,identity,{groupHandbackCheckMs:0});
      await app.open();
    };
    t.after(async()=>{try{await app?.close();}finally{await rm(root,{recursive:true,force:true,maxRetries:5});}});
    await reopen();
    const {serverId:id}=await app.createRustServer({name:'Lagoon',seed:11,installNow:false});
    const { serverDir }=(await app.getState()).server;
    const save=path.join(serverDir,'server/seedhost/map.sav');
    await writeFile(save,'old');
    await app.createSnapshot();
    const target=(await app.getState()).server.snapshotId;
    await writeFile(save,'current');
    await app.updateRustConfig(id,{seed:22});
    const previous=(await app.getState()).server.snapshotId;
    const { rename }=fs;
    let fired=false,result;
    const wanted=operation==='settings'?33:11;
    fs.rename=async(from,to)=>{
      if(!fired && to===path.join(root,'state.json') && (await readRustConfig(serverDir)).seed===wanted){
        fired=true;
        if(phase==='after')await rename(from,to);
        throw Object.assign(Error('fixture library EIO'),{code:'EIO'});
      }
      return rename(from,to);
    };
    syncBuiltinESMExports();
    try {
      result=await (operation==='settings'?app.updateRustConfig(id,{seed:33}):app.restoreSnapshot(target)).then(()=> 'success',e=>e.message);
    }finally{fs.rename=rename;syncBuiltinESMExports();}
    assert.ok(fired);
    const observe=async()=>{
      const saved=(await app.getState()).server;
      const disk=(JSON.parse(await readFile(path.join(root,'state.json'),'utf8'))).servers.find(s=>s.id===id);
      const ledger=await app.ledger().status();
      return {seed:(await readRustConfig(serverDir)).seed,save:await readFile(save,'utf8'),
        ledgerMatches:ledger.snapshotId===saved.snapshotId,diskMatches:disk.snapshotId===ledger.snapshotId,
        sameRevision:saved.snapshotId===previous};
    };
    const now=await observe();
    await reopen();
    const reopened=await observe();
    const recovery=await app.restoreSnapshot(previous).then(()=> 'restored',e=>e.message);
    const recovered=await observe();
    console.log({operation,phase,result,now,reopened,recovery,recovered});
    assert.equal(reopened.ledgerMatches,true);
    assert.equal(reopened.diskMatches,true);
    assert.equal(recovery,'restored');
    assert.equal(recovered.seed,22);
    assert.equal(recovered.save,'current');
    if(result==='success')assert.equal(reopened.seed,wanted);
    else if(reopened.seed!==22)assert.match(result,/check|confirm|may|reopen|already|verify|restore/i);
  });
}

for (const parked of [false, true]) for (const action of ['edit', 'restore']) {
  test(`Rust ${action}: interrupted checkpoint must not become the next host's world (parked=${parked})`, async t => {
    const { a, id, relay, dir } = await fixture(t, false);
    const original = a.activeServer().snapshotId;
    await a.updateRustConfig(id, { seed: 42 });
    const map = path.join(dir, 'server/seedhost/coast.sav');
    await writeFile(map, 'recent progress');
    await a.createSnapshot();
    if (parked) {
      await relay.open(); await relay.listen({ host: '127.0.0.1', port: 0 });
      const invite = await relay.createInvite({ advertise: relay.endpoint });
      await a.joinHostingGroup({ code: invite.code, name: 'Owner', serverId: id, parkOnStop: true });
      await relay.setOwner(a.identity.fingerprint);
      await a.parkAtRelay(); await relay.settled();
    }
    let hit = false;
    const update = OwnershipLedger.prototype.updateSnapshot;
    const fault = t.mock.method(OwnershipLedger.prototype, 'updateSnapshot', async function (revision) {
      if (!hit && (await readRustConfig(dir)).seed === (action === 'edit' ? 103 : 74)) {
        hit = true;
        throw Object.assign(Error('Could not store the revision'), {code:'ENOSPC'});
      }
      return update.call(this, revision);
    });
    const apply = () => action === 'edit' ? a.updateRustConfig(id, {seed:103}) : a.restoreSnapshot(original);
    let outcome;
    try { outcome = await apply().catch(e => e); } finally { fault.mock.restore(); }
    assert.ok(hit, outcome?.message);
    assert.ok(outcome instanceof Error);
    const local = await readRustConfig(dir);
    if (parked) {
      await relay.settled();
      const friend = new SeedHostApplication(path.join(path.dirname(a.root),'witness'),await createIdentity(),{groupHandbackCheckMs:0});
      try {
        await friend.open();
        const code = await a.createInvite();
        await friend.joinHostingGroup({code:code.code,name:'Witness',serverId:null});
        await friend.claimPendingGroup(relay.identity.fingerprint);
        const there = friend.activeServer().serverDir;
        t.diagnostic(`rejected with ${outcome.message}, peer has seed ${(await readRustConfig(there)).seed}`);
        assert.equal((await readRustConfig(there)).seed,42);
        assert.equal(await readFile(path.join(there,'server/seedhost/coast.sav'),'utf8'),'recent progress');
        await friend.parkAtRelay(); await relay.settled();
      } finally { await friend.close(); }
    }
    assert.equal(local.seed,42);
    assert.equal(await readFile(map, 'utf8'), 'recent progress');
    if (parked) await a.claimFromRelay();
    await apply();
    const repaired = a.activeServer().serverDir;
    assert.equal((await readRustConfig(repaired)).seed, action === 'edit' ? 103 : 74);
    assert.equal(await readFile(path.join(repaired,'server/seedhost/coast.sav'),'utf8'), action === 'edit' ? 'recent progress' : 'lake world');
  });
}

for (const phase of ['no edit', 'pending approval', 'during snapshot']) {
  test(`The Engineer's proposed Rust seed is scoped to the original settings: ${phase}`, async t => {
    const {a, dir, verify} = await fixture(t, false);
    const helper = new AgenticHelper(a, {async chatAgent() {
      return {content:'', model:'fixture', quota:null, toolCalls:[{ id:'seed', type:'function',
        function:{name:'edit_rust_config',arguments:JSON.stringify({patch:{seed:731},reason:'fixture'})} }]};
    }});
    const [proposal] = (await helper.sendUserMessage('Update the seed')).reply.proposals;
    if (phase === 'pending approval') {
      await writeRustConfig(dir, { ...await readRustConfig(dir), seed: 87 });
    }
    let hit = false;
    const old = fs.link;
    const hook = t.mock.method(fs, 'link', async (from, file) => {
      await old(from, file);
      if (phase === 'during snapshot' && !hit && path.basename(path.dirname(String(file))) === 'snapshots') {
        hit = true; helper.resetConversation();
      }
    });
    syncBuiltinESMExports();
    let result;
    try { result = await helper.approveProposal(proposal.id).catch(e => ({status:'failed',resultMessage:e.message})); }
    finally {hook.mock.restore();syncBuiltinESMExports();}
    const { seed } = await verify();
    t.diagnostic(JSON.stringify({ hit, seed, result:result.resultMessage }));
    if (phase === 'during snapshot') assert.ok(hit);
    assert.equal(seed, phase === 'no edit' ? 731 : phase === 'pending approval' ? 87 : 74);
    assert.equal(result.status, phase === 'no edit' ? 'applied' : 'failed');
  });
}

test('Rust settings: an interrupted response after the revision landed must not put the old files back', async t => {
  const { a, id, dir } = await fixture(t, false);
  const original = OwnershipLedger.prototype.updateSnapshot;
  let hit = false;
  const hook = t.mock.method(OwnershipLedger.prototype, 'updateSnapshot', async function (revision) {
    await original.call(this, revision);
    if (!hit) { hit = true; throw Error('lost storage reply'); }
  });
  let answer;
  try { answer = await a.updateRustConfig(id, { seed: 304 }).catch(e => e); }
  finally { hook.mock.restore(); }
  assert.ok(hit);
  assert.equal((await readRustConfig(dir)).seed, 304);
  const ledger = await a.ledger().status();
  const list = JSON.parse(await readFile(path.join(a.root, 'state.json'),'utf8'));
  assert.equal(list.servers.find(s => s.id === id).snapshotId, ledger.snapshotId);
  assert.equal(a.activeServer().snapshotId, ledger.snapshotId);
  assert.equal(answer.config?.seed, 304);
});
