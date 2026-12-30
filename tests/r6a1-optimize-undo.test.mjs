import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { SeedHostApplication } from '../dist/src/core/application.js';
import { createIdentity } from '../dist/src/core/peer-transport.js';
import { writeWorldUndo, readWorldUndo, readPcRecord, UNDO_DIR } from '../dist/src/core/optimize-service.js';
import { writeModIndex, readModIndex } from '../dist/src/core/mod-index.js';
import { createSnapshot } from '../dist/src/core/snapshots.js';

const target={loader:'paper',gameVersion:'1.21.1'};
const meta={...target,previousTarget:target,at:1,switchedToFabric:false,modsAdded:[],properties:{},summary:null};
const put=async(dir,name,body)=>{const file=path.join(dir,name);await fs.mkdir(path.dirname(file),{recursive:true});await fs.writeFile(file,body);return file;};
const read=file=>fs.readFile(file,'utf8').catch(e=>{if(e.code==='ENOENT')return null;throw e;});
async function hook(key,run,work){
  const previous=fs[key];fs[key]=(...args)=>run(previous,...args);syncBuiltinESMExports();
  try{return await work();}finally{fs[key]=previous;syncBuiltinESMExports();}
}
async function fixture(t){
  const root=await fs.mkdtemp(path.join(tmpdir(),'r6opt-'));
  const source=path.join(root,'source'),profile=path.join(root,'profile');
  const properties='motd=original\nnetwork-compression-threshold=256\n';
  await put(source,'server.properties',properties);
  await put(source,'world/level.dat','world before');
  await put(source,'config/paper-global.yml','original settings');
  await writeModIndex(source,{version:1,target,mods:[]});
  const identity=await createIdentity();
  const open=()=>new SeedHostApplication(profile,identity,{groupHandbackCheckMs:0,groupDisbandCheckMs:0});
  const f={root,source,profile,properties,app:open()};
  t.after(async()=>{await f.app.close();await fs.rm(root,{recursive:true,force:true,maxRetries:5});});
  await f.app.open();await f.app.importExisting(source,true); // stopped-source confirmation only
  const {serverDir:dir,storeDir:store,snapshotId:original,id}=f.app.activeServer();
  const data=path.join(dir,'config/paper-global.yml');
  Object.assign(f,{dir,store,id,original,data,record:path.join(dir,UNDO_DIR,'undo.json')});
  await f.app.saveProfile({executable:'fixture-inert',args:['-Xmx2G','-jar','server.jar','nogui']});
  f.reopen=async()=>{
    await f.app.close();f.app=open();await f.app.open();
    assert.equal(f.app.activeServer().id,id);
    assert.equal(await read(path.join(source,'world/level.dat')),'world before');
    assert.equal(await read(path.join(source,'server.properties')),properties);
  };
  f.prior=async()=>{
    await fs.writeFile(data,'optimized settings');
    return writeWorldUndo(dir,store,original,['config/paper-global.yml'],meta);
  };
  f.run=async({measure=async()=>null,start=async()=>({ok:false,skipped:'no game in this test'})}={})=>{
    // Stand-ins stop before Java, machine probing or network. The actual app performs
    // snapshots, timeline, settings, world/PC records, Undo and recovery.
    f.app.optimizePlan=async()=>({...target,signature:'accepted',switching:false,previousTarget:target,
      changes:[{scope:'world',title:'network'}],newArgs:['-Xmx3G','-jar','server.jar','nogui'],
      propertiesText:properties,properties:[{key:'network-compression-threshold',to:'512',title:'network'}],
      paper:[],heldDistances:new Set(),mods:{add:[],skipped:[]},clientMods:{add:[],skipped:[]},
      hardware:{logicalCores:4,totalMiB:8192,freeMiB:4096,disk:'ssd',javaMajor:21}});
    f.app.measureOptimize=measure;f.app.testStartServer=start;
    return f.app.optimizeServer(id,{signature:'accepted'});
  };
  return f;
}

for(const event of ['unmodified','late edit','late deletion']){
  test(`repeat Optimize with a previously managed file it did not touch: ${event}`,{timeout:30000},async t=>{
    const f=await fixture(t);
    const previous=await f.prior();
    let calls=0;
    const receipt=await f.run({measure:async()=>{
      if(!calls++){
        if(event==='late edit')await fs.writeFile(f.data,'manual settings');
        if(event==='late deletion')await fs.rm(f.data);
      }
      return null;
    }});
    assert.equal(calls,2);assert.ok(receipt.backupSnapshotId);
    await f.reopen();
    const after=await readWorldUndo(f.dir);
    await put(f.dir,'world/level.dat','new player progress');
    const result=await f.app.undoOptimize(f.id);
    await f.reopen();
    const actual=await read(f.data);
    t.diagnostic(JSON.stringify({event,actual,kept:result.kept}));
    assert.equal(actual,event==='late edit'?'manual settings':event==='late deletion'?null:'original settings');
    assert.equal(after.files.find(v=>v.path===previous.files[0].path).afterHash,previous.files[0].afterHash);
    assert.equal(await read(path.join(f.dir,'world/level.dat')),'new player progress');
    assert.equal(await read(path.join(f.dir,'server.properties')),f.properties);
    assert.equal(f.app.activeServer().profile.args[0],'-Xmx2G');
    assert.equal(await readWorldUndo(f.dir),null);assert.equal(await readPcRecord(f.profile,f.id),null);
  });
}

