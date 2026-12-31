import assert from 'node:assert/strict';
import test from 'node:test';
import { tmpdir } from 'node:os';
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomBytes, createHash } from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import { GroupStorage } from '../dist/src/cloud/group-storage.js';
import { LocalDiskObjectStore } from '../dist/src/premium/storage.js';
import { DataBackups, restoreDataBackup } from '../dist/src/premium/data-backup.js';
import { createSnapshot, loadManifest, materializeSnapshot } from '../dist/src/core/snapshots.js';

const bytes = (value, length = 4096) => Buffer.alloc(length, value);
const sha = data => createHash('sha256').update(data).digest('hex');
const exists = file => fs.lstat(file).then(()=>true, error=>{if(error.code==='ENOENT')return false;throw error;});
const json = async file => JSON.parse(await fs.readFile(file,'utf8'));
const put = async (file,data) => {await fs.mkdir(path.dirname(file),{recursive:true});await fs.writeFile(file,data);};

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(tmpdir(),'r7a4-'));
  const bucket = path.join(root,'bucket'), store = new LocalDiskObjectStore(bucket);
  const service = path.join(root,'operator'), key = randomBytes(32).toString('hex');
  const logs = [], workers = [];
  const sentinel = 'groups/other/objects/untouched';
  await store.putObject(sentinel,Buffer.from('other group'));
  t.after(async()=>{
    try {
      for (const worker of workers.reverse()) await worker.close();
      assert.equal((await store.getObject(sentinel)).toString(),'other group');
    } finally {await fs.rm(root,{recursive:true,force:true,maxRetries:5});}
  });
  const open = async (quota, name='main', base=service) => {
    const dir=path.join(base,'cloud','groups',name), local=path.join(dir,'store'), prefix=`groups/${name}/`;
    const state=()=>json(path.join(dir,'cloud-storage.json'));
    const tier=new GroupStorage({objectStore:store,dir,prefix,quota,retryMs:60_000,log:line=>logs.push(line)});
    workers.push(tier);await tier.open(local);
    const file = hash => prefix+'objects/'+hash;
    const record = id => prefix+'snapshots/'+id+'.json';
    const prepare = async (files,parent=null) => {
      const source=await fs.mkdtemp(path.join(root,'source-'));
      for(const [name,data] of Object.entries(files)) await put(path.join(source,name),data);
      const manifest=await createSnapshot(source,local,parent?.id??null);
      return {manifest,files,id:manifest.id};
    };
    const park = async (files,parent) => {
      const snapshot=await prepare(files,parent);
      assert.equal(await tier.admit(local,snapshot.manifest),null);
      tier.committed(local,snapshot.id);
      await tier.flush(5000);
      return snapshot;
    };
    const restore = async snapshot => {
      const actual=await loadManifest(local,snapshot.id);
      assert.deepEqual(actual,snapshot.manifest,'local manifest must match original');
      assert.deepEqual(JSON.parse((await store.getObject(record(snapshot.id))).toString()),actual,'durable manifest must match');
      const done=await tier.hydrate(local,snapshot.id);
      try {
        const dest=path.join(await fs.mkdtemp(path.join(root,'read-')),'map');
        await materializeSnapshot(local,snapshot.id,dest);
        for(const [name,data] of Object.entries(snapshot.files)) {
          const actual=await fs.readFile(path.join(dest,name));
          assert.equal(sha(actual),sha(data),name);assert.ok(actual.equals(data),name);
        }
      } finally {done();}
    };
    return {dir,local,tier,prepare,park,file,record,state,restore};
  };
  const backup = (base=service) => {
    const worker=new DataBackups({root:base,paths:['cloud'],store,key,keep:3});
    workers.push(worker);return worker;
  };
  const recover = async object => {
    const dest=await fs.mkdtemp(path.join(root,'recovered-'));
    const restored=await restoreDataBackup({root:dest,store,key,object});
    if(object)assert.equal(restored.key,object);
    return dest;
  };
  return {root,bucket,service,store,open,backup,recover,logs};
}

