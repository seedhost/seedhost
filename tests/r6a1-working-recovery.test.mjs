import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
import { SeedHostApplication } from '../dist/src/core/application.js';
import { createIdentity } from '../dist/src/core/peer-transport.js';
import { MOD_INDEX_FILE, readModIndex, writeModIndex } from '../dist/src/core/mod-index.js';
import { moveModToClient, LAST_WORKING_DIR, rememberWorkingMods, workingModsUndo } from '../dist/src/core/mod-guard.js';
import { modsDirectory } from '../dist/src/core/mods.js';
import { modJar } from './fabric-fixtures.mjs';

const read=file=>fs.readFile(file).catch(e=>{if(e.code==='ENOENT')return null;throw e;});
async function hook(key,run,work){
  const previous=fs[key];fs[key]=(...args)=>run(previous,...args);syncBuiltinESMExports();
  try{return await work();}finally{fs[key]=previous;syncBuiltinESMExports();}
}
async function fixture(t,loader='fabric'){
  const root=await fs.mkdtemp(path.join(tmpdir(),'r6working-'));
  const identity=await createIdentity();
  const profile=path.join(root,'profile'),source=path.join(root,'input');
  const serverDir=modsDirectory(source,'server',loader);
  await fs.mkdir(serverDir,{recursive:true});
  const old=await modJar(root,{id:'oldmod'}),current=await modJar(root,{id:'current'}),manual=await modJar(root,{id:'manual'});
  const name='first.jar';
  await fs.writeFile(path.join(serverDir,name),old);
  await fs.writeFile(path.join(source,'level.dat'),'untouched');
  await writeModIndex(source,{version:1,target:{loader,gameVersion:'1.21.1'},mods:[]});
  const open=()=>new SeedHostApplication(profile,identity,{groupDisbandCheckMs:0,groupHandbackCheckMs:0});
  const f={root,source,app:open(),old,current,manual,name,loader};
  t.after(async()=>{await f.app.close();await fs.rm(root,{recursive:true,force:true,maxRetries:5});});
  await f.app.open();await f.app.importExisting(source,true); // stopped-source confirmation only
  const {serverDir:dir,id}=f.app.activeServer();
  const live=path.join(modsDirectory(dir,'server',loader),name);
  const saved=path.join(dir,LAST_WORKING_DIR);
  Object.assign(f,{dir,id,live,saved,client:path.join(modsDirectory(dir,'client',loader),name),extra:path.join(path.dirname(live),'second.jar')});
  // Use the actual post-start recorder without launching a game.
  await f.app.rememberWorkingModsFor(f.app.activeServer());
  assert.deepEqual(await read(path.join(saved,'server',name)),old);
  f.reopen=async()=>{
    await f.app.close();f.app=open();await f.app.open();
    assert.equal(f.app.activeServer().id,id);
    assert.deepEqual(await read(path.join(serverDir,name)),old);
    assert.equal(await fs.readFile(path.join(dir,'level.dat'),'utf8'),'untouched');
  };
  return f;
}

for (const loader of ['fabric','quilt','paper']) {
  test(`last-working capture refreshes target metadata when ${loader} jars are byte-identical`,async t=>{
    const f=await fixture(t,loader);
    const newer={loader,gameVersion:'1.21.2'};
    await f.app.saveModTarget(newer);
    await f.app.rememberWorkingModsFor(f.app.activeServer());
    await fs.writeFile(f.live,f.current);
    await f.reopen();
    const undo=await workingModsUndo(f.dir,loader);
    const result=await f.app.undoModChange().catch(e=>e);
    t.diagnostic(JSON.stringify({loader,undo,answer:result.message??result}));
    assert.ok(undo.available);assert.deepEqual(result.restored,[f.name]);
    await f.reopen();
    assert.deepEqual((await readModIndex(f.dir)).target,newer);
    assert.deepEqual(await read(f.live),f.old);
    assert.equal(await rememberWorkingMods(f.dir,loader),false);
  });
}

test('a broken saved mod list must not replace a working index or erase live jars',async t=>{
  const f=await fixture(t);
  const file=path.join(f.saved,MOD_INDEX_FILE),good=await read(file);
  await fs.writeFile(f.live,f.current);await fs.writeFile(f.extra,f.manual);
  await fs.writeFile(file,'{"version":');
  const response=await f.app.undoModChange().catch(e=>e);
  await f.reopen();
  t.diagnostic(JSON.stringify({response:response.message??response,extra:!!await read(f.extra),index:String(await read(path.join(f.dir,MOD_INDEX_FILE)))}));
  assert.ok(response instanceof Error);
  assert.deepEqual(await read(path.join(f.dir,MOD_INDEX_FILE)),good);
  assert.deepEqual(await read(f.live),f.current);assert.deepEqual(await read(f.extra),f.manual);
  await fs.writeFile(file,good);await f.app.undoModChange();await f.reopen();
  assert.deepEqual(await read(f.live),f.old);assert.equal(await read(f.extra),null);
});

