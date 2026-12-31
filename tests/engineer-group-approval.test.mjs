import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs, { mkdtemp, rm, readdir } from 'node:fs/promises';
const local = file => import('../' + file);
const core = name => local(`dist/src/core/${name}.js`);
const { SeedHostApplication } = await core('application');
const { AgenticHelper } = await core('agentic-helper');
const { createIdentity } = await core('peer-transport');
const { RelayNode } = await core('relay');
const { fabricServerDir, fakeModrinth, modJar } = await local('tests/fabric-fixtures.mjs');
test('a parked Update all approval cannot change a mod added on another PC after the proposal', { timeout: 30000 }, async t => {
  const root = await mkdtemp(path.join(process.env.TMPDIR, 'engineer-newer-'));
  const source = await fabricServerDir(root, path.join(root, 'fixture'));
  const version = async (id, number, date) => ({ id, number, date, bytes: await modJar(root, { id: 'lights', name: 'Lights', version: number }) });
  const versions = [await version('LightV01', '1.0.0', '2026-10-01T01:00:00Z')];
  const { client, requests } = await fakeModrinth(t, [{ id: 'Light123', slug: 'lights', title: 'Lights', client_side: 'unsupported', versions }]);
  // The shared loopback fixture doesn't implement the bulk /projects endpoint. Supply title metadata only.
  t.mock.method(client, 'projects', async ids => ids.map(id => ({ id, slug: 'lights', title: 'Lights', description: '', iconUrl: null, downloads: 0 })));
  const options = { modrinth: client, groupHandbackCheckMs: 0 };
  const owner = new SeedHostApplication(path.join(root, 'owner'), await createIdentity(), options);
  const member = new SeedHostApplication(path.join(root, 'member'), await createIdentity(), options);
  const relay = new RelayNode(path.join(root, 'relay'), await createIdentity(), { log() {}, name: 'Shared' });
  t.after(async () => { try { await member.close(); await owner.close(); } finally { await relay.close(); await rm(root, { recursive: true, force: true, maxRetries: 5 }); } });
  await relay.open(); await relay.listen({ host: '127.0.0.1', port: 0 });
  await owner.open(); await member.open();
  const pin = relay.identity.fingerprint;
  await relay.trust('Owner', owner.identity.fingerprint); await relay.setOwner(owner.identity.fingerprint);
  await owner.addPeer({ name: relay.name, fingerprint: pin, ...relay.endpoint });
  await owner.importExisting(source, true);
  await owner.saveRelay({ fingerprint: pin, parkOnStop: false });
  await member.joinHostingGroup({ code: (await owner.createInvite()).code, name: 'Member' });
  await owner.parkAtRelay(); await relay.settled();
  const view = async (app, label) => {
    const s = (await app.getState()).server;
    const mods = await readdir(path.join(s.serverDir, 'mods')).catch(error => { if (error.code === 'ENOENT') return []; throw error; });
    console.log(JSON.stringify({ label, revision: s.snapshotId.slice(0, 9), ownerState: s.ownership.state, mods }));
    return { s, mods };
  };
  const initial = await view(owner, 'proposal target');
  const helper = new AgenticHelper(owner, { async chatAgent() {
    return { content: '', model: 'fixture', quota: null, toolCalls: [{ id: 'update', type: 'function', function: { name: 'update_all_mods', arguments: '{}' } }] };
  } });
  const proposal = (await helper.sendUserMessage('Check existing mods')).reply.proposals[0];
  assert.equal(proposal.status, 'pending');
  await member.claimPendingGroup(pin); await relay.settled();
  await member.parkAtRelay(); await relay.settled();
  const { s } = await view(member, 'member before');
  await member.installMod({ serverId: s.id, projectId: 'Light123' }); await relay.settled();
  const memberView = await view(member, 'member saves new mod');
  assert.deepEqual(memberView.mods, ['lights-1.0.0.jar']);
  assert.notEqual(memberView.s.snapshotId, initial.s.snapshotId);
  versions.push(await version('LightV02', '2.0.0', '2026-12-01T01:00:00Z'));
  await view(owner, 'owner before approval');
  const result = await helper.approveProposal(proposal.id); await relay.settled();
  console.log(JSON.stringify({ status: result.status, message: result.resultMessage, downloads: requests.filter(r => r.startsWith('/files/')) }));
  const final = await view(owner, 'owner after approval');
  await member.claimFromRelay(); await relay.settled();
  const received = await view(member, 'member reads back published result');
  await member.parkAtRelay(); await relay.settled();
  assert.deepEqual(received.mods, ['lights-1.0.0.jar'], 'the stale approval changed the shared mod after the proposal');
  assert.equal(final.mods.includes('lights-2.0.0.jar'), false, 'the stale approval changed a mod that did not exist when proposed');
  assert.equal(result.status, 'failed');
});

