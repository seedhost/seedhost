import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { DataBackups, restoreDataBackup } from '../dist/src/premium/data-backup.js';
import { LocalDiskObjectStore } from '../dist/src/premium/storage.js';
import { index, sandbox, archives, stored, tierFor, load_, until, failIndex } from './cloud-recovery-fixture.mjs';

const work = 'backups/server-data/writes.json';
const prefix = 'backups/server-data/';
const later = t => {
  const elapsed = Date.now() + 24*60*60*1000;
  t.mock.method(Date, 'now', () => elapsed);
};
const worker = (s, options = {}) => {
  const w = new DataBackups({root:s.root, paths:['premium.sqlite','cloud'],store:s.store,key:s.key,keep:2,...options});
  s.closers.push(w);
  return w;
};
const write = async (s, mark) => {
  await fs.mkdir(path.join(s.root,'cloud'),{recursive:true});
  await fs.writeFile(path.join(s.root,'cloud/groups.json'),mark);
};
const mark = async (s, key, name) => {
  const {r} = await s.restore(name,key);
  return fs.readFile(path.join(r,'cloud/groups.json'),'utf8');
};
const actual = async s => {
  const files=await archives(s.home);
  const sizes=await Promise.all(files.map(async f => (await fs.stat(path.join(s.home,'archive',prefix,f))).size));
  return sizes.reduce((a,b)=>a+b,0);
};
const assertClean = async s => {
  const pointer = JSON.parse(await stored(s.store,index));
  assert.deepEqual((await archives(s.home)).map(k => prefix+k),[...pointer.history].sort());
};

test('S02: three failed index updates retain one pending archive, not three. Reopen and reuse that exact file', async t => {
  const s = await sandbox(t);
  await write(s,'A');const a=await s.worker.backupNow();
  await write(s,'B');const reset=failIndex(s.store);
  for(let i=0;i<3;i++) {
    await assert.rejects(worker(s).backupNow(),/fixture index/);
  }
  reset();
  const held=await archives(s.home);assert.equal(held.length,2);
  const pending=held.map(k=>prefix+k).find(k=>k!==a.key);
  const newer=worker(s);
  assert.equal(await mark(s,a.key,'old'),'A');
  assert.equal(await mark(s,pending,'pending'),'B');
  const b=await newer.backupNow();assert.equal(b.key,pending);
  assert.deepEqual(JSON.parse(await stored(s.store,index)).history,[a.key,b.key]);
  assert.equal((await newer.backupNow()).uploaded,false);
  await assertClean(s);
});

test('S02: stale interrupted copy has a grace period, remains accounted and expires on unchanged retry', async t => {
  const s=await sandbox(t);
  await write(s,'A'); const a=await s.worker.backupNow();
  await write(s,'B'); const reset=failIndex(s.store);
  await assert.rejects(s.worker.backupNow(),/fixture index/);reset();
  const held=await archives(s.home), b=held.map(k=>prefix+k).find(k=>k!==a.key);
  const bytes=(await stored(s.store,b)).length;
  await write(s,'C');const c=await worker(s).backupNow();
  assert.equal(c.cleanupPendingBytes,bytes);
  assert.equal(await mark(s,b,'grace'),'B');
  assert.equal((await worker(s).inventory()).archiveBytes,await actual(s));
  assert.deepEqual(JSON.parse(await stored(s.store,index)).history,[a.key,c.key]);
  later(t);const retry=await worker(s).backupNow();
  assert.equal(retry.uploaded,false);assert.equal(retry.cleanupPendingBytes,0);
  await assertClean(s); assert.equal(await mark(s,a.key,'history'),'A');
});

