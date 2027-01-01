import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { AgenticHelper } from '../dist/src/core/agentic-helper.js';
import { SeedHostApplication } from '../dist/src/core/application.js';
import { createIdentity } from '../dist/src/core/peer-transport.js';
import { readSnapshot } from '../dist/src/core/snapshots.js';
import { validateCall } from '../dist/src/core/ipc-policy.js';

const property = ['edit_server_property', { key: 'motd', value: 'new choice' }];
async function setup(t, game = 'minecraft') {
  const dir = await mkdtemp(path.join(tmpdir(), 'proposal-undo-'));
  const root = path.join(dir, 'profile'), source = path.join(dir, 'original');
  const identity = await createIdentity();
  const open = async () => {
    const instance = new SeedHostApplication(root, identity, { groupHandbackCheckMs: 0 });
    await instance.open();
    return instance;
  };
  let app = await open();
  t.after(async () => { await app.close(); await rm(dir, { recursive: true, force: true, maxRetries: 5 }); });
  if (game === 'rust') await app.createRustServer({ name: 'Dry island', installNow: false, seed: 451 });
  else {
    await mkdir(source);
    await writeFile(path.join(source, 'server.properties'), 'motd=before\nmax-players=8\n');
    await writeFile(path.join(source, 'marker.txt'), 'progress');
    await app.importExisting(source, true);
  }
  const current = async () => (await app.getState()).server;
  const read = async file => readFile(path.join((await current()).serverDir, file), 'utf8');
  let next;
  const premium = { accountGeneration: 1, async chatAgent() {
    const [name, args] = next;
    return { model: 'fixture', content: null, quota: null, toolCalls: [{ id: 'one', type: 'function',
      function: { name, arguments: JSON.stringify(args) } }] };
  } };
  const helper = new AgenticHelper(app, premium);
  const apply = async (action = property) => {
    next = action;
    const [proposal] = (await helper.sendUserMessage('Apply this change')).reply.proposals;
    const result = await helper.approveProposal(proposal.id);
    assert.equal(result.status, 'applied', result.resultMessage);
    return result;
  };
  return { app, root, source, helper, current, premium, read, apply, reopen: async () => { await app.close(); app = await open(); } };
}

test('One click restores the Engineer pre-edit backup as a new revision, keeps the edited revision and survives reopening', async t => {
  const f = await setup(t);
  const initial = await f.current();
  await writeFile(path.join(initial.serverDir, 'marker.txt'), 'progress before edit');
  const applied = await f.apply();
  assert.match(applied.undoLabel ?? '', /undo|restore/i);
  assert.match(applied.backupId, /^[a-f0-9]{64}$/);
  assert.notEqual(applied.backupId, initial.snapshotId, 'bind the safety copy, not the original import');
  const edited = await f.current();
  assert.match(await f.read('server.properties'), /motd=new choice/);
  const undo = await f.helper.undoProposal(applied.id);
  assert.equal(undo.status, 'undone');
  assert.ok(!undo.undoLabel);
  const restored = await f.current();
  assert.notEqual(restored.snapshotId, applied.backupId);
  assert.notEqual(restored.snapshotId, edited.snapshotId);
  assert.equal(restored.id, initial.id);
  assert.equal(restored.ownership.snapshotId, restored.snapshotId);
  assert.equal(restored.ownership.state, 'owned');
  assert.ok((await f.app.listSnapshots()).some(row => row.id === edited.snapshotId));
  assert.match(await f.read('server.properties'), /motd=before/);
  assert.equal(await f.read('marker.txt'), 'progress before edit');
  await assert.rejects(f.helper.undoProposal(applied.id), /already|available|undo/i);
  await f.reopen();
  assert.equal((await f.current()).snapshotId, restored.snapshotId);
  assert.match(await f.read('server.properties'), /motd=before/);
});

for (const fault of ['new progress', 'local settings', 'account changed', 'cleared chat', 'new revision', 'tampered backup', 'other world']) {
  test(`Undo never overwrites or replays after ${fault}`, async t => {
    const f = await setup(t);
    const proposal = await f.apply();
    const world = await f.current();
    if (fault === 'new progress') await writeFile(path.join(world.serverDir, 'marker.txt'), 'new data');
    if (fault === 'local settings') await f.app.saveServerSettings(world.id, { motd: 'a new edit' });
    if (fault === 'account changed') f.premium.accountGeneration++;
    if (fault === 'cleared chat') f.helper.resetConversation();
    if (fault === 'new revision') await f.app.createSnapshot();
    if (fault === 'other world') await f.app.importExisting(f.source, true);
    if (fault === 'tampered backup') {
      const original = await readSnapshot(world.storeDir, proposal.backupId);
      const property = original.files.find(file => file.path === 'server.properties');
      await writeFile(path.join(world.storeDir, 'objects', property.hash), 'damaged');
    }
    const before = await f.current(), text = await f.read('server.properties'), marker = await f.read('marker.txt');
    await assert.rejects(f.helper.undoProposal(proposal.id), /changed|undo|available|backup|proposal|review|damaged/i);
    assert.equal((await f.current()).snapshotId, before.snapshotId);
    assert.equal((await f.current()).id, before.id);
    assert.equal(await f.read('server.properties'), text);
    assert.equal(await f.read('marker.txt'), marker);
  });
}

