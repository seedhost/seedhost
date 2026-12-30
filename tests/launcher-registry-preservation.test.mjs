// Actual application backend and disk registration; no launcher, Electron or remote clients.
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
const {createIdentity}=await core('peer-transport');
const {writeZip}=await core('zip');
for(const cause of ['EBUSY','EIO','normal','damaged','partial','version']) test(`Registry reload before adding Prism instance: ${cause}`, async t=>{
  const home=await mkdtemp(path.join(tmpdir(),'r6a4-reopen-'));
  const root=path.join(home,'profile'), file=path.join(root,'launcher-packs.json');
  const server={id:'world',name:'New world',serverDir:path.join(home,'synthetic')};
  const host={platform:'win32',home,env:{APPDATA:home,LOCALAPPDATA:home},cores:4,totalMiB:8192,
    open:async()=>assert.fail('no launcher command present'),isRunning:async()=>false,fetchJson:async()=>assert.fail('offline')};
  const id=randomUUID();
  const old={id,instance:'First',launcher:'prism',serverId:'previous',serverName:'Previous',loader:'fabric',loaderVersion:'0.20.1',
    gameVersion:'1.21.1',found:true,addedAt:Date.now(),address:null,files:{},signature:null,syncedAt:1,problem:null};
  const identity=await createIdentity();
  const make=()=>new SeedHostApplication(root,identity,{launcherHost:host,modrinth:{},groupDisbandCheckMs:0,groupHandbackCheckMs:0});
  let app=make();
  t.after(async()=>{await app.close();await rm(home,{recursive:true,force:true,maxRetries:5});});
  await sync.writeLauncherPacks(root,[old]);
  const invalid = ['damaged','partial','version'].includes(cause);
  const raw = cause==='damaged' ? '{' : JSON.stringify({version:cause==='version'?2:1,packs:cause==='partial'?[old,{bad:true}]:[old]});
  if (invalid) await writeFile(file,raw);
  await mkdir(path.join(home,'PrismLauncher'),{recursive:true});
  await writeFile(path.join(home,'PrismLauncher/prismlauncher.cfg'),'[General]\n');
  const mods=path.join(server.serverDir,'seedhost-client-mods');
  await mkdir(mods,{recursive:true});
  await writeFile(path.join(server.serverDir,'seedhost-mods.json'),JSON.stringify({version:1,target:{loader:'fabric',gameVersion:'1.21.1'},mods:[]}));
  await writeZip(path.join(mods,'lake.jar'),[{name:'fabric.mod.json',data:Buffer.from(JSON.stringify({schemaVersion:1,id:'lake',version:'1.0',environment:'client'}))}]);
  let hits=0;
  const read=fs.readFile;
  fs.readFile=async(p,...args)=>{
    if(p===file && !invalid && cause!=='normal' && ++hits===1)throw Object.assign(Error('registry busy'),{code:cause});
    return read(p,...args);
  };
  syncBuiltinESMExports();
  try {await app.open();} finally {fs.readFile=read;syncBuiltinESMExports();}
  const loaded=app.launcherPacks.length;
  if (!invalid) assert.equal((await sync.readLauncherPacks(root)).length,1);
  // The world and the operation coordinator are stand-ins, disk registration and publication are not.
  const overrides=[t.mock.method(app,'activeServer',()=>server),t.mock.method(app,'refreshBeforeExport',async()=>{}),t.mock.method(app,'operation',(_,work)=>work())];
  let result;
  try {result=await app.addPackToLauncher('prism',{downloadsDir:home}).catch(e=>e);}
  finally {for(const f of overrides)f.mock.restore();}
  await app.close();app=make();await app.open();
  const persisted=app.launcherPacks;
  t.diagnostic(`read failures=${Number(hits>0)} loaded=${loaded} published=${result.state??result.message} reloaded=${persisted.length} kept=${persisted.some(p=>p.id===id)}`);
  if (invalid) {
    assert.equal(await readFile(file,'utf8'),raw);
    assert.match(result.message,/launcher/i);
    return;
  }
  if(cause!=='normal')assert.ok(hits>0);
  assert.equal(persisted.some(p=>p.id===id),true,'do not drop earlier registrations');
  if(cause==='normal'||result.state==='done'){assert.equal(result.state,'done');assert.equal(persisted.length,2);}
});
