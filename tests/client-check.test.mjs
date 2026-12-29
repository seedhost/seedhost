import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, rm, writeFile, mkdir} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {writeZip} from '../dist/src/core/zip.js';
import * as checks from '../dist/src/core/mod-preflight.js';
async function folder(t){const dir=await mkdtemp(path.join(os.tmpdir(),'pack-check-'));t.after(()=>rm(dir,{recursive:true,force:true}));return dir;}
async function jar(dir,id,opts={}){
  const filePath=path.join(dir,id+'.jar');
  await writeZip(filePath,[{name:'fabric.mod.json',data:Buffer.from(JSON.stringify({schemaVersion:1,id,name:id,version:'1.0.0',environment:'client',...opts}))}]);return {filePath,name:id+'.jar'};
}
test('client-only mods are checked both ways including missing libraries and duplicate ids', async t=>{
  const dir=await folder(t), a=await jar(dir,'trees',{breaks:{snow:'*'}}), b=await jar(dir,'snow',{depends:{winter:'*'}});
  const issues=await checks.clientIssues([a,b],'fabric','26.3','0.20.1');
  assert.match(issues.join(' '),/trees.*snow/);assert.match(issues.join(' '),/winter/);
  assert.match((await checks.clientIssues([a,a],'fabric','26.3',null)).join(' '),/two copies/);
  assert.deepEqual(await checks.clientIssues([a],'fabric','26.3',null),[]);
});

import {clientPackContents} from '../dist/src/core/mrpack.js';
import {SeedHostApplication} from '../dist/src/core/application.js';
import {createIdentity} from '../dist/src/core/peer-transport.js';
async function world(dir){
  const src=path.join(dir,'Test'); await mkdir(src);
  await writeFile(path.join(src,'eula.txt'),'eula=true');await writeFile(path.join(src,'server.properties'),'server-port=39141');
  await writeFile(path.join(src,'seedhost-mods.json'),JSON.stringify({version:1,target:{loader:'fabric',gameVersion:'26.3'},mods:[]}));return src;
}
test('client add rolls back and launcher stops before creating a broken instance',async t=>{
  const dir=await folder(t), src=await world(dir), a=await jar(dir,'trees',{breaks:{snow:'*'}}), b=await jar(dir,'snow');
  const app=new SeedHostApplication(path.join(dir,'profile'),await createIdentity(),{groupHandbackCheckMs:0,launcherHost:{home:dir,env:{APPDATA:dir,LOCALAPPDATA:dir}}});
  await app.open();try {
    await app.importExisting(src,true);await app.addMods('client',[a.filePath]);
    await assert.rejects(app.addMods('client',[b.filePath]),/trees.*snow/);
    const folder=app.activeServer().serverDir;
    assert.deepEqual((await clientPackContents(folder)).mods.map(m=>m.name),['trees.jar']);
    await jar(path.join(folder,'seedhost-client-mods'),'snow');
    await assert.rejects(app.addPackToLauncher('prism',{downloadsDir:dir}),/trees.*snow/);
  } finally {await app.close();}
});

test('far terrain builds a separate Voxy client with Photon enabled, not the server renderer',async t=>{
  const dir=await folder(t), src=await world(dir), mods=path.join(src,'mods'); await mkdir(mods);
  await jar(mods,'DistantHorizons',{id:'distanthorizons',environment:'*'}); await jar(mods,'DistantHorizons-SeedGen',{id:'seedgen',environment:'*'});
  const client={download:async file=>file.filename.endsWith('.zip')?(await writeFile(path.join(dir,'shader'),'test'),path.join(dir,'shader')):(await jar(dir,file.filename.split('-')[0])).filePath};
  const pack=await clientPackContents(src,client,{cache:dir});
  assert.ok(pack.mods.some(m=>m.name.startsWith('voxy-')));assert.ok(!pack.mods.some(m=>m.name.includes('Horizons')));
  const {readFile}=await import('node:fs/promises');
  const text=name=>readFile(pack.files.find(f=>f.name===name).path,'utf8');
  assert.match(await text('config/iris.properties'),/enableShaders=true/);
  assert.match(await text('shaderpacks/photon_v1.4.zip.txt'),/shadowMapResolution=1024/);
});

