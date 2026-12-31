import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, mkdir, readFile, writeFile, rm, symlink } from 'node:fs/promises';
import path from 'node:path';
import { checkInstallFolder } from '../dist/src/core/install-folder-guard.js';
import { Updater } from '../dist/src/core/updater.js';

async function setup(t) {
  const home=await mkdtemp(path.join(process.env.TMPDIR,'r4-custom-'));
  t.after(()=>rm(home,{recursive:true,force:true,maxRetries:5}));
  const target=path.join(home,'custom','Desktop tools','Cloud & Hills'), payload=path.join(home,'updates','staged');
  const put=async (folder,name)=>{
    const file=path.join(folder,name);await mkdir(path.dirname(file),{recursive:true});await writeFile(file,'fixture');return file;
  };
  for(const folder of [target,payload]) {
    for(const file of ['SeedHost.exe','resources/app/package.json','resources/app/dist/main.js','locales/en-US.pak'])await put(folder,file);
  }
  const options={platform:'win32',homeDirectory:home};
  const updater=new Updater({currentVersion:'1.2.3',packaged:true,root:path.join(home,'updates'),platform:'win32',arch:'x64'});
  return {home,target,payload,put,check:(a=target,b=payload)=>checkInstallFolder(a,b,options), updater};
}
const connect=(to,name)=>symlink(to,name,process.platform==='win32'?'junction':'dir');

for(const name of ['resources/SeedHost personal/backup.zip','resources/app/saves/January/level.dat','locales/holiday.txt','swiftshader/notes.txt']) {
  test(`preflight protects an unexpected user file under ${name}`,async t=>{
    const {target,payload,put,check,updater}=await setup(t);
    const file=await put(target,name);
    const result=await check();
    assert.equal(result.ok,false);
    assert.ok(result.unexpected.some(entry=>name.startsWith(entry.replaceAll('\\','/'))));
    await assert.rejects(updater.assertDedicatedInstallFolder(target,payload),/would delete/i);
    assert.equal(await readFile(file,'utf8'),'fixture');
  });
}

test('a nested redirect inside an otherwise dedicated installation must not be mirrored',async t=>{
  const {home,target,put,check}=await setup(t);
  const other=path.join(home,'private');const personal=await put(other,'personal.txt');
  await connect(other,path.join(target,'resources/app/dist/moved'));
  assert.equal((await check()).ok,false);
  assert.equal(await readFile(personal,'utf8'),'fixture');
});

test('a junction alias does not disguise a shared folder, and payload must never overlap the target',async t=>{
  const {target,home,put,check}=await setup(t);
  await put(home,'Downloads/SeedHost.exe');
  const alias=path.join(home,'alias');await connect(home,alias);
  assert.equal((await check(path.join(alias,'Downloads'))).ok,false);
  assert.equal((await check(target,target)).ok,false);
  assert.equal((await check(target,path.join(target,'resources'))).ok,false);
});

test('a junction as the install folder is not approval to replace its destination',async t=>{
  const {target,home,check}=await setup(t);
  const alias=path.join(home,'link');await connect(target,alias);
  assert.equal((await check(alias)).ok,false);
});

test('a normal older custom build can have a different bundled dependency tree and locale set',async t=>{
  const {target,payload,put,check,updater}=await setup(t);
  for(const file of ['resources/app/node_modules/previous/package.json','resources/app/dist/previous.js','resources/default_app.asar','locales/fr.pak','swiftshader/libEGL.dll'])await put(target,file);
  assert.deepEqual(await check(),{ok:true});
  await updater.assertDedicatedInstallFolder(target,payload);
});
