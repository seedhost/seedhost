import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
import { SeedHostApplication } from '../dist/src/core/application.js';
import { createIdentity } from '../dist/src/core/peer-transport.js';
import { createSnapshot, materializeSnapshot } from '../dist/src/core/snapshots.js';

async function fixture(t, serverMoveHooks = {}) {
  const root = await fs.mkdtemp(path.join(process.env.TMPDIR, 'a4-move-'));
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

test('Move detects a new save added while copying; retry includes it and keeps the original backup usable', async t => {
  const { app, drive, server, root } = await fixture(t);
  const addition = path.join('world', 'r.0.0.mca');
  const utimes = fs.utimes;
  let added = false;
  fs.utimes = async (file, ...args) => {
    if (!added && file.startsWith(drive + path.sep) && path.basename(file) === 'level.dat') {
      added = true;
      await fs.writeFile(path.join(server.serverDir, addition), 'late save');
    }
    return utimes(file, ...args);
  };
  syncBuiltinESMExports();
  try {
    await assert.rejects(app.moveServerFiles(server.id, drive).then(async result => {
      assert.ok(added);
      const late = await fs.readFile(path.join(result.serverDir, addition), 'utf8').catch(() => null);
      t.diagnostic(`unexpected success: old deleted=${result.oldFolderRemoved}, moved save=${late}`);
    }), /changed while/i);
  } finally { fs.utimes = utimes; syncBuiltinESMExports(); }
  assert.ok(added);
  assert.equal((await app.getState()).server.serverDir, server.serverDir);
  assert.equal(await fs.readFile(path.join(server.serverDir, addition), 'utf8'), 'late save');
  const moved = await app.moveServerFiles(server.id, drive);
  assert.equal(await fs.readFile(path.join(moved.serverDir, addition), 'utf8'), 'late save');
  await materializeSnapshot(moved.storeDir, server.snapshotId, path.join(root, 'fresh'));
  assert.equal(await fs.readFile(path.join(root, 'fresh', 'world', 'level.dat'), 'utf8'), 'map A');
});

test('Move aborts on a failed dedicated backup listing instead of dropping a recovery branch', async t => {
  const { app, drive, server, root } = await fixture(t);
  const first = await app.moveServerFiles(server.id, drive);
  const recovery = path.join(root, 'branch');
  await fs.mkdir(recovery);
  await fs.writeFile(path.join(recovery, 'level.dat'), 'recovery only');
  const branch = await createSnapshot(recovery, first.storeDir);
  const readdir = fs.readdir;
  let failed = false;
  fs.readdir = async (dir, ...args) => {
    if (!failed && dir === path.join(first.storeDir, 'snapshots') && /at scanServerStore /.test(new Error().stack.split('\n')[2])) {
      failed = true;
      throw Object.assign(new Error('cannot list recovery backups'), { code: 'EIO' });
    }
    return readdir(dir, ...args);
  };
  syncBuiltinESMExports();
  try {
    await assert.rejects(app.moveServerFiles(server.id, null).then(async result => {
      assert.ok(failed);
      const present = await fs.stat(path.join(result.storeDir, 'snapshots', branch.id + '.json')).then(() => true, () => false);
      t.diagnostic(`unexpected success: old store deleted=${result.oldStoreRemoved}, recovery branch present=${present}`);
    }), /cannot list recovery backups/);
  } finally { fs.readdir = readdir; syncBuiltinESMExports(); }
  assert.ok(failed);
  assert.equal((await app.getState()).server.storeDir, first.storeDir);
  const moved = await app.moveServerFiles(server.id, null);
  await materializeSnapshot(moved.storeDir, branch.id, path.join(root, 'fresh'));
  assert.equal(await fs.readFile(path.join(root, 'fresh', 'level.dat'), 'utf8'), 'recovery only');
});

test('Move disconnect before switch preserves source + backup; interrupted after switch recovers from journal when online', async t => {
  const hooks = {};
  const { app, server, drive, root, profile, reopen } = await fixture(t, hooks);
  const level = path.join('world', 'level.dat');
  const marker = async dir => fs.readFile(path.join(dir, level), 'utf8');
  const journal = path.join(profile, 'server-move.json');
  await fs.writeFile(path.join(server.serverDir, level), 'local newer A');
  hooks.afterCopy = () => fs.rename(drive, drive + '-disconnected');
  await assert.rejects(app.moveServerFiles(server.id, drive), /ENOENT|disconnected|unavailable|drive/i);
  assert.equal((await app.getState()).server.serverDir, server.serverDir);
  assert.equal(await marker(server.serverDir), 'local newer A');
  await materializeSnapshot(server.storeDir, server.snapshotId, path.join(root, 'rescue'));
  assert.equal(await marker(path.join(root, 'rescue')), 'map A');
  await fs.rename(drive + '-disconnected', drive);
  delete hooks.afterCopy;
  hooks.afterSwitch = async () => { throw new Error('interrupted after switch'); };
  await assert.rejects(app.moveServerFiles(server.id, drive), /interrupted after switch/);
  await fs.access(journal);
  delete hooks.afterSwitch;
  const next = await reopen();
  const { server: moved } = await next.getState();
  assert.notEqual(moved.serverDir, server.serverDir);
  assert.equal(await marker(moved.serverDir), 'local newer A');
  await materializeSnapshot(moved.storeDir, server.snapshotId, path.join(root, 'fresh'));
  assert.equal(await marker(path.join(root, 'fresh')), 'map A');
  await assert.rejects(fs.access(journal), { code: 'ENOENT' });
});

test('a group world whose move is unverified stays blocked when another world is selected', async t => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(process.env.TMPDIR, 'pending-group-')));
  const app = new SeedHostApplication(path.join(root, 'app'), await createIdentity(), { groupHandbackCheckMs: 0, groupDisbandCheckMs: 0 });
  t.after(async () => { app.pendingMove = null; await app.close(); await fs.rm(root, { recursive: true, force: true, maxRetries: 5 }); });
  await app.open();
  for (const name of ['A', 'B']) {
    await fs.mkdir(path.join(root, name)); await fs.writeFile(path.join(root, name, 'note.txt'), name);
    await app.importExisting(path.join(root, name), true);
  }
  const [a, b] = app.saved.servers, group = 'a'.repeat(64);
  a.group = { fingerprint: group, parkOnStop: true };
  await app.selectServer(b.id);
  let reached = 0;
  app.repairBindingInside = async () => { reached++; throw new Error('went on to the group'); };
  app.pendingMove = { serverId: a.id };
  await assert.rejects(app.startGroup(group, true), /couldn’t be verified/);
  assert.equal(reached, 0);
  assert.equal(app.saved.activeServerId, b.id);
  app.pendingMove = null;
  await assert.rejects(app.startGroup(group, true), /went on to the group/);
});
