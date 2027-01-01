import path from 'node:path';
import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { randomBytes } from 'node:crypto';
import { LocalDiskObjectStore } from '../dist/src/premium/storage.js';
import { DataBackups, restoreDataBackup } from '../dist/src/premium/data-backup.js';
import { PremiumStore } from '../dist/src/premium/store.js';
import { GroupStorage } from '../dist/src/cloud/group-storage.js';
import { createSnapshot, materializeSnapshot } from '../dist/src/core/snapshots.js';

const index = 'backups/server-data/latest.json';
const sandbox = async t => {
  const home = await fs.mkdtemp(path.join(tmpdir(), 'cloud-recovery-'));
  const root = path.join(home, 'service'), dest = path.join(home, 'restored');
  const schema=new PremiumStore(root);await schema.open();schema.close();
  const store = new LocalDiskObjectStore(path.join(home, 'archive'));
  const key = randomBytes(32).toString('hex');
  const worker = new DataBackups({root, paths:['premium.sqlite','cloud'], store, key, keep:2});
  const closers = [worker];
  t.after(async()=>{for (const c of closers) await c.close();await fs.rm(home,{recursive:true,force:true,maxRetries:5});});
  const restore = async (name,object) => {
    const r = path.join(dest, name);
    const info = await restoreDataBackup({root:r,store,key,object});
    return {r,files:info.files};
  };
  return {home,root,store,worker,closers,restore,key};
};


const archives = async home => (await fs.readdir(path.join(home,'archive/backups/server-data'))).filter(n=>n.endsWith('.shb')).sort();
const stored = (store, key) => store.getObject(key);
async function tierFor(t, sand, base = sand.root, quota = 5, retryMs = 30) {
  const dir = path.join(base,'cloud/groups/fixture');
  const tier = new GroupStorage({dir,prefix:'groups/fixture/',objectStore:sand.store,quota:()=>quota,retryMs});
  const folder = path.join(dir,'store'); sand.closers.push(tier); await tier.open(folder);
  const live = path.join(sand.home,'live'); await fs.mkdir(live,{recursive:true});
  const park = async text => {
    await fs.writeFile(path.join(live,'level.dat'),text);
    const snap = await createSnapshot(live,folder,null);
    await tier.ensure(snap.id); await tier.flush(4000); await tier.evict();
    return {id:snap.id,text,key:'groups/fixture/objects/'+snap.files[0].hash,snap};
  };
  return {tier,folder,park,dir};
}
async function load_(sand, tier, folder, id, label) {
  const release = await tier.hydrate(folder,id);
  try {
    const out = path.join(sand.home,'out',label);
    await materializeSnapshot(folder,id,out);
    return await fs.readFile(path.join(out,'level.dat'),'utf8');
  } finally { release(); }
}
const until = async check => { for (let i=0;i<300;i++) { if (await check()) return; await new Promise(r=>setTimeout(r,10)); } throw new Error('condition was not reached'); };
const failIndex = (store, when = 'before') => {
  const put = store.putObject.bind(store);
  store.putObject = async (key,...args) => {
    if (key !== index) return put(key,...args);
    if (when === 'after') await put(key,...args);
    throw Error('fixture index '+when);
  };
  return () => { store.putObject = put; };
};

export { index, sandbox, archives, stored, tierFor, load_, until, failIndex };
