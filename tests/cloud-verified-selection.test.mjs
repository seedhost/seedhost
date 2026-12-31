import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { pathToFileURL, fileURLToPath } from 'node:url';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
const load = name => import(pathToFileURL(path.resolve(`dist/src/core/${name}.js`)));
const { PremiumClient } = await load('premium-client');
const { createSnapshot, materializeSnapshot } = await load('snapshots');
const { uploadServerSnapshotToCloud, downloadCloudSnapshotToFolder } = await load('cloud-sync');
const { SeedHostApplication } = await load('application');
const { loadIdentity } = await load('identity-store');
const vault = { encrypt: text => Buffer.from(text), decrypt: data => data.toString() };
const main = await fs.readFile('dist/apps/desktop/main.js','utf8');
function ipc(backend,premiumClient,method,p){
  const code = main.split(`case '${method}':`)[1].split('case ')[0];
  const args = { backend,premiumClient,p,path,os,mkdtemp:fs.mkdtemp,rm:fs.rm,uploadServerSnapshotToCloud,downloadCloudSnapshotToFolder };
  return new (async()=>{}).constructor(...Object.keys(args),code)(...Object.values(args));
}
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const timeout = { timeout: 30000 };
function pause() {
  const arrived = Promise.withResolvers(), go = Promise.withResolvers();
  return { wait: async () => { arrived.resolve(); await go.promise; }, started: arrived.promise, release: go.resolve };
}

// No external service, credentials or billing. This small HTTP stand-in persists ordinary
// synthetic backup bytes across reconnects. Its identity labels are local fixture names.
async function setup(t) {
  const root = await fs.mkdtemp(path.join(process.env.TMPDIR, 'r5-cloud-'));
  const storeDir = path.join(root, 'store'), source = path.join(root, 'source');
  const state = { owner: 'alder', records: [], received: 0, beforeReply: null, directory: null, receipt: 'ok', download: 'ok' };
  const service = createServer(async (req, res) => {
    const reply = data => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(data)); };
    const owner = req.url === '/v1/auth/session' ? state.owner : req.headers.authorization === 'Bearer fixture-birch' ? 'birch' : 'alder';
    const chunks = [];
    for await (const b of req) chunks.push(b);
    if (req.url === '/v1/auth/session') return reply({ token: 'fixture-'+owner, subscription: { username: owner } });
    if (req.url === '/v1/cloud-sync/snapshots' && req.method === 'POST') {
      const headers = req.headers, bytes = Buffer.concat(chunks);
      state.received++;
      const row = { id: state.received.toString(16).padStart(32,'0'), username: owner,
        serverId: headers['x-seedhost-server-id'], serverName: decodeURIComponent(headers['x-seedhost-server-name']),
        snapshotId: headers['x-seedhost-snapshot-id'], game: headers['x-seedhost-game'], encrypted: true,
        sizeBytes: bytes.length, sha256: digest(bytes), note: null, createdAt: Date.now() };
      if (state.receipt === 'offline') { res.destroy(); return; }
      state.records.push({ row, bytes });
      await state.beforeReply?.();
      res.statusCode = 201;
      if (state.receipt === 'cut') return res.end('{');
      const snapshot = { ...row };
      if (state.receipt === 'wrong revision') snapshot.snapshotId = 'b'.repeat(64);
      if (state.receipt === 'wrong world') snapshot.serverId = 'b'.repeat(32);
      if (state.receipt === 'size') snapshot.sizeBytes++;
      if (state.receipt === 'wrong digest') snapshot.sha256 = 'd'.repeat(64);
      return reply({ snapshot, usedBytes: bytes.length, quotaBytes: 1000000 });
    }
    const rows = state.records.filter(({ row }) => row.username === owner);
    if (req.url === '/v1/cloud-sync/snapshots') {
      await state.beforeList?.();
      if (state.list === 'cut') return res.end('{');
      const snapshots = state.list === 'omitted' ? [] : rows.map(r => r.row);
      if (state.list === 'mixed') snapshots.push({ ...snapshots[0], id: 'd'.repeat(32), username: 'birch' });
      return reply({ snapshots, entitled: true, quotaBytes: 1000000, usedBytes: 0 });
    }
    if (req.method === 'DELETE') {
      const row = rows.find(r => req.url === `/v1/cloud-sync/snapshots/${r.row.id}`);
      if (!row) { res.statusCode = 404; return reply({ error: 'Not present' }); }
      if (state.deletion !== 'refused') state.records.splice(state.records.indexOf(row),1);
      await state.beforeDelete?.();
      if (state.deletion === 'cut') return res.end('{');
      return reply({ deleted: state.deletion !== 'refused', usedBytes: 0 });
    }
    const saved = state.substitute ?? rows.find(({ row }) => req.url === `/v1/cloud-sync/snapshots/${row.id}/download`);
    if (!saved) { res.statusCode = 404; return reply({ error: 'Not present' }); }
    const { row, bytes } = saved;
    res.writeHead(200, { 'x-seedhost-encrypted': '1', 'x-seedhost-game': row.game,
      'x-seedhost-sha256': row.sha256, 'content-length': bytes.length });
    res.write(bytes.subarray(0, 8));
    await state.duringDownload?.();
    if (state.download === 'cut') res.destroy(); else res.end(bytes.subarray(8));
  });
  await new Promise(resolve => service.listen(0,'127.0.0.1', resolve));
  t.after(async () => {
    service.closeAllConnections(); await new Promise(resolve => service.close(resolve));
    await fs.rm(root, { recursive: true, force: true, maxRetries: 5 });
  });
  const baseUrl = `http://127.0.0.1:${service.address().port}`;
  const open = () => new PremiumClient(path.join(root, 'profile'), { baseUrl, directoryUser: async () => {
    const owner = state.owner; await state.directory?.(); return owner;
  } });
  const client = open();
  const enter = async name => {
    state.owner = name;
    await client.beginDirectoryLogin(name);
    await client.signInWithTicket('fixture', name);
  };
  await enter(state.owner);
  await fs.mkdir(source);
  const marker = 'alder:first revision';
  await fs.writeFile(path.join(source, 'marker.dat'), marker);
  const { id: snapshotId } = await createSnapshot(source, storeDir);
  const options = { client, storeDir, snapshotId, serverId: 'a'.repeat(32), serverName: 'Quiet Wood', game: 'minecraft' };
  const upload = (account, instance = client) => uploadServerSnapshotToCloud({ ...options, client: instance, account });
  const verify = async (snapshot, dest = 'readback') => {
    const reopened = open();
    const list = await reopened.listCloudSnapshots();
    assert.equal(list.snapshots.find(s => s.id === snapshot.id)?.snapshotId, snapshotId);
    const destinationDir = path.join(root, dest);
    const restored = await downloadCloudSnapshotToFolder({ client: reopened, cloudSnapshotId: snapshot.id, destinationDir });
    assert.equal(restored.fileCount, 1);
    assert.equal(await fs.readFile(path.join(destinationDir, 'marker.dat'),'utf8'), marker);
  };
  return { state, root, client, open, enter, upload, verify };
}

