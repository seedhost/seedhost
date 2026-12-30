import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import { launcherEnvironment } from '../dist/src/core/launchers.js';
import { PACK_MARKER, fileHash, markerData, syncLauncherPack, unlinkLauncherServer, writeLauncherPacks, readLauncherPacks } from '../dist/src/core/launcher-sync.js';
import { withServer, readServerList } from '../dist/src/core/server-list-file.js';

async function scratch(t) {
  const root = await fs.mkdtemp(path.join(tmpdir(), 'r6a4-'));
  t.after(() => fs.rm(root, { recursive:true, force:true, maxRetries:5 }));
  return root;
}
async function put(file, bytes) {
  await fs.mkdir(path.dirname(file), {recursive:true});
  await fs.writeFile(file, bytes);
  return file;
}
const exists = file => fs.lstat(file).then(() => true, error => { if (error.code === 'ENOENT') return false; throw error; });
const redirect = (target, link) => fs.symlink(target, link, process.platform === 'win32' ? 'junction' : 'dir');

async function instance(t, launcher='prism') {
  const home = await scratch(t);
  const host = launcherEnvironment({platform:'win32',home,env:{APPDATA:home,LOCALAPPDATA:home},cores:4,totalMiB:8192,
    isRunning:async()=>false, open:async()=>assert.fail('no launch'),fetchJson:async()=>assert.fail('no network')});
  const settings = await put(path.join(home,'PrismLauncher/prismlauncher.cfg'),'[General]\nInstanceDir=Original\n');
  const folder = launcher === 'prism' ? path.join(home,'PrismLauncher/Original/Lake/minecraft') : path.join(home,'ModrinthApp/profiles/Lake');
  const id = randomUUID();
  const marker = await put(path.join(folder,PACK_MARKER),markerData(id));
  const list = await put(path.join(folder,'servers.dat'),withServer(null,{name:'Lake',address:'old.invalid'}));
  const name='config/lake.txt', target=await put(path.join(folder,name),'v1');
  const pack={launcher,id,serverId:'world',instance:'Lake',found:true,addedAt:Date.now(),signature:'v1',syncedAt:1,problem:null,
    serverName:'Lake',address:'old.invalid',ownsAddress:true,gameVersion:'1.21.1',loader:'fabric',loaderVersion:'0.16.9',files:{[name]:await fileHash(target)}};
  const want={serverName:'Lake',address:'old.invalid',gameVersion:pack.gameVersion,loader:pack.loader,loaderVersion:pack.loaderVersion,files:[]};
  const run=(current=pack)=>syncLauncherPack(current,want,'v2',host);
  const save=async value=>{ await writeLauncherPacks(home,[value]); return (await readLauncherPacks(home))[0]; };
  return {home,host,settings,folder,marker,list,name,target,pack,want,run,save};
}
async function after(method,match,change,work) {
  const original=fs[method]; let hit=false;
  fs[method]=async (...args)=>{
    const result=await original(...args);
    if (!hit && match(...args)) { hit=true; await change(...args); }
    return result;
  };
  syncBuiltinESMExports();
  try {return await work();}
  finally {fs[method]=original;syncBuiltinESMExports();assert.equal(hit,true,'delayed step reached');}
}

for (const action of ['copy','server list','unlink','version','same location']) {
  test(`Prism switched instance library during ${action}`, async t=>{
    const {home,settings,folder,marker,list,name,target,pack,want,run,host,save}=await instance(t);
    const manifest=await put(path.join(path.dirname(folder),'mmc-pack.json'),JSON.stringify({formatVersion:1,components:[
      {uid:'net.minecraft',version:pack.gameVersion},{uid:'net.fabricmc.fabric-loader',version:pack.loaderVersion}]}));
    const source=await put(path.join(home,'input'),action==='copy'||action==='same location'?'v2':'v1');
    want.files.push({name,path:source});
    if(action==='server list')want.address='new.invalid';
    if(action==='version')want.loaderVersion='0.16.10';
    const next=path.join(home,'PrismLauncher/New/Lake');
    await fs.cp(path.dirname(folder),next,{recursive:true});
    const newFile=await put(path.join(next,'minecraft',name),'manual');
    const changed=async()=>fs.writeFile(settings,action==='same location'?'[General]\nInstanceDir=Original\nExtra=1':'InstanceDir=New\n');
    const moving=action==='copy'||action==='same location';
    const call=()=>action==='unlink'?unlinkLauncherServer(pack,host):run();
    const result=await after(moving?'copyFile':'writeFile',file=>moving?file===source:file.startsWith((action==='version'?manifest:list)+'.'),changed,()=>call().catch(error=>error));
    const before=await fs.readFile(target,'utf8'), entries=readServerList(await fs.readFile(list)), version=JSON.parse(await fs.readFile(manifest,'utf8')).components[1].version;
    t.diagnostic(`old folder file=${before} ip=${entries[0]?.ip} loader=${version} signature=${result?.pack?.signature}`);
    assert.equal(await fs.readFile(newFile,'utf8'),'manual');
    if(action==='same location') {
      assert.equal(before,'v2');assert.equal(result.pack.problem,null);return;
    }
    assert.equal(before,'v1');
    assert.equal(entries[0]?.ip,'old.invalid');
    assert.equal(version,pack.loaderVersion);
    if (action==='unlink') assert.notEqual(result,true);
    else {assert.ok(result instanceof Error || result.pack.problem);assert.notEqual(result.pack?.signature,'v2');}
    const reopened=await save(result.pack??pack);
    const retry=await run(reopened);
    assert.equal(retry.pack.problem,null);
    assert.equal(await fs.readFile(newFile,'utf8'),'manual');
    assert.equal(await fs.readFile(target,'utf8'),'v1');
  });
}

