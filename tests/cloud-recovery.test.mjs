import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { LocalDiskObjectStore } from '../dist/src/premium/storage.js';
import { PremiumStore } from '../dist/src/premium/store.js';
import * as backup from '../dist/src/premium/data-backup.js';
import { createSnapshot, materializeSnapshot } from '../dist/src/core/snapshots.js';
import { index, sandbox, tierFor, load_, stored, failIndex } from './cloud-recovery-fixture.mjs';

// Copy exactly one archive, no service directory and no live group bucket.
async function isolated(t, sand, object, name) {
  const store = new LocalDiskObjectStore(path.join(sand.home,'blank-'+name));
  await store.putObject(object,await stored(sand.store,object));
  const root = path.join(sand.home,'recovery-'+name);
  await backup.restoreDataBackup({root, store, object, key:sand.key});
  return { ...sand, root, store };
}

async function recover(t, sand, point, rev, name) {
  const blank = await isolated(t,sand,point,name);
  const g = await tierFor(t,blank);
  const state = JSON.parse(await fs.readFile(path.join(g.dir,'cloud-storage.json')));
  assert.ok(state.revisions.some(r => r.id === rev.id));
  assert.equal(await load_(blank,g.tier,g.folder,rev.id,name),rev.text);
  await g.tier.close();
  const again = await tierFor(t,blank);
  await again.tier.evict();
  assert.equal(await load_(blank,again.tier,again.folder,rev.id,name+'-restart'),rev.text);
  await again.tier.close();
  return g;
}

test('S01: history and latest survive one-world quota rotation, index interruption and full purge', async t => {
  const sand = await sandbox(t), one = await tierFor(t,sand);
  const a = await one.park('map A'), first = await sand.worker.backupNow();
  assert.equal((await sand.worker.backupNow()).uploaded,false);
  const restore = failIndex(sand.store);
  const b = await one.park('map B');
  await assert.rejects(sand.worker.backupNow(),/fixture index/);
  restore();
  assert.equal(one.tier.cloudBytes,5);
  assert.equal(await stored(sand.store,a.key),null,'the active tier did not silently gain space');
  assert.equal(JSON.parse(await stored(sand.store,index)).key,first.key);
  await recover(t,sand,first.key,a,'during');
  const last = await sand.worker.backupNow();
  assert.deepEqual(JSON.parse(await stored(sand.store,index)).history,[first.key,last.key]);
  await one.tier.purge();
  assert.equal(await stored(sand.store,b.key),null);
  await recover(t,sand,first.key,a,'history');
  await recover(t,sand,last.key,b,'latest');
});

for (const fault of ['missing','wrong bytes','truncated','interrupted read','bad manifest']) {
  test(`S01: ${fault} cannot replace a working operator recovery point`, async t => {
    const sand = await sandbox(t), one = await tierFor(t,sand);
    const a = await one.park('map A'), first = await sand.worker.backupNow();
    const b = await one.park('map B');
    const stream = sand.store.openStream.bind(sand.store);
    if (fault === 'missing') await sand.store.deleteObject(b.key);
    if (fault === 'wrong bytes') await sand.store.putObject(b.key,Buffer.from('XXXXX'));
    if (fault === 'truncated') await sand.store.putObject(b.key,Buffer.from('map'));
    if (fault === 'interrupted read') sand.store.openStream = async k => {
      if (k === b.key) throw Error('interrupted'); return stream(k);
    };
    const file = path.join(one.folder,'snapshots',b.id+'.json');
    const good = await fs.readFile(file);
    if (fault === 'bad manifest') await fs.writeFile(file,JSON.stringify({ ...b.snap, files:[] }));
    await assert.rejects(sand.worker.backupNow(),/world|manifest|interrupted/i);
    assert.equal(JSON.parse(await stored(sand.store,index)).key,first.key);
    await recover(t,sand,first.key,a,'prior');
    sand.store.openStream = stream;
    await fs.writeFile(file,good);
    await sand.store.putObject(b.key,Buffer.from('map B'));
    const second = await sand.worker.backupNow();
    await recover(t,sand,second.key,b,'repaired');
  });
}

test('S01: configured size ceiling includes evicted bytes; refusal preserves the former archive', async t => {
  const sand = await sandbox(t), one = await tierFor(t,sand,sand.root,1024*1024);
  const a = await one.park('map A'), first = await sand.worker.backupNow();
  await one.park('B'.repeat(800*1024));
  const small = new backup.DataBackups({root:sand.root,paths:['premium.sqlite','cloud'],key:sand.key,
    store:sand.store,keep:2,maxBytes:512*1024});
  sand.closers.push(small);
  await assert.rejects(small.backupNow(),/too large.*previous.*(?:storage|space|retry|copy)/i);
  assert.equal(JSON.parse(await stored(sand.store,index)).key,first.key);
  await recover(t,sand,first.key,a,'bounded');
});

