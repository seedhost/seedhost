import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
import { pathToFileURL } from 'node:url';
const load=name=>import(pathToFileURL(path.resolve(name)).href);
const {SeedHostApplication}=await load('dist/src/core/application.js');
const { createIdentity }=await load('dist/src/core/peer-transport.js');
const { readModIndex, sourceMatches }=await load('dist/src/core/mod-index.js');
const { fakeModrinth, fabricServerDir, modJar }=await load('tests/fabric-fixtures.mjs');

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

for (const mode of ['newer version','newer scan','relisted package','after resolution','unchanged','older supported fallback']) for (const bulk of [false,true]) {
  test(`changed update between display and confirmation: ${mode}, bulk=${bulk}`,{timeout:30000},async t=>{
    const f=await fixture(t);await f.install();
    const versions=f.rootProject.versions;
    const alternate=await f.entry('moons',3,mode==='older supported fallback'?{depends:{minecraft:'>=26.5'}}:{});
    if(mode==='older supported fallback')versions.push(alternate);
    const preview=await f.app.describeInstalledMods();
    const displayed=preview.mods.find(e=>e.name==='moons-1.jar');
    assert.equal(displayed.update.versionNumber,mode==='older supported fallback'?'3':'2');
    const selected=Buffer.from(versions[1].bytes);
    const late=await modJar(f.root,{id:'moons',name:'Relisted package',version:'2.0.0'});
    if(mode==='newer version'||mode==='newer scan')versions.push(alternate);
    if(mode==='newer scan'){
      f.app.modDetailsCache.at=0; // Force a second lookup before the first response's click.
      assert.equal((await f.app.describeInstalledMods()).mods[0].update.versionNumber,'3');
    }
    if(mode==='relisted package')versions[1].bytes=late;
    if(mode==='after resolution'){
      const lookup=f.client.updateFor.bind(f.client);
      t.mock.method(f.client,'updateFor',async(...args)=>{const chosen=await lookup(...args);versions[1].bytes=late;return chosen;},{times:1});
    }
    const run=revision=>bulk?f.app.updateAllMods(undefined,revision):f.app.updateMod({kind:'server',name:'moons-1.jar',revision});
    const response=await run(preview.revision).catch(e=>e);await f.reopen();
    const row=(await readModIndex(f.dir)).mods[0];
    const bytes=await read(path.join(f.mods,row.name));
    const answer=response.message??response.failed?.[0]?.reason??'success';
    t.diagnostic(JSON.stringify({mode,bulk,shown:displayed.update.versionNumber,answer,actual:row.source.versionNumber,fromDisplayedRelease:bytes.equals(selected)}));
    if(mode==='unchanged'||mode==='older supported fallback'){
      assert.equal(row.source.versionNumber,'2');assert.deepEqual(bytes,selected);assert.equal(answer,'success');return;
    }
    assert.ok(bytes.equals(selected)||bytes.equals(versions[0].bytes),'installed a file that was not offered');
    if(bytes.equals(versions[0].bytes)){
      assert.match(answer,/changed|review|again/i);
      const again=await f.app.describeInstalledMods();await run(again.revision);await f.reopen();
      const fresh=(await readModIndex(f.dir)).mods[0];
      assert.deepEqual(await read(path.join(f.mods,fresh.name)),versions.at(-1).bytes);
    }
  });
}

for(const fail of [true,false]) {
  test(`rejected removal leaves both the row and original mod after reopen: fail=${fail}`,{timeout:30000},async t=>{
    const f=await fixture(t);await f.install();
    const file=path.join(f.mods,'moons-1.jar'),target=path.join(f.dir,'seedhost-mods.json');
    const shown=await f.app.describeInstalledMods();
    let answer,hit=false;
    const rename=fs.rename;
    fs.rename=async (from,to)=>{
      if(!hit&&fail&&to===target){hit=true;throw Object.assign(Error('fixture full disk'),{code:'ENOSPC'});}
      return rename(from,to);
    };
    syncBuiltinESMExports();
    try {answer=await f.app.removeMod('server','moons-1.jar',undefined,shown.revision).catch(e=>e);}
    finally {fs.rename=rename;syncBuiltinESMExports();}
    await f.reopen();
    const index=await readModIndex(f.dir);
    t.diagnostic(JSON.stringify({fail,hit,answer:answer?.message,live:await names(f.mods),rows:index.mods.map(x=>x.name)}));
    if(fail){
      assert.ok(hit);assert.ok(answer instanceof Error);assert.equal(index.mods.length,1);
      assert.ok((await read(file))?.equals(f.rootProject.versions[0].bytes),'rejected removal must not lose the JAR');
      assert.ok(await sourceMatches(f.dir,index.mods[0]));
      const retry=await f.app.describeInstalledMods();
      await f.app.removeMod('server','moons-1.jar',undefined,retry.revision);await f.reopen();
    }else assert.equal(answer,undefined);
    assert.equal(await read(file),null);assert.deepEqual((await readModIndex(f.dir)).mods,[]);
  });
}

for(const mode of ['late client-only','late duplicate','unrelated']) {
  test(`a refused dependency update does not erase a replaced ${mode} file during automatic fixes`,{timeout:30000},async t=>{
    const f=await fixture(t);await f.install();
    const incoming=f.rootProject.versions[1];
    incoming.dependencies=[f.dependency.id];
    incoming.bytes=(await f.entry('moons',2,{depends:{minecraft:'>=26.5'}})).bytes;
    const manual=await modJar(f.root,{id:mode==='late duplicate'?'dunes':'river',version:'0.1.0',environment:mode==='late client-only'?'client':'*'});
    const late=path.join(f.mods,'manual.jar');
    await fs.writeFile(late,await modJar(f.root,{id:'oldriver'}));
    const download=f.client.download.bind(f.client);
    let hit=false;
    t.mock.method(f.client,'download',async(file,...args)=>{
      if(!hit&&file.filename==='dunes-1.jar'){
        hit=true;
        await fs.writeFile(late+'.new',manual,{flag:'wx'});await fs.rename(late+'.new',late);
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
