import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
const load=name=>import(pathToFileURL(path.resolve(name)).href);
const {SeedHostApplication}=await load('dist/src/core/application.js');
const { createIdentity }=await load('dist/src/core/peer-transport.js');
const { readWorldUndo, readPcRecord, UNDO_DIR }=await load('dist/src/core/optimize-service.js');
const { writeModIndex }=await load('dist/src/core/mod-index.js');

const put=async(dir,name,body)=>{const file=path.join(dir,name);await fs.mkdir(path.dirname(file),{recursive:true});await fs.writeFile(file,body);return file;};
const read=file=>fs.readFile(file,'utf8').catch(e=>{if(e.code==='ENOENT')return null;throw e;});
async function hook(key,run,work){
  const previous=fs[key];fs[key]=(...args)=>run(previous,...args);syncBuiltinESMExports();
  try{return await work();}finally{fs[key]=previous;syncBuiltinESMExports();}
}
async function fixture(t, loader='fabric'){
  const target={loader,gameVersion:'1.21.1'};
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
  f.run=async({measure=async()=>null,start=async()=>({ok:false,skipped:'no game in this test'})}={})=>{
    // Stand-ins stop before Java, machine probing or network. The actual app performs
    // snapshots, timeline, settings, world/PC records, Undo and recovery.
    f.app.optimizePlan=async()=>({...target,signature:'accepted',switching:false,previousTarget:target,
      changes:[{scope:'world',title:'network'}],newArgs:['-Xmx3G','-jar','server.jar','nogui'],
      propertiesText:properties,properties:[{key:'network-compression-threshold',to:'512',title:'network'}],
      shader:f.shader, paper:[],heldDistances:new Set(),mods:{add:[],skipped:[]},clientMods:{add:[],skipped:[]},
      hardware:{logicalCores:4,totalMiB:8192,freeMiB:4096,disk:'ssd',javaMajor:21}});
    f.app.measureOptimize=measure;f.app.testStartServer=start;
    return f.app.optimizeServer(id,{signature:'accepted'});
  };
  return f;
}

for (const mode of ['torn summary','lost summary','different record','control']){
  test(`final Optimize reporting must not invalidate Undo: ${mode}`,{timeout:30000},async t=>{
    const f=await fixture(t);
    let measured=0,hit=false,foreign;
    const measure=async()=>{
      measured++;
      if(measured===2&&mode==='different record'){
        hit=true;
        foreign={...await readWorldUndo(f.dir),at:9999,summary:'newer action'};
        await fs.writeFile(f.record,JSON.stringify(foreign));
      }
      return {mspt:measured===1?20:10,startSeconds:1,memoryMiB:null};
    };
    const result=await hook('writeFile',async(write,name,...args)=>{
      if((name===f.record||String(name).startsWith(f.record+'.seedhost-'))&&mode.includes('summary')){
        hit=true;await write(name,'{');
        if(mode==='lost summary')throw Object.assign(Error('disk full'),{code:'ENOSPC'});
        return;
      }
      return write(name,...args);
    },()=>f.run({measure}).catch(e=>e));
    await f.reopen();
    const undo=await readWorldUndo(f.dir).catch(e=>e);
    t.diagnostic(JSON.stringify({mode,hit,measured,answer:result.message??'success',summary:undo?.summary,error:undo?.message}));
    assert.equal(measured,2);
    if(mode==='different record'){
      assert.ok(hit);assert.deepEqual(undo,foreign);assert.ok(result instanceof Error);return;
    }
    assert.ok(Array.isArray(undo?.files),'summary destroyed a previously verified Undo');
    if(mode.includes('summary')){assert.ok(hit);assert.equal(undo.summary,null);}
    else assert.equal(undo.summary,result.summary);
    assert.equal(result.summary,'Ticks 50% faster');
    assert.equal((await readPcRecord(f.profile,f.id)).summary,result.summary);
    await f.app.undoOptimize(f.id);await f.reopen();
    assert.equal(await read(path.join(f.dir,'server.properties')),f.properties);
    assert.equal(f.app.activeServer().profile.args[0],'-Xmx2G');
  });
}

