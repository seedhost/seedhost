import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
const core = name => import(`../dist/src/core/${name}.js`);
const { SeedHostApplication } = await core('application');
const { createIdentity } = await core('peer-transport');
const { materializeSnapshot } = await core('snapshots');

async function fixture(t, serverMoveHooks = {}) {
  const root = await fs.mkdtemp(path.join(tmpdir(), 'r6a2-recover-'));
  const profile = path.join(root, 'profile'), source = path.join(root, 'source'), drive = path.join(root, 'external');
  const identity = await createIdentity();
  let app;
  const reopen = async () => {
    await app?.close();
    app = new SeedHostApplication(profile, identity, { groupHandbackCheckMs: 0, serverMoveHooks });
    await app.open();
    return app;
  };
  t.after(async () => {
    await app?.close();
    await fs.rm(root, { recursive: true, force: true, maxRetries: 5 });
  });
  await reopen();
  await fs.mkdir(drive);
  await fs.mkdir(path.join(source, 'world'), { recursive: true });
  await fs.writeFile(path.join(source, 'world', 'level.dat'), 'map A');
  await app.importExisting(source, true);
  const { server } = await app.getState();
  return { root, profile, app, reopen, source, drive, server };
}

const exists = file => fs.stat(file).then(() => true, () => false);

for (const fault of ['empty folder missing', 'late change during recovery', 'healthy recovery']) {
  test(`Move reopens without destroying unverified originals: ${fault}`,async t => {
    const hooks = { afterSwitch: () => { throw Error('interrupted switch'); } };
    const {app,server,drive,root,profile,reopen} = await fixture(t,hooks);
    const empty = path.join('world','custom','reserved');
    const live = path.join('world','playerdata','guest.dat');
    const journal = path.join(profile,'server-move.json');
    await fs.mkdir(path.join(server.serverDir,empty),{recursive:true});
    await fs.mkdir(path.join(server.serverDir,'world/playerdata'));
    await fs.writeFile(path.join(server.serverDir,live),'original');
    await assert.rejects(app.moveServerFiles(server.id,drive),/interrupted switch/);
    const {from,to} = JSON.parse(await fs.readFile(journal,'utf8'));
    delete hooks.afterSwitch;
    const list = fs.readdir;
    let visits = 0;
    if (fault === 'empty folder missing') await fs.rmdir(path.join(to,empty));
    if (fault === 'late change during recovery') {
      fs.readdir = async (dir,...opts) => {
        // Both hashes have been compared. A second writer replaces the new file while
        // recovery makes its final verification pass over the original.
        if (dir === from && ++visits === 2) await fs.writeFile(path.join(to,live),'modified');
        return list(dir,...opts);
      };
      syncBuiltinESMExports();
    }
    try { await reopen(); }
    finally { fs.readdir = list; syncBuiltinESMExports(); }
    if (fault === 'late change during recovery') assert.ok(visits >= 2);
    t.diagnostic(JSON.stringify({ fault,visits,old:await exists(from),pending:await exists(journal),guest:await fs.readFile(path.join(to,live),'utf8') }));
    if (fault !== 'healthy recovery') {
      assert.equal(await fs.readFile(path.join(from,live),'utf8'),'original');
      assert.ok(await exists(path.join(from,empty)));
      assert.ok(await exists(journal));
      await materializeSnapshot(server.storeDir,server.snapshotId,path.join(root,'previous'));
      if (fault === 'empty folder missing') await fs.mkdir(path.join(to,empty));
      else await fs.copyFile(path.join(from,live),path.join(to,live));
    }
    const final = (await (await reopen()).getState()).server;
    assert.equal(await exists(journal),false);
    assert.equal(await exists(from),false);
    assert.ok(await exists(path.join(final.serverDir,empty)));
    assert.equal(await fs.readFile(path.join(final.serverDir,live),'utf8'),'original');
    await materializeSnapshot(final.storeDir,server.snapshotId,path.join(root,'working'));
    assert.equal(await fs.readFile(path.join(root,'working/world/level.dat'),'utf8'),'map A');
  });
}
