import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { EventEmitter, once } from 'node:events';
import net from 'node:net';
import path from 'node:path';
import { serverLayout } from './zip-fixture.mjs';
import { setTimeout as wait } from 'node:timers/promises';
const core = name => import(`../dist/src/core/${name}.js`);
const { SeedHostApplication } = await core('application');
const { createIdentity } = await core('peer-transport');
const { readSchedules } = await core('server-scheduler');
const { queryLocalMinecraft } = await core('minecraft-status');
const { ServerProcess } = await core('launcher');
import { statusResponse, readHandshake, serverFixture } from './fixtures/minecraft-status-fixtures.mjs';
import os from 'node:os';
const local = '127.0.0.1';
async function rig(t, port, options = {}) {
  const root = await mkdtemp(path.join(process.env.TMPDIR, 'r3a2-integration-'));
  const source = path.join(root,'Łódź – 秋'), profile = path.join(root,'host');
  await mkdir(source);
  const original = `server-ip=${local}\nserver-port=${port}\nmotd=Autumn\nmax-players=20\n`;
  await writeFile(path.join(source,'server.properties'),original);
  await writeFile(path.join(source,'world-marker.txt'),'autumn:original');
  // Static fixture only. No game, download or acceptance prompt.
  if (options.standIn) {
    await writeFile(path.join(source,'eula.txt'),serverLayout('vanilla').find(entry => entry.name === 'eula.txt').data);
    delete options.standIn;
  }
  const app = new SeedHostApplication(profile, await createIdentity(), {
    groupHandbackCheckMs:0, groupDisbandCheckMs:0, ...options,
  });
  await app.open(); clearInterval(app.scheduleTimer);
  t.after(async () => {
    app.process = undefined;
    await app.close();
    assert.equal(await readFile(path.join(source,'server.properties'),'utf8'),original);
    await rm(root,{recursive:true,force:true,maxRetries:5});
  });
  await app.importExisting(source,true); // confirmed stopped only; no game, EULA file or licence action
  const server = app.activeServer(), ledger = app.ledger();
  const props = path.join(server.serverDir,'server.properties');
  return {root,source,profile,app,server,ledger,props,original};
}