for (const when of ['before','after']) {
  test(`S02: lost ${when} index commit; never remove the indexed version, retry cleanup after restart`, async t => {
    const s=await sandbox(t);
    await write(s,'A');const a=await s.worker.backupNow();
    await write(s,'B');const reset=failIndex(s.store,when);
    await assert.rejects(s.worker.backupNow(),/fixture index/);reset();
    const committed=JSON.parse(await stored(s.store,index));
    assert.equal(await mark(s,committed.key,'committed'),when==='before'?'A':'B');
    const next = await worker(s).backupNow();assert.equal(next.uploaded,when==='before');
    const b=JSON.parse(await stored(s.store,index));assert.equal(await mark(s,b.key,'new'),'B');
    if(when==='after')assert.equal(b.key,committed.key);
    const del=s.store.deleteObject.bind(s.store);let hits=0;
    s.store.deleteObject=async key=>{assert.equal(key,a.key);hits++;throw Error('delete offline');};
    await write(s,'C');const c=await worker(s).backupNow();assert.ok(c.uploaded);assert.ok(hits);
    assert.equal(c.cleanupPendingBytes,(await stored(s.store,a.key)).length);
    const state=await worker(s).inventory();assert.equal(state.archiveBytes,await actual(s));
    assert.equal((await worker(s).backupNow()).cleanupPendingBytes,c.cleanupPendingBytes);
    s.store.deleteObject=del;
    await worker(s).backupNow();await assertClean(s);
    assert.equal(await mark(s,b.key,'prior'),'B');assert.equal(await mark(s,c.key,'current'),'C');
  });
}

test('S02: overlapping workers sharing a root serialize snapshots and index publication', async t => {
  const s=await sandbox(t); await write(s,'A');await s.worker.backupNow();
  const second=worker(s,{store:new LocalDiskObjectStore(path.join(s.home,'archive'))});
  const put=s.store.putObject.bind(s.store);
  const blocked=Promise.withResolvers(), proceed=Promise.withResolvers();
  s.store.putObject=async (name,...rest)=>{
    if (name===index) { blocked.resolve();await proceed.promise; }
    return put(name,...rest);
  };
  await write(s,'B');const first=s.worker.backupNow();
  await blocked.promise;
  await write(s,'C');let done=false;
  const last=second.backupNow().finally(()=>{done=true;});
  try {
    await new Promise(resolve=>setTimeout(resolve,200));
    assert.equal(done,false,'must not overtake the blocked writer');
  } finally {proceed.resolve();await Promise.allSettled([first,last]);}
  const b=await first,c=await last;
  assert.deepEqual(JSON.parse(await stored(s.store,index)).history,[b.key,c.key]);await assertClean(s);
  assert.equal(await mark(s,c.key,'latest'),'C');
});

test('S02: a separate process holding the writer reservation prevents a competing publish',async t=>{
  const s=await sandbox(t);await write(s,'A');const a=await s.worker.backupNow();
  const lock=new DatabaseSync(path.join(s.root,'backup-writer.sqlite'));
  lock.exec('BEGIN IMMEDIATE');
  try {
    await write(s,'B');await assert.rejects(worker(s).backupNow(),/busy|writer|running|locked/i);
    assert.equal(JSON.parse(await stored(s.store,index)).key,a.key);await assertClean(s);
  } finally {lock.close();}
  assert.ok((await worker(s).backupNow()).uploaded);
});

for (const fault of ['skipped journal','interrupted journal','out of storage','lost upload reply']) {
  test(`S02: ${fault} preserves A and never uploads without proof of intent`, async t => {
    const s = await sandbox(t); await write(s,'A');const a = await s.worker.backupNow();
    await write(s,'B');const put = s.store.putObject.bind(s.store);
    let issued = 0, name;
    s.store.putObject = async (key,...args) => {
      if (key===work && fault==='skipped journal') return;
      if (key===work && fault==='interrupted journal') throw Error('journal offline');
      if (key.endsWith('.shb')) {
        issued++;name=key;
        if (fault==='out of storage') throw Error('out of storage');
        if (fault==='lost upload reply') { await put(key,...args); throw Error('lost reply'); }
      }
      return put(key,...args);
    };
    await assert.rejects(worker(s).backupNow(), /journal|storage|reply|track/i);
    assert.equal(issued,fault.includes('journal')?0:1);
    assert.equal(await mark(s,undefined,'prior'),'A');
    s.store.putObject=put;
    const b=await worker(s).backupNow();assert.ok(b.uploaded);
    if(fault==='lost upload reply') assert.equal(b.key,name);
    assert.equal(await mark(s,b.key,'latest'),'B'); assert.equal(await mark(s,a.key,'original'),'A');
    await assertClean(s);
  });
}