for (const collide of [false,true]){
  test(`a skipped shader is not part of the Undo receipt: competing zip=${collide}`,{timeout:30000},async t=>{
    const f=await fixture(t),{modJar}=await load('tests/fabric-fixtures.mjs');
    const filename='fixture.zip';
    const client='seedhost-client-files/shaderpacks/'+filename;
    const jar=await modJar(f.root,{id:'iris',environment:'client'});
    await put(f.dir,'seedhost-client-mods/iris.jar',jar);
    const pack=await put(f.root,'incoming.zip','new pack');
    let hit=false;
    f.app.options.modrinth={async download(file){
      assert.equal(file.filename,filename);hit=true;
      if(collide)await put(f.dir,client,'manual shader');
      return pack;
    }};
    f.shader={file:{filename},mod:'iris',migrate:false};
    const result=await f.run();
    await f.reopen();
    const receipt=await readWorldUndo(f.dir);
    const beforeUndo=await read(path.join(f.dir,client));
    await f.app.undoOptimize(f.id);await f.reopen();
    const afterUndo=await read(path.join(f.dir,client));
    t.diagnostic(JSON.stringify({collide,hit,claimed:receipt?.files.map(x=>x.path),beforeUndo,afterUndo,skipped:result.skipped}));
    assert.ok(hit);assert.equal(beforeUndo,collide?'manual shader':'new pack');
    assert.equal(afterUndo,collide?'manual shader':null);
    assert.equal(result.skipped.length,collide?1:0);
    assert.deepEqual(await fs.readFile(path.join(f.dir,'seedhost-client-mods/iris.jar')),jar);
  });
}

for (const phase of ['later edit','later addition','later deletion','failed test start','locked test start','untouched']){
  test(`real Optimize writes only the approved files: ${phase}`, {timeout:30000},async t=>{
    const f=await fixture(t,'paper');
    const file=phase==='later addition'?'config/player.txt':'config/paper-global.yml';
    const failed=phase.endsWith('test start');
    const edit=path.join(f.dir,file),marker='manual value while optimizing';
    let hit=false;
    const response=await hook('rename',async(rename,from,to,...args)=>{
      if(phase==='locked test start' && from===f.dir) throw Object.assign(Error('file busy'), {code:'EBUSY'});
      await rename(from,to,...args);
      if(!hit&&to===path.join(f.dir,'server.properties')){
        hit=true;
        if(phase==='later deletion')await fs.rm(edit);
        else if(phase!=='untouched')await fs.writeFile(edit,marker);
      }
    },()=>f.run({start:async()=>failed?{ok:false,reason:'inert rejection'}:{ok:false,skipped:'fixture'}}).catch(e=>e));
    assert.ok(hit);await f.reopen();
    const record=await readWorldUndo(f.app.activeServer().serverDir);
    if(!failed){
      assert.ok(response.backupSnapshotId,response.message);
      await f.app.undoOptimize(f.id);await f.reopen();
    } else assert.ok(response instanceof Error);
    const active=f.app.activeServer().serverDir;
    const actual=await read(path.join(active,file));
    t.diagnostic(JSON.stringify({phase,claimed:record?.files.map(x=>x.path),actual,previousPath:await read(edit),message:response?.message}));
    if(failed){
      await f.app.freeUpSpace({scope:'app',categories:['old-server-copies']});
      await f.app.cleanUp();
      // Named recovery beside the managed server also counts, but it must be visible in the refusal.
      if(actual!==marker){
        const locations=(await fs.readdir(path.dirname(f.dir))).filter(n=>String(response.message).includes(n));
        const copies=await Promise.all(locations.map(n=>read(path.join(path.dirname(f.dir),n,file))));
        assert.ok(copies.includes(marker),'rollback destroyed a player edit never made by Optimize');
      }
    } else {
      assert.equal(actual,phase==='untouched'?'original settings':phase==='later deletion'?null:marker);
      assert.ok(!record.files.some(x=>x.path===file));
    }
    assert.equal(await read(path.join(active,'world/level.dat')),'world before');
    assert.equal(await read(path.join(active,'server.properties')),f.properties);
    assert.equal(f.app.activeServer().profile.args[0],'-Xmx2G');
  });
}

