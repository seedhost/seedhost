import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { syncBuiltinESMExports } from 'node:module';
import { checkInstallFolder } from '../dist/src/core/install-folder-guard.js';
import { Updater } from '../dist/src/core/updater.js';

async function setup(t) {
  const base=await fs.mkdtemp(path.join(tmpdir(),'r6a4-guard-'));
  t.after(()=>fs.rm(base,{recursive:true,force:true,maxRetries:5}));
  const target=path.join(base,'local','custom'), payload=path.join(base,'payload');
  const put=async (root,file,bytes='old')=>{
    const dest=path.join(root,file);
    await fs.mkdir(path.dirname(dest),{recursive:true}); await fs.writeFile(dest,bytes);
    return dest;
  };
  for (const root of [target,payload]) {
    await put(root,'SeedHost.exe'); await put(root,'resources/app/dist/app/main.js');
    await put(root,'resources/app/package.json');
  }
  const updater=new Updater({root:path.join(base,'updates'),currentVersion:'1.2.3',platform:'win32',arch:'x64',packaged:true});
  return {put,target,payload,base,check:(dir=target)=>checkInstallFolder(dir,payload,{homeDirectory:base,platform:'win32'}),
    preflight:(dir=target)=>updater.assertDedicatedInstallFolder(dir,payload)};
}

for (const change of ['root file','new resources entry','file becomes directory','library refreshed','ordinary']) {
  test(`Existing app changes during updater preflight: ${change}`,async t=>{
    const {target,base,put,check,preflight}=await setup(t);
    let hit=false, manual;
    const read=fs.readdir;
    fs.readdir=async (dir,...args)=>{
      const entries=await read(dir,...args);
      if (!hit && dir===path.join(target,'resources/app/dist/app')) {
        hit=true;
        if(change==='root file') manual=await put(target,'My notes.txt','mine');
        if(change==='new resources entry') manual=await put(target,'resources/World/level.dat','mine');
        if(change==='file becomes directory') {
          await fs.rename(path.join(target,'SeedHost.exe'),path.join(base,'moved'));
          manual=await put(target,'SeedHost.exe/notes.txt','mine');
        }
        if(change==='library refreshed') {
          await fs.rename(target,path.join(base,'previous'));
          manual=await put(target,'backup.zip','mine');
        }
      }
      return entries;
    };
    syncBuiltinESMExports();
    let result;
    try { result=await check(); }
    finally { fs.readdir=read;syncBuiltinESMExports(); }
    assert.ok(hit);
    t.diagnostic(`approved=${result.ok}`);
    if(change==='ordinary') {assert.ok(result.ok);await preflight();return;}
    assert.equal(await fs.readFile(manual,'utf8'),'mine');
    assert.equal(result.ok,false);
    await assert.rejects(preflight());
  });
}

test('A moved install parent now points at a different custom install',async t=>{
  const {target,base,check,preflight}=await setup(t);
  const old=path.join(base,'redirect');
  await fs.symlink(path.dirname(target),old,process.platform==='win32'?'junction':'dir');
  const route=path.join(old,path.basename(target));
  assert.equal((await check(route)).ok,false);
  await assert.rejects(preflight(route));
  assert.equal((await check()).ok,true);
  await preflight();
});

for (const relative of ['dist/world/level.dat','apps/backups/pack.mrpack','dist/region/r.1.2.mca','dist/older.js','node_modules/old/package.json']) {
  test(`Distinguish a player save from old bundled code: ${relative}`,async t=>{
    const {target,put,check,preflight}=await setup(t);
    const file=await put(target,'resources/app/'+relative,'manual');
    const oldBuild=relative.endsWith('.js') || relative.endsWith('.json');
    assert.equal((await check()).ok,oldBuild);
    if(oldBuild) await preflight(); else await assert.rejects(preflight());
    assert.equal(await fs.readFile(file,'utf8'),'manual');
  });
}
