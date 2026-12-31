import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { createServer, connect } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { RelayNode } from '../dist/src/core/relay.js';
import { gatewayStatus, startHostGameGateway } from '../dist/src/core/game-gateway.js';
import { SeedHostApplication } from '../dist/src/core/application.js';
import { createIdentity } from '../dist/src/core/peer-transport.js';
async function fixture(t){
 const root=await mkdtemp(path.join(process.env.TMPDIR,'ph-runtime-gateway-')),source=path.join(root,'source');await mkdir(source);await writeFile(path.join(source,'eula.txt'),'eula=true\n');await writeFile(path.join(source,'world.bin'),'fixture');
 const relay=new RelayNode(path.join(root,'relay'),await createIdentity(),{log:()=>{},game:{host:'127.0.0.1',port:0}});await relay.open();await relay.listen();await relay.listenGame();
 const app=new SeedHostApplication(path.join(root,'app'),await createIdentity(),{resolveGroupLaunchProfile:async(_dir,local)=>local.executable?local:{executable:process.execPath,args:[path.resolve('tools/fake-java-server.mjs'),'--lifetime-ms=30000']}});await app.open();await relay.trust('Host',app.identity.fingerprint);await app.addPeer({name:'Relay',fingerprint:relay.identity.fingerprint,...relay.endpoint});await app.saveRelay({fingerprint:relay.identity.fingerprint,parkOnStop:false});await app.importExisting(source,true);await app.parkAtRelay();await app.claimFromRelay();
 await app.saveProfile({executable:process.execPath,args:[path.resolve('tools/fake-java-server.mjs'),'--lifetime-ms=30000']});
 // The gateway now forwards to the running world's own server-port, so this fixture world declares the port it
 // serves (the same value it passes as the saved gateway port) and the echo listener is bound only after Start:
 // the launch preflight correctly refuses a world whose declared port is already taken.
 const probe=createServer();await new Promise(r=>probe.listen(0,'127.0.0.1',r));const localPort=probe.address().port;await new Promise(r=>probe.close(r));
 await writeFile(path.join((await app.getState()).server.serverDir,'server.properties'),`server-port=${localPort}\n`);
 const sockets=new Set();let echo=null;
 const openEcho=async()=>{echo=createServer(s=>{sockets.add(s);s.once('close',()=>sockets.delete(s));s.on('error',()=>{});s.pipe(s);});await new Promise(r=>echo.listen(localPort,'127.0.0.1',r));return echo;};
 t.after(async()=>{await app.close();await relay.close();for(const s of sockets)s.destroy();if(echo)await new Promise(r=>echo.close(r));await rm(root,{recursive:true,force:true});});return{root,app,relay,localPort,openEcho};
}
async function until(check){const end=Date.now()+10000;while(Date.now()<end){if(await check())return;await delay(50);}throw Error('Gateway readiness timeout');}
async function echoThrough(port){return new Promise((resolve,reject)=>{const socket=connect({host:'127.0.0.1',port}),timer=setTimeout(()=>finish(Error('echo timeout')),3000);let done=false;function finish(error,data){if(done)return;done=true;clearTimeout(timer);socket.destroy();error?reject(error):resolve(data);}socket.on('error',e=>finish(e));socket.on('connect',()=>socket.write('fixture echo'));socket.on('data',b=>finish(null,b.toString()));socket.on('end',()=>finish(Error('closed without reply')));});}
test('application starts gateway only after explicit opt-in and confirmed running holder; stop revokes it',async t=>{
 const{app,relay,localPort,openEcho}=await fixture(t);await app.startServer(true);assert.equal((await app.checkGameGateway()).ready,false);await app.stopServer();
 await app.saveGameGateway({enabled:true,localPort});assert.equal((await app.checkGameGateway()).ready,false);await app.startServer(true);
 await until(async()=>(await app.checkGameGateway()).ready);await openEcho();assert.equal(await echoThrough(relay.gameEndpoint.port),'fixture echo');
 await app.stopServer();await until(async()=>!(await app.checkGameGateway()).ready);await assert.rejects(echoThrough(relay.gameEndpoint.port));assert.equal((await app.getState()).gateway.state,'off');
});
test('host tunnel refuses an expected lineage different from confirmed relay route',async t=>{
 const{app,relay,localPort}=await fixture(t),ownership=(await app.getState()).server.ownership;let state;
 const tunnel=await startHostGameGateway(app.identity,{...relay.endpoint,fingerprint:relay.identity.fingerprint},localPort,{expectedRoute:{generation:ownership.generation,lineage:'other-lineage'},onStatus:s=>{state=s;}});t.after(()=>tunnel.close());
 await until(()=>state?.state==='error'||state?.state==='ready');assert.equal(state.state,'error');assert.equal((await app.checkGameGateway()).ready,false);await tunnel.close();
});
test('corrupt optional gateway metadata is visible and never blocks console/clean stop',async t=>{
 const{app,relay,localPort}=await fixture(t);await app.saveGameGateway({enabled:true,localPort});await app.startServer(true);await until(async()=>(await app.checkGameGateway()).ready);
 const file=path.join(app.root,'game-gateway.json');await writeFile(file,'broken optional metadata');
 const state=await app.getState();assert.match(state.gateway.detail,/unreadable/i);app.sendCommand('say metadata remains optional');await app.stopServer();
 assert.equal((await app.getState()).server.ownership.state,'transferred');assert.equal(await readFile(file,'utf8'),'broken optional metadata');await assert.rejects(app.saveGameGateway({enabled:false,localPort}),/unreadable/i);assert.equal((await gatewayStatus(app.identity,{...relay.endpoint,fingerprint:relay.identity.fingerprint})).ready,false);
});
test('unreachable group control refuses Start even when the optional player gateway is opted in',async t=>{
 const{app,relay,localPort}=await fixture(t);await app.saveGameGateway({enabled:true,localPort});await relay.close();
 await assert.rejects(app.startServer(true),/unreachable.*unknown/i);
 assert.equal((await app.getState()).server.state,'offline');assert.equal((await app.getState()).server.ownership.state,'owned');
});
test('unexpected process exit closes forwarding and fences ownership',async t=>{
 const{app,relay,localPort}=await fixture(t);await app.saveGameGateway({enabled:true,localPort});await app.saveProfile({executable:process.execPath,args:[path.resolve('tools/fake-java-server.mjs'),'--lifetime-ms=1500']});await app.startServer(true);
 await until(async()=>(await app.checkGameGateway()).ready);await until(async()=>(await app.getState()).server.ownership.state==='uncertain');await until(async()=>!(await app.checkGameGateway()).ready);assert.equal((await app.getState()).gateway.state,'off');
});
test('gateway is opt-in and refuses enabling without configured relay',async t=>{
 const root=await mkdtemp(path.join(process.env.TMPDIR,'ph-app-gateway-'));
 const app=new SeedHostApplication(root,await createIdentity());await app.open();t.after(async()=>{await app.close();await rm(root,{recursive:true,force:true});});
 assert.equal((await app.getState()).gateway.enabled,false);
 await assert.rejects(app.saveGameGateway({enabled:true,localPort:25565}),/relay/i);
 assert.equal((await app.checkGameGateway()).ready,false);
 await app.saveGameGateway({enabled:false,localPort:25566});assert.equal((await app.getState()).gateway.localPort,25566);
});