for(const mode of ['late player edit','switch loader','short client copy','same-size client damage','control']) {
  test(`Undo last working stages both sides before replacing active files: ${mode}`,{timeout:30000},async t=>{
    const f=await fixture(t);
    await fs.mkdir(path.dirname(f.client),{recursive:true});
    await fs.writeFile(f.client,f.old);
    assert.ok(await rememberWorkingMods(f.dir,'fabric'));
    for(const file of [f.live,f.client,f.extra])await fs.writeFile(file,f.current);
    const target=(await readModIndex(f.dir)).target;
    const switched={...target,loader:'quilt'};
    let hit=false;
    const result=await hook('copyFile',async(copy,from,to,...args)=>{
      await copy(from,to,...args);
      if(!hit&&from===path.join(f.saved,'client',f.name)){
        hit=true;
        if(mode==='late player edit')await fs.writeFile(f.client,f.manual);
        if(mode==='switch loader')await writeModIndex(f.dir,{version:1,target:switched,mods:[]});
        if(mode==='short client copy')await fs.truncate(to,4);
        if(mode==='same-size client damage'){
          const bad=Buffer.from(f.old);bad[10]^=1;await fs.writeFile(to,bad);
        }
      }
    },()=>f.app.undoModChange().catch(e=>e));
    await f.reopen();
    t.diagnostic(JSON.stringify({mode,hit,serverUpdated:(await read(f.live))?.equals(f.old),extra:!!await read(f.extra),answer:result.message??result}));
    assert.ok(hit);
    if(mode!=='control'){
      assert.ok(result instanceof Error,'a changed or damaged copy was reported restored');
      assert.deepEqual(await read(f.live),f.current);assert.deepEqual(await read(f.extra),f.current);
      assert.deepEqual(await read(f.client),mode==='late player edit'?f.manual:f.current);
      if(mode==='switch loader'){
        assert.deepEqual((await readModIndex(f.dir)).target,switched);
        await f.app.saveModTarget(target);
      }
      assert.ok((await workingModsUndo(f.dir,'fabric')).available);
      await f.app.undoModChange();await f.reopen();
    }
    for(const file of [f.live,f.client])assert.deepEqual(await read(file),f.old);
    assert.equal(await read(f.extra),null);
    assert.equal((await workingModsUndo(f.dir,'fabric')).available,false);
    assert.deepEqual((await fs.readdir(f.dir)).filter(n=>n.includes('.tmp')),[]);
  });
}

test('an interrupted final list restore is still retryable from the same Undo after reopen',async t=>{
  const f=await fixture(t);
  const target=(await readModIndex(f.dir)).target;
  await fs.writeFile(f.live,f.current);
  const source={provider:'modrinth',projectId:'Flowers1',versionId:'Flowers2',slug:'flowers',title:'Flowers',versionNumber:'2',sha512:'b'.repeat(128),...target};
  await writeModIndex(f.dir,{version:1,target,mods:[{kind:'server',name:f.name,source}]});
  const file=path.join(f.dir,MOD_INDEX_FILE);
  let hit=false;
  const reject=()=>{hit=true;throw Object.assign(Error('list unavailable'),{code:'EIO'});};
  // Both original direct writes and atomic publication fault at the real index boundary.
  const response=await hook('writeFile',(write,to,...args)=>to===file?reject():write(to,...args),()=>
    hook('rename',(rename,from,to,...args)=>to===file?reject():rename(from,to,...args),()=>f.app.undoModChange().catch(e=>e)));
  await f.reopen();
  const undo=await workingModsUndo(f.dir,'fabric');
  t.diagnostic(JSON.stringify({hit,available:undo.available,answer:response.message}));
  assert.ok(hit);assert.ok(response instanceof Error);assert.ok(undo.available,'Undo disappeared after an incomplete metadata restore');
  await f.app.undoModChange();await f.reopen();
  assert.deepEqual(await read(f.live),f.old);assert.deepEqual((await readModIndex(f.dir)).mods,[]);
  assert.equal((await workingModsUndo(f.dir,'fabric')).available,false);
});

