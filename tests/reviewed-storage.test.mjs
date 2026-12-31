import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
const core = name => import(pathToFileURL(path.resolve(`dist/src/core/${name}.js`)));
const { SeedHostApplication } = await core('application');
const { createIdentity } = await core('peer-transport');
async function put(file, bytes) {
  await fs.mkdir(path.dirname(file), {recursive:true});
  await fs.writeFile(file, bytes);
  return file;
}
const exists = file => fs.lstat(file).then(() => true, error => { if (error.code === 'ENOENT') return false; throw error; });
const redirect = (target, link) => fs.symlink(target, link, process.platform === 'win32' ? 'junction' : 'dir');

async function cleanup(t) {
  const root = await fs.mkdtemp(path.join(process.env.TMPDIR,'r6a4-clean-'));
  const profile = path.join(root,'profile'), outside = path.join(root,'player files');
  await fs.mkdir(outside);
  const app = new SeedHostApplication(profile, await createIdentity(), {appVersion:'2.3.4', groupHandbackCheckMs:0, groupDisbandCheckMs:0});
  await app.open(); clearInterval(app.scheduleTimer);
  t.after(async () => { await app.close(); await fs.rm(root,{recursive:true,force:true,maxRetries:5}); });
  return { app, root, profile, outside };
}

for (const mutation of ['parent redirect','new directory','replacement','shared','new child','unchanged']) {
  test(`Free up space after plan: ${mutation}`, async t => {
    const { app, profile, outside } = await cleanup(t);
    const runtime = mutation === 'new child';
    const category = runtime ? 'java-runtimes' : 'startup-cache';
    const base = path.join(profile, runtime ? 'runtimes' : 'aot-cache');
    const tail = runtime ? 'java-old/bin/java' : 'mc-abc.aot';
    const file = await put(path.join(base,tail),'disposable');
    const preview = (await app.scanStorage({scope:'app'})).categories.find(item => item.id === category);
    assert.equal(preview.bytes,10);
    const original = app.storagePlan.bind(app);
    let kept = file, wanted = 'manual-123';
    t.mock.method(app,'storagePlan',async scope => {
      const plan = await original(scope);
      if (mutation === 'parent redirect') {
        kept = await put(path.join(outside,tail),wanted);
        await fs.rename(base,base+'-old'); await redirect(outside,base);
      } else if (mutation === 'new directory') {
        await fs.rename(file,file+'.old'); kept = await put(path.join(file,'keep.txt'),wanted);
      } else if (mutation === 'replacement') {
        await fs.rename(file,file+'.old'); await put(file,wanted);
      } else if (mutation === 'shared') {
        await fs.link(file,path.join(outside,'keep')); wanted = 'disposable';
      } else if (runtime) kept = await put(path.join(base,'java-old','notes.txt'),wanted);
      return plan;
    });
    const result = await app.freeUpSpace({scope:'app',categories:[category]});
    const bytes = await fs.readFile(kept,'utf8').catch(e=>e.code);
    t.diagnostic(`preview=${preview.bytes} freed=${result.freedBytes} now=${bytes}`);
    const unchanged = mutation === 'unchanged';
    assert.equal(bytes, unchanged ? 'ENOENT' : wanted);
    assert.equal(result.freedBytes,unchanged ? 10 : 0);
  });
}

for (const change of ['directory','fresh cache','another runtime','unchanged']) {
  test(`Manual file between preview and confirm: ${change}`, async t=>{
    const {app,profile}=await cleanup(t);
    const java=change==='another runtime', id=java?'java-runtimes':'startup-cache';
    const original=await put(path.join(profile,java?'runtimes/v1/bin/java':'aot-cache/mc-dad.aot'),'old cache');
    const preview=(await app.scanStorage({scope:'app'})).categories.find(entry=>entry.id===id);
    assert.equal(preview.bytes,9);
    let keep;
    if(change==='directory') {
      await fs.rename(original,original+'.old');
      keep=await put(path.join(original,'player-notes.txt'),'private notes');
    } else if(java) keep=await put(path.join(profile,'runtimes/maintenance/notes.txt'),'private notes');
    else if(change==='fresh cache') keep=await put(path.join(profile,'aot-cache/mc-cafeface.aot'),'private notes');
    const outcome=await app.freeUpSpace({scope:'app',categories:[id]});
    const current=keep?await fs.readFile(keep,'utf8').catch(e=>e.code):await exists(original);
    t.diagnostic(`preview=${preview.bytes} actual=${outcome.freedBytes} now=${current}`);
    if(keep)assert.equal(current,'private notes');else {assert.equal(current,false);assert.equal(outcome.freedBytes,9);}
    assert.ok(outcome.freedBytes<=preview.bytes);
  });
}

