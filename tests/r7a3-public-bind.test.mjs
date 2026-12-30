import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import net from 'node:net';
import { syncBuiltinESMExports } from 'node:module';
import { preflightMinecraftPort } from '../dist/src/core/port-preflight.js';
import { readServerPort } from '../dist/src/core/network-info.js';
import { tmpdir } from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { SeedHostApplication } from '../dist/src/core/application.js';
import { createIdentity } from '../dist/src/core/peer-transport.js';
import { PerServerPublicAddresses } from '../dist/src/core/public-address.js';
import { sharedJoinRecord, groupAddressGoneAtPlayit } from '../dist/src/core/group-address.js';
import { AddressHealthMonitor, addressHealthView } from '../dist/src/core/address-health.js';
import { queryLocalMinecraft } from '../dist/src/core/minecraft-status.js';
import { readHandshake, serverFixture, statusResponse } from './fixtures/minecraft-status-fixtures.mjs';

// Only pure projection functions; do not import Electron or launch a UI.
const main = await fs.readFile(new URL('../dist/apps/desktop/main.js', import.meta.url), 'utf8');
function section(begin, end) {
  const start = main.indexOf(begin), stop = main.indexOf(end, start);
  assert.ok(start >= 0 && stop > start && stop - start < 5000);
  return main.slice(start, stop);
}
const projections = Function('state', 'backend', 'publicAddress', 'sharedAddresses', 'sharedJoinRecord', 'addressHealth','health = {deleted:[]}', `
  const helperPorts = [];
  ${section('function activeHostedJoin(', 'function publishHolderEndpoint(')}
  ${section('const ownDeleted = (id)', 'const bedrockPublic = (server)')}
  return { badge: publicJoin(state.servers[0]).publicJoinAddress, holder: activeHostedJoin(state, helperPorts) };
`);
const loopback = '127.0.0.1', otherBind = '192.0.2.19'; // inert property only; never bound, queried or resolved

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(tmpdir(), 'r7a3-bind-'));
  const profile = path.join(root, 'profile'), source = path.join(root, 'source');
  const local = await serverFixture(t, (socket, bytes) => {
    if (readHandshake(bytes)) socket.end(statusResponse(JSON.stringify({ players: {
      online: 1, max: 10, sample: [{ name: 'Listener_A' }],
    } })));
  });
  const alternate = await serverFixture(t, (socket, bytes) => {
    if (readHandshake(bytes)) socket.end(statusResponse(JSON.stringify({ players: {
      online: 1, max: 8, sample: [{ name: 'Listener_B' }],
    } })));
  });
  const app = new SeedHostApplication(profile, await createIdentity(), {groupHandbackCheckMs: 0, groupDisbandCheckMs: 0});
  const f = { app, root, local, alternate, probes: [], rows: [], sent: [], agent: randomUUID() };
  t.after(async () => {
    await f.manager?.close();
    app.groupHostSession = undefined;
    app.process = undefined;
    if (f.server) { delete f.server.group; await app.ledger().stopHosting(f.server.snapshotId); }
    await app.close();
    await fs.rm(root, {recursive:true, force:true, maxRetries:5});
  });
  await fs.mkdir(source);
  await fs.writeFile(path.join(source, 'server.properties'), 'server-port=0\nmotd=World_B\n');
  await app.open(); clearInterval(app.scheduleTimer);
  await app.importExisting(source, true);
  const server = app.activeServer();
  f.server = server;
  server.group = { fingerprint: 'b'.repeat(64), parkOnStop: false };
  await app.ledger().startHosting();
  app.metrics.sample = async pid => ({pid, cpuPercent:null, memoryMiB:null, uptimeSeconds:7});
  app.groupHostSession = { sendEndpoint:async endpoint => f.sent.push(endpoint) };
  f.settings = (port, host) => fs.writeFile(path.join(server.serverDir, 'server.properties'), `server-port=${port}\nserver-ip=${host}\nmotd=World_B\n`);
  f.launch = async (port, host) => {
    await f.settings(port, host);
    // Real launch-time properties parser and final consistency check. Simulate
    // bind availability without ever touching an interface or rebinding a port.
    const approved = await readServerPort(server.serverDir);
    const attempts = [];
    const bind = t.mock.method(net,'createServer',()=>Object.assign(new EventEmitter(),{
      listen(options,ready){attempts.push([options.host,options.port]);ready();},close(done){done();},
    }));
    syncBuiltinESMExports();
    let bindHost;
    try { bindHost=await preflightMinecraftPort(server.serverDir,undefined,approved); }
    finally {bind.mock.restore();syncBuiltinESMExports();}
    assert.deepEqual(attempts,[[host,port]]);
    assert.equal(bindHost,host);
    app.process = Object.assign(new EventEmitter(), {pid: 801, state: 'running'});
    app.launchHeap = {process:app.process, serverId:server.id, port:approved, bindHost, maxMiB:1024};
    app.playerSamples.clear();
  };
  const api = async (_key, route, body) => {
    if (route === '/v1/agents/rundata') return { agent_id:f.agent };
    if (route === '/v1/tunnels/list') return { tunnels:structuredClone(f.rows) };
    if (route === '/tunnels/create') {
      const id = randomUUID(), data = body.origin.data;
      f.rows.push({ id, name:body.name, tunnel_type:'minecraft-java', port_type:'tcp', user_enabled:true,
        origin:{type:'agent', details:{agent_id:f.agent, config_data:{fields:[
          {name:'local_ip',value:data.local_ip},{name:'local_port',value:String(data.local_port)},
        ]}}}, connect_addresses:[{type:'auto',value:{address:'world-b.tun.ply.gg'}}] });
      return { id };
    }
    if (route === '/tunnels/update') {
      f.rows.find(row => row.id === body.tunnel_id).origin.details.config_data.fields[1].value = String(body.local_port);
      return {};
    }
    throw Error('unexpected simulated operation '+route);
  };
  f.manager = new PerServerPublicAddresses(profile, {
    api, externalAgent:true, pollMs:1, createVisibleMs:100, servers:async () => (await app.getState()).servers,
    vault:{encrypt:x=>Buffer.from(x),decrypt:b=>b.toString()}, adoptKey:async ()=>'a'.repeat(64), claim:async()=>{throw Error('no browser');},
    // Resolve only the synthetic mapping. Never use public DNS, incoming port or a real provider.
    probe:async ({host}) => {
      const row = f.rows.find(item=>item.connect_addresses[0].value.address === host);
      const [ip, p] = row.origin.details.config_data.fields;
      assert.equal(ip.value, loopback);
      const port = Number(p.value);
      assert.ok([local.port, alternate.port].includes(port));
      const sample = await queryLocalMinecraft(port);
      f.probes.push(sample.sample[0]?.name);
      return sample.error === null && sample.max !== null;
    },
  });
  await f.manager.connectAgent(); await f.manager.connected();
  f.start = async () => {
    const {servers} = await app.getState();
    await f.manager.enable(servers[0], servers);
    await f.manager.bindings.get(server.id)?.pending;
  };
  f.project = async (shared = new Map()) => {
    const state = await app.getState();
    const {badge,holder} = projections(state, app, f.manager, shared, sharedJoinRecord);
    await app.publishHostEndpoint(holder ? {address:holder.address,verifiedAt:holder.verifiedAt} : null);
    const dashboard = await app.getServerDashboard(server.id);
    const result = {port:state.servers[0].playerPort, online:dashboard.players.online, detail:dashboard.players.error,
      badge:badge?.reachability ?? null, sent:f.sent.at(-1)?.address ?? null, heard:[...f.probes]};
    t.diagnostic(JSON.stringify(result));
    return result;
  };
  return f;
}