for (const kind of ['gateway', 'always-on']) test(`live gateway stream (${kind}) survives idle auto-stop when sampling reports zero`, { timeout: 30000 }, async t => {
  const { app, relay, localPort, openEcho } = await fixture(t);
  clearInterval(app.scheduleTimer); // Advance one deterministic occurrence below, never the real clock.
  await app.scheduleTick;
  const { server } = await app.getState();
  await app.saveServerSchedule(server.id, { action: 'idle', enabled: true, name: 'Stop when empty', intervalMinutes: 1 });
  if (kind === 'gateway') await app.saveGameGateway({ enabled: true, localPort });
  await app.startServer(true);
  if (kind === 'always-on') assert.ok(await app.startGroupGameTunnel(app.activeServer(), app.requireRelay(), 'Fixture'));
  await until(async () => (await app.checkGameGateway()).ready);
  await openEcho();
  const socket = connect({ host: '127.0.0.1', port: relay.gameEndpoint.port });
  socket.on('error', () => {});
  const exchange = text => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('echo timeout')), 5000);
    const closed = () => { clearTimeout(timer); reject(new Error('unexpected disconnect')); };
    socket.once('close', closed);
    socket.once('data', b => { clearTimeout(timer); socket.off('close', closed); resolve(b.toString()); });
    socket.write(text);
  });
  try {
    assert.equal(await exchange('before'), 'before');
    const now = Date.now();
    let polls = 0;
    app.samplePlayers = async () => { polls++; return { online: 0, max: 10, sample: [], error: null }; };
    app.emptySince = now - 65000;
    await app.tickServerSchedules(now);
    assert.ok(polls > 0, 'idle rule evaluated');
    assert.equal(app.process?.state, 'running');
    assert.equal(await exchange('after'), 'after');
    assert.equal((await app.checkGameGateway()).ready, true);
  } finally {
    socket.destroy();
    if (kind === 'always-on') await app.closeGroupGameTunnel();
    if (app.process?.pid) await app.stopServer();
  }
});

for (const kind of ['gateway', 'always-on']) test(`${kind} never forwards to another listener on the port of a world bound elsewhere`, { timeout: 30000 }, async t => {
  const { app, relay, localPort, openEcho } = await fixture(t);
  const file = path.join(app.activeServer().serverDir, 'server.properties');
  await writeFile(file, `server-port=${localPort}\nserver-ip=127.0.0.2\n`);
  if (kind === 'gateway') await app.saveGameGateway({ enabled: true, localPort });
  await app.startServer(true);
  try {
    // A saved edit affects only the *next* launch. The local echo listener isn't this world.
    await writeFile(file, `server-port=${localPort}\n`);
    await openEcho();
    if (kind === 'always-on') await app.startGroupGameTunnel(app.activeServer(), app.requireRelay(), 'Fixture');
    const state = () => kind === 'gateway' ? app.gatewayState : app.groupTunnelState;
    await until(async () => state().state === 'error' || (await app.checkGameGateway()).ready);
    const response = await echoThrough(relay.gameEndpoint.port).catch(() => null);
    assert.equal(response, null, 'wrong world answered a friend');
    assert.equal((await app.checkGameGateway()).ready, false);
    assert.match(state().detail, /server-ip/);
    assert.equal(app.process.state, 'running');
  } finally {
    if (kind === 'always-on') await app.closeGroupGameTunnel();
    if (app.process?.pid) await app.stopServer();
  }
});