test('S02: unknown archive is counted but never assumed disposable, even after grace and rotation',async t=>{
  const s=await sandbox(t); await write(s,'A'); const a=await s.worker.backupNow();
  const name=prefix+'2001-01-01T00-00-00-000Z-123abc.shb';
  const copy=await stored(s.store,a.key);await s.store.putObject(name,copy);
  await write(s,'B');await worker(s).backupNow();later(t);
  await write(s,'C');await worker(s).backupNow();
  const count=await worker(s).inventory();assert.equal(count.archiveBytes,await actual(s));
  assert.equal(count.untrackedBytes,copy.length);
  assert.equal(await mark(s,name,'unknown'),'A');
  assert.equal(await stored(s.store,a.key),null);
});

for(const when of ['silent','lost reply','changed bytes']) {
  test(`S02: ${when} during retention is verified against actual files`,async t=>{
    const s=await sandbox(t);const w=()=>worker(s,{keep:1});
    await write(s,'A'); const a=await w().backupNow(); const raw=await stored(s.store,a.key);
    const del=s.store.deleteObject.bind(s.store);let attempts=0;
    if(when==='changed bytes')await s.store.putObject(a.key,Buffer.from('uncertain'));
    s.store.deleteObject=async k=>{ attempts++;if(when==='lost reply'){await del(k);throw Error('no ack');} };
    await write(s,'B');const b=await w().backupNow();assert.ok(b.uploaded);
    if(when==='changed bytes') {
      assert.equal(attempts,0);assert.equal((await stored(s.store,a.key)).toString(),'uncertain');
      assert.equal((await w().inventory()).archiveBytes,await actual(s));
    } else {
      assert.equal(b.cleanupPendingBytes,when==='silent'?raw.length:0);
      assert.ok(attempts);s.store.deleteObject=del;await w().backupNow();await assertClean(s);
    }
    assert.equal(await mark(s,undefined,'new'),'B');
  });
}

for(const fault of ['journal','missing index','divergent history','invalid key']) {
  test(`S02: an unreadable ${fault} cannot authorize cleanup or replacing a retained copy`, async t=>{
    const s=await sandbox(t);await write(s,'A');const a=await s.worker.backupNow();
    await write(s,'B');const b=await s.worker.backupNow();
    const state=JSON.parse(await stored(s.store,index));
    if(fault==='journal')await s.store.putObject(work,Buffer.from('corrupt'));
    else if(fault==='missing index')await s.store.deleteObject(index);
    else {
      if(fault==='invalid key')state.key=work;
      else state.history=[b.key];
      await s.store.putObject(index,Buffer.from(JSON.stringify(state)));
    }
    await write(s,'C');await assert.rejects(worker(s).backupNow(),/index|journal|history/i);
    assert.equal((await archives(s.home)).length,2);
    assert.equal(await mark(s,a.key,'first'),'A');assert.equal(await mark(s,b.key,'second'),'B');
  });
}

test('S02: a long pointer outage with changing data stays bounded; retry publishes the current copy',async t=>{
  const s=await sandbox(t);await write(s,'A'); const a=await s.worker.backupNow();
  const restore=failIndex(s.store);
  for (const mark of ['B','C','D','E','F']) {
    await write(s,mark);await assert.rejects(worker(s).backupNow(),/fixture index|pending|grace|cleanup/i);
    assert.ok((await archives(s.home)).length<=3);
  }
  restore();later(t);const f=await worker(s).backupNow();assert.ok(f.uploaded);
  assert.equal(await mark(s,undefined,'last'),'F');assert.equal(await mark(s,a.key,'first'),'A');
  await assertClean(s);
});

