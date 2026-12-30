import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
import { addModBatch, addMods, modsDirectory } from '../dist/src/core/mods.js';
import { assertModInstallComplete, MOD_INSTALL_FENCE_FILE } from '../dist/src/core/mod-transaction.js';
import { repairModInstall } from '../dist/src/core/mod-install.js';
import { writeModIndex } from '../dist/src/core/mod-index.js';
import { modJar } from './fabric-fixtures.mjs';

async function fixture(t,loader='paper'){
  const root=await fs.mkdtemp(path.join(tmpdir(),'r6batch-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true,maxRetries:5}));
  const dir=path.join(root,'game');await fs.mkdir(dir);
  const name='garden.jar';
  const source=path.join(root,name);
  const bytes=await modJar(root,{id:'garden'});
  const changed=Buffer.from(bytes);changed[10]^=1;
  await fs.writeFile(source,bytes);
  await writeModIndex(dir,{version:1,target:{loader,gameVersion:'1.21.1'},mods:[]});
  const live=path.join(modsDirectory(dir,'server',loader),name);
  return {root,dir,name,source,live,bytes,changed};
}
const read=file=>fs.readFile(file).catch(error=>{if(error.code==='ENOENT')return null;throw error;});
async function withFs(patch,run){
  const prior=Object.fromEntries(Object.keys(patch).map(k=>[k,fs[k]]));
  Object.assign(fs,patch);syncBuiltinESMExports();
  try{return await run();}finally{Object.assign(fs,prior);syncBuiltinESMExports();}
}

for (const altered of [false,true]) {
  test(`metadata rejection after a manual edit preserving mtime, changed=${altered}`,async t=>{
    const f=await fixture(t);
    const copy=fs.copyFile, fixed=new Date('2025-03-20T11:11:11Z');
    let hit=false;
    const answer=await withFs({copyFile:async(from,to,...args)=>{
      await copy(from,to,...args);if(from===f.source)await fs.utimes(to,fixed,fixed);
    }},()=>addModBatch(f.dir,[{kind:'server',source:f.source}],async()=>{
      if(altered){
        await fs.writeFile(f.live,f.changed);await fs.utimes(f.live,fixed,fixed);
      }
      hit=true;throw Error('fixture metadata refusal');
    },'paper').catch(e=>e));
    assert.ok(hit);assert.ok(answer instanceof Error);
    assert.deepEqual(await read(f.source),f.bytes);
    if(altered){
      assert.ok((await read(f.live))?.equals(f.changed),'rollback removed the player’s same-size changed copy');
      await assert.rejects(assertModInstallComplete(f.dir));
      assert.deepEqual(await repairModInstall(f.dir),[f.name]);
      assert.deepEqual(await read(path.join(f.dir,'mods-turned-off',f.name)),f.changed);
    }else assert.equal(await read(f.live),null);
    await assertModInstallComplete(f.dir);
    await addMods(f.dir,'server',[f.source],'paper');
    assert.deepEqual(await read(f.live),f.bytes);
  });
}

for(const mode of ['same size damaged stage','damaged copy fallback','normal fallback']){
  test(`manual Paper plugin publication and retry: ${mode}`,async t=>{
    const f=await fixture(t);
    const {link,copyFile}=fs;let hit=false;
    const answer=await withFs({
      link:async(from,to)=>{
        if(to===f.live&&mode.endsWith('fallback'))throw Object.assign(Error('no hard links'),{code:'ENOTSUP'});
        return link(from,to);
      },
      copyFile:async(from,to,...args)=>{
        await copyFile(from,to,...args);
        if((mode==='same size damaged stage'&&from===f.source)||(mode.endsWith('fallback')&&to===f.live)){
          hit=true;if(!mode.startsWith('normal'))await fs.writeFile(to,f.changed);
        }
      },
    },()=>addMods(f.dir,'server',[f.source],'paper').catch(e=>e));
    assert.ok(hit);
    if(!mode.startsWith('normal')){
      assert.ok(answer instanceof Error,'corrupted published jar was accepted');
      if(await read(path.join(f.dir,MOD_INSTALL_FENCE_FILE)))await repairModInstall(f.dir);
      await assertModInstallComplete(f.dir);
      assert.equal(await read(f.live),null);
      await addMods(f.dir,'server',[f.source],'paper');
    }
    assert.deepEqual(await read(f.live),f.bytes);
    assert.deepEqual(await read(f.source),f.bytes);
  });
}

for (const replace of [false,true]) {
  test(`rollback rechecks every jar while removing a refused plugin batch: replaced=${replace}`,async t=>{
    const f=await fixture(t),rm=fs.rm;
    const extra=path.join(f.root,'extra.jar');
    const second=path.join(path.dirname(f.live),'extra.jar');
    await fs.writeFile(extra,await modJar(f.root,{id:'second'}));
    const batch=[f.source,extra].map(source=>({kind:'server',source}));
    let hit=false;
    await assert.rejects(withFs({rm:async(file,...args)=>{
      await rm(file,...args);
      if(file===second){
        hit=true;
        if(replace){await fs.writeFile(f.live+'.new',f.changed);await fs.rename(f.live+'.new',f.live);}
      }
    }},()=>addModBatch(f.dir,batch,async()=>{throw Error('refused batch');},'paper')));
    assert.ok(hit);assert.equal(await read(second),null);
    if(replace){
      assert.ok((await read(f.live))?.equals(f.changed),'later edit vanished with the second rollback unlink');
      await assert.rejects(assertModInstallComplete(f.dir));
      assert.deepEqual(await repairModInstall(f.dir),[f.name]);
      assert.deepEqual(await read(path.join(f.dir,'mods-turned-off',f.name)),f.changed);
    }else assert.equal(await read(f.live),null);
    await assertModInstallComplete(f.dir);
    await addModBatch(f.dir,batch,undefined,'paper');
    assert.deepEqual(await read(f.live),f.bytes);assert.deepEqual(await read(second),await read(extra));
  });
}
