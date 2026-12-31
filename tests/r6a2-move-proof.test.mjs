import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { readdirSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { SeedHostApplication } from '../dist/src/core/application.js';
import { createIdentity } from '../dist/src/core/peer-transport.js';
import { scanServerFolder } from '../dist/src/core/server-location.js';
import { materializeSnapshot } from '../dist/src/core/snapshots.js';

for (const change of ['same length', 'rename', 'empty folder', 'control']) {
  test(`Move verifies the exact final nested copy before retiring the original: ${change}`, async t => {
    const root = await fs.mkdtemp(path.join(tmpdir(), 'r6a2-proof-'));
    const profile = path.join(root, 'profile'), source = path.join(root, 'Harbor'), drive = path.join(root, 'external');
    const identity = await createIdentity();
    let app;
    const reopen = async () => {
      await app?.close();
      app = new SeedHostApplication(profile, identity, { groupHandbackCheckMs: 0 });
      await app.open();
    };
    t.after(async () => { try { await app?.close(); } finally { await fs.rm(root, { recursive:true, force:true, maxRetries:5 }); } });
    await fs.mkdir(path.join(source, 'world'), {recursive:true});
    await fs.mkdir(drive);
    await fs.writeFile(path.join(source, 'world/level.dat'), 'old world');
    await reopen();
    await app.importExisting(source, true); // confirmed stopped; no launch profile, agreement, or game
    const { server } = await app.getState();
    const ignored = path.join('logs', 'retained', 'session.log.gz');
    const empty = path.join('custom', 'empty');
    await fs.mkdir(path.join(server.serverDir, path.dirname(ignored)), {recursive:true});
    await fs.mkdir(path.join(server.serverDir, empty), {recursive:true});
    await fs.writeFile(path.join(server.serverDir, ignored), 'preserve');
    await fs.writeFile(path.join(server.serverDir, 'world/level.dat'), 'new world');
    const scan = await scanServerFolder(server.serverDir);
    const report = app.reportMove.bind(app);
    let reached = false;
    app.reportMove = info => {
      report(info);
      if (reached || info.doneFiles !== scan.files.length) return;
      reached = true;
      const container = path.join(drive, 'Seed Hosting servers');
      const dir = path.join(container, readdirSync(container).find(n => n.startsWith('.seedhost-staging-')));
      const file = path.join(dir, ignored);
      if (change === 'same length') writeFileSync(file, 'replaced');
      if (change === 'rename') renameSync(file, file + '.old');
      if (change === 'empty folder') renameSync(path.join(dir, empty), path.join(dir, empty + '-other'));
    };
    const result = await app.moveServerFiles(server.id, drive).then(row => ({ removed:row.oldFolderRemoved }), e => ({ error:e.message }));
    assert.ok(reached);
    await reopen();
    const active = (await app.getState()).server;
    const observed = await fs.readFile(path.join(active.serverDir, ignored), 'utf8').catch(() => 'missing');
    t.diagnostic(JSON.stringify({change,result,observed,original:active.serverDir===server.serverDir}));
    if (change !== 'control') {
      assert.match(result.error ?? '', /copy|changed|match|correctly/i);
      assert.equal(active.serverDir, server.serverDir);
      assert.equal(observed, 'preserve');
      await app.moveServerFiles(server.id, drive);
      await reopen();
    } else assert.equal(result.removed, true);
    const moved = (await app.getState()).server;
    assert.equal(await fs.readFile(path.join(moved.serverDir, ignored), 'utf8'), 'preserve');
    assert.ok((await fs.stat(path.join(moved.serverDir, empty))).isDirectory());
    assert.equal(await fs.readFile(path.join(moved.serverDir, 'world/level.dat'), 'utf8'), 'new world');
    const restored = path.join(root, 'restored');
    await materializeSnapshot(moved.storeDir, server.snapshotId, restored);
    assert.equal(await fs.readFile(path.join(restored, 'world/level.dat'), 'utf8'), 'old world');
    assert.equal(await fs.readFile(path.join(source, 'world/level.dat'), 'utf8'), 'old world');
  });
}
