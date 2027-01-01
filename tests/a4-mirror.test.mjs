import fsSync from 'node:fs';
import { Readable } from 'node:stream';
import { syncBuiltinESMExports } from 'node:module';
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

async function verifyCopy(root, archive, expected) {
  const target = await fs.mkdtemp(path.join(root, 'recovered-'));
  await extractZip(archive, target);
  assert.equal(await fs.readFile(path.join(target, 'world', 'level.dat'), 'utf8'), expected);
}

for (const fault of ['missing live', 'damaged live', 'damaged current', 'touched pin', 'normal']) {
  test(`Mirror now cannot replace the newest external save with older progress: ${fault}`, async t => {
    const { root, drive, app, reopen, server } = await fixture(t);
    const manifest = id => path.join(server.storeDir, 'snapshots', id + '.json');
    const original = server.snapshotId;
    await app.saveServerHostingPrefs(server.id, { backupRetentionCount: 1 });
    await app.setBackupMirrorDir(server.id, drive);
    const marker = 'castle, 24 diamonds';
    if (fault.endsWith('live')) {
      await liveBackup(app, server, marker);
    } else {
      await app.pinSnapshot(server.id, original, true);
      await fs.writeFile(path.join(server.serverDir, 'world', 'level.dat'), marker);
      await app.createSnapshot(server.id);
    }
    const latest = (await app.listSnapshots()).find(row => fault.endsWith('live') ? row.live : row.current);
    assert.notEqual(latest.id, original);
    const folder = path.join(drive, 'SeedHost ' + server.id);
    const names = await fs.readdir(folder);
    assert.equal(names.length, 1);
    const good = path.join(folder, names[0]);
    await verifyCopy(root, good, marker);
    const newer = manifest(latest.id);
    const saved = await fs.readFile(newer);
    // Make chronological order deterministic even on a coarse clock.
    const at = new Date(latest.savedAt + (fault === 'touched pin' ? 60_000 : -60_000));
    await fs.utimes(manifest(original), at, at);
    if (fault === 'missing live') await fs.unlink(newer);
    if (fault.startsWith('damaged')) await fs.writeFile(newer, '{torn');
    const next = await reopen();
    if (fault.startsWith('damaged') || fault === 'missing live') {
      const response = await next.mirrorLatestBackup(server.id).catch(error => error);
      if (!(response instanceof Error)) t.diagnostic(`unexpected success, pruned=${response.prunedArchives}`);
      assert.deepEqual(await fs.readdir(folder), names, 'never prune the only external copy on fallback');
      await verifyCopy(root, good, marker);
      assert.ok(response instanceof Error);
      assert.match(response.message, /latest|current|newest/i);
      await fs.writeFile(newer, saved);
    }
    const retried = await (await reopen()).mirrorLatestBackup(server.id);
    assert.equal(retried.prunedArchives, 1);
    await verifyCopy(root, retried.archivePath, marker);
  });
}

for (const mode of ['retouched base', 'newer stopped copy', 'damaged history', 'legacy history']) {
  test(`Mirror now chooses the right running save after restart: ${mode}`, async t => {
    const { root, profile, drive, app, reopen, server } = await fixture(t);
    const file = path.join(profile, 'live-backups.json');
    const stamp = id => path.join(server.storeDir, 'snapshots', id + '.json');
    await app.saveServerHostingPrefs(server.id, { backupRetentionCount: 1 });
    await app.setBackupMirrorDir(server.id, drive);
    const live = await liveBackup(app, server, 'map live');
    const saved = await fs.readFile(file);
    if (mode === 'newer stopped copy') {
      await fs.writeFile(path.join(server.serverDir, 'world', 'level.dat'), 'map stopped');
      await app.createSnapshot(server.id);
      const older = new Date(live.savedAt - 60_000);
      await fs.utimes(stamp((await app.getState()).server.snapshotId), older, older);
    } else if (mode === 'retouched base') {
      const newer = new Date(live.savedAt + 60_000);
      await fs.utimes(stamp(server.snapshotId), newer, newer);
    } else if (mode === 'legacy history') {
      const legacy = JSON.parse(saved);
      legacy.servers[server.id].backups = [{ id: live.id, at: live.savedAt }];
      await fs.writeFile(file, JSON.stringify(legacy));
      const older = new Date(live.savedAt - 60_000);
      await fs.utimes(stamp(server.snapshotId), older, older);
    } else {
      await fs.writeFile(file, '{torn');
      const folder = path.join(drive, 'SeedHost ' + server.id);
      const [zip] = await fs.readdir(folder);
      const recovering = await reopen();
      await assert.rejects(recovering.mirrorLatestBackup(server.id), /backup settings|history/i);
      await verifyCopy(root, path.join(folder, zip), 'map live');
      await fs.writeFile(file, saved);
    }
    const copy = await (await reopen()).mirrorLatestBackup(server.id);
    await verifyCopy(root, copy.archivePath, mode === 'newer stopped copy' ? 'map stopped' : 'map live');
    // Dates alone cannot prove which save is newer, so an old history never removes an external copy.
    if (mode === 'legacy history') assert.equal(copy.prunedArchives, 0);
    if (mode === 'legacy history') assert.equal((await fs.readdir(path.dirname(copy.archivePath))).length, 2);
  });
}

