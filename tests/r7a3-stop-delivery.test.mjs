import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import fs from 'node:fs/promises';
import path from 'node:path';
import { SeedHostApplication } from '../dist/src/core/application.js';
import { ServerProcess } from '../dist/src/core/launcher.js';
import { RelayNode } from '../dist/src/core/relay.js';
import { relayHostState } from '../dist/src/core/relay-client.js';
import { createIdentity } from '../dist/src/core/peer-transport.js';
import { saveAdmission } from '../dist/src/core/recovery-journal.js';
import { materializeSnapshot } from '../dist/src/core/snapshots.js';
import { readSchedules } from '../dist/src/core/server-scheduler.js';
import { extractZip } from '../dist/src/core/server-zip.js';

const child=String.raw`
  const fs=require('node:fs');
  const input=require('node:readline').createInterface({input:process.stdin});
  const deadline=setTimeout(()=>process.exit(9),20000);
  input.on('line', line=>{
    if(line==='fail') {process.exitCode=1;clearTimeout(deadline);input.close();process.stdin.destroy();}
    if(line==='stop') {
      fs.writeFileSync('marker.txt',process.argv[1]);
      console.log('[Server thread/INFO]: Stopping server');
      clearTimeout(deadline); input.close(); process.stdin.destroy();
    }
  });
  console.log('Done (0.05s)!');`;

async function setup(t,action) {
  const root=await fs.mkdtemp(path.join(tmpdir(),'r7a3-publish-'));
  const source=path.join(root,'vault'), mirror=path.join(root,'external'), profile=path.join(root,'profile');
  const identity=await createIdentity(), relay=new RelayNode(path.join(root,'relay'),await createIdentity(),{log(){}});
  const clean=[], marker=action+':'+randomUUID();
  const open=async()=>{
    const app=new SeedHostApplication(profile,identity,{groupHandbackCheckMs:0,groupDisbandCheckMs:0,warmFileChecks(){},
      onCleanStop:async record=>{clean.push(record);}});
    await app.open();clearInterval(app.scheduleTimer);return app;
  };
  const app=await open(), f={root,app,open,source,relay,profile,mirror,clean,marker};
  const offline=createServer(socket=>socket.destroy());
  offline.listen(0,'127.0.0.1');await once(offline,'listening');
  t.after(async()=>{
    f.disconnect?.mock.restore();
    for(const proc of f.children??[])if(proc.pid)await proc.stop();
    await new Promise(resolve=>offline.close(resolve));
    try {await f.app.close();}finally{
      await relay.settled();await relay.close();
      await fs.rm(root,{recursive:true,force:true,maxRetries:5});
    }
  });
  await fs.mkdir(source);await fs.mkdir(mirror);
  await fs.writeFile(path.join(source,'server.properties'),`server-port=${offline.address().port}\nserver-ip=127.0.0.1\n`);
  await fs.writeFile(path.join(source,'marker.txt'),'initial');
  await relay.open();await relay.listen({host:'127.0.0.1',port:0});
  await relay.trust('Fixture',identity.fingerprint);await relay.setOwner(identity.fingerprint);
  const peer={name:'Hub',fingerprint:relay.identity.fingerprint,...relay.endpoint};
  await app.addPeer(peer);await app.importExisting(source,true);
  const id=app.activeServer().id;
  await app.setBackupMirrorDir(id,mirror);
  if(action!=='manual')await app.saveServerSchedule(id,{action,name:'At dawn',intervalMinutes:10,enabled:true});
  await app.saveRelay({fingerprint:peer.fingerprint,parkOnStop:false});
  await app.parkAtRelay();await relay.settled();await app.claimFromRelay();await relay.settled();
  f.children=[];
  // Use the normal local ledger, admission journal and TLS relay handshake.
  // Substitute a stdin-driven Node child in place of any game launch.
  f.admit=async label=>{
    const server=app.activeServer();
    await app.ledger().startHosting();
    const {snapshotId,generation,lineage}=await app.ledger().status();
    const revision={generation,snapshotId,lineage,reservation:randomUUID()};
    const admission={version:1,serverId:id,deviceId:identity.fingerprint,relayFingerprint:peer.fingerprint,
      revision,attempted:true,acknowledged:false,stopped:false,recoverySnapshot:null,phase:'attempted'};
    await saveAdmission(profile,admission);
    await relayHostState(identity,peer,'host-start',revision,{tunnels:true});
    admission.acknowledged=true;admission.phase='acknowledged';app.groupHostReservation=admission;
    await saveAdmission(profile,admission);
    const proc=new ServerProcess({cwd:server.serverDir,executable:process.execPath,args:['-e',child,label],stopTimeoutMs:3000});
    f.children.push(proc);app.process=proc;await proc.start();
    await relayHostState(identity,peer,'host-running',revision);
    return proc;
  };
  f.first=await f.admit(marker);
  f.drop=()=>{f.disconnect=t.mock.method(app,'requireRelay',()=>({...peer,port:offline.address().port}));};
  f.restore=()=>{f.disconnect.mock.restore();delete f.disconnect;};
  f.zips=async()=> (await fs.readdir(mirror,{recursive:true})).filter(name=>name.endsWith('.zip'));
  f.check=async(store,snapshotId)=>{
    const out=path.join(root,randomUUID());await materializeSnapshot(store,snapshotId,out);
    return fs.readFile(path.join(out,'marker.txt'),'utf8');
  };
  f.id=id;
  return f;
}