// CloudHome.groupQuota subtracts what other groups have just stored. A second park can
// lower this group's budget between dependency selection and actual retention.
for(const when of ['before','during','unchanged','during with intact X']) {
  test(`Rollover with sibling park ${when}`,async t=>{
    const f=await fixture(t);
    const side=await f.open(()=>12288,'sibling');
    const quota=()=>12288-side.tier.cloudBytes;
    const g=await f.open(quota);
    const a=await g.park({'level.dat':bytes(1)});
    const x=await g.park({'region/r.0.0.mca':bytes(2)},a);
    await g.tier.evict();
    const xKey=g.file(sha(bytes(2))), aKey=g.file(sha(bytes(1)));
    if(when!=='during with intact X') await f.store.deleteObject(xKey);
    let neighbor;
    const useSpace=async()=>{neighbor=await side.park({'level.dat':bytes(4)});};
    if(when==='before') await useSpace();
    const before=quota();let hits=0;
    const write=f.store.putObject.bind(f.store);
    t.mock.method(f.store,'putObject',async(k,...args)=>{
      if(when.startsWith('during') && k.startsWith('groups/main/snapshots/') && !hits++) await useSpace();
      return write(k,...args);
    });
    const b=await g.park({'level.dat':bytes(3),'region/r.0.0.mca':bytes(2)},x);
    if(when.startsWith('during'))assert.equal(hits,1);
    assert.equal(g.tier.pendingUpload,false);
    const keptA=!!await f.store.getObject(aKey), durableX=!!await f.store.getObject(xKey);
    assert.ok((await fs.readFile(path.join(g.local,'objects',sha(bytes(2))))).equals(bytes(2)),'working cache still exists');
    if(neighbor){await side.tier.evict();await side.restore(neighbor);}
    const op=f.backup();const archive=await op.backupNow();await op.close();await g.tier.close();await side.tier.close();
    const dest=await f.recover();
    const cold=await f.open(quota,'main',dest);
    await cold.tier.ensure(b.id);await cold.tier.flush(3000);
    const outcome=await cold.restore(b).then(()=>'exact B+X',error=>error.message);
    if(keptA)await cold.restore(a);
    t.diagnostic(JSON.stringify({before,after:quota(),keptA,durableX,operator:archive.uploaded,bytes:cold.tier.cloudBytes,outcome}));
    assert.equal(keptA,when==='unchanged');
    if(when==='unchanged') {
      // No retirement at all: L128 is not a continuous scrub of already common assets.
      assert.equal(cold.tier.revisions,3);return;
    }
    assert.equal(outcome,'exact B+X','A was pruned while B still required the missing X, even though X was recoverable');
    assert.equal(durableX,true);
    assert.equal(cold.tier.cloudBytes,8192);
  });
}

// Workers enumerate the mirror directory before cloud-storage.json. No intentional
// fault to the archive, service, durable manifest or payload in this interleaving.
for(const at of ['settled','inside scan','inside scan + transient disruption']) {
  test(`Backup across park and eviction: ${at}`,async t=>{
    const f=await fixture(t), quota=()=>8192;
    const g=await f.open(quota);
    const a=await g.park({'level.dat':bytes(1)});
    let b, hits=0;
    const commit=async()=>{
      b=await g.park({'level.dat':bytes(2)},a);
      await g.tier.evict();
    };
    if(at==='settled')await commit();
    const worker=f.backup();
    const read=fs.readdir;
    fs.readdir=async(dir,...args)=>{
      const entries=await read(dir,...args);
      if(dir===path.join(g.dir,'cloud-manifests') && !hits++ && !b)await commit();
      return entries;
    };
    syncBuiltinESMExports();
    let archive;
    try {archive=await worker.backupNow();}finally {fs.readdir=read;syncBuiltinESMExports();}
    assert.equal(hits,1);assert.ok(b);assert.ok(archive.uploaded);
    await g.tier.close();await worker.close();
    const restored=await f.recover(archive.key);
    const cold=await f.open(quota,'main',restored);
    const mirror=path.join(cold.dir,'cloud-manifests',b.id+'.json');
    const mirrored=await exists(mirror);
    await cold.tier.ensure(b.id);await cold.tier.flush(3000);
    if(at.endsWith('disruption')) {
      let interrupted=false;
      const stream=f.store.openStream.bind(f.store);
      t.mock.method(f.store,'openStream',async key=>{
        if(key===cold.file(sha(bytes(2)))&&!interrupted) {interrupted=true;throw Error('transient read');}
        return stream(key);
      });
      await assert.rejects(cold.restore(b),/transient read/);assert.ok(interrupted);
    }
    await cold.restore(b);await cold.restore(a);
    const c=await cold.park({'level.dat':bytes(3)},b);
    await cold.tier.evict();await cold.restore(c);
    const afterC=cold.tier.cloudBytes;
    await cold.tier.close();
    const again=await f.open(quota,'main',restored);
    await again.tier.ensure(c.id);await again.tier.flush(3000);
    const d=await again.park({'level.dat':bytes(4)},c);
    await again.tier.evict();await again.restore(c);await again.restore(d);
    const state=await again.state();
    t.diagnostic(JSON.stringify({mirrored,afterC,afterD:again.tier.cloudBytes,quota:quota(),kept:state.revisions.length,logs:f.logs,pending:again.tier.pendingUpload}));
    assert.deepEqual(state.revisions.map(ref=>ref.id),[c.id,d.id]);
    assert.equal(afterC,quota());assert.equal(again.tier.cloudBytes,quota());
    assert.equal(await f.store.getObject(g.record(a.id)),null);
  });
}