for (const mode of ['ordinary', 'edit for next launch', 'custom', 'custom edited back', 'same port restart']) {
  test(`Custom server-ip: local status, verified badge and endpoint sent to friends agree (${mode})`, {timeout:15000}, async t => {
    const f = await fixture(t);
    const custom = mode.startsWith('custom');
    await f.launch(f.local.port,custom ? otherBind : loopback);
    if (mode === 'custom edited back') await f.settings(f.local.port,loopback);
    if (mode === 'edit for next launch') await f.settings(f.alternate.port,otherBind);
    if (custom) await f.start().catch(error=>assert.match(error.message,/server-ip|loopback/i));
    else await f.start();
    if (mode === 'same port restart') {
      const old = await f.project();
      assert.equal(old.badge,'verified');
      await f.launch(f.local.port,otherBind);
      await f.manager.probeNow((await f.app.getState()).servers[0]);
    }
    const result = await f.project();
    assert.equal(result.port, f.local.port);
    if (!custom && mode !== 'same port restart') {
      assert.equal(result.online, 1);
      assert.equal(result.badge, 'verified');
      assert.equal(result.sent, 'world-b.tun.ply.gg');
      assert.deepEqual(new Set(result.heard), new Set(['Listener_A']));
    } else {
      assert.equal(result.online, null);
      assert.match(result.detail, /server-ip/);
      assert.deepEqual([result.badge === 'verified', result.sent], [false, null],
        'a different loopback listener must not validate the world or be offered to friends');
      if (custom) assert.deepEqual(result.heard, [], 'do not probe an unrelated listener');
    }
  });
}