async function library(t) {
  const f=await setup(t);
  const root=await fs.mkdtemp(path.join(process.env.TMPDIR,'r5-library-'));
  const profile=path.join(root,'app');
  let app;
  const restart=async()=>{
    await app?.close();
    app=new SeedHostApplication(profile,await loadIdentity(profile,vault),{groupHandbackCheckMs:0});
    await app.open();
    app.planImport=async()=>{ throw Error('fixture no launcher'); };
    return app;
  };
  t.after(async()=>{await app?.close();await fs.rm(root,{recursive:true,force:true,maxRetries:5});});
  await restart();
  const add=async name=>{
    const source=path.join(root,name);
    await fs.mkdir(path.join(source,'world'),{recursive:true});
    await fs.writeFile(path.join(source,'world','level.dat'),name+' first');
    await fs.writeFile(path.join(source,'server.properties'),'server-port=0\n');
    await app.importExisting(source,true);
    return app.activeServer();
  };
  const A=await add('A');
  await fs.writeFile(path.join(A.serverDir,'world','level.dat'),'A saved');
  const send=()=>ipc(app,f.client,'cloudSyncUpload',{serverId:A.id,username:'alder'});
  const backup=(await send()).snapshot;
  const B=await add('B');
  const b=(await ipc(app,f.client,'cloudSyncUpload',{serverId:B.id,username:'alder'})).snapshot;
  const original=async()=>{
    assert.equal(await marker(A.serverDir),'A saved');assert.equal(await marker(B.serverDir),'B first');
    assert.equal(await marker(path.join(root,'A')),'A first');
  };
  return {...f,root,profile,app,A,B,backup,b,original,restart,send,
    close:async()=>{await app.close();app=null;},
    restore:()=>ipc(app,f.client,'cloudSyncRestore',{cloudSnapshotId:backup.id})};
}
const marker=dir=>fs.readFile(path.join(dir,'world','level.dat'),'utf8');
for (const mode of ['wrong valid archive','record disappeared','A-B-A in staging','stable']) {
  test('compiled cloud restore: '+mode, timeout, async t=>{
    const f=await library(t);
    if(mode==='wrong valid archive') f.state.substitute=f.state.records.find(s=>s.row.id===f.b.id);
    if(mode==='record disappeared') f.state.list='omitted';
    if(mode==='A-B-A in staging') f.state.beforeList=async()=>{await f.enter('birch');await f.enter('alder');};
    const outcome=await f.restore().catch(error=>error);
    f.state.beforeList=null;f.state.substitute=null;f.state.list='ok';
    const again=await f.restart();
    const saved=again.saved.servers.find(row=>row.id===outcome.serverId);
    t.diagnostic(JSON.stringify({mode,receipt:outcome.detail||outcome.message,reopened:again.saved.servers.length,selected:again.activeServer().id===f.B.id?'B':'new',name:saved?.name,actual:saved&&await marker(saved.serverDir)}));
    await f.original();
    if(mode==='stable') {assert.equal(outcome.restored,true);assert.equal(await marker(saved.serverDir),'A saved');}
    else {
      assert.ok(outcome instanceof Error);assert.equal(again.saved.servers.length,2);assert.equal(again.activeServer().id,f.B.id);
      assert.equal((await f.restore()).restored,true);assert.equal(await marker(again.activeServer().serverDir),'A saved');
    }
  });
}
for (const mode of ['ABA during lookup','ABA during snapshot','switch','stable']) {
  test('compiled cloud upload: '+mode,timeout,async t=>{
    const f=await library(t);
    await f.app.selectServer(f.A.id);
    const point=mode==='ABA during snapshot'?'createSnapshot':'getState';
    const read=f.app[point].bind(f.app);
    let fired=false;
    t.mock.method(f.app,point,async(...args)=>{
      const value=await read(...args);
      if(mode!=='stable') {fired=true;await f.enter('birch');if(mode!=='switch')await f.enter('alder');}
      return value;
    },{times:1});
    const count=f.state.received;
    const outcome=await f.send().catch(error=>error);
    await f.restart();await f.original();
    t.diagnostic(JSON.stringify({mode,fired,receipt:outcome.message||'success',posts:f.state.received-count}));
    if(mode==='stable') assert.equal(outcome.snapshot.serverId,f.A.id);
    else {assert.ok(fired);assert.equal(f.state.received,count);assert.ok(outcome instanceof Error);}
  });
}