for (const fault of ['short','same size','server replacement','normal']) {
  test(`automatic player-pack copy must not remove the source after ${fault}`,async t=>{
    const f=await fixture(t);
    let hit=false;
    const response=await hook('copyFile',async(copy,from,to,...args)=>{
      await copy(from,to,...args);
      if(!hit&&from===f.live){
        hit=true;
        if(fault==='short')await fs.truncate(to,4);
        if(fault==='same size'){
          const bad=Buffer.from(f.old);bad[10]^=1;await fs.writeFile(to,bad);
        }
        if(fault==='server replacement'){
          await fs.writeFile(f.live+'.next',f.manual);await fs.rename(f.live+'.next',f.live);
        }
      }
    },()=>moveModToClient(f.dir,f.name,'fabric').catch(e=>e));
    await f.reopen();
    t.diagnostic(JSON.stringify({fault,hit,answer:response?.message??'success',kept:!!await read(f.live),correct:(await read(f.client))?.equals(f.old)}));
    assert.ok(hit);
    if(fault!=='normal'){
      assert.ok(response instanceof Error);
      assert.deepEqual(await read(f.live),fault==='server replacement'?f.manual:f.old);
      if(fault==='server replacement')return;
      assert.equal(await read(f.client),null);
      await moveModToClient(f.dir,f.name,'fabric');await f.reopen();
    }
    assert.deepEqual(await read(f.client),f.old);assert.equal(await read(f.live),null);
  });
}

for (const mode of ['new repair needed','unlink acknowledgement','normal cleanup']) {
  test(`Undo interrupted install checks the same receipt through reopen: ${mode}`, {timeout:30000},async t=>{
    const {beginModInstall, assertModInstallComplete, MOD_INSTALL_FENCE_FILE}=await import('../dist/src/core/mod-transaction.js');
    const f=await fixture(t,'paper');
    const receipt=await beginModInstall(f.dir,[{kind:'server',name:'second.jar'}]);
    await fs.writeFile(f.extra,f.current);
    await f.reopen();
    const newer=JSON.stringify({version:1,transactionId:'fixture-new',items:[{kind:'server',name:'third.jar'}]});
    const third=path.join(path.dirname(f.live),'third.jar');
    let hit=false;
    const answer=await hook('link',async(link,from,to)=>{
      await link(from,to);
      if(mode==='new repair needed'&&from===f.extra){
        hit=true;await fs.writeFile(third,f.manual);await fs.writeFile(receipt.file,newer);
      }
    },()=>hook('unlink',async(unlink,file)=>{
      await unlink(file);
      if(file===receipt.file&&mode==='unlink acknowledgement'){
        hit=true;throw Object.assign(Error('unlink not confirmed'),{code:'EIO'});
      }
    },()=>f.app.undoModChange().catch(e=>e)));
    await f.reopen();
    const marker=await read(path.join(f.dir,MOD_INSTALL_FENCE_FILE));
    t.diagnostic(JSON.stringify({mode,hit,answer:answer.message??answer,marked:!!marker}));
    if(mode!=='normal cleanup'){
      assert.ok(hit);assert.ok(answer instanceof Error);assert.ok(marker,'an uncertain repair must still be visible');
      assert.equal(String(marker),mode==='new repair needed'?newer:receipt.text);
      await assert.rejects(assertModInstallComplete(f.dir));
      assert.ok((await f.app.getState()).server.modSafety.undo.available);
      if(mode==='new repair needed')assert.deepEqual(await read(third),f.manual);
      await f.app.undoModChange();await f.reopen();
      if(mode==='new repair needed')assert.deepEqual(await read(path.join(f.dir,'mods-turned-off/third.jar')),f.manual);
    }
    await assertModInstallComplete(f.dir);
    assert.deepEqual(await read(f.live),f.old);
    assert.deepEqual(await read(path.join(f.dir,'mods-turned-off/second.jar')),f.current);
  });
}

test('Repair keeps the exact torn UTF-8 marker on an uncertain unlink and permits retry', async t=>{
  const {MOD_INSTALL_FENCE_FILE}=await import('../dist/src/core/mod-transaction.js');
  const {repairModInstall}=await import('../dist/src/core/mod-install.js');
  const f=await fixture(t,'paper');
  const marker=path.join(f.dir,MOD_INSTALL_FENCE_FILE),torn=Buffer.from([123,34,0xe2]);
  await fs.writeFile(marker,torn);
  await assert.rejects(hook('unlink',async(unlink,file)=>{
    await unlink(file);
    if(file===marker)throw Object.assign(Error('unlink not confirmed'),{code:'EIO'});
  },()=>repairModInstall(f.dir)),/not confirmed/);
  assert.deepEqual(await read(marker),torn);
  assert.deepEqual(await repairModInstall(f.dir),[]);
  assert.equal(await read(marker),null);
  assert.deepEqual(await read(f.live),f.old);
});