for (const change of ['different scan', 'same-size file', 'other category', 'repeat']) {
  test(`Review space applies only the selected inventory: ${change}`, async t => {
    const { app, profile } = await cleanup(t);
    const file = await put(path.join(profile, 'aot-cache', 'mc-aaa.aot'), 'first');
    const saved = await fs.stat(file);
    const scan = await app.scanStorage({scope:'app'});
    const request = {scope:'app', categories:['startup-cache'], review:scan.review};
    if (change === 'repeat') assert.equal((await app.freeUpSpace(request)).freedBytes, 5);
    if (change === 'different scan') await app.scanStorage({scope:'app'});
    if (change === 'same-size file' || change === 'repeat') {
      if (await exists(file)) await fs.rename(file, file + '.held');
      await put(file, 'later'); await fs.utimes(file, saved.atime, saved.mtime);
    }
    if (change === 'other category') await put(path.join(profile,'runtimes','extra','bin','java'),'added');
    const result = await app.freeUpSpace(request);
    t.diagnostic(`closed scope=${change} preview=5 freed=${result.freedBytes}, changed=${result.changed}`);
    if (change === 'other category') {
      assert.equal(await exists(file),false);assert.equal(result.freedBytes,5);
    } else {
      assert.equal(await exists(file),true);assert.equal(result.freedBytes,0);assert.equal(result.changed,true);
      const next=await app.scanStorage({scope:'app'});
      assert.notEqual(next.review,scan.review);
      assert.equal((await app.freeUpSpace({...request,review:next.review})).freedBytes,5);
    }
  });
}

test('a preexisting folder named as an old log or a startup file is not an archive', async t => {
  const { app, root, profile } = await cleanup(t);
  const source = path.join(root, 'profile-source');
  await put(path.join(source, 'level.dat'), 'map');
  await app.importExisting(source, true);
  const folders = [path.join(profile, 'aot-cache', 'mc-bc.aot'), path.join(app.activeServer().serverDir, 'logs', 'yesterday.log.gz'),
    path.join(profile, 'runtimes', 'personal')];
  const marks=[];
  for (const folder of folders) marks.push(await put(path.join(folder, 'notes.txt'), 'mine'));
  const scan = await app.scanStorage({scope:'app'});
  const result = await app.freeUpSpace({scope:'app', review:scan.review, categories:['startup-cache','old-logs','java-runtimes']});
  assert.equal(result.freedBytes,0);
  for (const mark of marks) assert.equal(await fs.readFile(mark,'utf8'),'mine');
});

test('Clear cache retains the recovery folder named by an interrupted mod rollback', async t=>{
  const {profile,app}=await cleanup(t);
  const folder=path.join(profile,'mod-downloads','before-change-2abDef');
  const files=[await put(path.join(folder,'server','manual.jar'),'last good bytes'),await put(path.join(folder,'manifest.json'),'saved data')];
  const cache=await put(path.join(profile,'mod-downloads','old-download','client.jar'),'not needed');
  for (const p of [...files,cache,path.dirname(files[0]),path.dirname(cache),folder]) await fs.utimes(p,20,20);
  const scan=await app.scanStorage({scope:'app'});
  const result=await app.freeUpSpace({scope:'app',categories:['mod-downloads'],review:scan.review});
  assert.equal(await fs.readFile(files[0],'utf8'),'last good bytes');
  assert.equal(await exists(cache),false);
  assert.equal(result.freedBytes,10);
});

for (const change of ['new object after confirmation', 'different world', 'normal']) {
  test(`Cleanup stays within reviewed objects: ${change}`, async t => {
    const {app,root}=await cleanup(t);
    const world=async name=>{
      const source=path.join(root,name);await put(path.join(source,'level.dat'),name);
      await app.importExisting(source,true);return app.activeServer();
    };
    const other=await world('Idle'); const first=await world('Mine');
    const orphan=async (store,mark)=>{
      const file=await put(path.join(store,'objects',mark.repeat(64)),'discard');
      await fs.utimes(file,10,10); return file;
    };
    const reviewed=await orphan(first.storeDir,'a');
    const keep=await put(path.join(other.serverDir,'logs','other.log.gz'),'personal');
    const scan=await app.scanStorage({scope:'world'});
    assert.equal(scan.categories.find(x=>x.id==='unused-store').bytes,7);
    let added;
    if (change==='different world') await app.selectServer(other.id);
    if (change==='new object after confirmation') {
      const build=app.storagePlan.bind(app);
      t.mock.method(app,'storagePlan',async scope=>{
        const result=await build(scope);added=await orphan(first.storeDir,'c');return result;
      });
    }
    const result=await app.freeUpSpace({scope:'world',review:scan.review,categories:['unused-store','old-logs']});
    assert.equal(await exists(keep),true);
    if (added) assert.equal(await exists(added),true);
    assert.equal(await exists(reviewed),change==='different world');
    assert.equal(result.freedBytes,change==='different world'?0:7);
  });
}