import cp from 'node:child_process';
import {syncBuiltinESMExports} from 'node:module';
const { readServerPort }=await core('network-info');
const { preflightMinecraftPort }=await core('port-preflight');
async function localPort(t){
 const listener=net.createServer(sock=>sock.end());listener.listen(0,local);await once(listener,'listening');
 const port=listener.address().port;
 const close=async()=>{if(listener.listening)await new Promise(r=>listener.close(r))};t.after(close);return {listener,port,close};
}
for(const mode of ['free','held','released','manual edit','manual scope','approved edit','lookup failed']){
 test(mode,{timeout:60000},async t=>{
  const existing=await localPort(t),target=await localPort(t),manual=await localPort(t);
  await target.close();await manual.close();
  if(mode==='free'||mode==='lookup failed')await existing.close();
  const events=[],choices=[];
  const {app,server,props,original}=await rig(t,existing.port,{
    async chooseServerPort(id,taken){
      choices.push({id,taken:[...taken]});
      if(mode==='manual edit')await writeFile(props,original.replace('='+existing.port,'='+manual.port));
      if(mode==='manual scope')await writeFile(props,original.replace('motd=Autumn','motd=Edited by hand'));
      return target.port;
    },
    onServerPortMoved: e=>events.push(e),
  });
  // Only use the owned fixture holder. Never enumerate system processes or resolve a real DNS host.
  const exec=cp.execFile, create=net.createServer;
  let failure=null,attempts=0;
  try {
    cp.execFile=function(file,args,opts,done){
      if(file==='netstat'){queueMicrotask(()=>done(null,` TCP   127.0.0.1:${existing.port}  0.0.0.0:0  LISTENING  41321\n`));return;}
      if(file==='tasklist'){queueMicrotask(()=>done(null,'"fixture.exe","41321","Console","1","99 K"'));return;}
      return exec.call(cp,file,args,opts,done);
    };
    if(mode==='lookup failed')net.createServer=()=>{
      const sock=new EventEmitter();sock.listen=()=>{attempts++;queueMicrotask(()=>sock.emit('error',Object.assign(new Error('fixture resolution failed'),{code:'ENOTFOUND'})))};return sock;
    };
    syncBuiltinESMExports();
    const release=mode==='released'?setTimeout(()=>void existing.close(),220):undefined;
    try{await app.moveOffBusyPort(server);}catch(e){failure=e.message;}finally{clearTimeout(release);}
  }finally{cp.execFile=exec;net.createServer=create;syncBuiltinESMExports();}
  let saved=await readServerPort(server.serverDir);
  if(mode==='approved edit'){
    const approved=saved;await writeFile(props,original.replace('='+existing.port,'='+manual.port));
    try{await preflightMinecraftPort(server.serverDir,undefined,approved);}catch(e){failure=e.message;}
    saved=await readServerPort(server.serverDir);
  }
  console.log(JSON.stringify({mode,original:existing.port,target:target.port,manuallyChosen:manual.port,saved,choices:choices.length,events:events.map(e=>e.playerPort),attempts,failure}));
  if(mode==='lookup failed'){
    assert.ok(failure);assert.doesNotMatch(failure,/another program|no other port/i);assert.equal(choices.length,0);assert.equal(attempts,1);return;
  }
  if(mode==='free'||mode==='released'){
    assert.equal(saved,existing.port);assert.deepEqual(events,[]);assert.equal(failure,null);return;
  }
  assert.equal(existing.listener.listening,true);
  assert.ok(choices[0].taken.includes(existing.port));
  if(mode==='manual edit'||mode==='manual scope'){
    assert.equal(saved,mode==='manual edit'?manual.port:existing.port);
    assert.deepEqual(events,[]);assert.match(failure??'',/changed/i);
    if(mode==='manual scope')assert.match(await readFile(props,'utf8'),/motd=Edited by hand/);
    return;
  }
  if(mode==='approved edit'){assert.equal(saved,manual.port);assert.match(failure,/changed during startup/);return;}
  assert.equal(failure,null);assert.equal(saved,target.port);assert.deepEqual(events,[{id:server.id,playerPort:target.port}]);
  assert.equal(await readFile(props,'utf8'),original.replace('='+existing.port,'='+target.port));
  // Independent canary: a real Node child binds the exact OS-allocated test port from the managed copy.
  const code=`const fs=require('node:fs'),net=require('node:net');
    const port=Number(fs.readFileSync('server.properties','utf8').match(/^server-port=(\\d+)/m)[1]);
    const life=setTimeout(()=>process.exit(4),5000);
    const s=net.createServer(socket=>socket.end('owned:'+port));
    s.listen(port,'127.0.0.1',()=>console.log('Done (ready)'));
    process.stdin.on('data',b=>{if(b.toString().trim()==='stop')s.close(()=>{process.stdin.destroy();clearTimeout(life)})});`;
  const proc=new ServerProcess({executable:process.execPath,cwd:server.serverDir,args:['-e',code]});
  try {
    await proc.start(); const conn=net.connect({host:local,port:saved});
    const [line]=await once(conn,'data');conn.destroy();console.log('observed endpoint',String(line));assert.equal(String(line),'owned:'+target.port);
  }finally{await proc.stop();await proc.whenClosed();}
 });
}

