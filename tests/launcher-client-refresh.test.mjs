// Run from a built clone via node --test --test-concurrency=1. No application boot, clients or subprocesses.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs, { mkdtemp, readFile, writeFile, rm, mkdir } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
const core = name => import(pathToFileURL(path.resolve(`dist/src/core/${name}.js`)));
const { SeedHostApplication } = await core('application');
const sync = await core('launcher-sync');
for (const count of [5000,5001]) test(`A partial client listing cannot omit managed files: ${count}`,async t=>{
  const { clientFiles, CLIENT_FILES_DIR } = await core('mods');
  const root = await mkdtemp(path.join(tmpdir(),'client-size-'));
  t.after(()=>rm(root,{recursive:true,force:true,maxRetries:5}));
  const dir=path.join(root,CLIENT_FILES_DIR),read=fs.readdir;
  fs.readdir=async (target,...args)=>target!==dir?read(target,...args):
    Array.from({length:count},(_,i)=>({name:`config-${i}.txt`,isDirectory:()=>false,isFile:()=>true}));
  syncBuiltinESMExports();
  try {
    if (count===5000) assert.equal((await clientFiles(root)).length,count);
    else await assert.rejects(clientFiles(root),/5,?000|too many/i);
  } finally {fs.readdir=read;syncBuiltinESMExports();}
});

async function setup(t) {
  const root = await mkdtemp(path.join(tmpdir(),'r6a4-app-'));
  t.after(()=>rm(root,{recursive:true,force:true,maxRetries:5}));
  const put=async(file,data)=>{await mkdir(path.dirname(file),{recursive:true}); await writeFile(file,data); return file;};
  const server={id:'test',name:'Valley',serverDir:path.join(root,'source'),profile:{}};
  const loader='quilt',gameVersion='1.21.1';
  await put(path.join(server.serverDir,'seedhost-mods.json'),JSON.stringify({version:1,target:{loader,gameVersion},mods:[]}));
  const folder = path.join(root,'ModrinthApp/profiles/First');
  const name='config/my.txt',id=randomUUID();
  const file=await put(path.join(server.serverDir,'seedhost-client-files',name),'v1');
  const target=await put(path.join(folder,name),'v1');
  await fs.utimes(file,1_700_000_000,1_700_000_000);
  await put(path.join(folder,sync.PACK_MARKER),sync.markerData(id));
  const pack={loader,gameVersion,loaderVersion:'0.26.4',launcher:'modrinth',instance:'First',id,addedAt:Date.now(),
    found:true,serverId:server.id,serverName:server.name,address:null,files:{[name]:await sync.fileHash(target)},signature:null,syncedAt:1,problem:null};
  const host={platform:'win32',home:root,env:{APPDATA:root,LOCALAPPDATA:root},cores:8,totalMiB:8192,isRunning:async()=>false,fetchJson:async()=>assert.fail('no network'),open:async()=>assert.fail('no launch')};
  const app=Object.assign(Object.create(SeedHostApplication.prototype),{root,options:{modrinth:{},launcherHost:host},
    saved:{servers:[server]},launcherPacks:[pack],log(){},emitStateEvent(){}});
  const run=async()=>{
    await app.syncLauncherPacks();
    const current=app.launcherPacks[0];
    app.launcherPacks=await sync.readLauncherPacks(root);
    return current;
  };
  await sync.writeLauncherPacks(root,[pack]);
  const first=await run();
  assert.equal(first.problem,null);assert.ok(first.signature);
  return {app,server,run,file,target,first};
}
for (const change of ['restore timestamps','normal edit','directory busy','removed','player edit']) {
  test(`User client files source: ${change}`, async t=>{
    const {app,server,run,file,target,first}=await setup(t);
    if(change==='player edit') await writeFile(target,'mine');
    if(change==='removed') await rm(file);
    else if(change!=='directory busy') {
      await fs.rename(file,path.join(app.root,'previous'));
      await writeFile(file,'v2');
      if(change==='restore timestamps') await fs.utimes(file,1_700_000_000,1_700_000_000);
    }
    const read=fs.readdir; let hit=0;
    if(change==='directory busy') {
      fs.readdir=async(dir,...args)=>{
        if(dir===path.dirname(file)) {hit++;throw Object.assign(Error('busy'),{code:'EBUSY'});}
        return read(dir,...args);
      };
      syncBuiltinESMExports();
    }
    let result;
    try { result=await run(); } finally {fs.readdir=read;syncBuiltinESMExports();}
    const bytes=await readFile(target,'utf8').catch(e=>e.code);
    const next=await run();
    const retry=await readFile(target,'utf8').catch(e=>e.code);
    t.diagnostic(`same signature=${first.signature===result.signature} problem=${result.problem} bytes=${bytes} hits=${hit} after reload=${retry}`);
    if(change==='directory busy') {
      assert.ok(hit>0);assert.equal(bytes,'v1');assert.ok(result.problem);assert.equal(retry,'v1');
    } else {
      const want=change==='removed'?'ENOENT':change==='player edit'?'mine':'v2';
      assert.equal(bytes,want);assert.equal(retry,want);
    }
    assert.equal(next.problem,null);
  });
}