for (const kind of ['no read','short temp','setting changed','other value after write','normal']) {
  test(`Optimize cannot discard a concurrent server setting: ${kind}`,async t=>{
    const f=await fixture(t,'paper');
    const property=path.join(f.dir,'server.properties');
    const edited=f.properties.replace('original','my edited message');
    let tuning=false,hit=false;
    const busy=f.app.setBusy.bind(f.app);
    t.mock.method(f.app,'setBusy',(name,...args)=>{if(name==='optimizeServer: tuning settings') tuning=true;return busy(name,...args);});
    const result=await hook('readFile',async(read,name,...args)=>{
      if(tuning&&!hit&&name===property&&kind==='no read') {hit=true;throw Object.assign(Error('read denied'),{code:'EBUSY'});}
      return read(name,...args);
    },()=>hook('writeFile',async(write,name,body,...args)=>{
      if(tuning&&!hit&&String(name).startsWith(property+'.seedhost-')) {
        if(kind==='short temp'){hit=true;return write(name,'motd=',...args);}
        if(kind==='setting changed'){hit=true;await write(property,edited);}
      }
      return write(name,body,...args);
    },()=>hook('rename',async(rename,from,to,...args)=>{
      await rename(from,to,...args);
      if(tuning&&!hit&&to===property&&kind==='other value after write'){
        hit=true;await fs.writeFile(property,edited.replace('256','512'));
      }
    },()=>f.run().catch(e=>e))));
    await f.reopen();
    const active=f.app.activeServer().serverDir;
    const status=await read(path.join(active,'server.properties'));
    t.diagnostic(JSON.stringify({kind,hit,answer:result.message??'applied',status}));
    if(kind!=='normal')assert.ok(hit);
    if(kind==='no read'||kind==='short temp') {
      assert.ok(result instanceof Error);assert.equal(status,f.properties);
    } else if (kind==='setting changed') {
      assert.ok(result instanceof Error);
      const locations=(await fs.readdir(path.dirname(f.dir))).filter(name=>result.message.includes(name));
      const copies=await Promise.all(locations.map(name=>read(path.join(path.dirname(f.dir),name,'server.properties'))));
      assert.ok(status===edited||copies.includes(edited));
    } else {
      assert.ok(result.backupSnapshotId,result.message);
      await f.app.undoOptimize(f.id);await f.reopen();
      assert.equal(await read(path.join(active,'server.properties')),kind==='normal'?f.properties:edited);
    }
  });
}

for (const change of ['unrelated settings','existing shader config','unrelated mod']) {
  test(`Optimize adding a shader does not authorize changes to ${change}`,async t=>{
    const f=await fixture(t),{modJar}=await load('tests/fabric-fixtures.mjs');
    const filename='fixture.zip', p='seedhost-client-files/shaderpacks/'+filename;
    const extra=change==='unrelated settings'?'config/own.txt':change==='unrelated mod'?'mods/mine.jar':'seedhost-client-files/config/iris.properties';
    await put(f.dir,'seedhost-client-mods/iris.jar',await modJar(f.root,{id:'iris',environment:'client'}));
    const pack=await put(f.root,'download.zip','fixture');
    f.app.options.modrinth={async download(){await put(f.dir,extra,'player-created');return pack;}};
    f.shader={file:{filename},mod:'iris',migrate:false};
    const result=await f.run();assert.ok(result.backupSnapshotId);assert.equal(result.skipped.length,0);
    assert.equal(await read(path.join(f.dir,p)),'fixture');
    await f.reopen();await f.app.undoOptimize(f.id);await f.reopen();
    assert.equal(await read(path.join(f.dir,extra)),'player-created');
    assert.equal(await read(path.join(f.dir,p)),null);
  });
}
