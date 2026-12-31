import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { setTimeout as wait } from 'node:timers/promises';
import fs from 'node:fs/promises';
import path from 'node:path';
import { SeedHostApplication } from '../dist/src/core/application.js';
import { createIdentity } from '../dist/src/core/peer-transport.js';
import { OwnershipLedger } from '../dist/src/core/ownership.js';
import { syncBuiltinESMExports } from 'node:module';
import { ServerProcess } from '../dist/src/core/launcher.js';
import { materializeSnapshot } from '../dist/src/core/snapshots.js';

async function library(t) {
  const root = await fs.mkdtemp(path.join(tmpdir(), 'r7a3-retry-'));
  const identity = await createIdentity();
  const open = async () => {
    const app = new SeedHostApplication(path.join(root,'app'), identity, { groupHandbackCheckMs:0, groupDisbandCheckMs:0 });
    await app.open(); clearInterval(app.scheduleTimer);
    return app;
  };
  const app = await open(), f = { app, open, root, identity };
  t.after(async () => {
    f.unblock?.();
    await f.app.close();
    await fs.rm(root, {recursive:true, force:true, maxRetries:5});
  });
  const seen = [];
  for (const label of ['Alpine','Beach']) {
    const probe = createServer(); probe.listen(0,'127.0.0.1'); await once(probe,'listening');
    const port = probe.address().port; await new Promise(done => probe.close(done));
    const dir = path.join(root,label);
    await fs.mkdir(dir);
    await fs.writeFile(path.join(dir,'server.properties'),`server-port=${port}\nserver-ip=127.0.0.1\nmotd=${label}\n`);
    await fs.writeFile(path.join(dir,'note.txt'),label+':saved');
    await app.importExisting(dir,true);
    seen.push(app.activeServer().id);
  }
  [f.a, f.b] = seen.map(id=>app.saved.servers.find(s=>s.id===id));
  assert.notEqual(f.a.id,f.b.id);
  f.label = id => id === f.a.id ? 'A' : id === f.b.id ? 'B' : '?';
  f.ledger = s => new OwnershipLedger(s.ledgerFile, identity.fingerprint);
  f.crash = async s => {
    await f.ledger(s).startHosting();
    await fs.writeFile(path.join(s.serverDir,'note.txt'),f.label(s.id)+':last-write');
    await f.ledger(s).markUncertain();
  };
  await app.saveServerHostingPrefs(f.b.id,{autoRestartOnCrash:false});
  await app.selectServer(f.a.id);
  await app.saveServerHostingPrefs(f.a.id,{autoRestartOnCrash:true});
  await f.crash(f.a);
  return f;
}

// Fire just the real application's pending backoff timer. Only delay the returning
// ledger read. The selected entries, preferences, snapshots and SQLite are real.
async function holdRestart(t,f,userRecovered = false) {
  const {app,a}=f;
  app.process={state:'failed',pid:undefined};
  app.launchHeap={process:app.process,serverId:a.id,maxMiB:1024};
  app.log('[Server thread/ERROR]: fixture unexpected shutdown', a.id);
  const actualTimer = process.env.R7A3_NORMAL_DELAY === '1';
  if (!actualTimer) t.mock.timers.enable({apis:['setTimeout']});
  await app.handleUnexpectedCrash(a.id,a.serverDir,false,Date.now()-100);
  assert.equal(app.crashRestartPending?.serverId,a.id);
  if (userRecovered) {
    await app.recoverStopped(true);
    assert.equal((await app.ledger().status()).state,'owned');
    // An explicit recovery is also allowed to cancel the pending restart.
  }
  const stillPending=Boolean(app.crashRestartPending);
  const gate=Promise.withResolvers(), enter=Promise.withResolvers(), called=Promise.withResolvers();
  f.unblock=gate.resolve;
  const status=OwnershipLedger.prototype.status;
  let armed=true;
  const delay=t.mock.method(OwnershipLedger.prototype,'status',async function (...args) {
    const first=armed;
    if (first) armed=false;
    const state=await status.apply(this,args);
    if (first) { enter.resolve(); await gate.promise; }
    return state;
  });
  const starts=[], recoveries=[];
  const recover=app.recoverStopped.bind(app);
  t.mock.method(app,'recoverStopped',async confirmed=>{
    recoveries.push(f.label(app.activeServer().id));
    return recover(confirmed);
  });
  // Observe the launch boundary; never invoke a real executable or accept a license.
  t.mock.method(app,'startServerWithApproval',async()=>{
    starts.push(f.label(app.activeServer().id)); called.resolve();
  });
  if (!actualTimer) { t.mock.timers.tick(5001); t.mock.timers.reset(); }
  if (stillPending) await enter.promise;
  delay.mock.restore();
  return {starts,recoveries,finish:async()=>{
    gate.resolve();
    await Promise.race([called.promise,wait(1500)]);
    for (let i=0; i<200 && app.busy; i++) await wait(10);
    assert.ok(!app.busy, 'recovery finished');
  }};
}

