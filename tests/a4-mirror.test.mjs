import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { extractZip } from '../dist/src/core/server-zip.js';
import { SeedHostApplication } from '../dist/src/core/application.js';
import { createIdentity } from '../dist/src/core/peer-transport.js';
import { materializeSnapshot } from '../dist/src/core/snapshots.js';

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

test('Overlapping live + manual backup during drive disconnect saves locally, warns once, and retries to a readable ZIP', async t => {
  const { app, server, drive, root, reopen } = await fixture(t);
  await app.saveServerHostingPrefs(server.id, { backupRetentionCount: 1 });
  await app.setBackupMirrorDir(server.id, drive);
  const first = await app.mirrorLatestBackup(server.id);
  const old = await fs.readFile(first.archivePath);
  const warnings = [], commands = [];
  app.onEvent(event => { if (event.type === 'backup-failed') warnings.push(event); });
  const proc = new EventEmitter();
  const { promise: flushing, resolve } = Promise.withResolvers();
  proc.state = 'running';
  proc.sendCommand = c => { commands.push(c); if (c === 'save-all flush') resolve(); };
  const ledger = app.ledger();
  await ledger.startHosting();
  app.process = proc; // No game process or listener: simulate just the console and flush boundary.
  try {
    const automatic = app.tickLiveBackups(Date.now() + 3 * 60 * 60 * 1000);
    await Promise.race([flushing, automatic.then(() => { throw new Error('flush did not start'); })]);
    const manual = app.createSnapshot();
    await fs.rename(drive, drive + '-offline');
    await fs.writeFile(path.join(server.serverDir, 'world', 'level.dat'), 'flushed A');
    proc.emit('line', '[12:30:00] [Server thread/INFO]: System chat: Saved the game');
    await Promise.all([manual, automatic]);
  } finally {
    app.process = undefined;
    await ledger.stopHosting(server.snapshotId);
  }
  assert.deepEqual(commands, ['save-off', 'save-all flush', 'save-on']);
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].serverId, server.id);
  assert.match(warnings[0].message, /local snapshot created/i);
  assert.ok(!warnings[0].message.includes(root));
  const next = await reopen();
  const live = (await next.listSnapshots()).filter(row => row.live);
  assert.equal(live.length, 1);
  assert.notEqual(live[0].id, server.snapshotId);
  assert.equal((await next.getState()).server.snapshotId, server.snapshotId);
  const local = path.join(root, 'local');
  await materializeSnapshot(server.storeDir, live[0].id, local);
  assert.equal(await fs.readFile(path.join(local, 'world', 'level.dat'), 'utf8'), 'flushed A');
  await assert.rejects(next.mirrorLatestBackup(server.id), /existing ordinary directory/);
  await fs.rename(drive + '-offline', drive);
  assert.ok((await fs.readFile(first.archivePath)).equals(old));
  const retry = await next.mirrorLatestBackup(server.id);
  assert.equal(retry.prunedArchives, 1);
  const external = path.join(root, 'external-restore');
  await fs.mkdir(external);
  await extractZip(retry.archivePath, external);
  assert.equal(await fs.readFile(path.join(external, 'world', 'level.dat'), 'utf8'), 'flushed A');
});

async function liveBackup(app, server, marker) {
  const proc = new EventEmitter();
  const commands = [];
  proc.state = 'running';
  proc.sendCommand = cmd => {
    commands.push(cmd);
    if (cmd === 'save-all flush') proc.emit('line', '[12:30:00] [Server thread/INFO]: Saved the game');
  };
  await fs.writeFile(path.join(server.serverDir, 'world', 'level.dat'), marker);
  const ledger = app.ledger();
  await ledger.startHosting();
  app.process = proc;
  try { await app.createSnapshot(); }
  finally {
    app.process = undefined;
    await ledger.stopHosting(server.snapshotId);
    assert.deepEqual(commands, ['save-off', 'save-all flush', 'save-on']);
  }
  return (await app.listSnapshots()).find(row => row.live);
}

test('Live backup never rotates a good local or external copy for a truncated level.dat', async t => {
  const { app, server, drive, root } = await fixture(t);
  await app.saveServerHostingPrefs(server.id, { backupRetentionCount: 1 });
  await app.setBackupMirrorDir(server.id, drive);
  const good = await liveBackup(app, server, 'last good map');
  const folder = path.join(drive, 'SeedHost ' + server.id);
  const names = await fs.readdir(folder);
  assert.equal(names.length, 1);
  const goodZip = await fs.readFile(path.join(folder, names[0]));
  await assert.rejects(liveBackup(app, server, '').then(async bad => {
    const broken = path.join(root, 'broken');
    await materializeSnapshot(server.storeDir, bad.id, broken);
    const size = (await fs.stat(path.join(broken, 'world', 'level.dat'))).size;
    t.diagnostic(`unexpected success: level.dat has ${size} bytes, previous live backup still listed=${(await app.listSnapshots()).some(item => item.id === good.id)}, old ZIP retained=${(await fs.readdir(folder)).includes(names[0])}`);
  }), /changed|empty|level.dat|changing/i);
  assert.ok((await fs.readFile(path.join(folder, names[0]))).equals(goodZip));
  const rescue = path.join(root, 'rescue');
  await materializeSnapshot(server.storeDir, good.id, rescue);
  assert.equal(await fs.readFile(path.join(rescue, 'world', 'level.dat'), 'utf8'), 'last good map');
  const latest = await liveBackup(app, server, 'finished map');
  await materializeSnapshot(server.storeDir, latest.id, path.join(root, 'retry'));
  assert.equal(await fs.readFile(path.join(root, 'retry', 'world', 'level.dat'), 'utf8'), 'finished map');
});
