import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { SeedHostApplication } from '../dist/src/core/application.js';
import { AgenticHelper } from '../dist/src/core/agentic-helper.js';
import { createIdentity } from '../dist/src/core/peer-transport.js';

async function world(t) {
  const dir = await mkdtemp(path.join(process.env.TMPDIR, 'edit-guard-'));
  const source = path.join(dir, 'original'), root = path.join(dir, 'profile');
  const identity = await createIdentity();
  const open = async () => {
    const app = new SeedHostApplication(root, identity, { groupHandbackCheckMs: 0 });
    await app.open();
    return app;
  };
  let app = await open();
  t.after(async () => {
    await app.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  await mkdir(source);
  await writeFile(path.join(source, 'server.properties'), 'motd=initial\nmax-players=12\n');
  await app.importExisting(source, true);
  const current = async () => (await app.getState()).server;
  return { app, root, source, current, reopen: async () => { await app.close(); app = await open(); return app; } };
}

for (const phase of ['reply', 'approval', 'backup', 'unrelated edit']) {
  test(`Engineer respects a newer Settings save without a new snapshot: ${phase}`, async t => {
    const { app, current, source, reopen } = await world(t);
    const { id, snapshotId } = await current();
    const edit = async () => app.saveServerSettings(id, phase === 'unrelated edit' ? { 'max-players': '18' } : { motd: 'intentional' });
    const helper = new AgenticHelper(app, {
      async chatAgent() {
        if (phase === 'reply') await edit();
        const batch = phase === 'approval';
        return { content: '', model: 'fixture', quota: null, toolCalls: [{ id: 'p', type: 'function', function: {
          name: batch ? 'edit_server_properties_batch' : 'edit_server_property',
          arguments: JSON.stringify(batch ? { changes: { motd: 'proposed', 'max-players': '10' } } : { key: 'motd', value: 'proposed' }),
        } }] };
      },
    });
    if (phase === 'backup') {
      const save = app.createSnapshot.bind(app);
      t.mock.method(app, 'createSnapshot', async id => { await save(id); await edit(); }, { times: 1 });
    }
    helper.setAutoApproveSafeFixes(phase === 'reply');
    const proposal = (await helper.sendUserMessage('Set the MOTD.')).reply.proposals[0];
    if (phase === 'approval' || phase === 'unrelated edit') {
      await edit();
      assert.equal((await current()).snapshotId, snapshotId);
    }
    const result = phase === 'reply' ? proposal : await helper.approveProposal(proposal.id);
    await reopen();
    const saved = await readFile(path.join((await current()).serverDir, 'server.properties'), 'utf8');
    assert.equal(await readFile(path.join(source, 'server.properties'), 'utf8'), 'motd=initial\nmax-players=12\n');
    if (phase === 'unrelated edit') {
      assert.match(saved, /^motd=proposed$/m);
      assert.match(saved, /^max-players=18$/m);
      assert.equal(result.status, 'applied');
    } else {
      assert.match(saved, /^motd=intentional$/m);
      assert.match(saved, /^max-players=12$/m);
      assert.equal(result.status, 'failed');
      assert.match(result.resultMessage, /changed|again/i);
    }
  });
}

for (const change of [true, false]) {
  test(`Engineer checks the launch profile before setting RAM (changed: ${change})`, async t => {
    const { app, current } = await world(t);
    await app.saveProfile({ executable: 'java', args: ['-Xmx2048M', '-jar', 'server.jar'] });
    // Exercise the actual profile store, without executing or probing Java.
    t.mock.method(app, 'configureSimpleProfile', async ({ javaExecutable, memoryMiB }) => {
      await app.saveProfile({ executable: javaExecutable, args: [`-Xmx${memoryMiB}M`, '-jar', 'server.jar'] });
    });
    const helper = new AgenticHelper(app, {
      async chatAgent() {
        return { content: '', model: 'fixture', quota: null, toolCalls: [{ id: 'p', type: 'function', function: {
          name: 'set_minecraft_memory', arguments: JSON.stringify({ memoryMiB: 3072 }),
        } }] };
      },
    });
    const proposal = (await helper.sendUserMessage('Tune memory.')).reply.proposals[0];
    if (change) await app.saveProfile({ executable: 'java', args: ['-Xmx4096M', '-jar', 'server.jar'] });
    const result = await helper.approveProposal(proposal.id);
    assert.equal((await current()).profile.args[0], change ? '-Xmx4096M' : '-Xmx3072M');
    assert.equal(result.status, change ? 'failed' : 'applied');
  });
}

for (const stage of ['reply', 'approval']) {
  test(`a changed snapshot after A to B to A cancels the Engineer ${stage}`, async t => {
    const { app, current, root, reopen } = await world(t);
    const a = await current();
    const second = path.join(root, 'second-source');
    await mkdir(second);
    await writeFile(path.join(second, 'server.properties'), 'motd=second\n');
    await app.importExisting(second, true);
    const b = await current();
    await app.selectServer(a.id);
    const changeRevision = async () => {
      await app.selectServer(b.id);
      await app.selectServer(a.id);
      await app.saveServerSettings(a.id, { 'max-players': '19' });
      await app.createSnapshot(a.id);
      assert.notEqual((await current()).snapshotId, a.snapshotId);
    };
    const helper = new AgenticHelper(app, { async chatAgent() {
      if (stage === 'reply') await changeRevision();
      return { content: '', model: 'fixture', quota: null, toolCalls: [{ id: 'p', type: 'function', function: {
        name: 'edit_server_property', arguments: JSON.stringify({ key: 'motd', value: 'stale' }),
      } }] };
    } });
    if (stage === 'reply') {
      helper.setAutoApproveSafeFixes(true);
      await assert.rejects(helper.sendUserMessage('Change MOTD'), /world changed/i);
    } else {
      const proposal = (await helper.sendUserMessage('Change MOTD')).reply.proposals[0];
      await changeRevision();
      assert.equal((await helper.approveProposal(proposal.id)).status, 'failed');
    }
    const opened = await reopen();
    const read = async () => readFile(path.join((await current()).serverDir, 'server.properties'), 'utf8');
    assert.match(await read(), /^motd=initial$/m);
    assert.match(await read(), /^max-players=19$/m);
    await opened.selectServer(b.id);
    assert.match(await read(), /^motd=second$/m);
  });
}
