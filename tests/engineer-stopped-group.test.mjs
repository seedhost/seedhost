import { tmpdir } from 'node:os';
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { mkdtemp, readFile, writeFile, rm, readdir } from 'node:fs/promises';
const local = file => import('../' + file);
const core = name => local(`dist/src/core/${name}.js`);
const { SeedHostApplication } = await core('application');
const { AgenticHelper } = await core('agentic-helper');
const { createIdentity } = await core('peer-transport');
const { RelayNode } = await core('relay');
const { fabricServerDir, fakeModrinth, modJar } = await local('tests/fabric-fixtures.mjs');
for (const parked of [false, true]) {
  test(`Engineer vs direct edits: ${parked ? 'parked' : 'local stopped'}`, { timeout: 75000 }, async t => {
    const root = await mkdtemp(path.join(tmpdir(), 'engineer-park-'));
    const source = await fabricServerDir(root, path.join(root, 'fixture'));
    await writeFile(path.join(source, 'server.properties'), 'view-distance=8\n');
    const bytes = await modJar(root, { id: 'lights', name: 'Lights' });
    const { client } = await fakeModrinth(t, [{ id: 'Light123', slug: 'lights', title: 'Lights', client_side: 'unsupported',
      versions: [{ id: 'LightV01', number: '1.0.0', bytes }] }]);
    const app = new SeedHostApplication(path.join(root, 'profile'), await createIdentity(), { modrinth: client, groupHandbackCheckMs: 0 });
    const relay = parked && new RelayNode(path.join(root, 'relay'), await createIdentity(), { log() {}, name: 'Shared' });
    t.after(async () => { try { await app.close(); } finally { if (relay) await relay.close(); await rm(root, { recursive: true, force: true, maxRetries: 6 }); } });
    await app.open();
    if (relay) {
      await relay.open(); await relay.listen({ host: '127.0.0.1', port: 0 });
      await relay.trust('Owner', app.identity.fingerprint); await relay.setOwner(app.identity.fingerprint);
      await app.addPeer({ name: relay.name, fingerprint: relay.identity.fingerprint, ...relay.endpoint });
    }
    await app.importExisting(source, true);
    if (relay) {
      await app.saveRelay({ fingerprint: relay.identity.fingerprint, parkOnStop: false });
      await app.parkAtRelay(); await relay.settled();
    }
    const observe = async label => {
      if (relay) await relay.settled();
      const s = (await app.getState()).server;
      const settings = await readFile(path.join(s.serverDir, 'server.properties'), 'utf8');
      const mods = await readdir(path.join(s.serverDir, 'mods')).catch(error => { if (error.code === 'ENOENT') return []; throw error; });
      console.log(JSON.stringify({ label, parked, ownership: s.ownership.state, revision: s.snapshotId.slice(0,9), settings, mods }));
      assert.equal(s.ownership.state, parked ? 'transferred' : 'owned');
      return { s, settings, mods };
    };
    const approve = async (name, args) => {
      const helper = new AgenticHelper(app, { async chatAgent() {
        return { content: '', model: 'fixture', quota: null, toolCalls: [{ id: 'edit', type: 'function', function: { name, arguments: JSON.stringify(args) } }] };
      } });
      const proposal = (await helper.sendUserMessage('Fixture edit')).reply.proposals[0];
      assert.ok(proposal);
      const result = await helper.approveProposal(proposal.id);
      console.log(JSON.stringify({ name, status: result.status, result: result.resultMessage }));
      return result;
    };
    const { s } = await observe('initial');
    const p = await approve('edit_server_property', { key: 'view-distance', value: '9' });
    const observed = await observe('after Engineer setting');
    if (p.status === 'failed') {
      assert.ok(parked); assert.match(observed.settings, /view-distance=8/);
      await app.saveServerSettings(s.id, { 'view-distance': '9' });
    }
    assert.match((await observe('after setting control')).settings, /view-distance=9/);
    const i = await approve('install_modrinth_mod', { projectId: 'Light123', title: 'Lights' });
    const mods = (await observe('after Engineer install')).mods;
    if (i.status === 'failed') {
      assert.ok(parked); assert.deepEqual(mods, []);
      await app.installMod({ serverId: s.id, projectId: 'Light123' });
    }
    assert.deepEqual((await observe('after install control')).mods, ['lights-1.0.0.jar']);
    await approve('update_all_mods', {});
    await observe('after update all (already up to date)');
    const backup = await approve('create_backup_snapshot', {});
    const removal = await approve('remove_minecraft_mod', { filename: 'lights-1.0.0.jar' });
    const after = await observe('after approval to remove the mod');
    assert.deepEqual([p.status, i.status, backup.status, removal.status], Array(4).fill('applied'));
    assert.deepEqual(after.mods, []);
    if (relay) {
      await app.claimFromRelay(); await relay.settled();
      const {server}=await app.getState();
      assert.match(await readFile(path.join(server.serverDir,'server.properties'),'utf8'), /view-distance=9/);
      assert.deepEqual(await readdir(path.join(server.serverDir,'mods')).catch(e=>{if(e.code!=='ENOENT')throw e;return [];}),[]);
      await app.parkAtRelay(); await relay.settled();
    }
  });
}
