import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { mkdtemp, readFile, writeFile, rm, readdir } from 'node:fs/promises';
import { SeedHostApplication } from '../dist/src/core/application.js';
import { AgenticHelper } from '../dist/src/core/agentic-helper.js';
import { createIdentity } from '../dist/src/core/peer-transport.js';
import { materializeSnapshot } from '../dist/src/core/snapshots.js';
import { fabricServerDir, fakeModrinth, modJar } from './fabric-fixtures.mjs';

async function fixture(t, tool) {
  const root = await mkdtemp(path.join(process.env.TMPDIR, 'engineer-mods-'));
  const source = await fabricServerDir(root, path.join(root, 'original'));
  const bytes = await modJar(root, { id: 'lights', name: 'Lights' });
  const { client } = await fakeModrinth(t, [{ id: 'Light123', slug: 'lights', title: 'Lights', client_side: 'unsupported',
    versions: [{ id: 'LightV01', number: '1.0.0', bytes }] }]);
  const app = new SeedHostApplication(path.join(root, 'profile'), await createIdentity(), { modrinth: client, groupHandbackCheckMs: 0 });
  await app.open();
  t.after(async () => { await app.close(); await rm(root, { recursive: true, force: true, maxRetries: 5 }); });
  await app.importExisting(source, true);
  const server = (await app.getState()).server;
  await writeFile(path.join(server.serverDir, 'marker.txt'), 'right before approval');
  const helper = new AgenticHelper(app, { async chatAgent() {
    return { content: '', model: 'fixture', quota: null, toolCalls: [{ id: 'mod', type: 'function', function: {
      name: tool, arguments: JSON.stringify({ projectId: 'Light123', title: 'Lights' }),
    } }] };
  } });
  const proposal = (await helper.sendUserMessage('Manage mods')).reply.proposals[0];
  return { root, app, server, helper, approve: () => helper.approveProposal(proposal.id) };
}

test('a claimed pre-install Engineer backup restores the latest bytes without the new mod', async t => {
  const { root, app, server, approve } = await fixture(t, 'install_modrinth_mod');
  const result = await approve();
  assert.equal(result.status, 'applied', result.resultMessage);
  assert.match(result.resultMessage, /backup/i);
  assert.deepEqual(await readdir(path.join(server.serverDir, 'mods')), ['lights-1.0.0.jar']);
  const saved = (await app.getState()).server;
  assert.notEqual(saved.snapshotId, server.snapshotId, 'must not claim an older snapshot as the new backup');
  const restored = path.join(root, 'restored');
  await materializeSnapshot(saved.storeDir, saved.snapshotId, restored);
  assert.equal(await readFile(path.join(restored, 'marker.txt'), 'utf8'), 'right before approval');
  await assert.rejects(readFile(path.join(restored, 'mods', 'lights-1.0.0.jar')), { code: 'ENOENT' });
});

test('failed Engineer backup blocks the mod install', async t => {
  const { app, server, approve } = await fixture(t, 'install_modrinth_mod');
  t.mock.method(app, 'createSnapshot', async () => { throw new Error('No space left'); });
  const result = await approve();
  assert.deepEqual(await readdir(path.join(server.serverDir, 'mods')), []);
  assert.equal(result.status, 'failed');
  assert.match(result.resultMessage, /no space/i);
});

for (const outcome of ['all failed', 'partial', 'complete', 'nothing pending']) {
  test(`Engineer reports the actual Update all result: ${outcome}`, async t => {
    const { app, server, approve } = await fixture(t, 'update_all_mods');
    const names = outcome === 'nothing pending' ? [] : ['Lights', 'Trees'];
    t.mock.method(app, 'describeInstalledMods', async () => ({ serverId: server.id, mods: names.map(name => ({ name, kind: 'server', update: true })) }));
    t.mock.method(app, 'updateOneMod', async (_, { name }) => {
      if (outcome === 'all failed' || (outcome === 'partial' && name === 'Trees')) throw new Error('Interrupted download');
      return { updated: true, title: name, from: '1.0', to: '2.0' };
    });
    const result = await approve();
    if (outcome === 'all failed' || outcome === 'partial') {
      assert.equal(result.status, 'failed', result.resultMessage);
      assert.match(result.resultMessage, /Trees/);
      assert.match(result.resultMessage, /Interrupted download/);
      if (outcome === 'partial') assert.match(result.resultMessage, /Updated 1.*Lights/);
    } else {
      assert.equal(result.status, 'applied');
      assert.match(result.resultMessage, outcome === 'complete' ? /Updated 2/ : /up to date/i);
    }
  });
}

test('Engineer Undo restores only the reviewed pre-install world, keeping progress from just before approval', async t => {
  const { app, server, approve, helper } = await fixture(t, 'install_modrinth_mod');
  const result = await approve();
  assert.equal(result.status, 'applied', result.resultMessage);
  assert.match(result.undoLabel ?? '', /restore/i);
  assert.deepEqual(await readdir(path.join(server.serverDir, 'mods')), ['lights-1.0.0.jar']);
  assert.equal((await helper.undoProposal(result.id)).status, 'undone');
  const restored = (await app.getState()).server;
  assert.equal(restored.id, server.id);
  assert.deepEqual(await readdir(path.join(restored.serverDir, 'mods')), []);
  assert.equal(await readFile(path.join(restored.serverDir, 'marker.txt'), 'utf8'), 'right before approval');
});