test('Fabric conflicts are enforced for clients even when declared by the existing mod',async t=>{
  const dir=await folder(t), a=await jar(dir,'paint',{conflicts:{canvas:'*'}}), b=await jar(dir,'canvas');
  assert.match((await checks.clientIssues([a,b],'fabric','26.3',null)).join(' '),/paint.*canvas/);
});
test('a client addition must also work with the Voxy launcher overlay',async t=>{
  const dir=await folder(t), src=await world(dir), mods=path.join(src,'mods');await mkdir(mods);
  await jar(mods,'DistantHorizons',{id:'distanthorizons',environment:'*'}); await jar(mods,'DistantHorizons-SeedGen',{id:'seedgen',environment:'*'});
  const client={download:async file=>file.filename.endsWith('.zip')?(await writeFile(path.join(dir,'shader'),'test'),path.join(dir,'shader')):(await jar(dir,file.filename.split('-')[0])).filePath};
  const app=new SeedHostApplication(path.join(dir,'profile'),await createIdentity(),{groupHandbackCheckMs:0,modrinth:client});
  await app.open();try {
    await app.importExisting(src,true);
    const bad=await jar(dir,'clouds',{breaks:{voxy:'*'}});
    await assert.rejects(app.addMods('client',[bad.filePath]),/clouds.*voxy/);
  } finally {await app.close();}
});

test('a damaged cached graphics download is replaced on retry',async t=>{
  const {voxyPack}=await import('../dist/src/core/voxy-pack.js'),dir=await folder(t);
  const dst=path.join(dir,'voxy-v1','26.3');await mkdir(dst,{recursive:true});await writeFile(path.join(dst,'voxy-0.2.20-beta.jar'),'damaged');
  const client={download:async(file,folder)=>{const target=path.join(folder,file.filename);await writeFile(target,'replacement',{flag:'wx'});return target;}};
  await voxyPack({loader:'fabric',gameVersion:'26.3',mods:[],files:[]},client,dir);
});
test('a damaged client jar prevents launcher creation and names the file',async t=>{
  const dir=await folder(t), src=await world(dir), mods=path.join(src,'seedhost-client-mods');await mkdir(mods);
  await writeFile(path.join(mods,'damaged.jar'),Buffer.from([80,75,3,4]));
  await assert.rejects(clientPackContents(src,undefined,{cache:dir}),/damaged.jar/);
});

test('multiplayer cannot be switched independently', async t => {
  const dir = await folder(t);
  const app = new SeedHostApplication(path.join(dir,'profile'), await createIdentity(), {groupHandbackCheckMs:0});
  await app.open();
  try {
    await assert.rejects(app.setServerExtra('alpha','voxySharing',false), /Invalid server setting/);
  } finally { await app.close(); }
});

test('Quilt client dependencies respect environment', async t => {
  const dir = await folder(t), filePath = path.join(dir,'sky.jar');
  const quilt_loader = {group:'test',id:'sky',version:'1.0.0',depends:[{id:'clouds',environment:'client'},{id:'backend',environment:'dedicated_server'}]};
  await writeZip(filePath,[{name:'quilt.mod.json',data:Buffer.from(JSON.stringify({quilt_loader}))}]);
  const issues = await checks.clientIssues([{name:'sky.jar',filePath}],'quilt','26.3',null);
  assert.match(issues.join(' '),/clouds/);
  assert.doesNotMatch(issues.join(' '),/backend/);
});

test('sharing needs a matching installed server jar, not just a stale setting', async t => {
  const dir = await world(await folder(t));
  const { sharingOn, sharingFile } = await import('../dist/src/core/voxy-sharing.js');
  await mkdir(path.join(dir,'config'),{recursive:true});
  await writeFile(path.join(dir,'config',sharingFile),JSON.stringify({shareSeedWithClients:true}));
  assert.equal(await sharingOn(dir),false);
});