// A bounded, reproducible cost comparison. Only the last park and its subsequent
// maintenance are timed. Collect actual byte counts from completed disk streams.
for(const over of [false,true]) {
  test(`Cost profile: next park is ${over?'one byte over':'exactly at'} the history limit`,{timeout:30000},async t=>{
    const f=await fixture(t), count=10, common=16, block=32768, extra=24576, unit=4096;
    const projected=common*block+extra+(count+1)*unit;
    const quota=projected-Number(over);
    const g=await f.open(()=>quota);
    const data=i=>{
      const files={'level.dat':bytes(i,unit),'duplicate/level.dat':bytes(i,unit)};
      for(let n=0;n<common;n++) files[`region/part-${n}.bin`]=bytes(80+n,block);
      if(i>1)files['data/terrain.bin']=bytes(150,extra);
      return files;
    };
    const before=[];
    for(let i=1;i<=count;i++)before.push(await g.park(data(i),before.at(-1)));
    assert.equal(g.tier.revisions,count);assert.equal(g.tier.cloudBytes,projected-unit);
    const next=await g.prepare(data(count+1),before.at(-1));
    assert.equal(await g.tier.admit(g.local,next.manifest),null,'duplicate file must not count twice');
    const observations=[];
    const fresh=stage=>({stage,objectGets:0,objectBytes:0,commonGets:0,filesPut:0,manifestGets:0,mirrorReads:0,mirrorBytes:0,backupReads:0,backupBytes:0});
    let row=fresh('park');
    const stable=new Set(Array.from({length:common},(_,i)=>g.file(sha(bytes(80+i,block)))));
    const original=fs.readFile,stream=f.store.openStream.bind(f.store),get=f.store.getObject.bind(f.store),upload=f.store.putFile.bind(f.store);
    fs.readFile=async(file,...args)=>{
      const result=await original(file,...args);
      if(typeof file==='string' && path.dirname(file)===path.join(g.dir,'cloud-manifests')){
        row.mirrorReads++;row.mirrorBytes+=Buffer.byteLength(result);
      }
      return result;
    };
    syncBuiltinESMExports();
    t.mock.method(f.store,'openStream',async key=>{
      const input=await stream(key), sample=row;
      if(input && key.includes('/objects/')){
        sample.objectGets++; if(stable.has(key)) sample.commonGets++;
        input.once('end',()=>{sample.objectBytes+=input.bytesRead;});
      } else if(input && key.endsWith('.shb')) {
        sample.backupReads++;input.once('end',()=>{sample.backupBytes+=input.bytesRead;});
      }
      return input;
    });
    t.mock.method(f.store,'getObject',async key=>{
      const data=await get(key);
      if(key.includes('/snapshots/'))row.manifestGets++;
      if(key.endsWith('.shb')){row.backupReads++;row.backupBytes+=data?.length??0;}
      return data;
    });
    t.mock.method(f.store,'putFile',async(...args)=>{row.filesPut++;return upload(...args);});
    const measure=async(stage,work)=>{
      row=fresh(stage);const start=performance.now();
      const result=await work();row.ms=Math.round((performance.now()-start)*10)/10;
      observations.push(row);return result;
    };
    try {
      await measure('park',async()=>{g.tier.committed(g.local,next.id);await g.tier.flush(8000);});
      const held=projected-(over?unit:0);
      assert.equal(g.tier.cloudBytes,held);assert.equal(g.tier.revisions,count+Number(!over));
      assert.equal(!!await get(g.record(before[0].id)),!over);
      const freed=await measure('evict',()=>g.tier.evict());assert.equal(freed,held);
      const backup=f.backup();const created=await measure('archive write+verify',()=>backup.backupNow());
      assert.equal((await measure('warm unchanged',()=>backup.backupNow())).uploaded,false);
      await backup.close();const cold=f.backup();
      assert.equal((await measure('cold unchanged',()=>cold.backupNow())).uploaded,false);await cold.close();
      await measure('fetch+materialize',()=>g.restore(next));
      t.diagnostic(JSON.stringify({over,quota,projected,held,freed,archiveBytes:created.bytes,observations}));
      const [park,evict,write,warm,reopened,fetch]=observations;
      assert.equal(park.filesPut,1);assert.equal(park.commonGets,0,'L128 common asset optimization');
      assert.equal(park.manifestGets,1);assert.ok(park.objectBytes>=unit);
      assert.equal(evict.objectBytes,held);assert.equal(fetch.objectBytes,common*block+extra+unit);
      for(const op of [write,warm,reopened])assert.equal(op.backupBytes,created.bytes);
    } finally {fs.readFile=original;syncBuiltinESMExports();}
  });
}