test('Undo of an approved Rust settings change uses the portable pre-edit revision without running Rust', async t => {
  const f = await setup(t, 'rust');
  const proposal = await f.apply(['edit_rust_config', { patch: { seed: 460 } }]);
  assert.match(proposal.undoLabel ?? '', /undo|restore/i);
  assert.equal((await f.app.getRustInfo(proposal.serverId)).config.seed, 460);
  await f.helper.undoProposal(proposal.id);
  assert.equal((await f.app.getRustInfo(proposal.serverId)).config.seed, 451);
  await f.reopen();
  assert.equal((await f.current()).rust.config.seed, 451);
});

test('Starting two undos cannot create two restores and a mid-restore session change cannot commit either', async t => {
  const f = await setup(t);
  const proposal = await f.apply();
  const before = await f.current();
  const original = f.app.listSnapshots.bind(f.app);
  const entered = Promise.withResolvers(), gate = Promise.withResolvers();
  t.mock.method(f.app, 'listSnapshots', async () => { entered.resolve(); await gate.promise; return original(); });
  const undo = f.helper.undoProposal(proposal.id);
  await Promise.race([entered.promise, undo.then(() => assert.fail('restore bypassed retained-history check'))]);
  try { await assert.rejects(f.helper.undoProposal(proposal.id), /already|finish|progress/i); }
  finally { f.premium.accountGeneration++; gate.resolve(); }
  await assert.rejects(undo, /account|conversation|changed/i);
  assert.equal((await f.current()).snapshotId, before.snapshotId);
  assert.match(await f.read('server.properties'), /motd=new choice/);
});

test('Only a proposal ID crosses the Undo IPC boundary, never a path, world ID or snapshot ID', async t => {
  const f = await setup(t);
  const card = await f.apply();
  const check = p => validateCall('agentHelperUndo', p, 'file:///app', 'file:///app', { senderId: 1, expectedSenderId: 1, isMainFrame: true });
  assert.deepEqual(check({ proposalId: card.id }), { proposalId: card.id });
  for (const bad of [{ proposalId: '' }, { proposalId: card.id, snapshotId: card.backupId }, { proposalId: card.id, serverId: card.serverId }]) {
    assert.throws(() => check(bad));
  }
});

for (const when of ['after the safety copy', 'before the final copy']) {
  test(`An independent settings edit ${when} cannot be rolled back by the Engineer`, async t => {
    const f = await setup(t);
    const snapshot = f.app.createSnapshot.bind(f.app);
    let calls = 0;
    t.mock.method(f.app, 'createSnapshot', async (...args) => {
      ++calls;
      const edit = () => f.app.saveServerSettings(args[0], { 'max-players': 14 });
      if (calls === 2 && when === 'before the final copy') await edit();
      await snapshot(...args);
      if (calls === 1 && when === 'after the safety copy') await edit();
    });
    const proposal = await f.apply();
    assert.match(await f.read('server.properties'), /max-players=14/);
    assert.equal(proposal.undoLabel, undefined, 'there is no safe whole-file undo for the mixed change');
    await assert.rejects(f.helper.undoProposal(proposal.id), /undo/i);
    assert.match(await f.read('server.properties'), /max-players=14/);
  });
}

test('Undo restores an Oxide plugin from its pre-removal backup and preserves the portable config', async t => {
  const f = await setup(t);
  const { serverId } = await f.app.createRustServer({ name: 'Oxide', seed: 44, modFramework: 'oxide', installNow: false });
  await f.app.installRustPlugin(serverId, { filename: 'Lights', code: '// fixture' });
  await f.app.writeRustPluginConfig(serverId, 'Lights', '{"count":101}');
  const removed = await f.apply(['remove_rust_plugin', { pluginName: 'Lights' }]);
  assert.equal((await f.app.listRustPlugins()).length, 0);
  assert.match(removed.undoLabel ?? '', /undo|restore/i);
  await f.helper.undoProposal(removed.id);
  assert.equal(await f.read('oxide/plugins/Lights.cs'), '// fixture');
  assert.equal((await f.app.readRustPluginConfig(serverId, 'Lights')).content, '{"count":101}');
});
