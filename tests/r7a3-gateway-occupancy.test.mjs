import test from 'node:test';
import assert from 'node:assert/strict';
import { once, EventEmitter } from 'node:events';
import { connect } from 'node:net';
import { setTimeout as wait } from 'node:timers/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { SeedHostApplication } from '../dist/src/core/application.js';
import { RelayNode } from '../dist/src/core/relay.js';
import { createIdentity } from '../dist/src/core/peer-transport.js';
import { readServerPort } from '../dist/src/core/network-info.js';
import { queryLocalMinecraft } from '../dist/src/core/minecraft-status.js';
import { readSchedules } from '../dist/src/core/server-scheduler.js';
import { serverFixture, readHandshake, statusResponse } from './fixtures/minecraft-status-fixtures.mjs';

async function until(condition) {
  for (let i=0;i<200;i++) { if (await condition()) return; await wait(25); }
  throw new Error('timed out waiting for gateway state');
}
async function route(t,kind) {
  const root=await fs.mkdtemp(path.join(tmpdir(),'r7a3-stream-'));
  const f={requests:[],stops:[],reported:0};
  const serving=async label=>serverFixture(t,(socket,bytes)=>{
    if (bytes[0]===33) { socket.write(label+':echo'); return; }
    if (!readHandshake(bytes)) return;
    f.requests.push(label);
    socket.end(statusResponse(JSON.stringify({players:{online:f.reported,max:10}})));
  });
  const active=await serving('A'), next=await serving('B');
  const relay=new RelayNode(path.join(root,'relay'),await createIdentity(),{log(){},game:{host:'127.0.0.1',port:0}});
  const app=new SeedHostApplication(path.join(root,'app'),await createIdentity(),{
    groupHandbackCheckMs:0,groupDisbandCheckMs:0,
    resolveGroupLaunchProfile:async()=>({executable:process.execPath,args:['--version']}),
  });
  t.after(async()=>{
    f.client?.destroy();
    await app.closeGameGateway(); await app.closeGroupGameTunnel();
    app.process=undefined;
    if(f.hosting)await app.ledger().stopHosting(app.activeServer().snapshotId);
    await app.close();await relay.settled();await relay.close();
    await fs.rm(root,{recursive:true,force:true,maxRetries:5});
  });
  const source=path.join(root,'ridge');await fs.mkdir(source);
  await fs.writeFile(path.join(source,'server.properties'),'server-port=0\n');
  await fs.writeFile(path.join(source,'marker.txt'),'ridge.checkout');
  await relay.open();await relay.listen({host:'127.0.0.1',port:0});await relay.listenGame();
  await app.open();clearInterval(app.scheduleTimer);
  await relay.trust('Ridge',app.identity.fingerprint);await relay.setOwner(app.identity.fingerprint);
  const peer={name:'Hub',fingerprint:relay.identity.fingerprint,...relay.endpoint};
  await app.addPeer(peer); await app.importExisting(source,true);
  await app.saveServerSchedule(app.activeServer().id,{action:'idle',name:'Idle Stop',enabled:true,intervalMinutes:1});
  await app.saveRelay({fingerprint:peer.fingerprint,parkOnStop:false});
  await app.parkAtRelay();await relay.settled();await app.claimFromRelay();await relay.settled();
  const s=app.activeServer(), file=path.join(s.serverDir,'server.properties');
  assert.equal((await relay.custody()).owner,app.identity.fingerprint);
  assert.equal(await fs.readFile(path.join(s.serverDir,'marker.txt'),'utf8'),'ridge.checkout');
  assert.equal((await app.ledger().status()).state,'owned');
  if(kind==='gateway')await app.saveGameGateway({enabled:true,localPort:next.port});
  await fs.writeFile(file,`server-port=${active.port}\nserver-ip=127.0.0.1\n`);
  const launch=async server=>{
    const port=await readServerPort(s.serverDir);
    assert.equal(port,server.port);
    const proc=Object.assign(new EventEmitter(),{pid:405,state:'running'});
    app.process=proc;
    app.launchHeap={serverId:s.id,process:proc,port,bindHost:'127.0.0.1',maxMiB:1024};
    app.playerSamples.clear();
    if(kind==='gateway')await app.startGameGateway();
    else assert.equal(await app.startGroupGameTunnel(s,peer,'Hub'),true);
    await until(async()=> (await app.checkGameGateway()).ready);
  };
  // A real checked-out ledger, app gateway and loopback relay. Only the
  // process object and request to stop are surrogates; no executable runs.
  await app.ledger().startHosting(); f.hosting=true;
  await launch(active);
  await fs.writeFile(file,`server-port=${next.port}\nserver-ip=127.0.0.1\n`);
  const stream=()=>kind==='gateway'?app.gatewayTunnel:app.groupGameTunnel;
  f.visit=async()=>{
    f.client=connect(relay.gameEndpoint.port,'127.0.0.1');f.client.on('error',()=>{});
    await once(f.client,'connect',{signal:AbortSignal.timeout(3000)});
    return f.exchange();
  };
  f.exchange=async()=>{
    const reply=once(f.client,'data',{signal:AbortSignal.timeout(3000)});
    f.client.write('!');return (await reply)[0].toString();
  };
  f.disconnect=async()=>{f.client.destroy();await until(()=>!stream().hasConnections());};
  f.restart=async()=>{
    await app.closeGameGateway();await app.closeGroupGameTunnel();
    await launch(next);
  };
  let tick;
  app.stopForSchedule=async()=>{f.stops.push(tick);};
  const base=Date.now();
  // Advancing the job clock must not reuse a real-time dashboard sample.
  f.tick=async elapsed=>{tick=elapsed;app.playerSamples.clear();await app.tickServerSchedules(base+elapsed*1000);};
  f.disk=async()=> (await readSchedules(app.root))[0]?.lastOutcome;
  return Object.assign(f,{app,s,active,next,stream});
}