for (const mode of ['record during repeat', 'record during restore', 'target during restore', 'normal']) {
  test(`a later Optimize receipt survives the last copy: ${mode}`, {timeout:30000}, async t=>{
    const f=await fixture(t);
    const first=await f.prior();
    const newer={...first,at:9,summary:'newer settings'};
    const switched={version:1,target:{...target,loader:'purpur'},mods:[]};
    const repeat=mode==='record during repeat';
    const snapshot=await createSnapshot(f.dir,f.store,f.original);
    let hit=false;
    const response=await hook('writeFile',async(write,name,...args)=>{
      await write(name,...args);
      if(typeof name!=='string'||hit)return;
      const boundary=repeat?name.endsWith(path.sep+'undo.json')&&name.includes(UNDO_DIR+'-new-'):name.startsWith(f.data+'.seedhost-');
      if(!boundary)return;
      hit=true;
      if(mode.startsWith('record'))await write(f.record,JSON.stringify(newer));
      if(mode.startsWith('target'))await write(path.join(f.dir,'seedhost-mods.json'),JSON.stringify(switched));
    },()=> (repeat?writeWorldUndo(f.dir,f.store,snapshot.id,[],{...meta,at:2}):f.app.undoOptimize(f.id)).catch(e=>e));
    await f.reopen();
    const next=await readWorldUndo(f.dir),data=await read(f.data);
    t.diagnostic(JSON.stringify({mode,hit,visible:next?.at??null,data,answer:response.message??'success'}));
    assert.ok(hit);
    if(mode==='normal'){
      assert.equal(data,'original settings');assert.equal(next,null);return;
    }
    assert.equal(next?.at,mode.startsWith('record')?newer.at:first.at,'preserve the reviewed or newer Undo point');
    assert.equal(data,'optimized settings');
    assert.ok(response instanceof Error);
    if(mode.startsWith('target')){
      assert.deepEqual(await readModIndex(f.dir),switched);
      await f.app.saveModTarget(target);
    }
    await f.app.undoOptimize(f.id);await f.reopen();
    assert.equal(await read(f.data),'original settings');
    assert.equal(await readWorldUndo(f.dir),null);
  });
}

for(const mode of ['pack appeared','settings edited','damaged copy','healthy','legacy setting','legacy pack','legacy selection acknowledgement','legacy normal']) {
  test(`Optimize shader files belong to the player after ${mode}`,{timeout:30000},async t=>{
    const {addShaderFiles,replaceLegacyShader}=await import('../dist/src/core/optimize-service.js');
    const f=await fixture(t);
    const dir=path.join(f.dir,'seedhost-client-files');
    const old='shaderpacks/MakeUp-one.zip',cfg='config/iris.properties';
    const name='New.zip',next='shaderpacks/'+name,zip=path.join(dir,next);
    const source=await put(f.root,name,'fresh shader');
    const settings=[{name:next+'.txt',text:'preset'},{name:cfg,text:'select New'}];
    const legacy=mode.startsWith('legacy');
    if(legacy){
      await put(dir,old,'old pack');await put(dir,old+'.txt','old preset');await put(dir,cfg,'select old');
      await writeWorldUndo(f.dir,f.store,f.original,[old,old+'.txt',cfg].map(n=>'seedhost-client-files/'+n),meta);
    }
    let hit=false;
    const install=()=>legacy?replaceLegacyShader(f.dir,'iris',source,name,settings):addShaderFiles(dir,source,name,settings);
    const result=await hook('rename',async(rename,from,to)=>{
      await rename(from,to);
      if(mode==='legacy selection acknowledgement'&&to===path.join(dir,cfg))throw Object.assign(Error('rename not confirmed'),{code:'EIO'});
    },()=>hook('copyFile',async(copy,from,to,...args)=>{
      if(from===source){
        hit=true;
        if(mode==='pack appeared')await fs.writeFile(zip,'manual',{flag:'wx'});
        if(mode==='settings edited'){await fs.writeFile(path.join(dir,cfg),'manual');throw Error('space unavailable');}
        if(mode==='legacy setting')await fs.writeFile(path.join(dir,cfg),'manual');
        if(mode==='legacy pack')await fs.writeFile(path.join(dir,old),'manual');
      }
      await copy(from,to,...args);
      if(from===source&&mode==='damaged copy')await fs.truncate(to,3);
    },()=>install().catch(e=>e)));
    await f.reopen();
    const selected=await read(path.join(dir,cfg)),pack=await read(zip),previous=await read(path.join(dir,old));
    t.diagnostic(JSON.stringify({mode,hit,selected,pack,previous,answer:result?.message}));
    assert.ok(hit);assert.equal(await read(source),'fresh shader');
    if(mode==='healthy'||mode==='legacy normal'||mode==='legacy selection acknowledgement'){
      assert.equal(result,undefined);assert.equal(selected,'select New');assert.equal(pack,'fresh shader');
      assert.equal(previous,null);return;
    }
    assert.equal(selected,mode==='settings edited'||mode==='legacy setting'?'manual':legacy?'select old':null);
    assert.equal(pack,mode==='pack appeared'?'manual':null);
    assert.equal(previous,mode==='legacy pack'?'manual':legacy?'old pack':null);
    assert.ok(result instanceof Error);assert.equal(await read(zip+'.txt'),null);
    if(mode==='damaged copy'){await install();await f.reopen();assert.equal(await read(zip),'fresh shader');}
  });
}
