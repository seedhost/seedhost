import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
import { SeedHostApplication } from '../dist/src/core/application.js';
import { createIdentity } from '../dist/src/core/peer-transport.js';
import { readModIndex, sourceMatches } from '../dist/src/core/mod-index.js';
import { fakeModrinth, fabricServerDir, modJar } from './fabric-fixtures.mjs';

const names = async dir => (await fs.readdir(dir).catch(e => {if(e.code==='ENOENT') return []; throw e;})).sort();
const read = file => fs.readFile(file).catch(e => {if(e.code==='ENOENT') return null; throw e;});
async function fixture(t) {
  const root = await fs.mkdtemp(path.join(tmpdir(),'r6m-'));
  const identity = await createIdentity();
  const source = await fabricServerDir(root,path.join(root,'input'));
  await fs.writeFile(path.join(source,'level.dat'),'untouched A');
  const entry = async (id,n,options={}) => ({ id:id+'00'+n, number:String(n), date:`2026-01-0${n}T00:00:00Z`,
    bytes:await modJar(root,{id,version:n+'.0.0',...options}) });
  const rootProject = {id:'Moons123',slug:'moons',title:'Moons',client_side:'unsupported',
    versions:[await entry('moons',1),await entry('moons',2)]};
  const dependency = {id:'Dunes123',slug:'dunes',title:'Dunes',client_side:'unsupported',versions:[await entry('dunes',1)]};
  const {client,requests}=await fakeModrinth(t,[rootProject,dependency]);
  client.projects=async ids=>[rootProject,dependency].filter(p=>ids.includes(p.id));
  const profile=path.join(root,'profile');
  const open=()=>new SeedHostApplication(profile,identity,{modrinth:client,groupHandbackCheckMs:0,groupDisbandCheckMs:0});
  const f={root,profile,source,client,requests,entry,rootProject,dependency,app:open()};
  t.after(async()=>{await f.app.close();await fs.rm(root,{recursive:true,force:true,maxRetries:5});});
  await f.app.open();await f.app.importExisting(source,true); // stopped-source confirmation, not a license
  const {serverDir:dir,id}=f.app.activeServer();
  Object.assign(f,{dir,id,mods:path.join(dir,'mods'),pack:path.join(dir,'seedhost-client-mods')});
  f.reopen=async()=>{
    await f.app.close();f.app=open();await f.app.open();
    assert.equal(f.app.activeServer().id,id);
    for(const folder of [source,dir])assert.equal(await fs.readFile(path.join(folder,'level.dat'),'utf8'),'untouched A');
    assert.deepEqual(await names(path.join(source,'mods')),[]);
  };
  f.install=()=>f.app.installMod({serverId:id,projectId:rootProject.id,versionId:rootProject.versions[0].id});
  f.update=()=>f.app.updateMod({kind:'server',name:'moons-1.jar'});
  return f;
}

for(const mode of ['late client-only','late duplicate','unrelated','no change']) {
  test(`a refused dependency update does not erase a manual ${mode} file during automatic fixes`,{timeout:30000},async t=>{
    const f=await fixture(t);await f.install();
    const incoming=f.rootProject.versions[1];
    incoming.dependencies=[f.dependency.id];
    incoming.bytes=(await f.entry('moons',2,{depends:{minecraft:'>=26.5'}})).bytes;
    const manual=await modJar(f.root,{id:mode==='late duplicate'?'dunes':'river',version:'0.1.0',environment:mode==='late client-only'?'client':'*'});
    const late=path.join(f.mods,'manual.jar');
    const download=f.client.download.bind(f.client);
    let hit=false;
    t.mock.method(f.client,'download',async(file,...args)=>{
      if(!hit&&file.filename==='dunes-1.jar'){
        hit=true;
        if(mode!=='no change')await fs.writeFile(late,manual,{flag:'wx'});
      }
      return download(file,...args);
    });
    const result=await f.update().catch(e=>e);
    await f.reopen();
    t.diagnostic(JSON.stringify({mode,hit,server:await names(f.mods),client:await names(f.pack),answer:result.message}));
    assert.ok(hit);assert.ok(result instanceof Error);
    if(mode!=='no change')assert.ok((await read(late))?.equals(manual),'manual bytes must still be at their original location');
    assert.deepEqual(await names(f.mods),mode==='no change'?['moons-1.jar']:['manual.jar','moons-1.jar']);
    assert.deepEqual(await names(f.pack),[]);
    const index=await readModIndex(f.dir);
    assert.deepEqual(index.mods.map(m=>m.name),['moons-1.jar']);
    assert.ok(await sourceMatches(f.dir,index.mods[0]));
    assert.deepEqual(await read(path.join(f.mods,'moons-1.jar')),f.rootProject.versions[0].bytes);
  });
}