// Exercise the normal shared-agent branch with stub relay reads. Group address
// verification, route movement, app cache and status projection stay real.
for (const mode of ['ordinary', 'custom']) {
  test(`Shared launch cannot claim a listener at a different bind (${mode})`, {timeout:15000}, async t => {
    const f = await fixture(t), { app, server } = f;
    await f.launch(f.local.port,mode === 'custom' ? otherBind : loopback);
    const {fingerprint} = server.group;
    const peer = {fingerprint, name:'Loopback', host:loopback, port:f.alternate.port};
    const record = {version:1,agentId:f.agent,tunnelId:randomUUID(),tunnelName:'Fixture Group',address:'shared.tun.ply.gg',port:f.alternate.port};
    f.rows.push({id:record.tunnelId, name:record.tunnelName,tunnel_type:'minecraft-java',port_type:'tcp',user_enabled:true,
      origin:{type:'agent',details:{agent_id:f.agent,config_data:{fields:[
        {name:'local_ip',value:loopback},{name:'local_port',value:String(f.alternate.port)},
      ]}}},connect_addresses:[{type:'auto',value:{address:record.address}}]});
    app.options.groupAddress = f.manager.deps;
    app.saved.peers = [peer];
    const address = app.groupAddressFor(fingerprint);
    let enabled = 0;
    t.mock.method(address,'credentialFor',()=>address.credential={
      enable:async()=>{ enabled++; }, settled:async()=>{}, close:async()=>{},status:()=>({state:'reserved'}),
    });
    t.mock.method(app,'armGroupLease',()=>{});
    const simulated = {
      relayAlwaysOnStatus:async()=>null,
      relaySharedAddress:async()=>({configured:true,address:record.address,port:record.port,hosting:true}),
      relaySharedAddressKey:async()=>({record,key:'c'.repeat(64)}),
      relayStatus:async()=>({state:'transferred',owner:app.identity.fingerprint}),
      groupAddressGoneAtPlayit, LOOPBACK_UNAVAILABLE:'server-ip',
    };
    for (const name of ['startGroupSharedAddress','readGroupAddress']) {
      const body = SeedHostApplication.prototype[name].toString();
      app[name] = Function(...Object.keys(simulated),`return ({${body}}).${name}`)(...Object.values(simulated));
    }
    try {
      const started = await app.startGroupSharedAddress(server);
      const view = await app.groupAddressStatus(server.id,0);
      const result = await f.project(new Map([[server.id,view]]));
      const target = Number(f.rows[0].origin.details.config_data.fields[1].value);
      t.diagnostic(`agent launched=${enabled}, app started=${started}, moved to local listener=${target===f.local.port}`);
      if (mode === 'custom') {
        assert.match(result.detail,/server-ip/);
        assert.deepEqual([enabled,started,target,result.badge === 'verified',result.sent], [0,false,f.alternate.port,false,null]);
      } else {
        assert.deepEqual([enabled,started,target,result.badge,result.sent], [1,true,f.local.port,'verified',record.address]);
        assert.deepEqual(f.probes,['Listener_A']);
      }
    } finally {
      await app.stopGroupSharedAddress();
      app.saved.peers=[];
    }
  });
}