for(const [action, recovery] of [
  ['manual',null], ['stop',null], ['manual','Retry Stop'], ['stop','Retry Stop'], ['restart','Retry Stop'], ['manual','Give back'],
]) {
  const disconnected = recovery !== null;
  test(`Group ${action}: ${disconnected?'relay offline during Stop, then '+recovery:'connected first time'} delivers the mirror`, {timeout:30000},async t=>{
    const f=await setup(t,action),{app,relay}=f;
    let launches=0;
    app.launchInsideOperation=async()=>{launches++;throw Error('must not launch after failed Stop');};
    if(disconnected)f.drop();
    if(action==='manual'){
      if(disconnected)await assert.rejects(app.stopServer(),/hand-off/);
      else await app.stopServer();
    } else {
      await app.tickServerSchedules(app.schedules[0].nextRunAt);
      const [saved]=await readSchedules(app.root);
      t.diagnostic('durable outcome='+saved.lastOutcome);
      assert.match(saved.lastOutcome,disconnected?/^Failed:.*hand-off/:/^Completed graceful stop/);
    }
    assert.equal(launches,0);
    assert.equal(f.first.pid,undefined);
    assert.equal(f.clean.length,1);
    assert.equal(await f.check(f.clean[0].storeDir,f.clean[0].snapshotId),f.marker);
    const first=(await f.zips()).length;
    if(disconnected){
      assert.equal((await app.ledger().status()).state,'owned');
      f.restore();
      if(recovery==='Give back') await app.parkAtRelay();
      else await app.stopServer();
    }
    await relay.settled();
    const local=await app.ledger().status(), remote=await relay.custody();
    assert.equal(local.state,'transferred');assert.equal(remote.state,'owned');
    assert.equal(local.owner,relay.identity.fingerprint);assert.equal(remote.snapshotId,local.snapshotId);
    assert.equal(await f.check(relay.store,remote.snapshotId),f.marker);
    await app.close(); f.app=await f.open();
    const reopened=await f.app.ledger().status();
    const archives=await f.zips();
    const notices=app.serverLogs(f.id).filter(line=>/Mirrored backup ZIP|External copy/i.test(line));
    t.diagnostic(JSON.stringify({first,afterRetryAndReopen:archives.length,remoteBytes:'match',authority:reopened.state,cleanCallbacks:f.clean.length,notices:notices.length}));
    assert.equal(await fs.readFile(path.join(f.source,'marker.txt'),'utf8'),'initial');
    assert.equal(reopened.state,'transferred');assert.equal(reopened.snapshotId,remote.snapshotId);
    assert.equal(f.clean.length,1);
    // A user can request the missing file explicitly after reopening. Check
    // its actual contents without counting that action as automatic success.
    const zip=archives.length ? path.join(f.mirror,archives[0]) : (await f.app.mirrorLatestBackup(f.id)).archivePath;
    const extracted=path.join(f.root,'restoreZip');await fs.mkdir(extracted);
    await extractZip(zip,extracted);
    assert.equal(await fs.readFile(path.join(extracted,'marker.txt'),'utf8'),f.marker);
    t.diagnostic(`ZIP bytes matched via ${archives.length ? 'automatic mirror' : 'explicit fallback only'}`);
    assert.equal(archives.length,1,'a clean Stop followed by a successful handback still owes one external copy');
  });
}