for(const mode of ['new instance','redirected library','normal']) {
  test(`Modrinth restore after a delayed copy: ${mode}`,async t=>{
    const {home,folder,marker,name,target,want,run,save}=await instance(t,'modrinth');
    const source=await put(path.join(home,'source'),'v2');
    want.files.push({name,path:source});
    const library=path.dirname(folder),prior=path.join(home,'previous'),next=path.join(home,'replacement');
    const result=await after('copyFile',file=>file===source,async()=>{
      if (mode==='normal') return;
      await fs.rename(library,prior);
      if (mode==='redirected library') {await fs.cp(prior,next,{recursive:true});await redirect(next,library);}
      else await fs.cp(prior,library,{recursive:true});
      await put(path.join(folder,'manual.txt'),'new owner');
    },run);
    const before=await fs.readFile(target,'utf8');
    t.diagnostic(`replacement=${before}; problem=${result.pack.problem}`);
    if(mode==='normal'){assert.equal(before,'v2');return;}
    assert.equal(before,'v1');
    assert.ok(result.pack.problem); assert.equal(result.pack.signature,null);
    await fs.writeFile(target,'my settings');
    const retry=await run(await save(result.pack));
    assert.equal(await fs.readFile(target,'utf8'),'my settings');
    assert.equal(await fs.readFile(path.join(folder,'manual.txt'),'utf8'),'new owner');
    assert.equal(await fs.readFile(path.join(prior,'Lake',name),'utf8'),'v1');
  });
}

for (const point of ['Prism settings','Prism game folder','Minecraft profile','deleted marker']) {
  test(`Launcher busy during discovery: ${point}`, async t=>{
    const {home,settings,folder,marker,name,target,want,run,pack,save}=await instance(t);
    const source=await put(path.join(home,'input'),'v2');
    want.files.push({name,path:source});
    let blocked=point==='Prism settings'?settings:folder, output=target;
    if(point==='Minecraft profile') {
      pack.launcher='minecraft';
      await put(path.join(home,'Programs/Minecraft Launcher/MinecraftLauncher.exe'),'');
      blocked=await put(path.join(home,'.minecraft','launcher_profiles.json'),'{}');
      const game=path.join(home,'.minecraft','seedhost','Lake');
      await fs.cp(folder,game,{recursive:true});output=path.join(game,name);
    }
    if(point==='deleted marker') {
      await fs.rm(marker);assert.equal(await run(),null);return;
    }
    let hit=false;
    const original=fs.lstat;
    fs.lstat=async(file,...args)=>{
      if(file===blocked) {hit=true;throw Object.assign(Error('file busy'),{code:'EBUSY'});}
      return original(file,...args);
    };
    syncBuiltinESMExports();
    let result;
    try { result=await run().catch(e=>e); }
    finally {fs.lstat=original;syncBuiltinESMExports();}
    assert.ok(hit);
    t.diagnostic(`blocked=${point} result=${result?.message??result?.pack?.problem??String(result)}`);
    assert.ok(result instanceof Error || result?.pack?.problem,'a busy launcher must not silently unregister an instance');
    assert.equal(await fs.readFile(output,'utf8'),'v1');
    const retry=await run(await save(result.pack??pack));
    assert.equal(await fs.readFile(output,'utf8'),'v2');assert.equal(retry.pack.problem,null);
  });
}

