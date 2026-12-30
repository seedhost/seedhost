import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { tmpdir } from 'node:os';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { SeedHostApplication } from '../dist/src/core/application.js';
import { createIdentity } from '../dist/src/core/peer-transport.js';
import { OwnershipLedger } from '../dist/src/core/ownership.js';
import { materializeSnapshot } from '../dist/src/core/snapshots.js';
import { AgenticHelper } from '../dist/src/core/agentic-helper.js';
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

const world='server/tides/';
const paths={map:world+'Procedural.sav', bp:world+'player.blueprints.5.db', db:world+'player.states.2.db-wal',
  owner:world+'cfg/users.cfg', neighbor:'server/town/another.sav', language:'oxide/lang/fr/Tide.json',
  plugin:'oxide/plugins-disabled/Tide.cs', data:'oxide/data/Tide.json'};
const cfgPath=world+'cfg/server.cfg';
async function inspect(dir) {
  const {worldSize,maxPlayers}=await readRustConfig(dir);
  const cfg=await read(path.join(dir,cfgPath));
  const values={worldSize,maxPlayers,customRule:cfg.includes('server.radiation false')};
  for(const [key,name] of Object.entries(paths))values[key]=await read(path.join(dir,name));
  return values;
}
async function fixture(t) {
  const root=await fs.mkdtemp(path.join(tmpdir(),'r7-checkpoint-'));
  const profile=path.join(root,'profile'),identity=await createIdentity();
  const f={root,profile};
  f.reopen=async()=>{
    await f.app?.close();
    f.app=new SeedHostApplication(profile,identity,{groupHandbackCheckMs:0,groupDisbandCheckMs:0});
    await f.app.open();
    if(f.id)assert.equal(f.app.activeServer().id,f.id);
  };
  t.after(async()=>{try{await f.app?.close();}finally{await fs.rm(root,{recursive:true,force:true,maxRetries:5});}});
  await f.reopen();
  const create=name=>f.app.createRustServer({name,identity:'tides',worldSize:3100,seed:100,maxPlayers:36,modFramework:'oxide',installNow:false});
  await create('Other');
  const other=f.app.activeServer();
  const otherFile=await put(other.serverDir,paths.map,'Z');
  const {serverId:id}=await create('Harbor');
  const {serverDir:dir,storeDir:store}=f.app.activeServer();
  Object.assign(f,{id,dir,store});
  for(const [key,name] of Object.entries(paths))await put(dir,name,key+' A');
  await fs.appendFile(path.join(dir,cfgPath),'// from server admin\nserver.radiation false\n');
  const runtime=await put(dir,'Bundles/fixture-marker','runtime');
  await f.app.createSnapshot(id);
  f.earlier=f.app.activeServer().snapshotId;
  f.initial=await inspect(dir);
  await put(dir,paths.map,'map B');await put(dir,paths.bp,'bp B');await put(dir,paths.data,'data B');
  await f.app.updateRustConfig(id,{maxPlayers:48});
  f.current=f.app.activeServer().snapshotId;
  f.live=await inspect(dir);
  f.materialize=async revision=>{
    const dst=path.join(await fs.mkdtemp(path.join(root,'check-')),'live');
    await materializeSnapshot(store,revision,dst);
    assert.equal(await read(path.join(dst,'Bundles/fixture-marker')),null);
    return inspect(dst);
  };
  f.intact=async()=>{
    assert.equal(await read(runtime),'runtime');assert.equal(await read(otherFile),'Z');
    const state=await f.app.getState();assert.equal(state.server.id,id);assert.equal(state.server.ownership.state,'owned');
    assert.equal(f.app.activeServer().serverDir,dir);
  };
  assert.deepEqual(await f.materialize(f.earlier),f.initial);
  assert.deepEqual(await f.materialize(f.current),f.live);
  return f;
}

