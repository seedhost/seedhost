import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { SeedHostApplication } from '../dist/src/core/application.js';
import { AgenticHelper } from '../dist/src/core/agentic-helper.js';
import { createIdentity } from '../dist/src/core/peer-transport.js';
import { readRustConfig } from '../dist/src/core/rust-config.js';

for (const patch of [{ pve: 'false' }, { tags: ['weekly'] }, { description: { text: 'new' } }, { pve: false }]) {
  const valid = patch.pve === false;
  test(`Engineer Rust changes validate ${JSON.stringify(patch)} as one edit`, async t => {
    const dir = await mkdtemp(path.join(process.env.TMPDIR, 'r5a2-values-'));
    const identity = await createIdentity();
    const make = () => new SeedHostApplication(dir, identity, { groupHandbackCheckMs: 0 });
    let app = make();
    t.after(async () => { try { await app.close(); } finally { await rm(dir, { recursive: true, force: true, maxRetries: 5 }); } });
    await app.open();
    await app.createRustServer({ name:'Seed', description:'Keep this', tags:'monthly', seed:7, pve:valid, installNow:false });
    const { server } = await app.getState();
    const cfg = path.join(server.serverDir, 'server/seedhost/cfg/server.cfg');
    const initial = await readFile(cfg);
    const helper = new AgenticHelper(app, { async chatAgent() {
      return { content:'', model:'fixture', quota:null, toolCalls:[{ id:'one', type:'function', function:{
        name:'edit_rust_config', arguments: JSON.stringify({ patch:{ seed:8, ...patch }, reason:'fixture' }) } }] };
    } });
    const proposal = (await helper.sendUserMessage('Adjust a Rust server')).reply.proposals?.[0];
    assert.ok(proposal);
    const result = await helper.approveProposal(proposal.id);
    await app.close();
    app = make();
    await app.open();
    const saved = await readRustConfig(server.serverDir);
    const { pve, seed, tags, description } = saved;
    assert.deepEqual({ status:result.status, pve, seed, tags, description },
      { status:valid ? 'applied' : 'failed', pve:false, seed:valid ? 8 : 7, tags:'monthly', description:'Keep this' });
    if (!valid) {
      assert.equal((await app.getState()).server.snapshotId, server.snapshotId);
      assert.ok((await readFile(cfg)).equals(initial));
    } else assert.match(await readFile(cfg, 'utf8'), /server.pve false/);
  });
}