for (const how of ['player replaces dependency','player modifies dependency', 'ordinary client fix']) {
  test(`a second preflight cannot turn a player edit into rollback-owned files: ${how}`,{timeout:30000},async t=>{
    const f=await fixture(t);await f.install();
    const incoming=f.rootProject.versions[1];
    incoming.dependencies=[f.dependency.id];
    const original=path.join(f.mods,'dunes-1.jar');
    const manual=await modJar(f.root,{id:'map-view',environment:'client'});
    const control=how==='ordinary client fix';
    if(control)f.dependency.versions[0].bytes=manual;
    else incoming.bytes=(await f.entry('moons',2,{depends:{minecraft:'>=26.5'}})).bytes;
    const unlink=fs.unlink;
    let hit=false;
    fs.unlink=async(name,...args)=>{
      await unlink(name,...args);
      if(!hit&&name===path.join(f.dir,'seedhost-mod-install.json')){
        hit=true;
        if(!control){
          if(how==='player replaces dependency')await fs.rm(original);
          await fs.writeFile(original,manual);
        }
      }
    };
    syncBuiltinESMExports();
    let answer;
    try{answer=await f.update().catch(e=>e);}finally{fs.unlink=unlink;syncBuiltinESMExports();}
    await f.reopen();
    t.diagnostic(JSON.stringify({how,hit,answer:answer.message??answer,server:await names(f.mods),client:await names(f.pack)}));
    assert.ok(hit);
    if(control){
      assert.equal(answer.updated,true);assert.equal(await read(original),null);
      assert.deepEqual(await read(path.join(f.pack,'dunes-1.jar')),manual);
    } else {
      assert.ok((await read(original))?.equals(manual),'do not move or erase player-edited dependency');
      assert.ok(answer instanceof Error);
      assert.doesNotMatch(answer.message,/old version|still installed|nothing was changed/i);
      const root=path.join(f.profile,'mod-downloads');
      const backup=(await fs.readdir(root,{recursive:true})).find(n=>path.basename(n)==='moons-1.jar');
      assert.ok(backup);assert.deepEqual(await read(path.join(root,backup)),f.rootProject.versions[0].bytes);
    }
  });
}

test('same-length manual dependency edit retaining the timestamp is not erased by rollback', {timeout:30000}, async t=>{
  const f=await fixture(t);await f.install();
  const incoming=f.rootProject.versions[1];
  incoming.dependencies=[f.dependency.id];
  incoming.bytes=(await f.entry('moons',2,{depends:{minecraft:'>=26.5'}})).bytes;
  const original=path.join(f.mods,'dunes-1.jar');
  const player=Buffer.from(f.dependency.versions[0].bytes);
  player[10]^=1; // change only an archive timestamp byte; ZIP and mod metadata remain readable
  const copy=fs.copyFile,unlink=fs.unlink;
  const whole=new Date('2025-02-10T10:20:30Z');
  let hit=false;
  fs.copyFile=async(from,to,...args)=>{
    await copy(from,to,...args);
    if(path.basename(from)==='dunes-1.jar'&&path.dirname(to)===f.mods)await fs.utimes(to,whole,whole);
  };
  fs.unlink=async(name,...args)=>{
    await unlink(name,...args);
    if(!hit&&name===path.join(f.dir,'seedhost-mod-install.json')){
      hit=true;
      const before=await fs.stat(original);
      await fs.writeFile(original,player);await fs.utimes(original,whole,whole);
      const after=await fs.stat(original);
      assert.equal(after.mtimeMs,before.mtimeMs);assert.equal(after.ino,before.ino);assert.equal(after.size,before.size);
    }
  };
  syncBuiltinESMExports();
  let answer;
  try{answer=await f.update().catch(e=>e);}finally{fs.unlink=unlink;fs.copyFile=copy;syncBuiltinESMExports();}
  await f.reopen();
  t.diagnostic(JSON.stringify({hit,answer:answer.message,server:await names(f.mods)}));
  assert.ok(hit);assert.ok((await read(original))?.equals(player),'rollback must check more than name, owner, length and mtime');
  assert.match(answer.message,/recover|check mods/i);
});