test('S01/S02/S04: failed deletion + three lost index writes at a one-world quota. Recover both archives after purge',async t=>{
  const s=await sandbox(t);const one=await tierFor(t,s);const a=await one.park('map A');
  const first=await s.worker.backupNow(); const del=s.store.deleteObject.bind(s.store);let attempts=0;
  s.store.deleteObject=async k=>{if(k===a.key){attempts++;throw Error('cleanup offline');}return del(k);};
  const b=await one.park('map B');await until(()=>attempts>0);
  assert.equal(one.tier.cloudBytes,10);await one.tier.close();
  const reset=failIndex(s.store);for(let i=0;i<3;i++)await assert.rejects(worker(s).backupNow(),/fixture index/);
  reset();assert.equal((await archives(s.home)).length,2);assert.equal(JSON.parse(await stored(s.store,index)).key,first.key);
  const last=await worker(s).backupNow();await assertClean(s);
  s.store.deleteObject=del;
  const two=await tierFor(t,s);await until(()=>two.tier.cloudBytes===5);
  assert.equal(await load_(s,two.tier,two.folder,b.id,'before'),'map B');await two.tier.purge();
  assert.equal(await stored(s.store,a.key),null);assert.equal(await stored(s.store,b.key),null);
  for(const [i,rev,record] of [[1,a,first],[2,b,last]]){
    const store=new LocalDiskObjectStore(path.join(s.home,`blank-${i}`));
    const root=path.join(s.home,`restore-${i}`);
    await store.putObject(record.key,await stored(s.store,record.key));
    await restoreDataBackup({store,root,key:s.key,object:record.key});
    const isolated={...s,store,root};const reopened=await tierFor(t,isolated);
    assert.equal(await load_(isolated,reopened.tier,reopened.folder,rev.id,`reopened-${i}`),rev.text);
    await reopened.tier.close();
  }
});

for(const absent of [true,false]) {
  test(`S02: failed initial ${absent?'archive':'index'} writes cannot wedge an empty service when data keeps changing`,async t=>{
    const s=await sandbox(t),put=s.store.putObject.bind(s.store);
    s.store.putObject=async(k,...args)=>{if(absent?k.endsWith('.shb'):k===index)throw Error('offline');return put(k,...args);};
    for(const tag of ['A','B','C','D']) {
      await write(s,tag);await assert.rejects(worker(s).backupNow(),/offline|pending|grace/);
    }
    s.store.putObject=put;
    assert.equal(await stored(s.store,index),null);assert.ok((await archives(s.home)).length<=2);
    later(t);const d=await worker(s).backupNow();assert.ok(d.uploaded);
    assert.equal(await mark(s,d.key,'finally'),'D');await assertClean(s);
  });
}

test('S02: missing modern journal blocks publication but not disaster recovery',async t=>{
  const s=await sandbox(t); await write(s,'old');const old=await s.worker.backupNow();
  await s.store.deleteObject(work);await write(s,'new');
  await assert.rejects(worker(s).backupNow(),/journal/i);
  assert.equal(await mark(s,undefined,'recovered'),'old');
  assert.equal(JSON.parse(await stored(s.store,index)).key,old.key);
});

test('S02: a late upload after a timeout remains tracked until it can safely expire',async t=>{
  const s=await sandbox(t);await write(s,'A');const a=await s.worker.backupNow();
  const put=s.store.putObject.bind(s.store);let delayed;
  s.store.putObject=async(k,...args)=>{if(k.endsWith('.shb')){delayed=()=>put(k,...args);throw Error('timeout');}return put(k,...args);};
  await write(s,'B');await assert.rejects(worker(s).backupNow(),/timeout/);s.store.putObject=put;
  await write(s,'C');const c=await worker(s).backupNow();await delayed();
  assert.equal((await archives(s.home)).length,3);const count=await worker(s).inventory();
  assert.equal(count.archiveBytes,await actual(s));assert.equal(count.untrackedBytes,0);
  assert.equal(count.cleanupBytes,count.archiveBytes-count.retainedBytes);
  later(t);await worker(s).backupNow();await assertClean(s);
  assert.equal(await mark(s,a.key,'first'),'A');assert.equal(await mark(s,c.key,'active'),'C');
});

test('S02: a reintroduced reference during cleanup prevents deletion',async t=>{
  const s=await sandbox(t);await write(s,'A');const a=await s.worker.backupNow();
  const old=await stored(s.store,index), read=s.store.openStream.bind(s.store);
  let flipped=false;
  s.store.openStream=async k=>{
    if (k===a.key && JSON.parse(await stored(s.store,index)).key!==a.key){
      await s.store.putObject(index,old);flipped=true;
    }
    return read(k);
  };
  await write(s,'B');await assert.rejects(worker(s,{keep:1}).backupNow(),/index/i);
  assert.ok(flipped);assert.equal(await mark(s,undefined,'active'),'A');
});

