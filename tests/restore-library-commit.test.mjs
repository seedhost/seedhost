// A failed Restore must not show a folder that vanishes on the next launch.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createIdentity } from '../dist/src/core/peer-transport.js';
import { SeedHostApplication } from '../dist/src/core/application.js';

for (const phase of ['success', 'before rename', 'after rename', 'lost write']) {
  test(`Restore: the active folder matches the saved library (${phase})`, async t => {
    const root = await mkdtemp(path.join(process.env.TMPDIR, 'restore-save-'));
    const identity = await createIdentity();
    const profile = path.join(root, 'profile');
    const make = () => new SeedHostApplication(profile, identity, { groupHandbackCheckMs: 0 });
    let app = make();
    t.after(async () => { await app.close(); await rm(root, { recursive: true, force: true, maxRetries: 5 }); });
    await app.open();
    const add = async (name, bytes) => {
      const dir = path.join(root, name);
      await mkdir(dir);
      await writeFile(path.join(dir, 'world.bin'), bytes);
      await writeFile(path.join(dir, 'server.properties'), 'server-port=0\n');
      await app.importExisting(dir, true);
      return app.activeServer();
    };
    const other = await add('other', 'neighbor');
    const a = await add('active', 'map A');
    const first = a.snapshotId;
    const oldFolder = a.serverDir;
    const contents = dir => readFile(path.join(dir, 'world.bin'), 'utf8');
    await writeFile(path.join(oldFolder, 'world.bin'), 'map B');
    await app.createSnapshot();
    const readRow = async () => JSON.parse(await readFile(path.join(profile, 'state.json'), 'utf8')).servers.find(row => row.id === a.id);
    const rename = fs.rename;
    let hit = false;
    const hook = t.mock.method(fs, 'rename', async (from, to) => {
      if (!hit && to === path.join(profile, 'state.json')) {
        const next = JSON.parse(await readFile(from, 'utf8'));
        if (next.servers.find(row => row.id === a.id).serverDir !== oldFolder) {
          hit = true;
          if (phase === 'lost write') return;
          if (phase === 'after rename') await rename(from, to);
          if (phase !== 'success') throw Object.assign(new Error('simulated full drive'), { code: 'ENOSPC' });
        }
      }
      return rename(from, to);
    });
    syncBuiltinESMExports();
    let result;
    try { result = await app.restoreSnapshot(first).catch(error => error); }
    finally { hook.mock.restore(); syncBuiltinESMExports(); }
    assert.ok(hit, 'the second library publication was exercised');
    const fromDisk = await readRow();
    const active = app.activeServer();
    const marker = await contents(active.serverDir);
    t.diagnostic(JSON.stringify({ phase, rejected: result instanceof Error, marker, persisted: await contents(fromDisk.serverDir), state: (await app.ledger().status()).state }));
    if (phase === 'success') assert.equal(result, undefined);
    else assert.ok(result instanceof Error, 'a library write that did not land must not report success');
    assert.equal(active.serverDir, fromDisk.serverDir, 'the failed result must not select an uncommitted folder');
    assert.equal(marker, phase === 'success' ? 'map A' : 'map B');
    assert.equal(await contents(oldFolder), 'map B');
    assert.equal(await contents(other.serverDir), 'neighbor');
    await app.close(); app = make(); await app.open();
    assert.equal(await contents(app.activeServer().serverDir), marker);
    if (phase !== 'success') {
      assert.equal((await app.ledger().status()).state, 'uncertain');
      await app.recoverStopped(true);
      assert.equal(await contents(app.activeServer().serverDir), 'map B');
      await app.restoreSnapshot(first);
      assert.equal(await contents(app.activeServer().serverDir), 'map A');
    }
    assert.equal(await contents(other.serverDir), 'neighbor');
  });
}