for(const phase of ['edit library','replace launcher','clean rollback','compatible']) {
  test(`automatic loader update inside a dependency guard: ${phase}`,{timeout:30000},async t=>{
    const f=await fixture(t);await f.install();
    const incoming=f.rootProject.versions[1];
    incoming.dependencies=[f.dependency.id];
    incoming.bytes=(await f.entry('moons',2,{depends:{fabricloader:'>=0.20.1',...(phase==='compatible'?{}:{minecraft:'>=26.5'})}})).bytes;
    const stage=path.join(f.root,'fake-loader');
    f.app.options.serverSetup={async prepareFabricLoader(){
      await fabricServerDir(f.root,stage,{loader:'0.20.1'});
      return {sourceDir:stage,loaderVersion:'0.20.1'};
    }};
    const target=path.join(f.dir,phase==='replace launcher'?'fabric-server-launch.jar':'libraries/lib-1.jar');
    const original=await read(target);
    const replacement=await modJar(f.root,{id:'manual',name:'Player Loader'});
    const remove=fs.rm;
    let hit=false;
    fs.rm=async(file,...args)=>{
      await remove(file,...args);
      if(!hit&&file===stage){
        hit=true;
        if(phase==='edit library')await fs.writeFile(target,replacement);
        if(phase==='replace launcher'){
          await fs.writeFile(target+'.next',replacement);await fs.rename(target+'.next',target);
        }
      }
    };
    syncBuiltinESMExports();
    let response;
    try{response=await f.update().catch(e=>e);}finally{fs.rm=remove;syncBuiltinESMExports();}
    await f.reopen();
    const live=await read(target);
    t.diagnostic(JSON.stringify({phase,hit,manual:live?.equals(replacement),before:live?.equals(original),answer:response.message??response}));
    assert.ok(hit);
    if(phase==='compatible'){
      assert.equal(response.updated,true);assert.ok(live&&!live.equals(original));return;
    }
    assert.ok(response instanceof Error);
    if(phase==='clean rollback'){
      assert.deepEqual(live,original);assert.deepEqual(await names(f.mods),['moons-1.jar']);return;
    }
    assert.ok(live?.equals(replacement),'a loader swap is not a receipt for later edits');
    assert.match(response.message,/recovery copy/i);
    const rescue=path.join(f.profile,'mod-downloads');
    const saved=(await fs.readdir(rescue,{recursive:true})).find(file=>path.basename(file)===path.basename(target));
    assert.ok(saved);assert.deepEqual(await read(path.join(rescue,saved)),original);
  });
}