for(const source of ['timer','Run now']) for(const dies of [false,true]) {
  test(`Shared Restart from ${source}: child ${dies?'exits':'stays live'} while new route settles`,{timeout:30000},async t=>{
    const f=await setup(t,'restart'),{app,relay}=f;
    const waiting=Promise.withResolvers(), release=Promise.withResolvers();
    let second, unexpected=0;
    // Simulated provider delay. The scheduler, old child's Stop, TLS handback,
    // re-claim, second child, journal, persistence and recovery are real.
    app.startGroupSharedAddress=async()=>{waiting.resolve();await release.promise;return true;};
    app.launchInsideOperation=async(_confirm,onSpawned)=>{
      await app.importSchedules(app.activeServer());
      second=await f.admit('second:'+f.marker);
      const ledger=app.ledger();
      second.on('state',state=>{
        if(state==='failed' && app.process===second){
          // Equivalent to the production exit fence; no auto-handback timer in this fixture.
          unexpected++;app.unexpectedExit=ledger;
        }
      });
      onSpawned?.();
    };
    const job=app.schedules[0];
    const run=(source==='timer'?app.tickServerSchedules(job.nextRunAt):app.runServerSchedule(f.id,job.id)).catch(error=>error);
    await Promise.race([waiting.promise,run.then(out=>{throw new Error('Restart never reached new route: '+String(out));})]);
    try {
      assert.equal(second.state,'running');
      assert.equal((await relay.custody()).owner,app.identity.fingerprint);
      assert.equal(await fs.readFile(path.join(app.activeServer().serverDir,'marker.txt'),'utf8'),f.marker);
      if(dies){second.launch.child.stdin.write('fail\n');await second.whenClosed();}
    } finally {release.resolve();}
    const response=await run;
    const [stored]=await readSchedules(app.root);
    const owner=await app.ledger().status();
    const pidLive=Boolean(second.pid);
    t.diagnostic(JSON.stringify({source,pidLive,child:second.state,unexpected,authority:owner.state,
      caller:response instanceof Error?'rejected':'resolved',disk:stored.lastOutcome}));
    assert.equal(owner.state,dies?'uncertain':'hosting');
    assert.equal(pidLive,!dies);
    if(dies) await app.recoverStopped(true);
    await app.stopServer();await relay.settled();
    const final=await relay.custody();
    assert.equal(final.state,'owned');
    assert.equal(await f.check(relay.store,final.snapshotId),dies?f.marker:'second:'+f.marker);
    await app.close();f.app=await f.open();
    const reopened=f.app.schedules[0].lastOutcome;
    t.diagnostic(`Reopen: ${reopened}; handback marker matched.`);
    assert.equal(reopened,stored.lastOutcome);
    if(dies){
      assert.match(reopened,/^Failed:/,'Restart cannot report success after the admitted child has exited');
      if(source==='Run now')assert.ok(response instanceof Error);
    }else{
      assert.equal(reopened,'Completed graceful restart and backup');
      assert.ok(!(response instanceof Error));
    }
  });
}