for(const change of [false,true])test(`running port and idle decision, live properties edit=${change}`,{timeout:60000},async t=>{
 const reserve=net.createServer();reserve.listen(0,local);await once(reserve,'listening');
 const port=reserve.address().port;
 const other=await serverFixture(t,(socket,b)=>{if(readHandshake(b))socket.end(statusResponse(JSON.stringify({players:{online:0,max:17}})))});
 const {app,ledger,server,props,original}=await rig(t,port,{standIn:true,warmFileChecks:()=>{}});
 await new Promise(r=>reserve.close(r));
 await preflightMinecraftPort(server.serverDir,undefined,port);
 // The server reads its port once, when launched. The second listener stands for a different server on this PC.
 const code=`
  const net=require('node:net'), fs=require('node:fs');
  const port=Number(fs.readFileSync('server.properties','utf8').match(/^server-port=(\\d+)/m)[1]);
  const life=setTimeout(()=>process.exit(6),10000);
  const listener=net.createServer(s=>s.once('data',()=>s.end(Buffer.from(${JSON.stringify([...statusResponse(JSON.stringify({players:{online:3,max:20}}))])}))));
  listener.listen(port,'127.0.0.1',()=>console.log('Done ('+listener.address().port+')'));
  process.stdin.on('data',buf=>{if(buf.toString().includes('stop'))listener.close(()=>{process.stdin.destroy();clearTimeout(life)})});`;
 const file=path.join(path.dirname(server.serverDir),'test-game.cjs');
 await writeFile(file,code);
 await app.saveProfile({executable:process.execPath,args:[file]});
 let proc;
 app.metrics.sample=async pid=>({pid,memoryMiB:10,uptimeSeconds:1,cpuPercent:0,processCount:1,sampledAt:Date.now(),error:null});
 let stops=0;app.stopForSchedule=async()=>{stops++};
 const ni=os.networkInterfaces, machine=os.hostname;
 try{
  os.networkInterfaces=()=>({});os.hostname=()=> 'fixture';syncBuiltinESMExports();
  await app.startServer(true); proc=app.process;
  await app.saveServerSchedule(server.id,{name:'Empty',action:'idle',intervalMinutes:1,enabled:true});
  if(change)await writeFile(props,original.replace('='+port,'='+other.port));
  const active=await app.getState();
  const live=await queryLocalMinecraft(port), second=await queryLocalMinecraft(other.port);
  const dashboard=await app.getServerDashboard(server.id);
  const known=await app.knownPlayers(server.id);
  const now=Date.now();app.emptySince=now-61000;await app.tickServerSchedules(now);
  const values={change,livePort:port,liveOnline:live.online,otherPort:other.port,otherOnline:second.online,configured:await readServerPort(server.serverDir),
    active:active.server.playerPort,row:active.servers[0].playerPort,reported:dashboard.players.online,known,stops};
  console.log(JSON.stringify(values));
  await app.stopServer();
  const offline=await app.getState();assert.equal(offline.server.playerPort,change?other.port:port);
  assert.equal(live.online,3);assert.equal(second.online,0);
  assert.deepEqual([values.active,values.row,values.reported,known,stops],[port,port,3,3,0]);
 }finally{os.networkInterfaces=ni;os.hostname=machine;syncBuiltinESMExports();if(proc?.pid)await app.stopServer();await proc?.whenClosed();}
});

async function launch(t,app,server,ledger,mode) {
  const code=`
    const fs=require('node:fs');const mode=process.argv[1];
    const death=setTimeout(()=>process.exit(6),8000);
    const input=require('node:readline').createInterface({input:process.stdin});
    input.on('line',line=>{
      if(line!=='stop')return;
      console.log('received stop');
      if(mode==='quote')console.log('[12:20:11] [Server thread/INFO]: <Jo> Error: Exception stopping the server');
      if(mode==='slow')console.log('[12:20:11] [Server thread/INFO] [minecraft/MinecraftServer]: Saving chunks for level 秋');
      if(mode==='legacy')console.error('2013-05-01 12:20:11 [SEVERE] Exception stopping the server');
      if(mode==='error')console.error('[Server thread/ERROR]: Exception stopping the server');
      setTimeout(()=>{
        fs.writeFileSync('world-marker.txt',mode==='error'||mode==='legacy'?'autumn:incomplete':'autumn:complete');
        clearTimeout(death);process.stdin.destroy();
        if(mode==='abnormal')process.exitCode=3;
      },mode==='slow'?630:20);
    });
    console.log('[12:20:10] [Server thread/INFO]: Done (1,4s)!');
  `;
  await ledger.startHosting();
  const proc=new ServerProcess({cwd:server.serverDir,executable:process.execPath,args:['-e',code,mode],stopTimeoutMs:mode==='slow'?430:3000});
  const lines=[];proc.on('line',line=>lines.push(line));app.process=proc;
  await proc.start();
  return {proc,lines};
}