for(const phase of ['same-length damage','occupied new library','edit before publication']) {
  test(`Fabric automatic update cannot silently accept ${phase}`, {timeout:30000},async t=>{
    const f=await fixture(t);await f.install();
    f.rootProject.versions[1].bytes=(await f.entry('moons',2,{depends:{fabricloader:'>=0.20.1'}})).bytes;
    const stage=path.join(f.root,'loader-source');
    const library=path.join(f.dir,'libraries/lib-1.jar'),original=await read(library);
    const extra=path.join(f.dir,'libraries/lib-2.jar');
    const personal=Buffer.from('personal library');
    if(phase==='occupied new library')await fs.writeFile(extra,personal);
    let hit=false;
    f.app.options.serverSetup={async prepareFabricLoader(){
      await fabricServerDir(f.root,stage,{loader:'0.20.1'});
      if(phase==='occupied new library'){
        const {jarBytes}=await import('./fabric-fixtures.mjs');
        const text='Manifest-Version: 1.0\r\nMain-Class: net.fabricmc.loader.impl.launch.server.FabricServerLauncher\r\nClass-Path: libraries/lib-0.jar libraries/lib-1.jar libraries/lib-2.jar\r\n\r\n';
        await fs.writeFile(path.join(stage,'fabric-server-launch.jar'),await jarBytes(f.root,{'META-INF/MANIFEST.MF':text}));
        await fs.writeFile(path.join(stage,'libraries/lib-2.jar'),'fixture new library');hit=true;
      }
      return {sourceDir:stage,loaderVersion:'0.20.1'};
    }};
    const copy=fs.copyFile;
    fs.copyFile=async(from,to,...args)=>{
      await copy(from,to,...args);
      if(!hit&&from===path.join(stage,'libraries/lib-1.jar')){
        hit=true;
        if(phase==='same-length damage'){
          const bad=await read(to);bad[10]^=1;await fs.writeFile(to,bad);
        }else if(phase==='edit before publication'){
          await fs.writeFile(library+'.replacement',personal);await fs.rename(library+'.replacement',library);
        }
      }
    };
    syncBuiltinESMExports();
    let response;
    try{response=await f.update().catch(e=>e);}finally{fs.copyFile=copy;syncBuiltinESMExports();}
    await f.reopen();
    t.diagnostic(JSON.stringify({phase,hit,answer:response.message??response,old:(await read(library))?.equals(original),extra:(await read(extra))?.equals(personal)}));
    assert.ok(hit);assert.ok(response instanceof Error,'automatic replacement reported success despite damaged or occupied target');
    assert.deepEqual(await read(library),phase==='edit before publication'?personal:original);
    if(phase==='occupied new library')assert.deepEqual(await read(extra),personal);
    assert.deepEqual(await names(f.mods),['moons-1.jar']);
    assert.ok(await sourceMatches(f.dir,(await readModIndex(f.dir)).mods[0]));
    if(phase==='same-length damage'){
      assert.equal((await f.update()).updated,true);await f.reopen();
      assert.deepEqual(await names(f.mods),['moons-2.jar']);
    }
  });
}

for(const phase of ['backup rename','library rename','launcher rename']) {
  test(`lost ${phase} acknowledgement does not leave a mixed loader`,async t=>{
    const f=await fixture(t);
    const {applyFabricLoaderFiles}=await import('../dist/src/core/mod-guard.js');
    const prepared=await fabricServerDir(f.root,path.join(f.root,'ready'),{loader:'0.20.1'});
    const library=path.join(f.dir,'libraries/lib-1.jar'),launcher=path.join(f.dir,'fabric-server-launch.jar');
    const old=await read(library),expected=await read(path.join(prepared,'libraries/lib-1.jar'));
    const rename=fs.rename;
    let hit=false;
    fs.rename=async(from,to,...args)=>{
      await rename(from,to,...args);
      if(!hit&&(phase==='backup rename'?from===library&&to.endsWith('.bak'):from.endsWith('.tmp')&&to===(phase==='library rename'?library:launcher))){
        hit=true;throw Object.assign(Error('ack lost after rename'),{code:'EIO'});
      }
    };
    syncBuiltinESMExports();
    let response;
    try{response=await applyFabricLoaderFiles(f.dir,prepared).catch(e=>e);}finally{fs.rename=rename;syncBuiltinESMExports();}
    await f.reopen();
    const actual=await read(library),packed=await fs.readdir(f.dir,{recursive:true});
    t.diagnostic(JSON.stringify({phase,hit,answer:response?.message??'success',old:actual?.equals(old),exists:!!actual,orphans:packed.filter(n=>n.endsWith('.bak'))}));
    assert.ok(hit);
    assert.ok(actual?.equals(response instanceof Error?old:expected),'error must mean previous loader still usable');
    assert.ok(await read(launcher));assert.ok(!packed.some(n=>n.endsWith('.bak')||n.endsWith('.tmp')));
    await applyFabricLoaderFiles(f.dir,prepared);await f.reopen();assert.deepEqual(await read(library),expected);
  });
}