for (const second of ['found again', 'missing again']) {
  test(`Early wake after a provider miss: ${second} updates both badge and friend route`, {timeout:15000}, async t=>{
    const f=await fixture(t),{app,manager,server}=f;
    await f.launch(f.local.port,loopback);await f.start();
    const addressHealth=new AddressHealthMonitor({timers:false,targets:async()=>manager.healthTargets((await app.getState()).servers),
      onChange:()=>app.invalidateGroupAddressViews()});
    const sync=Function('backend','publicAddress','addressHealth','sharedJoinRecord',`
      let holderEndpointPublished = null;
      ${section('function activeHostedJoin(', 'async function publishBedrock(')}
      return syncHolderEndpoint;
    `)(app,manager,addressHealth,sharedJoinRecord);
    const refresh=async()=>{
      const state=await app.getState();
      sync(state,[]);
      const health=await addressHealthView({servers:state.servers,groupViews:new Map(),deleted:addressHealth.deleted(),
        choices:{kept:[],removing:[]},leftover:async()=>null});
      const {badge}=projections(state,app,manager,new Map(),sharedJoinRecord,addressHealth,health);
      return [badge?.address??null,f.sent.at(-1)?.address??null];
    };
    const original=await refresh();
    assert.deepEqual(original,['world-b.tun.ply.gg','world-b.tun.ply.gg']);
    const old=f.rows.pop();
    await addressHealth.tick();
    assert.equal(addressHealth.isDeleted('own:'+server.id),false);
    assert.deepEqual(await refresh(),original);
    if(second==='found again')f.rows.push(old);
    // Resume/unlock or network return before the 30 s verified cache expires.
    addressHealth.wake(); await addressHealth.tick();
    const missing=addressHealth.isDeleted('own:'+server.id);
    assert.equal(missing,second==='missing again');
    const observed=await refresh();
    t.diagnostic(JSON.stringify({missing,observed,published:f.sent.map(x=>x?.address??null)}));
    addressHealth.stop();
    assert.deepEqual(observed,missing?[null,null]:original,'both views must agree on a confirmed deletion');
  });
}

test('Reopen public manager and restart on a corrected listener: status and published route recover together', {timeout:15000},async t=>{
  const f=await fixture(t);
  await f.launch(f.local.port,otherBind);
  await f.start().catch(error=>assert.match(error.message,/server-ip|loopback/i));
  assert.equal(await f.app.knownPlayers(f.server.id,true),null);
  await f.manager.close();
  const deps=f.manager.deps;
  f.manager=new PerServerPublicAddresses(path.join(f.root,'profile'),deps);
  await f.launch(f.alternate.port,loopback);
  await f.manager.connectAgent();await f.manager.connected();
  f.manager.allowPortMove(f.server.id,f.alternate.port);
  await f.start();
  const fixed=await f.project();
  assert.deepEqual([fixed.port,fixed.online,fixed.badge,fixed.sent,fixed.heard.at(-1)],
    [f.alternate.port,1,'verified','world-b.tun.ply.gg','Listener_B']);
  assert.equal(f.rows.length,1);
});