for (const move of ['unchanged', 'B stopped', 'B awaiting recovery', 'B after A manually recovered', 'A-B-A', 'disable automatic restart']) {
  test(`Crash retry while ledger is slow: ${move}`, {timeout:20000}, async t => {
    const f=await library(t), {app,a,b}=f;
    if (move==='B awaiting recovery') await f.crash(b);
    const beforeB=await f.ledger(b).status();
    const userRecovered=move==='B after A manually recovered';
    const {starts,recoveries,finish}=await holdRestart(t,f,userRecovered);
    if (move.startsWith('B') || move==='A-B-A') await app.selectServer(b.id);
    if (move==='A-B-A') await app.selectServer(a.id);
    if (move==='disable automatic restart') await app.saveServerHostingPrefs(a.id,{autoRestartOnCrash:false});
    await finish();
    const afterA=await f.ledger(a).status(), afterB=await f.ledger(b).status();
    await app.close(); f.app=await f.open();
    const persistedB=await f.ledger(b).status();
    const restored=path.join(f.root,'B-copy');
    await materializeSnapshot(b.storeDir,persistedB.snapshotId,restored);
    const restoredB=await fs.readFile(path.join(restored,'note.txt'),'utf8');
    const after={selected:f.label(f.app.activeServer().id),recoveries,starts,A:afterA.state,
      B:afterB.state,Bbefore:beforeB.state,Breopened:persistedB.state,Bchanged:beforeB.snapshotId!==persistedB.snapshotId,
      restoredB,autoB:f.app.serverHostingPrefs(b.id).autoRestartOnCrash};
    t.diagnostic(JSON.stringify(after));
    assert.equal(after.selected,move.startsWith('B')?'B':'A');
    assert.equal(after.autoB,false);
    assert.deepEqual(recoveries,move==='unchanged'?['A']:[], 'only the original still-wanted retry may confirm recovery');
    assert.deepEqual(starts,move==='unchanged'?['A']:[]);
    assert.equal(after.A,move==='unchanged'||userRecovered?'owned':'uncertain');
    assert.deepEqual([persistedB.state,persistedB.snapshotId,restoredB],[beforeB.state,beforeB.snapshotId,'Beach:saved']);
  });
}

for (const action of ['select Beach', 'disable']) {
  test(`Cancel before crash timer fires: ${action}`, {timeout:15000}, async t=>{
    const f=await library(t), {app,a,b}=f;
    const starts=[];
    t.mock.method(app,'startServerWithApproval',async()=>{starts.push(f.label(app.activeServer().id));});
    app.process={state:'failed',pid:undefined};
    app.launchHeap={process:app.process,serverId:a.id,maxMiB:1024};
    await app.handleUnexpectedCrash(a.id,a.serverDir,false,Date.now()-100);
    assert.equal(app.crashRestartPending?.serverId,a.id);
    if(action==='disable')await app.saveServerHostingPrefs(a.id,{autoRestartOnCrash:false});
    else await app.selectServer(b.id);
    assert.equal(app.crashRestartPending,null);
    assert.equal(app.crashRestartTimer,undefined);
    assert.deepEqual(starts,[]);
    assert.equal((await f.ledger(a).status()).state,'uncertain');
  });
}