for (const mode of ['steady','during-stop','after-stop','restarted','dashboard']) {
  test(`slow status response: ${mode}`,{timeout:60000},async t=>{
    const asked=Promise.withResolvers(), release=Promise.withResolvers();
    const peer=await serverFixture(t,(socket,request)=>{
      if(!readHandshake(request))return;
      asked.resolve();release.promise.then(()=>socket.end(statusResponse(JSON.stringify({players:{online:7,max:21}}))));
    },{allowHalfOpen:true});
    const {app,server,ledger}=await rig(t,peer.port,{warmFileChecks:()=>{},hostMachine:{cores:4,cpus:()=>[{times:{idle:0,user:100}}],memory:()=>({memoryUsedMiB:400,memoryTotalMiB:1000})}});
    const {proc}=await launch(t,app,server,ledger,'ok');
    const pid=proc.pid;
    app.metrics.sample=async pid=>({pid,cpuPercent:10,memoryMiB:236,uptimeSeconds:45,processCount:2,sampledAt:Date.now(),error:null});
    const pending=(mode==='dashboard'?app.getServerDashboard(server.id):app.getServerPerformance(server.id)).then(r=>({value:r}),e=>({error:e.message}));
    await asked.promise;
    let stopping;
    if(mode==='during-stop'){
      const stoppingSignal=once(proc,'state');stopping=app.stopServer();await stoppingSignal;
    } else if(mode!=='steady') {
      await app.stopServer();
      if(mode==='restarted')await launch(t,app,server,ledger,'ok');
    }
    release.resolve();
    const {value,error}=await pending;
    if(stopping)await stopping;
    if(app.process.pid)await app.stopServer();
    const detail={mode,error,originalPid:pid,state:value?.state,returnedPid:value?.pid,players:value?.stats?.playersOnline,memory:value?.stats?.serverMemoryMiB,readingError:value?.error};
    console.log(JSON.stringify(detail));
    if(mode==='steady'){
      assert.equal(value.state,'running');assert.equal(value.pid,pid);assert.equal(value.stats.playersOnline,7);
    }else if(mode==='dashboard')assert.match(error,/changed/i);
    else if(error){assert.match(error,/changed/i);}
    else {assert.equal(value.pid,null);assert.equal(value.stats.playersOnline,null);assert.equal(value.stats.serverMemoryMiB,null);}
  });
}

for (const mode of ['empty','joined','standard log','translated log','uncached control']) {
 test('armed idle Stop with a real stand-in: '+mode,{timeout:60000},async t=>{
  const hold=net.createServer();hold.listen(0,local);await once(hold,'listening');
  const port=hold.address().port;
  const { app,server,props,profile,ledger }=await rig(t,port,{warmFileChecks:()=>{}});
  await new Promise(r=>hold.close(r));
  const source=`
    const net=require('node:net');const fs=require('node:fs');
    const replies=${JSON.stringify([0,1].map(online=>[...statusResponse(JSON.stringify({players:{online,max:20}}))]))};
    let count=0;const timer=setTimeout(()=>process.exit(5),9000);
    const listener=net.createServer(s=>s.once('data',()=>s.end(Buffer.from(replies[count]))));
    listener.listen(${port},'127.0.0.1',()=>console.log('Done (0.2s)!'));
    require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
      if (line==='join') {
        count=1;
        if(process.argv[1]==='standard log')console.log('[12:34:10] [Server thread/INFO]: Alex joined the game');
        if(process.argv[1]==='translated log')console.log('[12:34:10] [Server thread/INFO]: Alex se unió a la partida');
        console.log('changed');
      }
      if (line==='stop'){
        console.log('stop with '+count+' online');
        fs.writeFileSync('world-marker.txt','players on stop: '+count);
        listener.close(()=>{clearTimeout(timer);process.stdin.destroy()});
      }
    });`;
  await ledger.startHosting();
  const launch=new ServerProcess({cwd:server.serverDir,executable:process.execPath,args:['-e',source,mode]});
  app.process=launch;
  const joined=Promise.withResolvers();const lines=[];
  launch.on('line',line=>{lines.push(line);app.ingestPlayerLog(server.id,line);if(line==='changed')joined.resolve();});
  await launch.start();const initial=server.snapshotId;
  try {
    await app.saveServerSchedule(server.id,{name:'Idle',action:'idle',intervalMinutes:1,enabled:true});
    const write=app.persistSchedules.bind(app);
    let verified;
    app.persistSchedules=async rows=>{
      await write(rows);
      if(rows[0].lastOutcome==='Started; completion unconfirmed'){
        if(mode!=='empty'){launch.sendCommand('join');await joined.promise;}
        verified=(await queryLocalMinecraft(port)).online;
        if(mode==='uncached control')app.playerSamples.delete(server.id);
      }
    };
    const now=Date.now();app.emptySince=now-61000;
    await app.tickServerSchedules(now);
    const [saved]=await readSchedules(profile);
    const state=await ledger.status();
    const marker=await readFile(path.join(server.serverDir,'world-marker.txt'),'utf8');
    console.log(JSON.stringify({mode,verified,lines,marker,state:launch.state,ledger:state.state,revisionChanged:server.snapshotId!==initial,outcome:saved.lastOutcome}));
    assert.equal(verified,mode==='empty'?0:1);
    assert.equal(launch.state,mode==='empty'?'offline':'running');
    assert.equal(state.state,mode==='empty'?'owned':'hosting');
  }finally{
    if(launch.pid)await app.stopServer();await launch.whenClosed();
  }
 });
}