for (const pathToApproval of ['add','bulk']) {
  for (const interrupt of (pathToApproval === 'add' ? ['download','none'] : ['metadata','download','none'])) {
    test(`Engineer ${pathToApproval}: account changed during ${interrupt} must not leave an unauthorized mod`, {timeout:60000}, async t => {
      const root = await mkdtemp(path.join(process.env.TMPDIR, 'approval-'));
      const source = await fabricServerDir(root, path.join(root, 'fixture'));
      const version = async (id, number, date) => ({id, number, date, bytes: await modJar(root, {id:'lights', name:'Lights', version:number})});
      const versions = [await version('LightV01','1.0.0','2026-10-01T01:00:00Z')];
      const {client, requests} = await fakeModrinth(t, [{id:'Light123',slug:'lights',title:'Lights',client_side:'unsupported',versions}]);
      t.mock.method(client,'projects',async ids=>ids.map(id=>({id,slug:'lights',title:'Lights',description:'',iconUrl:null,downloads:0})));
      const identity = await createIdentity();
      const open = () => new SeedHostApplication(path.join(root,'profile'), identity, {modrinth:client, groupHandbackCheckMs:0});
      let app = open();
      t.after(async()=>{ try{await app.close();}finally{await rm(root,{recursive:true,force:true,maxRetries:5});} });
      await app.open(); await app.importExisting(source, true);
      const {server} = await app.getState();
      const bulk = pathToApproval === 'bulk';
      if (bulk) {
        await app.installMod({serverId:server.id, projectId:'Light123'});
        versions.push(await version('LightV02','2.0.0','2026-12-01T01:00:00Z'));
        requests.length=0;
      }
      const premium = {accountGeneration: 1, async chatAgent(){
        return {content:'',model:'fixture',quota:null,toolCalls:[{id:'add',type:'function',function:{name:bulk?'update_all_mods':'install_modrinth_mod',arguments:JSON.stringify({projectId:'Light123',title:'Lights'})}}]};
      }};
      const helper = new AgenticHelper(app,premium);
      const proposal = (await helper.sendUserMessage('Manage my mods')).reply.proposals[0];
      assert.equal(proposal.status,'pending');
      if (interrupt!=='none') {
        const object = interrupt==='metadata'?app:client;
        const method = interrupt==='metadata'?'describeInstalledMods':'download';
        const original = object[method].bind(object);
        t.mock.method(object,method,async(...args)=>{
          const result=await original(...args);
          premium.accountGeneration += 2;
          return result;
        });
      }
      const result = await helper.approveProposal(proposal.id);
      await app.close();app=open();await app.open();
      const current = (await app.getState()).server;
      const actual = await readdir(path.join(current.serverDir,'mods')).catch(e=>{if(e.code!=='ENOENT')throw e;return [];});
      const downloads = requests.filter(r=>r.startsWith('/files/'));
      t.diagnostic(JSON.stringify({status:result.status, message:result.resultMessage,actual,downloads}));
      if (interrupt==='none') {
        assert.equal(result.status,'applied',result.resultMessage);
        assert.deepEqual(actual,[bulk?'lights-2.0.0.jar':'lights-1.0.0.jar']);
      } else {
        assert.equal(premium.accountGeneration,3,'delayed path exercised exactly once');
        assert.deepEqual(actual,bulk?['lights-1.0.0.jar']:[]);
        assert.equal(result.status,'failed');
        if (interrupt==='metadata') assert.equal(downloads.length,0);
      }
    });
  }
}
