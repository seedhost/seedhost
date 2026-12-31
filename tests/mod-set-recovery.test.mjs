import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { tmpdir } from 'node:os';
import fs from 'node:fs/promises';
import { moveModToClient, rememberWorkingMods, workingModsUndo, restoreModSet, LAST_WORKING_DIR } from '../dist/src/core/mod-guard.js';
import { modJar } from './fabric-fixtures.mjs';

async function create(t){
  const root=await fs.mkdtemp(path.join(tmpdir(),'last-good-mod-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true,maxRetries:5}));
  const name='manual.jar', file=path.join(root,'mods',name), pack=path.join(root,'seedhost-client-mods',name);
  const bytes=[];
  for(const id of ['daisy','dunes']) bytes.push(await modJar(root,{id,version:'1.0.0',name:id}));
  const size=Math.max(...bytes.map(b=>b.length));
  const [old,edited]=bytes.map(b=>{
    const count=size-b.length;
    assert.equal(b.readUInt32LE(b.length-22),0x06054b50);
    b.writeUInt16LE(count,b.length-2);
    return Buffer.concat([b,Buffer.alloc(count,65)]);
  });
  await fs.mkdir(path.dirname(file),{recursive:true});
  await fs.writeFile(file,old);
  return {root,name,file,pack,old,edited};
}

for(const changed of [true,false])test('Auto move to players: same name, different contents='+changed,async t=>{
  const {root,name,file,pack,old,edited}=await create(t);
  await fs.mkdir(path.dirname(pack));await fs.writeFile(pack,changed?edited:old);
  const result=await moveModToClient(root,name,'fabric').then(()=>null,e=>e);
  assert.deepEqual(await fs.readFile(pack),changed?edited:old);
  const after=await fs.readFile(file).catch(()=>null);
  if(changed){assert.ok(after?.equals(old));assert.match(result?.message,/different|changed|another|already/i);}
  else {assert.equal(after,null);assert.equal(result,null);}
});

for(const mode of ['in place','replacement','untouched','changed saved copy'])test('Last working mods: same length '+mode,async t=>{
  const {root,name,file,old,edited}=await create(t);
  const saved=path.join(root,LAST_WORKING_DIR,'server',name);
  await rememberWorkingMods(root,'fabric');
  assert.equal((await workingModsUndo(root,'fabric')).available,false);
  if(mode==='replacement')await fs.rm(file);
  if(mode==='in place'||mode==='replacement')await fs.writeFile(file,edited);
  if(mode==='changed saved copy'){
    await fs.rm(saved);await fs.writeFile(saved,edited);
    await assert.rejects(restoreModSet(root,path.join(root,LAST_WORKING_DIR),'fabric'),/changed|damaged|verification/i);
    assert.deepEqual(await fs.readFile(file),old);
    return;
  }
  const available=(await workingModsUndo(root,'fabric')).available;
  t.diagnostic(JSON.stringify({mode,available,intact:(await fs.readFile(saved)).equals(old)}));
  assert.equal(available,mode!=='untouched');
  assert.deepEqual(await fs.readFile(saved),old);
  if(available){
    await restoreModSet(root,path.join(root,LAST_WORKING_DIR),'fabric');
    assert.deepEqual(await fs.readFile(file),old);
    await fs.writeFile(file,edited);
    assert.deepEqual(await fs.readFile(saved),old,'restoring must not link a live jar back to its undo copy');
  }
});

test('An unchanged restart or status poll must not reread every mod; a replaced file must still be detected',async t=>{
  const {root,file,name,old,edited}=await create(t);
  const {default:nodeFs}=await import('node:fs');
  const {syncBuiltinESMExports}=await import('node:module');
  const original=nodeFs.createReadStream;
  let reads=0;
  nodeFs.createReadStream=(path,...rest)=>{if(path.endsWith(name))reads++;return original(path,...rest);};
  syncBuiltinESMExports();
  try{
    const saved=path.join(root,LAST_WORKING_DIR,'server',name);
    await rememberWorkingMods(root,'fabric');
    assert.ok(reads>=2,'hash the source and the independent copy');
    reads=0;
    for(let i=0;i<3;i++)assert.equal((await workingModsUndo(root,'fabric')).available,false);
    assert.equal(reads,0);
    assert.equal(await rememberWorkingMods(root,'fabric'),false);
    assert.equal(reads,0,'unchanged restart should not read the two whole folders again');
    const time=(await fs.stat(saved)).mtime;
    await fs.writeFile(saved,edited);await fs.utimes(saved,time,time);
    assert.equal(await rememberWorkingMods(root,'fabric'),true,'replace a damaged copy on next successful start');
    assert.deepEqual(await fs.readFile(saved),old);
    await fs.writeFile(file,edited);
    assert.equal((await workingModsUndo(root,'fabric')).available,true);
    assert.ok(reads>0);
  }finally{nodeFs.createReadStream=original;syncBuiltinESMExports();}
});

test('The original v1 manifest remains readable after moving the world',async t=>{
  const {root,name,file,old,edited}=await create(t);
  const archive=path.join(root,LAST_WORKING_DIR);
  await fs.mkdir(path.join(archive,'server'),{recursive:true});
  await fs.writeFile(path.join(archive,'server',name),old);
  await fs.writeFile(path.join(archive,'manifest.json'),JSON.stringify({version:1,fingerprint:JSON.stringify([[name+':'+old.length],[],[]]),server:[name],client:[],loaderFiles:[],savedAt:1234}));
  await fs.writeFile(file,edited);
  await restoreModSet(root,archive,'fabric');
  assert.deepEqual(await fs.readFile(file),old);
  assert.equal(await rememberWorkingMods(root,'fabric'),true,'next successful start replaces legacy same-size metadata');
  assert.match(JSON.parse(await fs.readFile(path.join(archive,'manifest.json'),'utf8')).contentHash,/^[a-f0-9]{64}$/);
});