for(const [mode,fault] of [['map','none'],['full','none'],['full','refused'],['map','lost post reply'],['full','lost post reply'],
    ['full','lost safety reply'],['restore','lost safety reply'],['restore','lost post reply']]) {
  test(`Rust ${mode} vs durable current and reopened bytes: ${fault}`,{timeout:30000},async t=>{
    const f=await fixture(t);
    const desired=mode==='restore'?f.initial:{...f.live,worldSize:3600,map:null,...(mode==='full'?{bp:null,db:null}:{})};
    const apply=()=>mode==='restore'?f.app.restoreSnapshot(f.earlier):f.app.wipeRustServer(f.id,{mode,worldSize:3600});
    let count=0,hit=false,safety;
    const write=OwnershipLedger.prototype.updateSnapshot;
    const mock=t.mock.method(OwnershipLedger.prototype,'updateSnapshot',async function(rev){
      count++;
      if(count===1)safety=rev;
      if(count===2&&fault==='refused'){hit=true;throw Error('write rejected');}
      await write.call(this,rev);
      if((count===1&&fault==='lost safety reply')||(count===2&&fault==='lost post reply')){
        hit=true;throw Error('reply lost after storing revision');
      }
    });
    let result;
    try{result=await apply().catch(e=>e);}finally{mock.mock.restore();}
    assert.ok(count>0);assert.equal(hit,fault!=='none');
    const ok=!(result instanceof Error);
    const ledgerBefore=(await f.app.ledger().status()).snapshotId;
    const activeBefore=f.app.activeServer().snapshotId;
    const actual=await inspect(f.dir);
    const verifiedBefore=await f.materialize(ledgerBefore);
    await f.reopen();await f.intact();
    const reopened=f.app.activeServer().snapshotId;
    const ledger=(await f.app.ledger().status()).snapshotId;
    const listed=(await f.app.listSnapshots()).find(v=>v.current);
    const backup=await f.materialize(reopened);
    const live=await inspect(f.dir);
    t.diagnostic(JSON.stringify({mode,fault,hit,count,answer:ok?'completed':result.message,
      activeBefore:activeBefore.slice(0,10),ledgerBefore:ledgerBefore.slice(0,10),reopened:reopened.slice(0,10),
      listed:listed?.id.slice(0,10),live,backup}));
    assert.deepEqual(await f.materialize(safety),f.live);
    if(fault==='none')assert.ok(ok,result?.message);
    if(fault==='refused')assert.ok(!ok);
    assert.deepEqual(actual,ok?desired:f.live);
    assert.deepEqual(live,actual);
    assert.equal(reopened,ledger);assert.equal(listed.id,reopened);
    // Try the ordinary recovery before checking the captured mismatch.
    if(!ok){await apply();await f.reopen();assert.deepEqual(await inspect(f.dir),desired);}
    if(mode!=='restore'){
      await f.app.restoreSnapshot(safety);await f.reopen();await f.intact();
      assert.deepEqual(await inspect(f.dir),f.live);
    }
    assert.deepEqual(backup,live,'the current backup after reopening is not the active world');
    assert.deepEqual(verifiedBefore,actual,'the ledger points to different bytes');
    assert.equal(activeBefore,ledgerBefore,'the active and ownership revisions split before restart');
  });
}

// A later editor is independent of this operation. Never manufacture a mismatch by
// changing the source before the safety manifest has finished being saved.
for (const [action,field,when] of [['wipe','bp','after safety'],['wipe','plugin','after safety'],
  ['restore','language','after safety'],['restore','data','during rollback'],['restore','owner','during rollback']]) {
  test(`Rust ${action} must preserve a writer's ${field} ${when}`,{timeout:30000},async t=>{
    const f=await fixture(t),manual='admin '+field+' C',target=paths[field];
    const before=await inspect(f.dir);
    const perform=()=>action==='wipe'?f.app.wipeRustServer(f.id,{mode:'full',worldSize:3900}):f.app.restoreSnapshot(f.earlier);
    let hit=false,writes=0,safety;
    const update=OwnershipLedger.prototype.updateSnapshot;
    const mock=t.mock.method(OwnershipLedger.prototype,'updateSnapshot',async function(id){
      writes++;
      if(writes===2&&when==='during rollback'){
        await put(f.dir,target,manual);hit=true;throw Error('fixture revision could not commit');
      }
      await update.call(this,id);
      if(writes===1){
        safety=id;
        if(when==='after safety'){await put(f.dir,target,manual);hit=true;}
      }
    });
    let result;
    try{result=await perform().catch(e=>e);}finally{mock.mock.restore();}
    assert.ok(hit);assert.ok(safety);await f.reopen();await f.intact();
    assert.deepEqual(await f.materialize(safety),before);
    const retained=[];
    for(const row of await f.app.listSnapshots()){
      const values=await f.materialize(row.id);
      if(values[field]===manual)retained.push(row.id.slice(0,12));
    }
    const live=(await inspect(f.dir))[field];
    const staged=[];
    for(const rel of await fs.readdir(f.dir,{recursive:true})){
      if(!rel.startsWith('.seedhost-rust-')||!rel.endsWith(path.basename(target)))continue;
      if(await read(path.join(f.dir,rel))===manual)staged.push(rel.split(path.sep)[0]);
    }
    const message=result instanceof Error?result.message:'completed';
    t.diagnostic(JSON.stringify({action,field,when,writes,hit,message,manual,live,retained,staged}));
    if(when==='during rollback')assert.ok(result instanceof Error);
    assert.ok(live===manual||retained.length||staged.some(name=>message.includes(name)),
      'the authored change is missing from active files, accessible backups and any named recovery copy');
    if(result instanceof Error){
      // Retry from a reviewed state; the failure must not obstruct the next action.
      await perform();await f.reopen();await f.intact();
      assert.deepEqual(await inspect(f.dir),action==='restore'?f.initial:{...f.live,worldSize:3900,map:null,bp:null,db:null});
    }
  });
}