test('S01: ledger ahead of storage queue still requires its own matching objects', async t => {
  const sand = await sandbox(t), one = await tierFor(t,sand);
  const a = await one.park('map A');
  const live = path.join(sand.home,'live');
  await fs.writeFile(path.join(live,'level.dat'),'progress B');
  const b = await createSnapshot(live,one.folder,a.id);
  const db = new DatabaseSync(path.join(one.dir,'ownership.sqlite'));
  db.exec('PRAGMA journal_mode=WAL; CREATE TABLE ownership (id INTEGER PRIMARY KEY, data TEXT NOT NULL)');
  db.prepare('INSERT INTO ownership VALUES (1,?)').run(JSON.stringify({state:'owned',snapshotId:b.id}));
  try {
    const first = await sand.worker.backupNow();
    await fs.rm(path.join(one.folder,'objects',b.files[0].hash));
    await assert.rejects(sand.worker.backupNow(),/world|missing/i);
    const blank = await isolated(t,sand,first.key,'ledger');
    const dir = path.join(blank.root,'cloud/groups/fixture');
    const copy = new DatabaseSync(path.join(dir,'ownership.sqlite'),{readOnly:true});
    let id;
    try { id = JSON.parse(copy.prepare('SELECT data FROM ownership WHERE id=1').get().data).snapshotId; }
    finally { copy.close(); }
    assert.equal(id,b.id);
    const out = path.join(sand.home,'materialized');
    await materializeSnapshot(path.join(dir,'store'),id,out);
    assert.equal(await fs.readFile(path.join(out,'level.dat'),'utf8'),'progress B');
  } finally { db.close(); }
});

for (const remote of [false,true]) {
  test(`S01: standalone ${remote?'provider':'disk'} recovery includes exactly the listed solo objects`, async t => {
    const sand = await sandbox(t);
    const original = new PremiumStore(sand.root); await original.open();
    const username='sample', serverId='c'.repeat(32), snapshotId='d'.repeat(64);
    const objectKey = `users/${username}/worlds/${serverId}/${snapshotId}-${randomUUID()}.shsync`;
    const bytes = Buffer.from('marked solo file: player inventory 43');
    const world = remote ? sand.store : new LocalDiskObjectStore(path.join(sand.root,'objects'));
    await world.putObject(objectKey,bytes); await world.putObject('unrelated',Buffer.from('unrelated'));
    let row;
    try { row = original.insertCloudSnapshot({username,serverId,serverName:'fixture',game:'minecraft',snapshotId,
      objectKey,sizeBytes:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex'),encrypted:false,note:null}); }
    finally { original.close(); }
    const point = await sand.worker.backupNow();
    await world.deleteObject(objectKey);
    const blank = await isolated(t,sand,point.key,'solo');
    const reopened = new PremiumStore(blank.root); await reopened.open();
    try {
      const r = reopened.getCloudSnapshot(username,row.id);
      assert.equal(r.snapshotId,snapshotId); assert.equal(reopened.getCloudSyncUsageBytes(username),bytes.length);
      const local = new LocalDiskObjectStore(path.join(blank.root,'objects'));
      assert.deepEqual(await local.getObject(r.objectKey),bytes);
      assert.equal(await local.getObject('unrelated'),null);
      assert.deepEqual((await backup.verifyRestoredWorlds(blank.root,local)).missing,[]);
      await local.putObject(r.objectKey,Buffer.from('wrong'));
      assert.equal((await backup.verifyRestoredWorlds(blank.root,local)).missing.length,1);
    } finally { reopened.close(); }
    await assert.rejects(sand.worker.backupNow(),/world|missing/i);
    assert.equal(JSON.parse(await stored(sand.store,index)).key,point.key);
  });
}

test('S01: archive a recovered group again when its old tier no longer exists', async t => {
  const sand=await sandbox(t), g=await tierFor(t,sand);
  const a=await g.park('map A'), point=await sand.worker.backupNow();
  const blank=await isolated(t,sand,point.key,'first');
  const worker=new backup.DataBackups({root:blank.root,store:blank.store,key:sand.key,paths:['premium.sqlite','cloud']});
  sand.closers.push(worker);
  const second=await worker.backupNow();
  assert.ok(second.uploaded);
  await recover(t,blank,second.key,a,'next');
});

test('S01: CLI holds recovered groups until ownership review, even when every byte matches', async t => {
  const sand=await sandbox(t), g=await tierFor(t,sand);
  const a=await g.park('map A'); await sand.worker.backupNow();
  await g.tier.purge();
  const root=path.join(sand.home,'cli'), cli=fileURLToPath(new URL('../dist/src/premium/cli.js',import.meta.url));
  const clean=Object.fromEntries(Object.entries(process.env).filter(([k])=>!/^(STRIPE_|SEEDHOST_|DEEPSEEK_|S3_|CLOUD_)/i.test(k)));
  const invoke=(...args)=>spawnSync(process.execPath,[cli,'--root',root,'--host','127.0.0.1','--port','0','--dev-mock',...args],{
    timeout:12000,encoding:'utf8',env:{...clean,SEEDHOST_BACKUP_DIR:path.join(sand.home,'archive'),SEEDHOST_BACKUP_KEY:sand.key}});
  const restored=invoke('--restore-data-backup');
  assert.equal(restored.status,0,restored.stderr);assert.match(restored.stdout,/ownership/i);
  const verify=invoke('--verify-restored-worlds');assert.equal(verify.status,0,verify.stderr);
  assert.match(verify.stdout,/1 of 1/);
  const blocked=invoke();assert.equal(blocked.status,1);assert.match(blocked.stderr,/ownership/i);
  assert.doesNotMatch(blocked.stdout,/PREMIUM_SERVICE=/);
  await fs.truncate(path.join(root,'cloud/groups/fixture/store/objects',a.snap.files[0].hash),1);
  const missing=invoke('--verify-restored-worlds');assert.equal(missing.status,1);assert.match(missing.stderr,/not recovered/i);
});
