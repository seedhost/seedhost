import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import fs, { mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import sync from 'node:fs';
import { writeZip } from '../dist/src/core/zip.js';
import { syncBuiltinESMExports } from 'node:module';
import { launcherEnvironment } from '../dist/src/core/launchers.js';
import { PACK_MARKER, markerData, syncLauncherPack, fileHash, unlinkLauncherServer, readLauncherPacks, writeLauncherPacks } from '../dist/src/core/launcher-sync.js';
import { readServerList, withServer } from '../dist/src/core/server-list-file.js';

const digest = bytes => createHash('sha1').update(bytes).digest('hex');
async function fixture(t) {
  const home = await mkdtemp(path.join(process.env.TMPDIR, 'r4-launcher-'));
  t.after(() => rm(home, { recursive: true, force: true, maxRetries: 5 }));
  const host = launcherEnvironment({ platform: 'win32', home, env: { APPDATA: home, LOCALAPPDATA: home }, cores: 8, totalMiB: 16384,
    open: async () => assert.fail('no real launcher'), isRunning: async () => false, fetchJson: async () => assert.fail('no network') });
  const instance = 'Valley', id = randomUUID(), dir = path.join(home, 'ModrinthApp', 'profiles', instance);
  const marker = path.join(dir, PACK_MARKER), list = path.join(dir, 'servers.dat');
  const put = async (file, data) => { await mkdir(path.dirname(file), { recursive: true }); await writeFile(file, data); return file; };
  await put(marker, markerData(id));
  const want = { serverName: 'Valley', address: 'old.invalid', gameVersion: '1.21.1', loader: 'fabric', loaderVersion: '0.16.9', files: [] };
  const pack = { ...want, launcher: 'modrinth', id, serverId: 'world', instance, addedAt: Date.now(), found: true,
    ownsAddress: true, files: {}, signature: 'before', syncedAt: 1, problem: null };
  await put(list, withServer(null, { name: 'Valley', address: want.address }));
  const run = (current = pack) => syncLauncherPack(current, want, 'after', host);
  return { home, host, dir, pack, want, run, put, marker, list };
}

// Delay one real filesystem boundary only. Restore builtins before returning to another case.
async function intercept(module, method, replacement, work) {
  const original = module[method];
  module[method] = replacement(original);
  syncBuiltinESMExports();
  try { return await work(); } finally { module[method] = original; syncBuiltinESMExports(); }
}

for (const action of ['edit', 'new file', 'delete', 'disable', 'turn sync off', 'replace marker']) {
  test(`slow launcher copy preserves a player's change: ${action}`, async t => {
    const { home, dir, pack, want, run, put, marker } = await fixture(t);
    const name = action === 'disable' ? 'mods/valley.jar' : 'config/valley.txt';
    const target = path.join(dir, name), source = await put(path.join(home, 'world', name), 'next');
    want.files.push({ name, path: source });
    if (action !== 'new file') { pack.files[name] = digest('v001'); await put(target, 'v001'); }
    const extra = await put(path.join(dir, 'config/extra.cfg'), 'keep');
    let changed = 0;
    const first = await intercept(fs, 'copyFile', original => async (from,...args) => {
      await original(from,...args);
      if (from !== source) return;
      changed++;
      if (action === 'edit' || action === 'new file') await writeFile(target, 'mine');
      if (action === 'delete') await rm(target);
      if (action === 'disable') await rename(target, target + '.disabled');
      if (action === 'turn sync off') await rm(marker);
      if (action === 'replace marker') await writeFile(marker, markerData(randomUUID()));
    }, () => run());
    assert.equal(changed, 1);
    const present = async () => readFile(target, 'utf8').catch(error => { if (error.code !== 'ENOENT') throw error; return null; });
    const expected = ['delete', 'disable'].includes(action) ? null : ['edit', 'new file'].includes(action) ? 'mine' : 'v001';
    assert.equal(await present(), expected, 'background update undid the manual change');
    assert.equal(await readFile(extra, 'utf8'), 'keep');
    assert.equal(first.pack.signature, null, 'cannot mark an interrupted update complete');
    assert.ok(first.pack.problem);
    assert.notEqual(first.pack.files[name], digest('next'));
    assert.ok(!(await readdir(path.dirname(target))).some(f => f.endsWith('.seedhost-tmp')));
    if (action.includes('marker') || action === 'turn sync off') {
      assert.equal(await run(first.pack), null, 'the user stopped managing this instance');
      return;
    }
    await writeLauncherPacks(home,[first.pack]);
    const [reopened] = await readLauncherPacks(home);
    const retry = await run(reopened);
    assert.equal(retry.pack.problem, null);
    assert.equal(await present(), expected);
    if (action === 'disable') assert.equal(await readFile(target+'.disabled','utf8'), 'next');
  });
}

for (const action of ['edit', 'turn sync off']) {
  test(`retiring a managed file respects ${action} during its final hash`, async t => {
    const { dir, pack, run, put, marker } = await fixture(t);
    const name = 'config/valley.txt', target = await put(path.join(dir, name), 'v001');
    pack.files[name] = digest('v001');
    let triggered = false;
    const outcome = await intercept(sync, 'createReadStream', original => (from,...args) => {
      const stream = original(from,...args);
      if (from === target && !triggered) stream.once('end', () => {
        triggered = true;
        if (action === 'edit') sync.writeFileSync(target, 'mine');
        else sync.unlinkSync(marker);
      });
      return stream;
    }, () => run());
    assert.ok(triggered);
    assert.equal(await readFile(target,'utf8'), action==='edit' ? 'mine' : 'v001');
    assert.equal(outcome.pack.signature,null);
    const next = await run(outcome.pack);
    if (action==='edit') { assert.equal(next.pack.problem,null); assert.equal(await readFile(target,'utf8'),'mine'); }
    else assert.equal(next,null);
  });
}

test('control: busy copying the second file preserves completed progress and a normal retry removes old files', async t => {
  const { home, dir, pack, want, run, put } = await fixture(t);
  for (const name of ['one','two','obsolete']) {
    pack.files[name]=digest('initial'); await put(path.join(dir,name),'initial');
    if (name!=='obsolete') want.files.push({name,path:await put(path.join(home,'world',name),'current')});
  }
  const busy = await intercept(fs,'copyFile', original => async (from,...args) => {
    if (from===want.files[1].path) throw Object.assign(Error('fixture in use'),{code:'EBUSY'});
    return original(from,...args);
  }, () => run());
  assert.equal(busy.pack.signature,null);
  assert.equal(busy.pack.files.one,digest('current'));
  assert.equal(busy.pack.files.two,digest('initial'));
  assert.equal(await readFile(path.join(dir,'obsolete'),'utf8'),'initial');
  const success=await run(busy.pack);
  assert.equal(success.pack.signature,'after');assert.equal(success.pack.problem,null);
  await assert.rejects(readFile(path.join(dir,'obsolete')),{code:'ENOENT'});
  assert.equal(await fileHash(path.join(dir,'two')),digest('current'));
});

for(const choice of ['disable','remove','enable']) {
  test(`a renamed replacement must respect a late ${choice} on the old mod, including retry`,async t=>{
    const {home,dir,pack,want,run}=await fixture(t);
    const before='mods/old.jar', after='mods/new.jar', old=path.join(dir,before), src=path.join(home,'update.jar');
    const jar=(p,version)=>writeZip(p,[{name:'fabric.mod.json',data:Buffer.from(JSON.stringify({schemaVersion:1,id:'valley',environment:'client',version}))}]);
    await mkdir(path.dirname(old));await jar(old,'1.0');await jar(src,'2.0');
    pack.files[before]=await fileHash(old);pack.modIds={[before]:'valley'};
    if(choice==='enable')await rename(old,old+'.disabled');
    want.files=[{name:after,path:src}];
    let changed=false;
    const interrupted=await intercept(fs,'copyFile',original=>async(from,...args)=>{
      await original(from,...args);
      if(from!==src)return;
      changed=true;
      if(choice==='remove')await rm(old);
      if(choice==='disable')await rename(old,old+'.disabled');
      if(choice==='enable')await rename(old+'.disabled',old);
    },()=>run());
    assert.ok(changed);
    assert.deepEqual(await readdir(path.dirname(old)),choice==='remove'?[]:[choice==='disable'?'old.jar.disabled':'old.jar']);
    assert.equal(interrupted.pack.signature,null);
    await writeLauncherPacks(home,[interrupted.pack]);
    const retry=await run((await readLauncherPacks(home))[0]);
    assert.equal(retry.pack.problem,null);
    assert.deepEqual(await readdir(path.dirname(old)),choice==='remove'?[]:[choice==='disable'?'new.jar.disabled':'new.jar']);
  });
}

test('registration rollback tolerates a transient Windows lock, not a full disk', async t => {
  const {home, pack} = await fixture(t);
  const pending = {...pack, id:randomUUID(), instance:'Waiting'};
  const stateFile = path.join(home, 'launcher-packs.json');
  await writeLauncherPacks(home, [pack, pending]);
  let attempts = 0;
  const rollback = code => intercept(fs, 'rename', original => async (from,to) => {
    if (to === stateFile && ++attempts === 1) throw Object.assign(Error(code),{code});
    return original(from,to);
  }, () => writeLauncherPacks(home,[pack]));
  await assert.rejects(rollback('ENOSPC'),{code:'ENOSPC'});
  assert.equal(attempts,1);
  assert.deepEqual(await readLauncherPacks(home),[pack,pending]);
  attempts=0;
  if (process.platform==='win32') {
    await rollback('EBUSY');
    assert.equal(attempts,2);
  } else {
    await assert.rejects(rollback('EBUSY'),{code:'EBUSY'});
    await writeLauncherPacks(home,[pack]);
  }
  assert.deepEqual(await readLauncherPacks(home),[pack]);
  assert.equal((await readdir(home)).filter(name=>name.endsWith('.tmp')).length,0);
});

for (const playerFile of [false,true]) {
  test(`new managed file on a drive without hard links (late player file=${playerFile})`,async t=>{
    const {home,dir,put,want,run}=await fixture(t);
    const name='config/rare.cfg', target=path.join(dir,name);
    want.files=[{name,path:await put(path.join(home,'source'),'preset')}];
    const outcome=await intercept(fs,'link',original=>async(from,to)=>{
      if(to!==target)return original(from,to);
      if(playerFile)await writeFile(to,'my settings');
      throw Object.assign(Error('no hard links'),{code:'ENOTSUP'});
    },()=>run());
    if(playerFile) {
      assert.equal(await readFile(target,'utf8'),'my settings');
      assert.equal(outcome.pack.files[name],undefined);
      assert.equal((await run(outcome.pack)).pack.problem,null);
      assert.equal(await readFile(target,'utf8'),'my settings');
    } else {
      assert.equal(outcome.pack.problem,null);
      assert.equal(await readFile(target,'utf8'),'preset');
      assert.equal(outcome.pack.files[name],digest('preset'));
    }
  });
}

for (const [operation,part] of [['readFile','marker'],['lstat','marker'],['readdir','profiles']]) {
  test(`${operation} temporarily blocked on ${part} must not forget a linked instance`,async t=>{
    const {home,dir,put,want,run,marker}=await fixture(t);
    const name='config/late.txt', target=path.join(dir,name);
    want.files=[{name,path:await put(path.join(home,'source'),'next')}];
    let blocked=false;
    const result=await intercept(fs,operation,original=>async(file,...args)=>{
      if(file===(part==='marker'?marker:path.dirname(dir))){blocked=true;throw Object.assign(Error('fixture lock'),{code:'EBUSY'});}
      return original(file,...args);
    },()=>run().catch(error=>error));
    assert.ok(blocked);
    assert.ok(result,'null would permanently remove the registration');
    assert.ok(result instanceof Error || result.pack.problem);
    await assert.rejects(readFile(target),{code:'ENOENT'});
    const retry=await run(result.pack);
    assert.equal(retry.pack.problem,null);
    assert.equal(await readFile(target,'utf8'),'next');
    await rm(marker);
    assert.equal(await run(retry.pack),null,'really removed marker still disconnects');
  });
}

test('a player deleting an instance during source hashing does not get an empty ghost instance',async t=>{
  const {home,dir,want,put,run}=await fixture(t);
  const source=await put(path.join(home,'new.txt'),'source');
  want.files=[{name:'settings/new.txt',path:source}];
  let deleted=false;
  const attempt=await intercept(sync,'createReadStream',original=>(file,...args)=>{
    const stream=original(file,...args);
    if(file===source&&!deleted)stream.once('end',()=>{sync.rmSync(dir,{recursive:true});deleted=true;});
    return stream;
  },()=>run().catch(e=>e));
  assert.ok(deleted);
  await assert.rejects(fs.lstat(dir),{code:'ENOENT'});
  assert.ok(attempt instanceof Error || !attempt || attempt.pack.problem);
  assert.equal(await run(),null);
});
