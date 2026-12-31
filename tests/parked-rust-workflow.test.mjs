import { tmpdir } from 'node:os';
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import vm from 'node:vm';
import fs, { mkdir, mkdtemp, readFile, writeFile, rm, readdir } from 'node:fs/promises';
const local = name => import(`../dist/src/core/${name}.js`);
const { SeedHostApplication } = await local('application');
const { createIdentity } = await local('peer-transport');
const { validateCall } = await local('ipc-policy');
const { readRustConfig } = await local('rust-config');
const { RelayNode } = await local('relay');
for (const position of ['local', 'parked', 'peer holds']) {
  test(`Rust configuration and plugin writes are published or refused: ${position}`, { timeout:60000 }, async t => {
    const root=await mkdtemp(path.join(tmpdir(),'rust-hold-'));
    const relay = new RelayNode(path.join(root,'relay'), await createIdentity(), { log() {},name:'Shared' });
    const make = async name => new SeedHostApplication(path.join(root,name),await createIdentity(),{ groupHandbackCheckMs:0 });
    const owner = await make('A'), peer = await make('B');
    t.after(async()=>{ try { await peer.close(); await owner.close(); } finally { await relay.close(); await rm(root,{ recursive:true,force:true,maxRetries:5 }); } });
    await relay.open(); await relay.listen({host:'127.0.0.1',port:0});
    await owner.open(); await peer.open();
    const {serverId:id}=await owner.createRustServer({name:'Port A',seed:77,installNow:false,modFramework:'oxide'});
    await owner.installRustPlugin(id,{filename:'Sky',code:'// V1'});
    await owner.installRustPlugin(id,{filename:'Dust',code:'// obsolete'});
    await owner.writeRustPluginConfig(id,'Sky','{"value":1}');
    await owner.createSnapshot();
    const invites = await Promise.all([0,1].map(()=>relay.createInvite({ advertise:relay.endpoint })));
    const pin=relay.identity.fingerprint;
    await owner.joinHostingGroup({ code:invites[0].code,name:'First',serverId:id,parkOnStop:true });
    const park = async app => { await app.parkAtRelay(); await relay.settled(); };
    if (position!=='local') await park(owner);
    await peer.joinHostingGroup({code:invites[1].code,name:'Second',serverId:null});
    if(position==='peer holds') await peer.claimPendingGroup(pin);
    const observe = async app=>{
      const {server}=await app.getState();
      const config=await readRustConfig(server.serverDir);
      const plugins=await app.listRustPlugins(server.id);
      return { state:server.ownership.state, rev:server.snapshotId.slice(0,10), seed:config.seed,
        plugins:plugins.map(p=>p.name+':'+p.enabled), value:JSON.parse((await app.readRustPluginConfig(server.id,'Sky')).content).value };
    };
    const before=await observe(owner);
    const outcomes=[];
    for(const [name,fn] of [
      ['settings',()=>owner.updateRustConfig(id,{seed:88})],
      ['add',()=>owner.installRustPlugin(id,{filename:'Lights',code:'// new'})],
      ['edit',()=>owner.writeRustPluginConfig(id,'Sky','{"value":2}')],
      ['disable',()=>owner.setRustPluginEnabled(id,'Sky',false)],
      ['remove',()=>owner.removeRustPlugin(id,'Dust')],
    ]) {
      try { await fn(); outcomes.push({name,ok:true}); } catch(e) { outcomes.push({name,ok:false,reason:e.message}); }
    }
    const after=await observe(owner);
    if (after.state==='owned') await park(owner);
    if(position!=='peer holds') await peer.claimPendingGroup(pin);
    const seen=await observe(peer);
    await park(peer);
    await owner.claimFromRelay(); await relay.settled();
    const reopened=await observe(owner);
    await park(owner);
    console.log(JSON.stringify({position,before,outcomes,after,seen,reopened}));
    const data=({seed,plugins,value})=>({seed,plugins,value});
    if (position!=='peer holds') {
      assert.ok(outcomes.every(o=>o.ok));
      assert.deepEqual(data(after),{seed:88,plugins:['Lights:true','Sky:false'],value:2});
    }
    if (position==='peer holds') assert.ok(outcomes.every(o=>!o.ok), 'writes on a stale non-owner copy were accepted');
    assert.deepEqual(data(seen),data(after), 'changes reported on this PC disagree with shared revision');
    assert.deepEqual(data(reopened),data(after));
  });
}