for (const mode of ['other loader','later game','matching layout']) {
  test(`a missing live index does not authorize Undo into a detected ${mode}`,{timeout:30000},async t=>{
    const f=await fixture(t,'fabric');
    const file=path.join(f.dir,MOD_INDEX_FILE),index=await readModIndex(f.dir);
    await fs.rm(file);
    const version=mode==='later game'?'1.21.2':index.target.gameVersion;
    await fs.mkdir(path.join(f.dir,'versions',version),{recursive:true});
    await fs.writeFile(path.join(f.dir,mode==='other loader'?'paper.yml':'fabric-server-launcher.properties'),'fixture');
    const target=path.join(f.dir,mode==='other loader'?'plugins':'mods');
    await fs.mkdir(target,{recursive:true});
    await fs.writeFile(f.live,f.current);
    const currentFile=path.join(target,'current.jar');
    await fs.writeFile(currentFile,f.manual);
    await f.reopen();
    const undo=(await f.app.getState()).server.modSafety.undo;
    const result=await f.app.undoModChange().catch(e=>e);
    await f.reopen();
    t.diagnostic(JSON.stringify({mode,undo,live:await fs.readdir(target),answer:result.message??result}));
    if(mode==='matching layout'){
      assert.ok(undo.available);assert.deepEqual(result.restored,[f.name]);
      assert.deepEqual(await read(f.live),f.old);assert.deepEqual(await readModIndex(f.dir),index);
    }else{
      assert.deepEqual(await read(currentFile),f.manual,'a different target lost its own jar');
      assert.deepEqual(await read(f.live),f.current);assert.equal(await read(file),null);
      assert.ok(result instanceof Error);assert.equal(undo.available,false);assert.equal(undo.madeFor,index.target.gameVersion);
    }
  });
}

for(const mode of ['prior moved','new moved','torn manifest','extra file','publication failure','normal']) {
  test(`last working publication retains a usable point after reopen: ${mode}`,{timeout:30000},async t=>{
    const f=await fixture(t);await fs.writeFile(f.live,f.current);
    let hit=false;
    const fail=()=>{hit=true;throw Object.assign(Error('publication not confirmed'),{code:'EIO'});};
    const answer=await hook('rename',async(rename,from,to)=>{
      if(!hit&&to===f.saved&&mode==='publication failure')fail();
      await rename(from,to);
      if((mode==='prior moved'&&from===f.saved)||(mode==='new moved'&&to===f.saved))fail();
    },()=>hook('copyFile',async(copy,from,to,...args)=>{
      await copy(from,to,...args);
      if(mode==='extra file'&&from===f.live){hit=true;await fs.writeFile(f.extra,f.manual);}
    },()=>hook('writeFile',async(write,file,...args)=>{
      await write(file,...args);
      if(mode==='torn manifest'&&path.basename(file)==='manifest.json'){hit=true;await fs.truncate(file,5);}
    },()=>rememberWorkingMods(f.dir,'fabric').catch(e=>e))));
    await f.reopen();
    const undo=(await f.app.getState()).server.modSafety.undo;
    const saved=await read(path.join(f.saved,'server',f.name));
    const dirs=(await fs.readdir(f.dir)).filter(name=>name.startsWith(LAST_WORKING_DIR));
    t.diagnostic(JSON.stringify({mode,hit,answer:answer.message??answer,undo,dirs}));
    if(mode!=='normal')assert.ok(hit);
    assert.deepEqual(dirs,[LAST_WORKING_DIR]);
    assert.ok(undo.savedAt,'working copy must not disappear');
    if(['publication failure','torn manifest','extra file'].includes(mode)){
      assert.ok(answer instanceof Error);assert.deepEqual(saved,f.old);assert.ok(undo.available);
      if(mode==='extra file')assert.deepEqual(await read(f.extra),f.manual);
      assert.equal(await rememberWorkingMods(f.dir,'fabric'),true);
    }else{assert.equal(answer,true);assert.deepEqual(saved,f.current);assert.equal(undo.available,false);}
    await fs.writeFile(f.live,f.manual);await f.reopen();
    await f.app.undoModChange();await f.reopen();
    assert.deepEqual(await read(f.live),f.current);
    if(mode==='extra file')assert.deepEqual(await read(f.extra),f.manual);
    assert.equal((await workingModsUndo(f.dir,'fabric')).available,false);
  });
}
