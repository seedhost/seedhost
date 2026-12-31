import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import fs, { mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { launcherEnvironment } from '../dist/src/core/launchers.js';
import { PACK_MARKER, markerData, syncLauncherPack, reconcileLauncherList, unlinkLauncherServer } from '../dist/src/core/launcher-sync.js';
import { readServerList, withServer } from '../dist/src/core/server-list-file.js';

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

for (const action of ['update','unlink','repair']) {
  test(`removing the instance marker cancels a staged list ${action}`,async t=>{
    const { host,pack,want,run,marker,list }=await fixture(t);
    const before=await readFile(list);
    want.address='next.invalid';
    if (action==='repair') {
      pack.importedEntry={name:pack.serverName,address:pack.address};
      pack.address=want.address;
    }
    const work=()=>action==='unlink'?unlinkLauncherServer(pack,host):action==='repair'?reconcileLauncherList(pack,host):run();
    let stopped=false;
    const result=await intercept(fs,'writeFile', original=>async(file,...args)=>{
      await original(file,...args);
      if (file.startsWith(list+'.')) { await rm(marker); stopped=true; }
    },()=>work().catch(e=>e));
    assert.ok(stopped);
    assert.ok(before.equals(await readFile(list)), 'do not update the disconnected instance');
    assert.ok(result instanceof Error || result===false || result?.pack?.problem);
    await writeFile(marker,markerData(pack.id));
    await work();
    const entries=readServerList(await readFile(list));
    assert.deepEqual(entries.map(row=>row.ip),action==='unlink'?[]:['next.invalid']);
  });
}

for (const fault of [false,true]) {
  test(`a player editing the generated list during publication is not erased by rollback, fault=${fault}`,async t=>{
    const {home,pack,want,dir,list,run}=await fixture(t);
    const generated=path.join(home,'ModrinthApp/synced-options/servers/generated','local_'+randomUUID(),'servers.dat');
    await mkdir(path.dirname(generated),{recursive:true});await fs.link(list,generated);
    want.address='next.invalid';
    let edited=false;
    const out=await intercept(fs,'rename',original=>async(from,to)=>{
      if (fault && to===list) throw Object.assign(Error('synthetic primary busy'),{code:'EBUSY'});
      await original(from,to);
      if (to===generated && from.endsWith('.link')) {
        const next=withServer(await readFile(generated),{name:'Player row',address:'player.invalid'});
        await writeFile(generated,next);edited=true;
      }
    },()=>run());
    assert.ok(edited);
    const rows=async file=>readServerList(await readFile(file)).map(row=>row.ip);
    assert.ok((await rows(generated)).includes('player.invalid'),'generated list was rolled back over a later player edit');
    if(fault){
      assert.ok(out.pack.problem);assert.equal(out.pack.signature,null);
      assert.deepEqual(await rows(list),['old.invalid']);
      const retry=await run(out.pack);
      assert.ok(retry.pack.problem,'disconnected list must not be reported synced');
      assert.ok((await rows(generated)).includes('player.invalid'));
      assert.ok((await readdir(dir)).some(n=>n.endsWith('.old')));
    } else {
      assert.equal(out.pack.problem,null);
      assert.deepEqual(await rows(list),await rows(generated));
    }
  });
}

test('a launcher replacing its generated file while the list is being prepared cannot result in false success',async t=>{
  const { home,want,list,run }=await fixture(t);
  const generated=path.join(home,'ModrinthApp/synced-options/servers/generated','local_'+randomUUID(),'servers.dat');
  await mkdir(path.dirname(generated),{recursive:true});await fs.link(list,generated);
  want.address='next.invalid';
  const independent=withServer(null,{name:'Player list',address:'mine.invalid'});
  const attempt=await intercept(fs,'rename',original=>async(from,to)=>{
    await original(from,to);
    if(to===generated && from.endsWith('.link')){
      await writeFile(generated+'.new',independent);
      await original(generated+'.new',generated);
    }
  },()=>run());
  assert.ok(independent.equals(await readFile(generated)));
  assert.ok(attempt.pack.problem,'a replaced mirror is disconnected, not synced');
  assert.equal(attempt.pack.signature,null);
  assert.ok((await run(attempt.pack)).pack.problem);
  assert.ok(independent.equals(await readFile(generated)));
});

for (const action of ['replace','delete']) {
  test(`Modrinth: ${action} primary during generated rename must not detach silently on retry`,async t=>{
    const {home,list,want,run,dir}=await fixture(t);
    const generated=path.join(home,'ModrinthApp/synced-options/servers/generated','local_'+randomUUID(),'servers.dat');
    await mkdir(path.dirname(generated),{recursive:true});await fs.link(list,generated);
    want.address='next.invalid';
    const independent=withServer(null,{name:'Personal',address:'mine.invalid'});
    const outcome=await intercept(fs,'rename',original=>async(from,to)=>{
      await original(from,to);
      if(to===generated && from.endsWith('.link')) {
        if(action==='delete')await rm(list);
        else {await writeFile(list+'.new',independent);await original(list+'.new',list);}
      }
    },()=>run());
    assert.ok(outcome.pack.problem);
    assert.equal(outcome.pack.signature,null);
    const retry=await run(outcome.pack);
    assert.ok(retry.pack.problem,'a disconnected list must not silently be considered synced');
    assert.equal(retry.pack.signature,null);
    if(action==='delete')await assert.rejects(readFile(list),{code:'ENOENT'});
    else assert.ok((await readFile(list)).equals(independent));
    assert.ok((await readdir(dir)).some(item=>item.endsWith('.old')));
  });
}