for (const scenario of ['join and leave','chat about another player']) {
 test(scenario,async t=>{
   const peer=await serverFixture(t,(sock,request)=>{if(readHandshake(request))sock.end(statusResponse(JSON.stringify({players:{online:0,max:20}})))});
   const {app,ledger,server}=await rig(t,peer.port);
   const sent=[];
   await ledger.startHosting();app.process=Object.assign(new EventEmitter(),{pid:101,state:'running',sendCommand(s){sent.push(s)}});
   await app.saveServerSchedule(server.id,{name:'Welcome',action:'welcome',command:'Hello {player}',intervalMinutes:1,enabled:true});
   const log=message=>app.ingestPlayerLog(server.id,'[11:22:33] [Server thread/INFO]: '+message);
   if(scenario==='join and leave'){log('Alex joined the game');log('Alex left the game');}
   if(scenario==='chat about another player'){log('Alex joined the game');log('<Alex> I keep seeing: Birch joined the game');log('Alex left the game');}
   const known=await app.knownPlayers(server.id);
   console.log({scenario,sent,known});
   await ledger.stopHosting(server.snapshotId);
   assert.deepEqual([sent.length,known],[1,0]);
 });
}
for(const caseName of ['ordinary','quote','real','metaspace flag','long output','stale report','old report new crash']){
  test(caseName, async t=>{
    const {app,server}=await rig(t,0);
    const scheduled=[];
    app.serverHostingPrefs=()=>({autoRestartOnCrash:true});
    app.scheduleCrashRestart=id=>scheduled.push(id); // no game, no actual timer or launch
    if(caseName==='quote')app.log('[12:10:10] [Server thread/INFO]: <Mia> java.lang.OutOfMemoryError: Java heap space',server.id);
    if(caseName==='metaspace flag')app.log('JVM flags: -XX:MaxMetaspaceSize=256m',server.id);
    if(caseName==='long output')for(let i=0;i<20;i++)app.log('preparing '+i+' '+ 'x'.repeat(16200),server.id);
    if(caseName==='stale report'||caseName.startsWith('old report')){
      const folder=path.join(server.serverDir,'crash-reports');await mkdir(folder,{recursive:true});
      const old=path.join(folder,'previous-launch.txt');await writeFile(old,'java.lang.OutOfMemoryError: Java heap space');
      const {utimes}=await import('node:fs/promises');await utimes(old,new Date(),new Date(Date.now()-50000));
    }
    const ordinary=caseName==='ordinary'||caseName==='old report new crash';
    app.log(ordinary?'process exited unexpectedly':'[12:10:11] [Server thread/ERROR]: Failed to load level.dat',server.id);
    await app.handleUnexpectedCrash(server.id,server.serverDir,false,Date.now()-2000);
    const {category,filename}=app.lastCrashByServer.get(server.id);
    console.log({caseName,category,filename,restartQueued:scheduled.length});
    assert.equal(scheduled.length,ordinary?1:0);
    assert.equal(category,ordinary?'unknown':'world-corrupt');
  });
}