for(const damage of ['cut short','same length','none']) {
  test(`update rollback cannot claim the previous build is kept after a copy fault: ${damage}`,{timeout:30000},async t=>{
    const f=await fixture(t);await f.install();
    const old=path.join(f.mods,'moons-1.jar'),before=await read(old);
    const download=t.mock.method(f.client,'download',async()=>{throw Error('temporary connection loss');});
    const copy=fs.copyFile;
    let hit=false;
    fs.copyFile=async(from,to,...args)=>{
      await copy(from,to,...args);
      if(!hit&&path.basename(from)==='moons-1.jar'&&from.includes('before-change-')){
        hit=true;
        if(damage==='cut short')await fs.truncate(to,4);
        if(damage==='same length'){const bad=Buffer.from(before);bad[10]^=1;await fs.writeFile(to,bad);}
      }
    };
    syncBuiltinESMExports();
    let answer;
    try{answer=await f.update().catch(e=>e);}finally{fs.copyFile=copy;syncBuiltinESMExports();download.mock.restore();}
    await f.reopen();
    t.diagnostic(JSON.stringify({hit,damage,answer:answer.message,oldMatches:(await read(old))?.equals(before)}));
    assert.ok(hit);assert.ok(answer instanceof Error);
    if(damage!=='none'){
      assert.doesNotMatch(answer.message,/kept the old version|still installed|nothing was changed/i);
      assert.match(answer.message,/recovery copy/i);
      const recovery=path.join(f.profile,'mod-downloads');
      const file=(await fs.readdir(recovery,{recursive:true})).find(name=>path.basename(name)==='moons-1.jar');
      assert.ok(file);assert.deepEqual(await read(path.join(recovery,file)),before);
      assert.equal(await read(old),null,'do not activate an unverified copy');
    } else {
      assert.deepEqual(await read(old),before);
      assert.equal((await f.update()).updated,true);await f.reopen();assert.deepEqual(await names(f.mods),['moons-2.jar']);
    }
  });
}

test('a separately copied rollback stash must match before removing a working mod', {timeout:30000},async t=>{
  const f=await fixture(t);await f.install();
  const file=path.join(f.mods,'moons-1.jar'),old=await read(file);
  let hit=false,downloads=0;
  const download=t.mock.method(f.client,'download',async()=>{downloads++;throw Error('temporary outage');});
  const {link,copyFile}=fs;
  fs.link=async(from,to)=>{
    if(from===file&&to.includes('before-change-'))throw Object.assign(Error('copy required'),{code:'EXDEV'});
    return link(from,to);
  };
  fs.copyFile=async(from,to,...args)=>{
    await copyFile(from,to,...args);
    if(from===file&&to.includes('before-change-')){hit=true;const bad=Buffer.from(old);bad[10]^=1;await fs.writeFile(to,bad);}
  };
  syncBuiltinESMExports();
  let answer;
  try{answer=await f.update().catch(e=>e);}finally{fs.copyFile=copyFile;fs.link=link;syncBuiltinESMExports();download.mock.restore();}
  await f.reopen();
  t.diagnostic(JSON.stringify({hit,downloads,oldMatches:(await read(file))?.equals(old),answer:answer.message}));
  assert.ok(hit);assert.ok(answer instanceof Error);assert.equal(downloads,0);
  assert.deepEqual(await read(file),old);assert.ok(await sourceMatches(f.dir,(await readModIndex(f.dir)).mods[0]));
  assert.equal((await f.update()).updated,true);await f.reopen();assert.deepEqual(await names(f.mods),['moons-2.jar']);
});