test('S02: a damaged replacement during retirement cannot destroy the previous good archive',async t=>{
  const s=await sandbox(t);await write(s,'A');const a=await s.worker.backupNow();
  const read=s.store.openStream.bind(s.store); let hit=false;
  s.store.openStream=async k=>{
    const next=JSON.parse(await stored(s.store,index));
    if(k===a.key && next.key!==a.key){hit=true;await s.store.deleteObject(next.key);}
    return read(k);
  };
  await write(s,'B');await assert.rejects(worker(s,{keep:1}).backupNow(),/archive|missing|backup|replacement/i);
  assert.ok(hit);assert.equal(await mark(s,a.key,'original'),'A');
});

test('S02: a stale but valid pointer after an acknowledged publish is not proof that cleanup is safe',async t=>{
  const s=await sandbox(t);await write(s,'A');const a=await s.worker.backupNow();
  const put=s.store.putObject.bind(s.store);const old=await stored(s.store,index);
  let changed=false;
  s.store.putObject=async(k,...args)=>{
    await put(k,...args);
    if(k===work && JSON.parse(await stored(s.store,index)).key!==a.key){changed=true;await put(index,old);}
  };
  await write(s,'B');await assert.rejects(worker(s).backupNow(),/index/i);
  assert.ok(changed);assert.equal(await mark(s,undefined,'original'),'A');
});


test('S02: operator can audit actual storage including unknowns, pending writes and retention, without starting the service',async t=>{
  const s=await sandbox(t);await write(s,'A');const a=await s.worker.backupNow();
  await write(s,'B');const reset=failIndex(s.store);await assert.rejects(s.worker.backupNow(),/fixture index/);reset();
  const name=prefix+'2001-01-01T00-00-00-000Z-123abc.shb';
  await s.store.putObject(name,Buffer.from('other'));
  const before=await stored(s.store,work);
  const cli=fileURLToPath(new URL('../dist/src/premium/cli.js',import.meta.url));
  const clean=Object.fromEntries(Object.entries(process.env).filter(([k])=>!/^(STRIPE_|SEEDHOST_|DEEPSEEK_|S3_|CLOUD_)/i.test(k)));
  const root=path.join(s.home,'nonexistent');
  const out=spawnSync(process.execPath,[cli,'--root',root,'--host','127.0.0.1','--port','0','--dev-mock','--inventory-data-backups'],{
    timeout:12000,encoding:'utf8',env:{...clean,SEEDHOST_BACKUP_DIR:path.join(s.home,'archive'),SEEDHOST_BACKUP_KEY:s.key}});
  assert.equal(out.status,0,out.stderr);assert.doesNotMatch(out.stdout,/PREMIUM_SERVICE=/);
  const count=JSON.parse(out.stdout);assert.equal(count.listed,true);assert.equal(count.untrackedBytes,5);
  assert.equal(count.retainedBytes,a.bytes);assert.equal(count.cleanupBytes,0);
  assert.equal(count.archiveBytes,await actual(s));assert.equal(count.pendingBytes,count.archiveBytes-5-a.bytes);
  await assert.rejects(fs.stat(root),{code:'ENOENT'});
  assert.deepEqual(await stored(s.store,work),before);
});


test('S02: restart after the final journal write fails settles the published state once, without republishing',async t=>{
  const s=await sandbox(t);await write(s,'A');const a=await s.worker.backupNow();
  await write(s,'B');const put=s.store.putObject.bind(s.store);let interrupted=0;
  s.store.putObject=async(k,...args)=>{
    if(k===work && JSON.parse(await stored(s.store,index)).key!==a.key){interrupted++;throw Error('journal write interrupted');}
    return put(k,...args);
  };
  await assert.rejects(worker(s).backupNow(),/journal/);assert.equal(interrupted,1);
  assert.equal(await mark(s,undefined,'committed'),'B');const published=await stored(s.store,index);
  let journalWrites=0;s.store.putObject=async(k,...args)=>{assert.equal(k,work);journalWrites++;return put(k,...args);};
  const r=await worker(s).backupNow();assert.equal(r.uploaded,false);assert.equal(journalWrites,1);
  await worker(s).backupNow();assert.equal(journalWrites,1);assert.deepEqual(await stored(s.store,index),published);
  await assertClean(s);
});