for (const space of [12,512]) {
  test(`Server list growth with ${space} bytes to spare`, async t=>{
    const {list,name,target,want,run,save}=await instance(t,'modrinth');
    const before=await fs.readFile(list);
    // A valid uncompressed NBT root with an extra byte array, as may be left by a mod.
    const tag=Buffer.from([7,0,1,120,0,0,0,0]);
    const padding=Buffer.alloc(8*1024*1024-space-before.length-tag.length,42);
    tag.writeInt32BE(padding.length,4);
    const full=Buffer.concat([before.subarray(0,3),tag,padding,before.subarray(3)]);
    await fs.writeFile(list,full);
    assert.equal(readServerList(full)[0].ip,'old.invalid');
    want.files.push({name,path:target});want.address='an-address-that-is-longer-than-the-previous-one.invalid';
    const result=await run();
    const bytes=await fs.readFile(list);
    t.diagnostic(`before=${full.length} after=${bytes.length} problem=${result.pack.problem}`);
    if(space===12){
      assert.ok(bytes.equals(full),'leave the readable original unchanged');
      assert.ok(result.pack.problem);assert.equal(result.pack.signature,null);
      await fs.writeFile(list,before);
      const retry=await run(await save(result.pack));
      assert.equal(retry.pack.problem,null);
    } else {
      assert.ok(bytes.subarray(11,11+padding.length).equals(padding));
      assert.equal(result.pack.problem,null);
    }
    assert.equal(readServerList(await fs.readFile(list))[0].ip,want.address);
  });
}

test('Server list growth respects the same row limit as the reader', () => {
  const header=Buffer.from([10,0,0,9,0,7,...Buffer.from('servers'),10,0,0,0,0]);
  header.writeInt32BE(100000,header.length-4);
  const full=Buffer.concat([header,Buffer.alloc(100000+1)]); // empty compounds and root terminator
  assert.throws(()=>withServer(full,{name:'Lake',address:'new.invalid'}),/too large/i);
});

// The launcher can toggle the earlier version after the new file is visible but before the old one retires.
for (const mode of ['remove','disable','enable','edit','lock','companion locked','lost removal reply','normal']) {
  test(`Renamed client mod after publication: ${mode}`,async t=>{
    const {home,folder,pack,want,name,run,save}=await instance(t,'modrinth');
    const before='mods/old.jar', next='mods/new.jar', dir=path.join(folder,'mods');
    const old=path.join(folder,before), fresh=path.join(folder,next), source=path.join(home,'new.jar');
    const { writeZip }=await import('../dist/src/core/zip.js');
    const jar=(file,version)=>writeZip(file,[{name:'fabric.mod.json',data:Buffer.from(JSON.stringify({schemaVersion:1,id:'lake',environment:'client',version}))}]);
    await fs.mkdir(dir); await jar(old,'1.0'); await jar(source,'2.0');
    pack.files[before]=await fileHash(old);pack.modIds={[before]:'lake'};
    if(mode==='enable')await fs.rename(old,old+'.disabled');
    const companion=await put(path.join(home,'companion'),'v2');
    want.files=[{name:next,path:source},{name,path:companion}];
    const {link,copyFile,rm}=fs;
    let hit=false;
    fs.link=async (...args)=>{
      await link(...args);
      if (args[1]!==fresh && args[1]!==fresh+'.disabled') return;
      hit=true;
      if(mode==='disable')await fs.rename(old,old+'.disabled');
      if(mode==='enable')await fs.rename(old+'.disabled',old);
      if(mode==='remove')await rm(old);
      if(mode==='edit')await fs.writeFile(old,'player edits');
    };
    const locked=()=>{throw Object.assign(Error('fixture lock'),{code:'EBUSY'});};
    fs.rm=async (...args)=>{
      if (mode==='lock'&&args[0]===old) locked();
      await rm(...args);
      if (mode==='lost removal reply'&&args[0]===old) throw Error('lost reply');
    };
    fs.copyFile=async (...args)=>mode==='companion locked'&&args[0]===companion?locked():copyFile(...args);
    syncBuiltinESMExports();
    let out;
    try {out=await run();}
    finally {Object.assign(fs,{link,copyFile,rm});syncBuiltinESMExports();}
    assert.ok(hit);
    const current=await fs.readdir(dir);
    t.diagnostic(`files=${current.join(',')} problem=${out.pack.problem}`);
    if(mode==='normal') {assert.equal(out.pack.problem,null);assert.deepEqual(current,['new.jar']);return;}
    assert.ok(out.pack.problem);assert.equal(out.pack.signature,null);
    assert.equal(current.length,mode==='remove'?0:1,'do not leave a second active mod or revive an opt-out');
    if(mode==='edit'){assert.equal(await fs.readFile(old,'utf8'),'player edits');return;}
    if(mode==='disable') assert.equal(current[0].endsWith('.disabled'),true);
    if(mode==='enable') assert.equal(current[0].endsWith('.disabled'),false);
    const retry=await run(await save(out.pack));
    assert.equal(retry.pack.problem,null);
    assert.deepEqual(await fs.readdir(dir),mode==='remove'?[]:[mode==='disable'?'new.jar.disabled':'new.jar']);
    if(mode!=='remove') assert.deepEqual(await fs.readFile(mode==='disable'?fresh+'.disabled':fresh),await fs.readFile(source));
  });
}