for(const fault of ['interrupted damage','interrupted account','stable']) for(const step of ['state.json','state.last-good.json']) {
  test(`restart at ${step} with ${fault}`,timeout,async t=>{
    const f=await library(t);
    const staging=path.join(f.root,'staging');
    await downloadCloudSnapshotToFolder({client:f.client,cloudSnapshotId:f.backup.id,destinationDir:staging});
    assert.equal(await marker(staging),'A saved');
    await f.close();
    const child=fileURLToPath(new URL('cloud-restart-fixture.mjs',import.meta.url));
    const worker=spawnSync(process.execPath,[child,f.root,step,fault],{encoding:'utf8',timeout:15000,windowsHide:true});
    assert.equal(worker.status,73,worker.stderr || String(worker.error));
    const again=await f.restart();await f.original();
    const current=again.activeServer(), view=await again.getState();
    const published=current.id!==f.B.id;
    const actual=await marker(current.serverDir);
    let snapshot;
    if(published){
      const restored=path.join(f.root,'materialized');
      await materializeSnapshot(current.storeDir,current.snapshotId,restored);
      snapshot=await marker(restored);
    }
    const ownership=view.server?.ownership?.state;
    t.diagnostic(JSON.stringify({step,fault,worker:worker.status,published,ownership,reopened:view.servers.length,actual,snapshot}));
    if(published){
      assert.equal(snapshot,'A saved');
      if(ownership==='owned')assert.equal(actual,snapshot,'a damaged restored world must not silently reopen as owned after interrupted publication');
    }else assert.equal(actual,'B first');
    if (fault !== 'stable') {
      assert.equal(current.id, f.B.id);
      const retry = await f.restore();
      assert.equal(retry.restored, true);
      assert.equal(await marker(again.activeServer().serverDir), 'A saved');
      assert.equal(again.saved.servers.length, 3);
    }
  });
}
for (const mode of ['managed damage','switch at final rename','local identity before notification','stable']) {
  test('no process exit; final publication '+mode,timeout,async t=>{
    const f=await library(t);
    const rename=fs.rename;
    let fired=false;
    fs.rename=async (from,to)=>{
      if(!fired&&to===path.join(f.profile,'state.last-good.json')) {
        const next=JSON.parse(await fs.readFile(from,'utf8'));
        if(next.servers.length===3){
          fired=true;
          if(mode==='managed damage')await fs.writeFile(path.join(next.servers.at(-1).serverDir,'world','level.dat'),'X wrong');
          if(mode==='switch at final rename')await f.enter('birch');
          if(mode==='local identity before notification')f.state.owner='birch';
        }
      }
      return rename(from,to);
    };
    syncBuiltinESMExports();
    let result;
    try{result=await f.restore().catch(error=>error);}finally{fs.rename=rename;syncBuiltinESMExports();}
    const again=await f.restart();await f.original();
    t.diagnostic(JSON.stringify({mode,fired,receipt:result.message||'success',reopened:again.saved.servers.length,directory:f.state.owner,premium:(await f.open().getSessionInfo()).username}));
    assert.ok(fired);
    if(mode==='stable'){assert.equal(result.restored,true);assert.equal(await marker(again.activeServer().serverDir),'A saved');}
    else {
      assert.ok(result instanceof Error);assert.equal(again.saved.servers.length,2);assert.equal(again.activeServer().id,f.B.id);
      if(f.state.owner==='birch')await f.enter('alder');
      const retry=await f.restore();assert.equal(retry.restored,true);assert.equal(await marker(again.activeServer().serverDir),'A saved');
    }
  });
}

