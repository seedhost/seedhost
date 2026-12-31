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
const { AgenticHelper } = await local('agentic-helper');
const { materializeSnapshot } = await local('snapshots');
const { defaultRustConfig } = await local('rust-config');
async function setup(t) {
  const root=await mkdtemp(path.join(tmpdir(),'rust-approval-'));
  const app = new SeedHostApplication(path.join(root,'profile'),await createIdentity(),{groupHandbackCheckMs:0});
  t.after(async()=>{ try{await app.close();}finally{await rm(root,{recursive:true,force:true,maxRetries:5});} });
  await app.open();
  const {serverId:id}=await app.createRustServer({ name:'Synthetic', seed:45, installNow:false, modFramework:'oxide' });
  const { server }=await app.getState();
  await app.installRustPlugin(id,{filename:'Lights',code:'// chosen'});
  await app.writeRustPluginConfig(id,'Lights','{"count":101}');
  const propose = async (name,args,automatic=false)=>{
    const helper=new AgenticHelper(app,{ async chatAgent() { return { content:'',model:'synthetic',quota:null,
      toolCalls:[{id:'one', type:'function', function:{name, arguments:JSON.stringify({...args,reason:'synthetic'})} }] }; } });
    helper.setAutoApproveSafeFixes(automatic);
    const proposal=(await helper.sendUserMessage('Synthetic request')).reply.proposals?.[0];
    if (!proposal) return async () => ({status:'not proposed'});
    return () => helper.approveProposal(proposal.id);
  };
  return { root, app, server, id, propose };
}
for(const newer of [false,true]) {
  test(`Engineer plugin edit retained intervening user choices (later edit: ${newer})`, async t=>{
    const {app,server,id,propose} = await setup(t);
    const approve = await propose('edit_rust_plugin_config',{pluginName:'Lights', jsonContent:'{"count":202}'});
    if (newer) await app.writeRustPluginConfig(id,'Lights','{"count":303}');
    const result = await approve();
    const count=JSON.parse((await app.readRustPluginConfig(id,'Lights')).content).count;
    console.log({ newer, status:result.status, count, revisionAdvanced:server.snapshotId!==(await app.getState()).server.snapshotId });
    assert.equal(count,newer?303:202);
    assert.equal(result.status,newer?'failed':'applied');
  });
}
test('destructive Engineer removal keeps a restorable pre-edit plugin backup', async t=>{
  const {root,app,server,propose}=await setup(t);
  const result = await (await propose('remove_rust_plugin',{pluginName:'Lights'}))();
  const saved=(await app.getState()).server;
  const readback=path.join(root,'restore');
  await materializeSnapshot(saved.storeDir,saved.snapshotId,readback);
  const restored = await readFile(path.join(readback,'oxide/plugins/Lights.cs'),'utf8').catch(()=>null);
  console.log({ status:result.status, existingPlugins:(await app.listRustPlugins()).length, revisionAdvanced:server.snapshotId!==saved.snapshotId, restored });
  assert.equal(result.status,'applied');assert.equal(restored,'// chosen');
});
for(const patch of [{identity:'other'}, {modFramework:'vanilla'}, {seed:46}]) {
  test(`Engineer automatic settings scope: ${Object.keys(patch)[0]}`,async t=>{
    const {app,id,propose}=await setup(t);
    const approve=await propose('edit_rust_config',{patch},true);
    const cfg=(await app.getRustInfo(id)).config;
    console.log({ attempted:Object.keys(patch), identity:cfg.identity,framework:cfg.modFramework,seed:cfg.seed });
    assert.equal(cfg.identity,'seedhost'); assert.equal(cfg.modFramework,'oxide');
    assert.equal(cfg.seed,patch.seed??45);
  });
}

for (const when of ['proposal','during reply','flushing','cancelled']) {
  test(`Engineer must not overwrite Rust plugin settings changed at ${when}`,async t=>{
    const {app,server}=await setup(t);
    const file=path.join(server.serverDir,'oxide','config','Lights.json');
    const edit=()=>writeFile(file,'{"count":707}');
    const helper=new AgenticHelper(app,{ async chatAgent() {
      if(when==='during reply') await edit();
      return {content:'',model:'fixture',quota:null,toolCalls:[{id:'one',type:'function',function:{name:'edit_rust_plugin_config',
        arguments:JSON.stringify({pluginName:'Lights',jsonContent:'{"count":404}',reason:'test'})}}]};
    }});
    const proposal=(await helper.sendUserMessage('Test setting')).reply.proposals?.[0];
    if(when==='proposal') await edit();
    const {syncBuiltinESMExports} = await import('node:module');
    const open=fs.open;
    let reached=false;
    if(when==='flushing'||when==='cancelled') {
      fs.open=async(fileName,...args)=>{
        const h=await open(fileName,...args);
        if(String(fileName).startsWith(file+'.') && fileName.endsWith('.tmp')) {
          const sync=h.sync.bind(h);
          h.sync=async()=>{await sync();reached=true;if(when==='cancelled')helper.resetConversation();else await edit();};
        }
        return h;
      };
      syncBuiltinESMExports();
    }
    let result;
    try { if(proposal) result = await helper.approveProposal(proposal.id); }
    finally{fs.open=open;syncBuiltinESMExports();}
    assert.equal(reached,when==='flushing'||when==='cancelled');
    assert.equal(JSON.parse(await readFile(file,'utf8')).count,when==='cancelled'?101:707);
    if(proposal) assert.equal(result.status,'failed');
    else assert.equal(when,'during reply');
  });
}
for (const action of ['remove_rust_plugin','toggle_rust_plugin']) {
  test(`Engineer will not ${action} after its source is replaced`, async t=>{
    const {app,id,server,propose}=await setup(t);
    const run=await propose(action,{pluginName:'Lights',enabled:false});
    await app.installRustPlugin(id,{filename:'Lights',code:'// latest'});
    const result=await run();
    assert.equal(result.status,'failed');
    assert.equal(await readFile(path.join(server.serverDir,'oxide','plugins','Lights.cs'),'utf8'),'// latest');
  });
}