for (const connected of [true,false]) {
  test(`Rust performance and dashboard do not borrow players from another Minecraft port, connected=${connected}`, async t => {
    let wrongCalls = 0;
    const peer=await serverFixture(t,(socket,request)=>{
      if(!readHandshake(request))return;
      wrongCalls++;socket.end(statusResponse(JSON.stringify({players:{online:7,max:21}})));
    });
    const {app}=await rig(t,peer.port,{warmFileChecks:()=>{}});
    await app.createRustServer({name:'Harbor',installNow:false,seed:1234});
    const server=app.activeServer();
    await writeFile(path.join(server.serverDir,'server.properties'), `server-port=${peer.port}\n`);
    const proc=Object.assign(new EventEmitter(),{pid:789,state:'running', sendCommand(){},rcon:connected ? {
      isConnected: true, command: async cmd => {assert.equal(cmd,'playerlist');return JSON.stringify([{DisplayName:'Sam'}]);},
      playerList: async () => [{name:'Sam'}],
    } : undefined});
    app.process=proc;
    app.metrics.sample=async pid=>({pid,cpuPercent:10,memoryMiB:236,uptimeSeconds:45,processCount:2,sampledAt:Date.now(),error:null});
    const perf=await app.getServerPerformance(server.id);
    const dash=await app.getServerDashboard(server.id);
    t.diagnostic(JSON.stringify({wrongCalls,stats:perf.stats.playersOnline,dashboard:dash.players.online}));
    assert.equal(wrongCalls,0);
    assert.equal(perf.stats.playersOnline,connected?1:null);
    assert.equal(dash.players.online,connected?1:null);
  });
}

test('UUID and exit quotes are chat, not changes to the players list',async()=>{
  const {parsePlayerLogLine} = await core('player-admin');
  const uuid='UUID of player Birch is 22222222-2222-4222-8222-222222222222';
  assert.equal(parsePlayerLogLine('[User Authenticator #1/INFO]: '+uuid)?.kind,'uuid');
  for (const quoted of [uuid,'Birch left the game','Birch joined the game']) {
    for(const prefix of ['[00:00:10] [Server thread/INFO]: <Alex> ', '[17:20:10 INFO]: [Not Secure] <Alex> ', '[Server thread/INFO]: System chat: <Alex> ']) {
      assert.equal(parsePlayerLogLine(prefix+'My log said: '+quoted),null);
    }
  }
});

test('Idle Stop cannot borrow an empty count from a different loopback listener on the same port', {timeout: 60000}, async t => {
  let calls = 0;
  const other = await serverFixture(t, (sock, request) => {
    if (!readHandshake(request)) return;
    calls++;
    sock.end(statusResponse(JSON.stringify({ players: { online: 0, max: 5 } })));
  });
  const { app, server, props, original } = await rig(t, other.port, { standIn: true, warmFileChecks: () => {} });
  await writeFile(props, original.replace('127.0.0.1', '127.0.0.2'));
  const reply = statusResponse(JSON.stringify({ players: { online: 2, max: 20 } }));
  const code = `
    const net = require('node:net');
    const end = setTimeout(() => process.exit(5), 15000);
    const listener = net.createServer(socket => socket.once('data', () => socket.end(Buffer.from(${JSON.stringify([...reply])}))));
    listener.listen(${other.port}, '127.0.0.2', () => console.log('Done (' + listener.address().port + ')'));
    process.stdin.on('data', data => { if (data.toString().includes('stop')) listener.close(() => { process.stdin.destroy(); clearTimeout(end); }); });`;
  const file = path.join(path.dirname(server.serverDir), 'two-local.cjs');
  await writeFile(file, code);
  await app.saveProfile({ executable: process.execPath, args: [file] });
  let proc;
  try {
    await app.startServer(true); proc = app.process;
    assert.equal(app.launchHeap.port, other.port);
    // A later settings edit is for the next launch, not this one.
    await writeFile(props, original);
    const online = await app.knownPlayers(server.id, true);
    let stopped = false;
    await app.saveServerSchedule(server.id, { action: 'idle', name: 'Idle', enabled: true, intervalMinutes: 1 });
    app.stopForSchedule = async () => { stopped = true; };
    const now = Date.now(); app.emptySince = now - 61000;
    await app.tickServerSchedules(now);
    t.diagnostic(JSON.stringify({online,stopped,calls,scope:app.launchHeap.bindHost,port:other.port}));
    assert.notEqual(online, 0);
    assert.equal(stopped, false);
    assert.equal(calls, 0);
    assert.equal(proc.state, 'running');
  } finally { if (proc?.pid) await app.stopServer(); await proc?.whenClosed(); }
});