for (const kind of ['gateway','always-on']) {
  for (const mode of ['empty','held','leaves just before due']) {
    test(`Idle Stop over ${kind}: ${mode}`, {timeout:25000},async t=>{
      const f=await route(t,kind);
      if(mode!=='empty')assert.equal(await f.visit(),'A:echo');
      await f.tick(0);
      await f.tick(50);
      if(mode!=='empty')assert.equal(await f.exchange(),'A:echo');
      assert.equal(f.stream().hasConnections(),mode!=='empty');
      t.diagnostic(`t=50s: game stream active=${f.stream().hasConnections()}, counting as empty=${f.app.emptySince!==null}`);
      if(mode==='leaves just before due')await f.disconnect();
      await f.tick(61);
      const saved=await f.disk();
      t.diagnostic(JSON.stringify({mode,stops:f.stops,samples:f.requests,saved,active:f.stream()?.hasConnections()}));
      assert.ok(f.requests.length>=2);
      assert.ok(f.requests.every(label=>label==='A'));
      if(mode==='empty') return assert.deepEqual(f.stops,[61]);
      if(mode==='held'){assert.equal(await f.exchange(),'A:echo');await f.disconnect();}
      assert.deepEqual(f.stops,[], 'a confirmed empty minute did not elapse while someone used the gateway');
      await f.tick(72);await f.tick(133);
      assert.deepEqual(f.stops,[133]);
    });
  }
  test(`Gateway ${kind}: running edit belongs only to next launch, even with the same simulated PID`,{timeout:25000},async t=>{
    const f=await route(t,kind);
    assert.equal(await f.visit(),'A:echo');
    assert.equal(await f.app.knownPlayers(f.s.id,true),0);
    await f.disconnect(); await f.restart();
    assert.equal(await f.visit(),'B:echo');
    f.reported=1;
    assert.equal(await f.app.knownPlayers(f.s.id,true),1);
    t.diagnostic(`recorded app route ${(await f.app.getState()).server.playerPort}, target ${f.next.port}, replies ${f.requests.join(' -> ')}`);
    assert.equal((await f.app.getState()).server.playerPort,f.next.port);
    assert.deepEqual(f.requests,['A','B']);
    await f.disconnect();
  });
}

for (const kind of ['gateway','always-on']) {
  for (const visit of ['none','before sample','after sample']) {
    test(`Restart skip-empty warning over ${kind}: player ${visit}`, {timeout:25000},async t=>{
      const f=await route(t,kind),{app,s}=f;
      app.metrics.sample=async pid=>({pid,memoryMiB:null,cpuPercent:null,uptimeSeconds:10});
      const schedules=await app.saveServerSchedule(s.id,{name:'Restart during play',enabled:true,
        intervalMinutes:15,action:'restart',skipEmpty:true,warnSeconds:10});
      const job=schedules.find(x=>x.action==='restart');
      const arrive=async()=>{assert.equal(await f.visit(),'A:echo');f.reported=1;};
      if(visit==='before sample')await arrive();
      const initial=(await app.getServerDashboard(s.id)).players.online;
      assert.equal(initial,visit==='before sample'?1:0);
      if(visit==='after sample')await arrive();
      // Independently check the listener. Do not refresh the application's cache.
      const live=await queryLocalMinecraft(f.active.port);
      assert.equal(live.online,visit==='none'?0:1);
      const before=f.requests.length, messages=[];
      app.process.sendCommand=line=>{messages.push(line);app.cancelCountdown(s.id);};
      // Halt at the first warning: the question here is which sample drove the decision.
      if(kind==='gateway')await app.runServerSchedule(s.id,job.id);
      else await app.tickServerSchedules(job.nextRunAt);
      const saved=(await readSchedules(app.root)).find(rule=>rule.id===job.id);
      t.diagnostic(JSON.stringify({kind,initial,live:live.online,lookups:f.requests.length-before,
        stream:f.stream().hasConnections(),warnings:messages.length,record:saved.lastOutcome}));
      assert.equal(f.stops.length,0);
      assert.equal(messages.length,visit==='none'?0:1,'use current occupancy before skipping the whole occurrence');
    });
  }
}