const standIn=String.raw`
  const input=require('node:readline').createInterface({input:process.stdin});
  const timeout=setTimeout(()=>process.exit(6),15000);
  input.on('line',line=>{
    if(line==='stop'||line==='damage'){
      if(line==='damage'){
        console.error('[Server thread/ERROR]: Failed to load level.dat');
        process.exitCode=1;
      }else console.log('[Server thread/INFO]: Stopping server');
      clearTimeout(timeout);input.close();process.stdin.destroy();
    }
  });
  console.log('Done (0.02s)!');`;

for (const event of ['no subsequent launch','manual Stop','world error on the next launch']) {
  test(`An earlier crash diagnosis completes after ${event}`,{timeout:20000},async t=>{
    const f=await library(t), {app,a}=f;
    const reports=path.join(a.serverDir,'crash-reports');
    await fs.mkdir(reports,{recursive:true});
    const old=path.join(reports,'old.txt');
    await fs.writeFile(old,'java.lang.OutOfMemoryError: Java heap space');
    const past=new Date(Date.now()-500);
    await fs.utimes(old,past,past);
    app.process={state:'failed', pid:undefined};
    app.launchHeap={process:app.process,serverId:a.id,maxMiB:1024};
    app.log('Earlier shutdown',a.id);
    const entered=Promise.withResolvers(), release=Promise.withResolvers();
    const readdir=fs.readdir;
    const pendingRead=t.mock.method(fs,'readdir',async function(dir,...args){
      const result=await readdir(dir,...args);
      if(dir===reports){entered.resolve();await release.promise;}
      return result;
    });
    syncBuiltinESMExports();
    const slow=app.handleUnexpectedCrash(a.id,a.serverDir,false,Date.now()-1000);
    try { await Promise.race([entered.promise,slow.then(()=>assert.fail('crash read did not run'))]); }
    finally {pendingRead.mock.restore();syncBuiltinESMExports();}
    let proc;
    try {
      if(event!=='no subsequent launch'){
        await app.recoverStopped(true);
        app.clearServerLogs(a.id);
        app.cancelPendingCrashRestart();
        await app.ledger().startHosting();
        const started=Date.now();
        proc=new ServerProcess({cwd:a.serverDir,executable:process.execPath,args:['-e',standIn],stopTimeoutMs:3000});
        proc.on('line',line=>app.log(line,a.id));
        app.process=proc;app.launchHeap={process:proc,serverId:a.id,maxMiB:1024};
        await proc.start();
        if(event==='manual Stop'){
          await app.stopServer();assert.equal((await app.ledger().status()).state,'owned');
        }else{
          proc.launch.child.stdin.write('damage\n');await proc.whenClosed();
          assert.equal(proc.state,'failed');
          await app.ledger().markUncertain();
          await app.handleUnexpectedCrash(a.id,a.serverDir,false,started);
          assert.equal(app.lastCrashByServer.get(a.id)?.category,'world-corrupt');
        }
        assert.equal(app.crashRestartPending,null);
      }
      const before=app.lastCrashByServer.get(a.id)?.category;
      release.resolve();await slow;
      const after=app.lastCrashByServer.get(a.id);
      t.diagnostic(JSON.stringify({event,before,after:after?.category,report:after?.filename,armed:!!app.crashRestartPending}));
      assert.equal(Boolean(app.crashRestartPending),event==='no subsequent launch','only a current failure may arm a retry');
      if(event==='world error on the next launch')assert.equal(after.category,'world-corrupt');
      if(event==='no subsequent launch')assert.equal(after.filename,'old.txt');
    }finally{
      release.resolve();await slow;app.cancelPendingCrashRestart();
      if(proc?.pid)await proc.stop();
      app.process=undefined;
    }
  });
}