for (const fault of ['missing', 'truncated']) {
  test(`S01: a ${fault} replacement at index commit is not success even before history fills`, async t => {
    const s = await sandbox(t);
    await write(s, 'A');
    const a = await s.worker.backupNow();
    const put = s.store.putObject.bind(s.store);
    let damaged;
    s.store.putObject = async (k,...args) => {
      await put(k,...args);
      if (k === index && !damaged) {
        damaged = JSON.parse(await stored(s.store,index)).key;
        if (fault === 'missing') await s.store.deleteObject(damaged);
        else await put(damaged, Buffer.from('incomplete'));
      }
    };
    await write(s,'B');
    await assert.rejects(s.worker.backupNow(), /archive|storage|backup/i);
    assert.ok(damaged); assert.notEqual(damaged,a.key);
    assert.equal(await mark(s,undefined,'default'),'A');
    assert.equal(await mark(s,a.key,'earlier'),'A');
    assert.ok((await worker(s).backupNow()).uploaded);
    assert.equal(await mark(s,undefined,'verified'),'B');
    assert.equal(await mark(s,a.key,'before-retry'),'A');
    assert.ok(!JSON.parse(await stored(s.store,index)).history.includes(damaged));
  });
}

test('S01/S02: lost index acknowledgement and missing new payload do not evict a valid history entry on restart', async t => {
  const s = await sandbox(t); await write(s,'A');
  const a = await s.worker.backupNow();
  const put = s.store.putObject.bind(s.store);
  let incomplete;
  s.store.putObject = async (key,...args) => {
    await put(key,...args);
    if (key === index && !incomplete) {
      incomplete = JSON.parse(await stored(s.store,index)).key;
      await s.store.deleteObject(incomplete);
      throw new Error('no acknowledgement');
    }
  };
  await write(s,'B');
  await assert.rejects(s.worker.backupNow(), /no acknowledgement/);
  await s.worker.close();
  const before = await stored(s.store,index);
  await worker(s).inventory();
  assert.deepEqual(await stored(s.store,index),before,'inspection must never republish');
  assert.ok((await worker(s).backupNow()).uploaded);
  assert.equal(await mark(s,undefined,'now'),'B');
  assert.equal(await mark(s,a.key,'previous'),'A');
  assert.ok(!JSON.parse(await stored(s.store,index)).history.includes(incomplete));
});

for (const fault of ['missing','same length','lost reply','provider without revisions']) {
  test(`S01: first index interrupted by ${fault} cannot become a recovery point`, async t=>{
    const s = await sandbox(t);
    await write(s,'first');
    if (fault === 'provider without revisions') s.store.archiveRevision = undefined;
    const put = s.store.putObject.bind(s.store);
    let bad;
    s.store.putObject = async (name,...args)=>{
      await put(name,...args);
      if (name !== index || bad) return;
      bad = JSON.parse(await stored(s.store,index)).key;
      if (fault === 'missing') await s.store.deleteObject(bad);
      else {
        const data = await stored(s.store,bad);
        data[data.length-1] ^= 1;
        await put(bad,data);
      }
      if (fault === 'lost reply') throw Error('lost reply after writing the index');
    };
    await assert.rejects(s.worker.backupNow(),/lost reply|archive|backup/i);
    assert.ok(bad);
    if (fault !== 'lost reply') assert.equal(await stored(s.store,index),null,'unverified first point');
    await assert.rejects(mark(s,undefined,'unusable'));
    const ok=await worker(s).backupNow();
    assert.ok(ok.uploaded);
    assert.deepEqual(JSON.parse(await stored(s.store,index)).history,[ok.key]);
    assert.equal(await mark(s,undefined,'real-restore'),'first');
  });
}