for(const phase of ['normal','new identity','revised world','cancel on safety','cancel during staging','cancel during final snapshot']) {
  test(`Engineer full wipe stops if the original action changed: ${phase}`,{timeout:30000},async t=>{
    const f=await fixture(t);
    const helper=new AgenticHelper(f.app,{async chatAgent(){
      return {content:'',model:'stand-in',quota:null,toolCalls:[{id:'wipe',type:'function',function:{
        name:'wipe_rust_map',arguments:JSON.stringify({mode:'full',seed:105,reason:'test wipe'})}}]};
    }});
    const [proposal]=(await helper.sendUserMessage('Reset this world and its blueprints')).reply.proposals;
    assert.equal(proposal.status,'pending');assert.equal(proposal.tool,'wipe_rust_map');
    if(phase==='new identity')await writeRustConfig(f.dir,{...await readRustConfig(f.dir),identity:'town'});
    if(phase==='revised world')await f.app.updateRustConfig(f.id,{description:'revised'});
    const reviewed=await inspect(f.dir),ok=phase==='normal';
    let hit=false;
    const cancel=()=>{hit=true;helper.resetConversation();};
    const original=OwnershipLedger.prototype.updateSnapshot;
    const write=t.mock.method(OwnershipLedger.prototype,'updateSnapshot',async function(id){
      await original.call(this,id);
      if(phase==='cancel on safety'&&!hit)cancel();
    });
    let result;
    try{
      result=await hook('rename',async(rename,from,to)=>{
        await rename(from,to);
        if(!hit&&phase==='cancel during staging'&&from===path.join(f.dir,paths.bp))cancel();
      },()=>hook('link',async(link,from,to)=>{
        await link(from,to);
        if(!hit&&phase==='cancel during final snapshot'&&path.dirname(to)===path.join(f.store,'snapshots')&&await read(path.join(f.dir,paths.map))===null)cancel();
      },()=>helper.approveProposal(proposal.id).catch(e=>({status:'failed',resultMessage:e.message}))));
    }finally{write.mock.restore();}
    await f.reopen();await f.intact();
    const live=await inspect(f.dir);
    t.diagnostic(JSON.stringify({phase,hit,status:result.status,message:result.resultMessage,live}));
    if(phase.startsWith('cancel'))assert.ok(hit);
    const expected=ok?{...reviewed,map:null,bp:null,db:null}:reviewed;
    const points=await f.app.listSnapshots();
    const before=points.find(v=>v.note==='Before full Rust wipe');
    if(before){
      assert.deepEqual(await f.materialize(before.id),reviewed);
      if(live.map!==reviewed.map||live.neighbor!==reviewed.neighbor){
        await f.app.restoreSnapshot(before.id);await f.reopen();assert.deepEqual(await inspect(f.dir),reviewed);
      }
    }
    if(ok)assert.ok(before);
    assert.equal(result.status,ok?'applied':'failed');
    assert.deepEqual(live,expected,'the proposal must affect only the reviewed identity and only if approved');
  });
}

test('A newly created Rust plugin file survives an interrupted restore, not just an edited one', {timeout:30000}, async t => {
  const f = await fixture(t);
  const update = OwnershipLedger.prototype.updateSnapshot;
  let writes=0;
  const mock=t.mock.method(OwnershipLedger.prototype,'updateSnapshot',async function(id) {
    if (++writes === 2) {
      await put(f.dir,'oxide/data/OnlyNew.json','settings added during restore');
      throw Error('fixture disk error');
    }
    return update.call(this,id);
  });
  let outcome;
  try {outcome=await f.app.restoreSnapshot(f.earlier).catch(e=>e);}finally{mock.mock.restore();}
  assert.ok(outcome instanceof Error); assert.equal(writes,2);
  await f.reopen(); await f.intact();
  const paths=await fs.readdir(f.dir,{recursive:true});
  const copy=paths.find(rel=>rel.endsWith('OnlyNew.json'));
  assert.ok(copy,'no accessible copy of new plugin data');
  assert.ok(outcome.message.includes(copy.split(path.sep)[0]),'name the recovery folder');
  assert.equal(await read(path.join(f.dir,copy)),'settings added during restore');
});
