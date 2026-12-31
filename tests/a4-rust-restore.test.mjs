import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { SeedHostApplication } from '../dist/src/core/application.js';
import { createIdentity } from '../dist/src/core/peer-transport.js';

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(process.env.TMPDIR, 'a4-'));
  const identity = await createIdentity();
  let app;
  const reopen = async () => {
    await app?.close();
    app = new SeedHostApplication(root, identity, { groupHandbackCheckMs: 0 });
    await app.open();
    return app;
  };
  t.after(async () => {
    await app?.close();
    await fs.rm(root, { recursive: true, force: true, maxRetries: 5 });
  });
  return { app: await reopen(), reopen, root };
}

for (const fault of ['writing save', 'publishing config']) {
  test(`Rust Restore: no loss of current files on failure ${fault}; reopen and retry a pre-wipe copy`, async t => {
    const { app, reopen } = await fixture(t);
    const { serverId } = await app.createRustServer({ name: 'Rust A', installNow: false, seed: 42 });
    const { serverDir } = (await app.getState()).server;
    const save = path.join(serverDir, 'server', 'seedhost', 'a.sav');
    const blueprints = path.join(path.dirname(save), 'player.blueprints.5.db');
    const config = path.join(serverDir, 'seedhost-rust.json');
    const other = path.join(serverDir, 'oxide', 'temp', 'keep.bin');
    const runtime = path.join(serverDir, 'runtime.bin');
    await fs.writeFile(save, 'old save');
    await fs.writeFile(blueprints, 'old blueprints');
    const { safetySnapshotId } = await app.wipeRustServer(serverId, { mode: 'full', seed: 1001 });
    await fs.writeFile(save, 'new save');
    await fs.writeFile(blueprints, 'new blueprints');
    await fs.mkdir(path.dirname(other), { recursive: true });
    await fs.writeFile(other, 'local plugin file');
    await fs.writeFile(runtime, 'runtime');
    const current = await fs.readFile(config);
    const rename = fs.rename;
    let denied = 0;
    fs.rename = async (from, to) => {
      if (!denied && (fault === 'writing save' ? path.basename(to) === 'a.sav' : to === config)) {
        denied++;
        throw Object.assign(new Error('disk full at restore'), { code: 'ENOSPC' });
      }
      return rename(from, to);
    };
    syncBuiltinESMExports();
    try { await assert.rejects(app.restoreSnapshot(safetySnapshotId), /disk full at restore/); }
    finally { fs.rename = rename; syncBuiltinESMExports(); }
    assert.equal(denied, 1);
    const next = await reopen();
    assert.equal((await next.getState()).server.serverDir, serverDir);
    assert.equal(await fs.readFile(save, 'utf8'), 'new save');
    assert.equal(await fs.readFile(blueprints, 'utf8'), 'new blueprints');
    assert.ok((await fs.readFile(config)).equals(current), 'restore rewrote working config');
    assert.equal(await fs.readFile(other, 'utf8'), 'local plugin file');
    await next.restoreSnapshot(safetySnapshotId);
    assert.equal(await fs.readFile(save, 'utf8'), 'old save');
    assert.equal(await fs.readFile(blueprints, 'utf8'), 'old blueprints');
    assert.equal(JSON.parse(await fs.readFile(config, 'utf8')).config.seed, 42);
    assert.equal(await fs.readFile(runtime, 'utf8'), 'runtime');
    assert.deepEqual((await fs.readdir(serverDir)).filter(n => n.startsWith('.seedhost-rust-restore-')), []);
  });
}

for (const variant of ['missing', 'invalid']) {
  test(`Rust Restore refuses a verified snapshot with ${variant} config before changing current saves`, async t => {
    const { app } = await fixture(t);
    await app.createRustServer({ name: 'Rust B', installNow: false, seed: 1234 });
    const { serverDir } = (await app.getState()).server;
    const config = path.join(serverDir, 'seedhost-rust.json');
    const valid = await fs.readFile(config);
    const save = path.join(serverDir, 'server', 'seedhost', 'b.sav');
    await fs.writeFile(save, 'bad revision');
    if (variant === 'missing') await fs.rm(config);
    else await fs.writeFile(config, '{}');
    await app.createSnapshot();
    const bad = (await app.getState()).server.snapshotId;
    await fs.writeFile(config, valid);
    await fs.writeFile(save, 'good revision');
    await app.createSnapshot();
    await assert.rejects(app.restoreSnapshot(bad), /Rust config/i);
    assert.ok((await fs.readFile(config)).equals(valid), 'restore rewrote working config');
    assert.equal(await fs.readFile(save, 'utf8'), 'good revision');
  });
}

test('A staged Rust save disappearing at activation cannot be mistaken for an intentionally empty backup', async t => {
  const { app } = await fixture(t);
  await app.createRustServer({ name: 'Rust C', installNow: false, seed: 55 });
  const { serverDir } = (await app.getState()).server;
  const server = path.join(serverDir, 'server');
  const save = path.join(server, 'seedhost', 'c.sav');
  await fs.writeFile(save, 'old');
  await app.createSnapshot();
  const target = (await app.getState()).server.snapshotId;
  await fs.writeFile(save, 'new');
  const rename = fs.rename;
  let removed = false;
  fs.rename = async (from, to) => {
    await rename(from, to);
    if (!removed && from === server && path.basename(path.dirname(to)) === 'old') {
      removed = true;
      await fs.rm(path.join(to, '..', '..', 'new', 'server'), { recursive: true });
    }
  };
  syncBuiltinESMExports();
  try { await assert.rejects(app.restoreSnapshot(target), /ENOENT|missing/); }
  finally { fs.rename = rename; syncBuiltinESMExports(); }
  assert.ok(removed);
  assert.equal(await fs.readFile(save, 'utf8'), 'new');
  await app.restoreSnapshot(target);
  assert.equal(await fs.readFile(save, 'utf8'), 'old');
});
