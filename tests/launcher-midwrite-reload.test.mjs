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
    fs.rename=async(from,to)=>{if(to===path.join(root,'launcher-packs.json')&&++calls<=n){hit=true;throw Object.assign(Error('fixture '+code),{code});}return rename(from,to);};
    syncBuiltinESMExports();
    try{return await work();}finally{fs.rename=rename;syncBuiltinESMExports();assert.ok(hit,'rename fault reached');}
  };
  return {root,app,src,target,fault,syncOne,name};
}
test('A registration saved after an interrupted refresh wins even if the old launcher registration was recoverable', async t => {
  const {root,fault,syncOne,src,target,app}=await fixture(t);
  await fault(syncOne,2,'ENOSPC');
  await writeFile(src,'v3'); await writeFile(target,'my file');
  const file=path.join(root,'launcher-packs.json');
  const prior=JSON.parse(await readFile(file,'utf8'));
  await writeFile(file,JSON.stringify({...prior,packs:prior.packs.map(p=>({...p,serverName:'my new value'}))}));
  app.launcherPacks=await sync.readLauncherPacks(root);
  assert.equal(app.launcherPacks[0].serverName,'my new value');
  await syncOne();assert.equal(await readFile(target,'utf8'),'my file');
});

for (const failures of [1,2]) for (const manual of [false,true]) for (const same of [false,true]) {
  test(`Registration writes lost=${failures}. Reload with ${same?'v2':'v3'}, manual=${manual}`, async t => {
    const {root,app,fault,syncOne,src,target,name}=await fixture(t);
    await fault(syncOne,failures,'ENOSPC');
    assert.equal(await readFile(target,'utf8'),'v2');
    assert.match(app.launcherPacks[0].problem,/ENOSPC/);
    app.launcherPacks=await sync.readLauncherPacks(root);
    t.diagnostic(`on-disk ownership of delivered v2: ${app.launcherPacks[0].files[name]===await sync.fileHash(target)}`);
    if(manual)await writeFile(target,'mine');
    if(same)await syncOne();
    await writeFile(src,'v3');await syncOne();
    const persisted=(await sync.readLauncherPacks(root))[0], now=await readFile(target,'utf8');
    t.diagnostic(`signature=${persisted.signature} problem=${persisted.problem} bytes=${now}`);
    if (manual) assert.equal(now,'mine');
    else assert.ok(now==='v3' || (persisted.problem && !persisted.signature),'no silent success with stale bytes');
  });
}