for(const change of ['replaced while preparing','changed launcher','switched target','unchanged']) {
  test(`loader review precedes the slow preparation: ${change}`,{timeout:30000},async t=>{
    const f=await fixture(t);await f.install();
    f.rootProject.versions[1].bytes=(await f.entry('moons',2,{depends:{fabricloader:'>=0.20.1'}})).bytes;
    const library=path.join(f.dir,'libraries/lib-1.jar'),launcher=path.join(f.dir,'fabric-server-launch.jar');
    const target=change==='changed launcher'?launcher:library,original=await read(target);
    const replacement=Buffer.from('player saved this while the update was downloading');
    const stage=path.join(f.root,'stage');
    let attempts=0;
    f.app.options.serverSetup={async prepareFabricLoader(){
      await fabricServerDir(f.root,stage,{loader:'0.20.1'});
      attempts++;
      if(change==='switched target'){
        const index=await readModIndex(f.dir);
        // An external editor has no AsyncLocalStorage receipt for this operation.
        await fs.writeFile(path.join(f.dir,'seedhost-mods.json'),JSON.stringify({...index,target:{...index.target,loader:'quilt'}}));
      }else if(change!=='unchanged'){
        await fs.writeFile(target+'.replacing',replacement);await fs.rename(target+'.replacing',target);
      }
      return {sourceDir:stage,loaderVersion:'0.20.1'};
    }};
    const answer=await f.update().catch(e=>e);
    await f.reopen();
    t.diagnostic(JSON.stringify({change,attempts,answer:answer.message??answer,survives:(await read(target))?.equals(replacement)}));
    assert.equal(attempts,1);
    if(change==='unchanged'){
      assert.ok(answer.updated);assert.ok(!(await read(target)).equals(original));
    }else if(change==='switched target'){
      assert.deepEqual(await read(target),original);assert.ok(answer instanceof Error);
      assert.equal((await readModIndex(f.dir)).target.loader,'quilt');
      assert.match(answer.message,/recovery copy/i);
    }else{
      assert.deepEqual(await read(target),replacement);assert.ok(answer instanceof Error);
      assert.deepEqual(await names(f.mods),['moons-1.jar']);
      assert.ok(await sourceMatches(f.dir,(await readModIndex(f.dir)).mods[0]));
    }
  });
}

for (const occupied of [true,false]) {
  test(`a drive without links cannot restore over an arriving jar, occupied=${occupied}`,async t=>{
    const f=await fixture(t);await f.install();
    const old=path.join(f.mods,'moons-1.jar'),before=await read(old);
    const edit=await modJar(f.root,{id:'local'});
    const download=t.mock.method(f.client,'download',async()=>{throw Error('temporary connection loss');});
    const {copyFile,link,rename}=fs;
    let hit=false;
    const arrive=async()=>{
      if(!hit){hit=true;if(occupied)await fs.writeFile(old,edit,{flag:'wx'});}
    };
    fs.link=async(from,to)=>{
      if(to===old)throw Object.assign(Error('links unsupported'),{code:'ENOTSUP'});
      return link(from,to);
    };
    fs.copyFile=async(from,to,...args)=>{if(to===old)await arrive();return copyFile(from,to,...args);};
    fs.rename=async(from,to)=>{if(to===old)await arrive();return rename(from,to);};
    syncBuiltinESMExports();
    let answer;
    try{answer=await f.update().catch(e=>e);}finally{
      Object.assign(fs,{copyFile,link,rename});syncBuiltinESMExports();download.mock.restore();
    }
    await f.reopen();
    assert.ok(hit);assert.ok(answer instanceof Error);
    assert.ok((await read(old))?.equals(occupied?edit:before),'an unowned replacement was overwritten');
    if(occupied)assert.match(answer.message,/recovery copy/i);
    else assert.ok(await sourceMatches(f.dir,(await readModIndex(f.dir)).mods[0]));
  });
}