for (const mode of ['late primary rollback','lost secondary then primary unavailable','healthy primary','healthy recovery']) {
  test('reopen the confirmed restore with '+mode, timeout, async t=>{
    const f=await library(t);
    const primary=path.join(f.profile,'state.json'),secondary=path.join(f.profile,'state.last-good.json');
    const original=await fs.readFile(primary);
    const rename=fs.rename;
    let fired=0;
    fs.rename=async (from,to)=>{
      if (to===secondary) {
        const next=JSON.parse(await fs.readFile(from,'utf8'));
        if(next.servers.length===3){
          fired++;
          if(mode==='late primary rollback') await fs.writeFile(primary,original);
          if(mode==='lost secondary then primary unavailable') throw Object.assign(Error('fixture disk full'),{code:'ENOSPC'});
        }
      }
      return rename(from,to);
    };
    syncBuiltinESMExports();
    let reply;
    try { reply=await f.restore().catch(error=>error);await f.close(); }
    finally {fs.rename=rename;syncBuiltinESMExports();}
    assert.ok(fired);
    const disk=async name=>JSON.parse(await fs.readFile(name,'utf8')).servers.length;
    const counts=[await disk(primary),await disk(secondary)];
    if(mode==='lost secondary then primary unavailable'||mode==='healthy recovery') await fs.rename(primary,primary+'.interrupted');
    const again=await f.restart(); await f.original();
    const restored=again.saved.servers.find(row=>row.id===reply.serverId);
    t.diagnostic(JSON.stringify({mode,receipt:reply.message||reply.restored,copies:counts,reopened:again.saved.servers.length,fromCopy:again.openedFromCopy,selected:again.activeServer().id===f.B.id?'B':'new',actual:restored&&await marker(restored.serverDir)}));
    if(reply instanceof Error) { assert.equal(again.saved.servers.length,2);assert.equal(again.activeServer().id,f.B.id); }
    else { assert.ok(restored,'restore receipt must survive the tested restart');assert.equal(await marker(restored.serverDir),'A saved'); }
  });
}

for(const damage of [true,'append',false]) test('unpack readback before library publication: damage='+damage,timeout,async t=>{
  const f=await library(t);
  const {default:io}=await import('node:fs');
  const create=fs.open;
  let fired=false;
  fs.open=async (target,...args)=>{
    const stream=await create(target,...args);
    if (args[0]==='wx' && typeof target==='string'&&path.basename(target)==='level.dat'&&path.basename(path.dirname(path.dirname(target))).startsWith('seedhost-cloud-restore-')) {
      const close=stream.close.bind(stream);
      stream.close=async ()=>{
        await close();
        fired=true;
        if (damage === 'append') io.appendFileSync(target, 'trailing bytes');
        else if(damage)io.writeFileSync(target,'X wrong');
      };
    }
    return stream;
  };
  syncBuiltinESMExports();
  let reply;
  try {reply=await f.restore().catch(error=>error);} finally {fs.open=create;syncBuiltinESMExports();}
  const again=await f.restart();await f.original();
  const got=again.saved.servers.find(s=>s.id===reply.serverId);
  let backed;
  if(got){
    const dir=path.join(f.root,'restored-snapshot');
    await materializeSnapshot(got.storeDir,got.snapshotId,dir);
    backed=await marker(dir);
  }
  t.diagnostic(JSON.stringify({damage,fired,receipt:reply.message||reply.restored,reopened:again.saved.servers.length,managed:got&&await marker(got.serverDir),backed}));
  assert.ok(fired);
  if(damage) {
    assert.ok(reply instanceof Error);assert.equal(again.saved.servers.length,2);
    const retry=await f.restore();assert.equal(retry.restored,true);
    assert.equal(await marker(again.activeServer().serverDir),'A saved');
  } else assert.equal(backed,'A saved');
});
