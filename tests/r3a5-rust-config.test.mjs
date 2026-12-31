import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs, { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { SeedHostApplication } from '../dist/src/core/application.js';
import { createIdentity } from '../dist/src/core/peer-transport.js';
import { defaultRustConfig, readRustConfig, writeRustConfig } from '../dist/src/core/rust-config.js';
import { materializeSnapshot } from '../dist/src/core/snapshots.js';

async function restored(t) {
  const root = await mkdtemp(path.join(process.env.TMPDIR, 'rust-from-cloud-'));
  const home = path.join(root, 'profile'), cloud = path.join(root, 'portable');
  const identity = await createIdentity();
  let app;
  const reopen = async () => {
    await app?.close();
    app = new SeedHostApplication(home, identity, { groupHandbackCheckMs: 0 });
    await app.open();
    return app;
  };
  t.after(async () => { try { await app?.close(); } finally { await rm(root, { recursive: true, force: true, maxRetries: 6 }); } });
  const config = defaultRustConfig({ hostname: 'Synthetic Harbor', identity: 'port_A', seed: 123, modFramework: 'oxide' });
  await writeRustConfig(cloud, config);
  const folder = path.join('server', config.identity), cfg = path.join(folder, 'cfg/server.cfg');
  const extras = '// keep the custom rules\nserver.stability false\n';
  await fs.appendFile(path.join(cloud, cfg), extras);
  await writeFile(path.join(cloud, folder, 'map.sav'), 'A before wipe');
  await writeFile(path.join(cloud, folder, 'player.blueprints.5.db'), 'A blueprint');
  await mkdir(path.join(cloud, 'oxide/plugins-disabled'), { recursive: true });
  await writeFile(path.join(cloud, 'oxide/plugins-disabled/Lights.cs'), '// off');
  await reopen();
  const { serverId } = await app.restoreRustCloudBackup(cloud);
  const server = (await app.getState()).server;
  assert.equal(server.id, serverId);
  assert.notEqual(server.serverDir, cloud);
  const dir = server.serverDir;
  return { app, reopen, cloud, serverId, folder, cfg: path.join(dir, cfg), json: path.join(dir, 'seedhost-rust.json'), dir, extras, server };
}

for (const blocked of ['cfg', 'json']) {
  test(`failed Rust settings publish (${blocked}) after Cloud import keeps the old pair and revision on reopen`, async t => {
    const f = await restored(t);
    const oldCfg = await readFile(f.cfg), oldJson = await readFile(f.json);
    const { rename } = fs;
    let fault = false;
    fs.rename = async (from, to, ...args) => {
      if (to === f[blocked] && !fault) {
        fault = true;
        throw Object.assign(Error('Settings publication denied'), { code: 'EIO' });
      }
      return rename(from, to, ...args);
    };
    syncBuiltinESMExports();
    try { await assert.rejects(f.app.updateRustConfig(f.serverId, { seed: 456 }), /publication denied/); }
    finally { fs.rename = rename; syncBuiltinESMExports(); }
    assert.ok(fault);
    const reopened = await f.reopen();
    assert.equal((await reopened.getRustInfo(f.serverId)).config.seed, 123);
    assert.equal((await reopened.getState()).server.snapshotId, f.server.snapshotId);
    assert.ok((await readFile(f.json)).equals(oldJson));
    assert.ok((await readFile(f.cfg)).equals(oldCfg));
    assert.equal((await reopened.updateRustConfig(f.serverId, { seed: 456 })).config.seed, 456);
    assert.equal((await readRustConfig(f.dir)).seed, 456);
    assert.match(await readFile(f.cfg, 'utf8'), /server.seed 456/);
    assert.equal((await readRustConfig(f.cloud)).seed, 123);
  });
}

for (const change of ['settings', 'map wipe', 'full wipe']) {
  test(`${change} preserves custom Rust rules, disabled plugins, and the original portable backup`, async t => {
    const f = await restored(t);
    let backup;
    if (change === 'settings') await f.app.updateRustConfig(f.serverId, { seed: 987, hostname: 'Revised harbor' });
    else backup = (await f.app.wipeRustServer(f.serverId, { mode: change.split(' ')[0], seed: 987 })).safetySnapshotId;
    const next = await f.reopen();
    const saved = (await next.getState()).server;
    const info = await next.getRustInfo(f.serverId);
    assert.equal(info.config.seed, 987);
    assert.equal('rconPassword' in info.config, false);
    assert.equal(info.plugins.find(p => p.name === 'Lights').enabled, false);
    const copy = path.join(f.dir, '..', 'readback');
    await materializeSnapshot(saved.storeDir, saved.snapshotId, copy);
    const text = await readFile(f.cfg, 'utf8');
    assert.equal(text, await readFile(path.join(copy, f.folder, 'cfg/server.cfg'), 'utf8'));
    assert.equal((await readRustConfig(copy)).seed, 987);
    assert.match(text, /^server.seed 987$/m);
    assert.doesNotMatch(text, /^server.seed 123$/m);
    assert.ok(text.includes(f.extras), 'custom admin settings disappeared');
    assert.equal(await readFile(path.join(f.cloud, f.folder, 'map.sav'), 'utf8'), 'A before wipe');
    if (backup) {
      await assert.rejects(readFile(path.join(f.dir, f.folder, 'map.sav')), { code: 'ENOENT' });
      const db = path.join(f.dir, f.folder, 'player.blueprints.5.db');
      if (change === 'map wipe') assert.equal(await readFile(db, 'utf8'), 'A blueprint');
      else await assert.rejects(readFile(db), { code: 'ENOENT' });
      await next.restoreSnapshot(backup);
      assert.equal(await readFile(path.join(f.dir, f.folder, 'map.sav'), 'utf8'), 'A before wipe');
      assert.equal((await readRustConfig(f.dir)).seed, 123);
      assert.ok((await readFile(f.cfg, 'utf8')).includes(f.extras));
    }
  });
}

test('a redirected cfg folder cannot rewrite another world during a settings save', async t => {
  const f = await restored(t);
  const cfgDir = path.dirname(f.cfg), otherDir = path.join(f.cloud, f.folder, 'cfg');
  const original = await readFile(path.join(otherDir, 'server.cfg'));
  await rm(cfgDir, { recursive: true });
  await symlink(otherDir, cfgDir, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(writeRustConfig(f.dir, { ...await readRustConfig(f.dir), seed: 777 }), /folder|link|directory/i);
  assert.ok((await readFile(path.join(otherDir, 'server.cfg'))).equals(original));
  assert.equal((await readRustConfig(f.dir)).seed, 123);
});

test('settings merge does not duplicate stale directives or the managed header', async t => {
  const f = await restored(t);
  await fs.appendFile(f.cfg, 'SERVER.SEED 111\r\nserver.tags "old"\r\n');
  await f.app.updateRustConfig(f.serverId, { seed: 456, tags: '' });
  await f.app.updateRustConfig(f.serverId, { seed: 789 });
  const text = await readFile(f.cfg, 'utf8');
  assert.equal(text.match(/^server\.seed /gim)?.length, 1);
  assert.equal(text.match(/^\/\/ Managed by SeedHost/gm)?.length, 1);
  assert.equal(text.match(/^server\.stability false/gm)?.length, 1);
  assert.doesNotMatch(text, /server\.tags /i);
});

test('an admin edit during settings publication survives and a retry uses the new bytes', async t => {
  const f = await restored(t);
  const old = await readFile(f.json);
  const { rename } = fs;
  let injected = false;
  fs.rename = async (from, to, ...args) => {
    await rename(from, to, ...args);
    if (to === f.json && !injected) {
      injected = true;
      await fs.appendFile(f.cfg, 'server.radiation false\n');
    }
  };
  syncBuiltinESMExports();
  try { await assert.rejects(f.app.updateRustConfig(f.serverId, { seed: 333 }), /changed/); }
  finally { fs.rename = rename; syncBuiltinESMExports(); }
  assert.ok(injected);
  assert.ok((await readFile(f.json)).equals(old));
  assert.match(await readFile(f.cfg, 'utf8'), /server\.radiation false/);
  await f.app.updateRustConfig(f.serverId, { seed: 333 });
  assert.match(await readFile(f.cfg, 'utf8'), /server\.radiation false/);
});

test('reading the selected identity cfg cannot follow a junction to another world', async t => {
  const { readRustServerCfgRaw } = await import('../dist/src/core/rust-config.js');
  const f = await restored(t);
  await rm(path.dirname(f.cfg), { recursive: true });
  await symlink(path.join(f.cloud, f.folder, 'cfg'), path.dirname(f.cfg), process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(readRustServerCfgRaw(f.dir, 'port_A'), /folder|link|directory/i);
});

test('a second drive fault during settings rollback keeps the original JSON and reports its location', async t => {
  const f = await restored(t);
  const original = await readFile(f.json);
  const { rename } = fs;
  fs.rename = async (from, to, ...args) => {
    if (to === f.cfg || (to === f.json && from.endsWith('.old'))) throw Object.assign(Error('simulated disk error'), { code: 'EIO' });
    return rename(from, to, ...args);
  };
  syncBuiltinESMExports();
  let error;
  try { await f.app.updateRustConfig(f.serverId, { seed: 564 }); }
  catch (failure) { error = failure; }
  finally { fs.rename = rename; syncBuiltinESMExports(); }
  const backup = (await readdir(f.dir)).find(name => name.startsWith('.seedhost-rust-config-') && name.endsWith('.old'));
  assert.ok(backup && error?.message.includes(backup));
  assert.ok((await readFile(path.join(f.dir, backup))).equals(original));
  assert.match(await readFile(f.cfg, 'utf8'), /server.seed 123/);
});
