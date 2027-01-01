import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
import { javaProbeFixture } from './java-probe-fixture.mjs';
import { AgenticHelper } from '../dist/src/core/agentic-helper.js';
import { SeedHostApplication } from '../dist/src/core/application.js';
import { createIdentity } from '../dist/src/core/peer-transport.js';

async function setup(t) {
  const dir = await fs.mkdtemp(path.join(tmpdir(), 'profile-undo-'));
  const root = path.join(dir, 'profile'), source = path.join(dir, 'source');
  const app = new SeedHostApplication(root, await createIdentity(), { groupHandbackCheckMs: 0 });
  t.after(async () => { await app.close(); await fs.rm(dir, { recursive: true, force: true, maxRetries: 5 }); });
  await app.open(); await fs.mkdir(source);
  await fs.writeFile(path.join(source, 'server.jar'), 'not executable');
  await fs.writeFile(path.join(source, 'server.properties'), 'motd=before\n');
  await app.importExisting(source, true);
  const executable = await javaProbeFixture(dir, { server: false });
  await app.saveProfile({ executable, args: ['-Xmx1024M', '-jar', 'server.jar', 'nogui'] });
  const current = async () => (await app.getState()).server;
  const premium = { accountGeneration: 1, async chatAgent() {
    return { model: 'fixture', content: null, quota: null, toolCalls: [{ id: 'one', type: 'function',
      function: { name: 'set_minecraft_memory', arguments: JSON.stringify({ memoryMiB: 1536 }) } }] };
  } };
  const helper = new AgenticHelper(app, premium);
  const [proposal] = (await helper.sendUserMessage('Adjust the memory limit')).reply.proposals;
  const change = () => helper.approveProposal(proposal.id);
  const undo = () => helper.undoProposal(proposal.id);
  return { app, root, executable, helper, premium, current, change, undo, proposal };
}

test('Undo restores only the exact prior launch profile, not the world', async t => {
  const f = await setup(t);
  const before = await f.current();
  const changed = await f.change();
  assert.equal(changed.status, 'applied', changed.resultMessage);
  assert.match(changed.undoLabel ?? '', /undo.*memory/i);
  assert.ok((await f.current()).profile.args.includes('-Xmx1536M'));
  assert.equal((await f.undo()).status, 'undone');
  const restored = await f.current();
  assert.deepEqual(restored.profile, before.profile);
  assert.equal(restored.snapshotId, before.snapshotId);
  assert.equal(restored.serverDir, before.serverDir);
});

test('A newer memory setting cannot be overwritten by a stale Undo', async t => {
  const f = await setup(t);
  await f.change();
  await f.app.saveProfile({ executable: f.executable, args: ['-Xmx2048M', '-jar', 'server.jar'] });
  await assert.rejects(f.undo(), /changed/i);
  assert.equal((await f.current()).profile.args[0], '-Xmx2048M');
});

for (const undo of [false, true]) {
  test(`A logout while the ${undo ? 'memory undo' : 'memory change'} is being saved does not publish a new profile`, async t => {
    const f = await setup(t);
    if (undo) await f.change();
    const before = await f.current();
    const open = fs.open;
    let hit = false;
    fs.open = async (file, flags, ...args) => {
      const handle = await open(file, flags, ...args);
      if (!hit && flags === 'wx' && String(file).startsWith(path.join(f.root, 'state.json.'))) {
        const sync = handle.sync.bind(handle);
        handle.sync = async () => { await sync(); hit = true; f.premium.accountGeneration++; };
      }
      return handle;
    };
    syncBuiltinESMExports();
    let result;
    try { result = await (undo ? f.undo() : f.change()).catch(error => error); }
    finally { fs.open = open; syncBuiltinESMExports(); }
    assert.equal(hit, true);
    assert.match(result.message ?? result.resultMessage, /account|conversation/i);
    assert.deepEqual((await f.current()).profile, before.profile);
    assert.deepEqual(JSON.parse(await fs.readFile(path.join(f.root, 'state.json'), 'utf8')).servers[0].profile, before.profile);
  });
}