for(const point of ['replace','first write','generated list','primary list']) {
  test(`Launcher sync loses the reply after ${point}`,async t=>{
    const {home,folder,list,name,target,want,run,save,pack}=await instance(t,'modrinth');
    const source=await put(path.join(home,'input'),'v2');
    want.files.push({name,path:source});
    const lists=point.endsWith('list');
    const twin=path.join(home,'ModrinthApp/synced-options/servers/generated','local_'+randomUUID(),'servers.dat');
    if(lists) {
      await fs.mkdir(path.dirname(twin),{recursive:true});await fs.link(list,twin);
      want.address='next.invalid';
    }
    if(point==='first write') {delete pack.files[name];await fs.rm(target);}
    const method=point==='first write'?'link':'rename', final=lists?(point==='primary list'?list:twin):target;
    const first=await after(method,(_from,to)=>to===final,async()=>{throw Object.assign(Error('lost reply'),{code:'EIO'});},run);
    const persisted=await save(first.pack);
    await fs.writeFile(source,'v3');
    const retry=await run(persisted);
    const bytes=await fs.readFile(target,'utf8');
    t.diagnostic(`problem=${first.pack.problem}, retry=${retry.pack.problem}, bytes=${bytes}`);
    assert.equal(retry.pack.problem,null);assert.equal(bytes,'v3');
    assert.equal(retry.pack.files[name],await fileHash(target));
    if(lists){
      assert.equal(readServerList(await fs.readFile(list))[0].ip,'next.invalid');
      assert.equal((await fs.lstat(list,{bigint:true})).ino,(await fs.lstat(twin,{bigint:true})).ino);
      assert.equal((await fs.readdir(folder)).some(n=>n.endsWith('.tmp.old')),false);
    }
  });
}

test('Do not overwrite a player edit made during the final opt-in check',async t=>{
  const {home,marker,name,target,want,run,save}=await instance(t,'modrinth');
  const source=await put(path.join(home,'source'),'v2');
  want.files.push({name,path:source});
  const {copyFile,readFile}=fs;let staged=false,edit=false;
  fs.copyFile=async(...args)=>{await copyFile(...args);if(args[0]===source) staged=true;};
  fs.readFile=async(...args)=>{
    const result=await readFile(...args);
    if(staged&&!edit&&args[0]===marker){edit=true;await fs.writeFile(target,'player choice');}
    return result;
  };
  syncBuiltinESMExports();
  let out;
  try {out=await run();} finally { Object.assign(fs,{copyFile,readFile});syncBuiltinESMExports(); }
  assert.ok(edit);
  assert.equal(await fs.readFile(target,'utf8'),'player choice');
  await run(await save(out.pack));
  assert.equal(await fs.readFile(target,'utf8'),'player choice');
});

for (const applied of [true,false]) {
  test(`First server list link: ${applied?'lost reply':'player file wins'}`,async t=>{
    const {list,target,name,want,pack,run,save,host}=await instance(t,'modrinth');
    await fs.rm(list);pack.address=null;pack.ownsAddress=false;
    want.address='first.invalid';want.files.push({name,path:target});
    const link=fs.link;
    let hit=false;
    fs.link=async(from,to)=>{
      if(to!==list)return link(from,to);
      hit=true;
      if(applied) await link(from,to);
      else await fs.writeFile(to,withServer(null,{name:'Player list',address:want.address}),{flag:'wx'});
      throw Object.assign(Error('interrupted link'),{code:applied?'EIO':'EEXIST'});
    };
    syncBuiltinESMExports();
    let out;
    try {out=await run();}finally {fs.link=link;syncBuiltinESMExports();}
    assert.ok(hit);
    const retry=await run(await save(out.pack));
    assert.equal(retry.pack.problem,null);
    await unlinkLauncherServer(retry.pack,host);
    const entries=readServerList(await fs.readFile(list));
    t.diagnostic(`ownership=${retry.pack.ownsAddress} remaining=${entries.length}`);
    assert.deepEqual(entries,applied?[]:[{name:'Player list',ip:want.address}]);
  });
}