for (const fault of ['stale library', 'missing ledger', 'damaged ledger']) {
  test(`Mirror now requires consistent backup records after restart: ${fault}`, async t => {
    const { root, profile, drive, app, reopen, server } = await fixture(t);
    const library = path.join(profile, 'state.json');
    await app.saveServerHostingPrefs(server.id, { backupRetentionCount: 1 });
    await app.setBackupMirrorDir(server.id, drive);
    await app.pinSnapshot(server.id, server.snapshotId, true);
    const before = await fs.readFile(library);
    const marker = 'castle B in snowy village';
    await fs.writeFile(path.join(server.serverDir, 'world', 'level.dat'), marker);
    await app.createSnapshot(server.id);
    const head = (await app.getState()).server.snapshotId;
    assert.notEqual(head, server.snapshotId);
    const folder = path.join(drive, 'SeedHost ' + server.id);
    const names = await fs.readdir(folder);
    assert.equal(names.length, 1);
    const good = path.join(folder, names[0]);
    await verifyCopy(root, good, marker);
    await app.close();
    // Simulate interrupted library persistence and an unreadable head, or
    // a missing/damaged ledger. The old, pinned revision is still intact.
    const target = fault === 'stale library' ? path.join(server.storeDir, 'snapshots', head + '.json') : server.ledgerFile;
    const original = await fs.readFile(target);
    if (fault === 'stale library') await fs.writeFile(library, before);
    if (fault === 'missing ledger') await fs.unlink(target);
    else await fs.writeFile(target, 'torn');
    const next = await reopen();
    if (fault === 'stale library') assert.equal((await next.getState()).server.snapshotId, server.snapshotId);
    const result = await next.mirrorLatestBackup(server.id).catch(error => error);
    assert.deepEqual(await fs.readdir(folder), names);
    await verifyCopy(root, good, marker);
    assert.ok(result instanceof Error);
    assert.match(result.message, /latest|ownership|revision/i);
    await next.close();
    await fs.writeFile(target, original);
    const restored = await reopen();
    assert.equal((await restored.getState()).server.snapshotId, head);
    const copy = await restored.mirrorLatestBackup(server.id);
    await verifyCopy(root, copy.archivePath, marker);
  });
}

for (const stopped of [true, false]) {
  test(`An old live history and changed file dates must not roll the external ZIP back (stopped: ${stopped})`, async t => {
    const { root, profile, drive, app, reopen, server } = await fixture(t);
    await app.saveServerHostingPrefs(server.id, { backupRetentionCount: 1 });
    await app.setBackupMirrorDir(server.id, drive);
    const live = await liveBackup(app, server, 'live castle');
    const level = path.join(server.serverDir, 'world', 'level.dat');
    if (stopped) {
      await fs.writeFile(level, 'castle + farm');
      await app.createSnapshot(server.id);
    }
    const current = (await app.getState()).server.snapshotId;
    const file = path.join(profile, 'live-backups.json');
    const data = JSON.parse(await fs.readFile(file, 'utf8'));
    data.servers[server.id].backups = [{ id: live.id, at: live.savedAt }];
    await fs.writeFile(file, JSON.stringify(data));
    const at = new Date(live.savedAt + (stopped ? -60_000 : 60_000));
    await fs.utimes(path.join(server.storeDir, 'snapshots', current + '.json'), at, at);
    const owner = await reopen();
    const folder = path.join(drive, 'SeedHost ' + server.id);
    const [good] = await fs.readdir(folder);
    const marker = stopped ? 'castle + farm' : 'live castle';
    await verifyCopy(root, path.join(folder, good), marker);
    await assert.rejects(owner.mirrorLatestBackup(server.id), /newer|latest/i);
    assert.deepEqual(await fs.readdir(folder), [good]);
    await verifyCopy(root, path.join(folder, good), marker);
    await owner.createSnapshot(server.id);
    const newHead = (await owner.getState()).server.snapshotId;
    const older = new Date(live.savedAt - 120_000);
    await fs.utimes(path.join(server.storeDir, 'snapshots', newHead + '.json'), older, older);
    const copy = await (await reopen()).mirrorLatestBackup(server.id);
    await verifyCopy(root, copy.archivePath, marker);
  });
}

test('A damaged local backup and an unavailable drive give different mirror warnings; external copies are kept', async t => {
  const { app, server, drive } = await fixture(t);
  await app.setBackupMirrorDir(server.id, drive);
  const first = await app.mirrorLatestBackup(server.id);
  const old = await fs.readFile(first.archivePath);
  const saved = app.selectedServer(server.id);
  const manifest = path.join(saved.storeDir, 'snapshots', `${saved.snapshotId}.json`);
  const good = await fs.readFile(manifest);
  await fs.writeFile(manifest, 'damaged');
  assert.match(await app.maybeMirrorSnapshot(saved), /check the local backup/i);
  await fs.writeFile(manifest, good);
  await fs.rename(drive, drive + '-offline');
  assert.match(await app.maybeMirrorSnapshot(saved), /check the drive/i);
  await fs.rename(drive + '-offline', drive);
  assert.ok((await fs.readFile(first.archivePath)).equals(old));
});

test('A copy that reads back wrong on the destination drive is not blamed on the local backup', async t => {
  const { app, server, drive } = await fixture(t);
  await app.setBackupMirrorDir(server.id, drive);
  const saved = app.selectedServer(server.id);
  const read = fsSync.createReadStream;
  fsSync.createReadStream = (file, ...args) => String(file).startsWith(drive) ? Readable.from([Buffer.from('bad drive')]) : read(file, ...args);
  syncBuiltinESMExports();
  try { assert.match(await app.maybeMirrorSnapshot(saved), /check the drive/i); }
  finally { fsSync.createReadStream = read; syncBuiltinESMExports(); }
});
