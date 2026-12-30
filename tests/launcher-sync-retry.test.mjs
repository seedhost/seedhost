// Run from a built clone via node --test --test-concurrency=1. No application boot, clients or subprocesses.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs, { mkdtemp, readFile, writeFile, rm, mkdir } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { SeedHostApplication } from '../dist/src/core/application.js';
import * as sync from '../dist/src/core/launcher-sync.js';
async function fixture(t) {
  const root=await mkdtemp(path.join(tmpdir(),'app-launcher-'));
  t.after(()=>rm(root,{recursive:true,force:true,maxRetries:5}));
  const put=async(file,data)=>{ await mkdir(path.dirname(file),{recursive:true}); await writeFile(file,data); return file; };
  const id=randomUUID(), name='config/my.txt', dir=path.join(root,'ModrinthApp/profiles/First');
  const target=await put(path.join(dir,name),'v1'), src=await put(path.join(root,'input.txt'),'v2');
  await put(path.join(dir,sync.PACK_MARKER),sync.markerData(id));
  await put(path.join(root,'Modrinth App/Modrinth App.exe'),'');
  const server={id:'test',name:'Valley',serverDir:root};
  const want={serverName:server.name,loader:'fabric',loaderVersion:'0.16.9',gameVersion:'1.21.1',address:null,files:[{name,path:src}]};
  const prior={...want,launcher:'modrinth',instance:'First',id,addedAt:Date.now(),found:true,serverId:'test',files:{[name]:await sync.fileHash(target)},signature:'one',syncedAt:1,problem:null};
  await sync.writeLauncherPacks(root,[prior]);
  const host={platform:'win32',home:root,env:{APPDATA:root,LOCALAPPDATA:root},cores:8,totalMiB:8192,isRunning:async()=>false,fetchJson:async()=>assert.fail('network'),open:async()=>{}};
  const app=Object.assign(Object.create(SeedHostApplication.prototype),{root,options:{modrinth:{},launcherHost:host},operation:(_,work)=>work(),activeServer:()=>server,saved:{servers:[server]},
    launcherPacks:[prior],refreshBeforeExport:async()=>{},playerAddress:async()=>null,log(){},emitStateEvent(){},packSignature:async()=>readFile(src,'utf8'),wantedPack:async()=>want});
  const syncOne=()=>app.syncOnePack(app.launcherPacks[0]);
  const fault=async (work,n,code)=>{
    let calls=0,hit=false;
    const rename=fs.rename;
    fs.rename=async(from,to)=>{if(to===path.join(root,'launcher-packs.json')&&++calls===n){hit=true;throw Object.assign(Error('fixture '+code),{code});}return rename(from,to);};
    syncBuiltinESMExports();
    try{return await work();}finally{fs.rename=rename;syncBuiltinESMExports();assert.ok(hit,'rename fault reached');}
  };
  return {root,app,src,target,fault,syncOne,name};
}
for (const reopen of [false,true]) for (const manual of [false,true]) {
  test(`persisting sync fails after real copy; follow retry with newer update (manual edit=${manual}, reopen=${reopen})`,async t=>{
    const {root,app,fault,syncOne,src,target,name}=await fixture(t);
    await fault(syncOne,1,'ENOSPC');
    assert.match(app.launcherPacks[0].problem,/ENOSPC/);
    assert.equal(await readFile(target,'utf8'),'v2');
    if(reopen)app.launcherPacks=await sync.readLauncherPacks(root);
    if(manual)await writeFile(target,'my edit');
    await syncOne();
    assert.equal(app.launcherPacks[0].problem,null);
    app.launcherPacks=await sync.readLauncherPacks(root);
    await writeFile(src,'v3');await syncOne();
    assert.equal(app.launcherPacks[0].problem,null);
    assert.equal(app.launcherPacks[0].signature,'v3');
    assert.equal(await readFile(target,'utf8'),manual?'my edit':'v3','reported success must match delivery unless player edited the file');
    if(!manual)assert.equal((await sync.readLauncherPacks(root))[0].files[name],await sync.fileHash(target));
  });
}
