import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';
const core = name => import(`../dist/src/core/${name}.js`);
const { SeedHostApplication } = await core('application');
const { createIdentity } = await core('peer-transport');
const { materializeSnapshot } = await core('snapshots');

async function fixture(t, serverMoveHooks = {}) {
  const root = await fs.mkdtemp(path.join(process.env.TMPDIR, 'backup-boundaries-'));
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
  await fs.writeFile(path.join(source, 'server.properties'), 'motd=A');
  await fs.writeFile(path.join(source, 'server-icon.png'), 'icon');
  await app.importExisting(source, true);
  const { server } = await app.getState();
  return { root, profile, app, reopen, source, drive, server };
}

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

test('Expiring a live backup cannot remove the active revision with the same content ID', async t => {
  const { app, server, root } = await fixture(t);
  await app.saveServerHostingPrefs(server.id, { backupRetentionCount: 1 });
  const first = await liveBackup(app, server, 'map A');
  assert.equal(first.id, server.snapshotId);
  const next = await liveBackup(app, server, 'map changed').catch(error => error);
  t.diagnostic(`list after rotation: ${next.message || next.id}`);
  await materializeSnapshot(server.storeDir, server.snapshotId, path.join(root, 'fresh'));
  assert.equal(await fs.readFile(path.join(root, 'fresh', 'world', 'level.dat'), 'utf8'), 'map A');
  await app.createSnapshot();
});

test('Live retention cannot evict another world’s backup with the same content ID', async t => {
  const { app, server, root, source } = await fixture(t);
  const aLive = await liveBackup(app, server, 'shared live');
  await fs.writeFile(path.join(source, 'world', 'level.dat'), 'map B');
  await app.importExisting(source, true);
  const b = (await app.getState()).server;
  assert.notEqual(b.id, server.id);
  assert.notEqual(b.snapshotId, server.snapshotId);
  await app.saveServerHostingPrefs(b.id, { backupRetentionCount: 1 });
  const bLive = await liveBackup(app, b, 'shared live');
  assert.equal(aLive.id, bLive.id);
  await liveBackup(app, b, 'new B');
  await app.selectServer(server.id);
  t.diagnostic(`A live still listed: ${(await app.listSnapshots()).some(row => row.id === aLive.id)}`);
  await materializeSnapshot(server.storeDir, aLive.id, path.join(root, 'fresh'));
  assert.equal(await fs.readFile(path.join(root, 'fresh', 'world', 'level.dat'), 'utf8'), 'shared live');
});

async function denyPrefs(profile, action, filename = 'hosting-preferences.json') {
  const rename = fs.rename;
  fs.rename = async (from, to) => {
    if (to === path.join(profile, filename)) throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
    return rename(from, to);
  };
  syncBuiltinESMExports();
  try { await assert.rejects(action(), /disk full/); }
  finally { fs.rename = rename; syncBuiltinESMExports(); }
}

test('Failed unpin cannot remove a protected backup on the next save', async t => {
  const { root, app, profile, server, reopen } = await fixture(t);
  await app.saveServerHostingPrefs(server.id, { backupRetentionCount: 1 });
  await app.pinSnapshot(server.id, server.snapshotId, true);
  await denyPrefs(profile, () => app.pinSnapshot(server.id, server.snapshotId, false));
  t.diagnostic(`pin in memory after refused unpin: ${(await app.listSnapshots())[0].pinned}`);
  await fs.writeFile(path.join(server.serverDir, 'world', 'level.dat'), 'map A v2');
  await app.createSnapshot();
  const next = await reopen();
  const rows = await next.listSnapshots();
  t.diagnostic(`original pinned backup survived: ${rows.some(row => row.id === server.snapshotId && row.pinned)}`);
  await materializeSnapshot(server.storeDir, server.snapshotId, path.join(root, 'rescue'));
  assert.equal(await fs.readFile(path.join(root, 'rescue', 'world', 'level.dat'), 'utf8'), 'map A');
  assert.ok(rows.some(row => row.id === server.snapshotId && row.pinned));
});

test('Rejected mirror change cannot write the next backup to that folder', async t => {
  const { app, profile, server, drive, reopen } = await fixture(t);
  await denyPrefs(profile, () => app.setBackupMirrorDir(server.id, drive));
  await app.createSnapshot();
  const next = await reopen();
  const files = await fs.readdir(drive, { recursive: true });
  t.diagnostic(`after rejected folder change: ${files.filter(f => f.endsWith('.zip')).length} ZIPs at rejected destination`);
  assert.equal(files.length, 0);
  await assert.rejects(next.mirrorLatestBackup(server.id), /choose/i);
});

test('Free up space may not discard the earlier intact backup when its replacement is corrupt', async t => {
  const { root, app, server } = await fixture(t);
  await fs.writeFile(path.join(server.serverDir, 'world', 'level.dat'), 'map B');
  await app.createSnapshot();
  const current = (await app.getState()).server.snapshotId;
  const manifest = JSON.parse(await fs.readFile(path.join(server.storeDir, 'snapshots', current + '.json'), 'utf8'));
  const obj = path.join(server.storeDir, 'objects', manifest.files.find(f => f.path === 'world/level.dat').hash);
  await fs.writeFile(obj, 'xxxxx');
  await app.saveServerHostingPrefs(server.id, { backupRetentionCount: 1 });
  await assert.rejects(materializeSnapshot(server.storeDir, current, path.join(root, 'bad')), /integrity/i);
  const { pruneBackupHistory } = await core('snapshots');
  await assert.rejects(pruneBackupHistory(server.storeDir, current, [], 1), /integrity/i);
  const { categories } = await app.scanStorage({ scope: 'world' });
  t.diagnostic(`old backups offered: ${categories.find(c => c.id === 'old-backups').items}`);
  const result = await app.freeUpSpace({ scope: 'world', categories: ['old-backups'] }).catch(error => error);
  t.diagnostic(`freed bytes: ${result.freedBytes}, refused=${result instanceof Error}`);
  await materializeSnapshot(server.storeDir, server.snapshotId, path.join(root, 'rescue'));
  assert.equal(await fs.readFile(path.join(root, 'rescue', 'world', 'level.dat'), 'utf8'), 'map A');
});

test('A mirror must stay outside every other world; otherwise world B’s backup contains A’s private ZIP', async t => {
  const { app, server, source, root, drive } = await fixture(t);
  await fs.writeFile(path.join(source, 'world', 'level.dat'), 'separate B');
  await app.importExisting(source, true);
  const b = (await app.getState()).server;
  const moved = await app.moveServerFiles(b.id, drive);
  await app.selectServer(server.id);
  const nested = path.join(moved.serverDir, 'backups');
  await fs.mkdir(nested);
  const setting = await app.setBackupMirrorDir(server.id, nested).catch(error => error);
  if (!(setting instanceof Error)) {
    await app.createSnapshot();
    await app.selectServer(b.id);
    await app.createSnapshot();
    const current = (await app.getState()).server;
    const restore = path.join(root, 'restored-B');
    await materializeSnapshot(current.storeDir, current.snapshotId, restore);
    const imported = (await fs.readdir(restore, { recursive: true })).find(p => p.endsWith('.zip'));
    if (imported) {
      const { extractZip } = await core('server-zip');
      const output = path.join(root, 'extraneous-data');
      await fs.mkdir(output);
      await extractZip(path.join(restore, imported), output);
      t.diagnostic(`B’s restored files contain A’s ZIP, A marker=${await fs.readFile(path.join(output, 'world', 'level.dat'), 'utf8')}`);
    }
    assert.equal(imported, undefined);
  }
  assert.ok(setting instanceof Error);
});

test('An unreadable safety label during retention cannot orphan the last renamed pre-reset backup', async t => {
  const { app, profile, root, server } = await fixture(t);
  await app.saveServerHostingPrefs(server.id, { backupRetentionCount: 1 });
  const { backupSnapshotId: safety } = await app.resetWorld(server.id, { seedMode: 'random' });
  await app.renameSnapshot(server.id, safety, 'Season A');
  await app.pinSnapshot(server.id, safety, false);
  const read = fs.readFile;
  let hit = false;
  fs.readFile = async (file, ...args) => {
    if (file === path.join(profile, 'backup-notes.json')) {
      hit = true;
      throw Object.assign(new Error('unavailable'), { code: 'EIO' });
    }
    return read(file, ...args);
  };
  syncBuiltinESMExports();
  try { await app.createSnapshot(); }
  finally { fs.readFile = read; syncBuiltinESMExports(); }
  assert.ok(hit);
  t.diagnostic(`safety after backup: ${(await app.listSnapshots()).some(row => row.id === safety)}`);
  await materializeSnapshot(server.storeDir, safety, path.join(root, 'rescue'));
  assert.equal(await fs.readFile(path.join(root, 'rescue', 'world', 'level.dat'), 'utf8'), 'map A');
});

for (const mode of ['app setting', 'auto-start', 'disable live', 'live publication', 'combined A', 'combined B']) {
  test('a rejected preference or live save must not change in memory or on disk: '+mode, async t => {
    const { app, profile, server, source, reopen } = await fixture(t);
    await app.saveServerHostingPrefs(server.id, { autoStart: true, backupRetentionCount: 7 });
    await fs.writeFile(path.join(source, 'world/level.dat'), 'Unrelated B');
    await app.importExisting(source, true);
    const B = (await app.getState()).server;
    if (mode === 'app setting') await denyPrefs(profile, () => app.saveAppHostingPrefs({ startMinimizedToTray: true }));
    if (mode === 'auto-start') await denyPrefs(profile, () => app.saveServerHostingPrefs(B.id, { autoStart: true, backupRetentionCount: 1 }));
    if (mode === 'disable live') await denyPrefs(profile, () => app.saveServerHostingPrefs(B.id, { liveBackups: false }), 'live-backups.json');
    if (mode === 'live publication') await denyPrefs(profile, () => liveBackup(app, B, 'not published'), 'live-backups.json');
    if (mode.startsWith('combined')) await denyPrefs(profile, () => app.saveServerHostingPrefs(B.id, { liveBackups: false, autoStart: true }), mode === 'combined A' ? 'hosting-preferences.json' : 'live-backups.json');
    for (const current of [app, 'reopen']) {
      const host = current === app ? app : await reopen();
      await host.selectServer(B.id);
      const { server: bState, appPrefs } = await host.getState();
      assert.equal(appPrefs.startMinimizedToTray, false);
      assert.equal(bState.hostingPrefs.liveBackups, true);
      assert.equal(bState.hostingPrefs.autoStart, false);
      assert.equal(bState.hostingPrefs.backupRetentionCount, 5);
      assert.equal(bState.liveBackupAt, null);
      await host.selectServer(server.id);
      assert.equal((await host.getState()).server.hostingPrefs.autoStart, true);
      assert.equal((await host.getState()).server.hostingPrefs.backupRetentionCount, 7);
    }
  });
}

test('a denied safety pin cannot claim success and proceed with removing the map', async t => {
  const { app, profile, server, reopen } = await fixture(t);
  await denyPrefs(profile, () => app.resetWorld(server.id, { seedMode: 'random' }));
  assert.equal(await fs.readFile(path.join(server.serverDir, 'world/level.dat'), 'utf8'), 'map A');
  assert.ok(!(await app.getState()).logs.some(line => /saved pinned backup/i.test(line)));
  const { backupSnapshotId } = await (await reopen()).resetWorld(server.id, { seedMode: 'random' });
  assert.ok((await (await reopen()).listSnapshots()).some(row => row.id === backupSnapshotId && row.pinned));
});

for (const manifestRole of ['pinned','pre-reset']) {
  test('a failed stat must not turn a '+manifestRole+' backup into a retention candidate', async t => {
    const { app, server, root } = await fixture(t);
    await app.saveServerHostingPrefs(server.id, { backupRetentionCount: 1 });
    let id = server.snapshotId;
    if (manifestRole === 'pinned') {
      await app.pinSnapshot(server.id, id, true);
      await fs.writeFile(path.join(server.serverDir, 'world/level.dat'), 'v2');
    } else {
      id = (await app.resetWorld(server.id, {seedMode:'random'})).backupSnapshotId;
      await app.pinSnapshot(server.id, id, false);
    }
    const stat = fs.stat, record = path.join(server.storeDir, 'snapshots', id+'.json');
    let hit = 0;
    fs.stat = async (target, ...args) => {
      if (target === record && !hit++) throw Object.assign(new Error('drive busy'), {code: 'EIO'});
      return stat(target, ...args);
    };
    syncBuiltinESMExports();
    try { await app.createSnapshot(); }
    finally { fs.stat = stat; syncBuiltinESMExports(); }
    assert.ok(hit > 0);
    await materializeSnapshot(server.storeDir, id, path.join(root, 'rescue'));
    assert.equal(await fs.readFile(path.join(root, 'rescue', 'world/level.dat'), 'utf8'), 'map A');
  });
}

for (const entry of ['manual', 'automatic']) {
  test('a previously saved mirror inside a second, moved world must not receive a ZIP: '+entry, async t => {
    const { app, source, server, drive, profile, reopen } = await fixture(t);
    await app.setBackupMirrorDir(server.id, null);
    await fs.writeFile(path.join(source, 'world/level.dat'), 'B');
    await app.importExisting(source, true);
    const next = await app.moveServerFiles((await app.getState()).server.id, drive);
    const destination = path.join(next.serverDir, 'ModsFolder');
    await fs.mkdir(destination);
    await app.selectServer(server.id);
    const file = path.join(profile, 'hosting-preferences.json');
    const saved = JSON.parse(await fs.readFile(file, 'utf8'));
    saved.servers[server.id].backupMirrorDir = destination;
    await fs.writeFile(file, JSON.stringify(saved));
    const host = await reopen();
    if (entry === 'manual') await assert.rejects(host.mirrorLatestBackup(server.id), /outside|overlap|server folder/i);
    else {
      await host.createSnapshot();
      assert.ok((await host.listSnapshots()).length >= 1, 'the local copy must still be available');
    }
    assert.deepEqual(await fs.readdir(destination), []);
  });
}

for (const kind of ['hosting-preferences','live-backups']) {
  test('a temporary read problem during startup cannot erase '+kind+' or let cleanup forget pinned data', async t => {
    const { app, root, profile, server, reopen } = await fixture(t);
    await app.saveServerHostingPrefs(server.id, { backupRetentionCount: 1, liveBackups: false });
    await app.pinSnapshot(server.id, server.snapshotId, true);
    const file = path.join(profile, kind+'.json');
    const before = await fs.readFile(file);
    const method = kind === 'live-backups' ? 'readFile' : 'open';
    const io = fs[method];
    let fault = false;
    fs[method] = async (src,...args) => {
      if (src === file) { fault = true; throw Object.assign(new Error('drive busy'), {code:'EIO'}); }
      return io(src, ...args);
    };
    syncBuiltinESMExports();
    let recovering;
    try { recovering = await reopen(); }
    finally { fs[method] = io; syncBuiltinESMExports(); }
    assert.equal(fault, true);
    // A one-off access failure must never lead to writing empty defaults over preferences.
    for (let n=0; n<6; n++) {
      await fs.writeFile(path.join(server.serverDir,'world/level.dat'), 'revision '+n);
      await recovering.createSnapshot();
    }
    const saved = JSON.parse(await fs.readFile(file, 'utf8'));
    const protectedBefore = JSON.parse(before.toString()).servers[server.id];
    if (kind === 'hosting-preferences') assert.deepEqual(saved.servers[server.id].pinnedSnapshots, protectedBefore.pinnedSnapshots);
    else {
      await recovering.saveServerHostingPrefs(server.id, {liveBackups:true}).catch(()=>undefined);
      await recovering.saveServerHostingPrefs(server.id, {liveBackups:false}).catch(()=>undefined);
      assert.equal((await recovering.getState()).server.hostingPrefs.liveBackups, false);
    }
    await materializeSnapshot(server.storeDir, server.snapshotId, path.join(root, 'recovered'));
    assert.equal(await fs.readFile(path.join(root, 'recovered', 'world/level.dat'), 'utf8'), 'map A');
    assert.equal((await (await reopen()).getState()).server.hostingPrefs.liveBackups, false);
  });
}

for (const problem of ['bad live data', 'bad preferences', 'read error']) {
  test(`do not erase other worlds’ live backup choices after ${problem} during startup`, async t => {
    const { app, server, source, profile, reopen } = await fixture(t);
    await app.saveServerHostingPrefs(server.id, {liveBackups:false,autoRestartOnCrash:false});
    await fs.writeFile(path.join(source,'world/level.dat'), 'map B');
    await app.importExisting(source, true);
    const b = (await app.getState()).server;
    const file = path.join(profile, problem === 'bad preferences' ? 'hosting-preferences.json' : 'live-backups.json');
    const good = await fs.readFile(file);
    const before = problem === 'read error' ? good : Buffer.from('{"version":');
    if (good !== before) await fs.writeFile(file,before);
    const read = fs.readFile;
    fs.readFile = async (target,...args) => {
      if (problem === 'read error' && target === file) throw Object.assign(new Error('drive busy'), {code:'EIO'});
      return read(target,...args);
    };
    syncBuiltinESMExports();
    let host;
    try { host = await reopen(); }
    finally { fs.readFile = read; syncBuiltinESMExports(); }
    const result = await host.saveServerHostingPrefs(b.id, {liveBackups:false, autoStart: true}).catch(error => error);
    assert.ok(before.equals(await fs.readFile(file)), 'must not overwrite unreadable settings');
    assert.match(result.message ?? '', /reopen|unavailable|read/i);
    await fs.writeFile(file,good);
    const next = await reopen();
    await next.saveServerHostingPrefs(b.id, { liveBackups:false,autoStart:true });
    await next.selectServer(server.id);
    const a = (await next.getState()).server;
    assert.equal(a.hostingPrefs.autoRestartOnCrash, false);
    assert.equal(a.hostingPrefs.liveBackups, false);
  });
}

test('an ordinary backup cannot delete a live revision that matches the first imported world', async t => {
  const { app, server, root, reopen } = await fixture(t);
  await app.saveServerHostingPrefs(server.id, { backupRetentionCount: 1 });
  const live = await liveBackup(app, server, 'map A');
  assert.equal(live.id, server.snapshotId);
  await fs.writeFile(path.join(server.serverDir, 'world/level.dat'), 'revision B');
  await app.createSnapshot();
  const next = await reopen();
  assert.ok((await next.listSnapshots()).some(row => row.live && row.id === live.id));
  await materializeSnapshot(server.storeDir, live.id, path.join(root, 'fresh'));
  assert.equal(await fs.readFile(path.join(root, 'fresh','world/level.dat'), 'utf8'), 'map A');
});

test('a live revision still listed in another world cannot be deleted by hand', async t => {
  const { app, server, root, source } = await fixture(t);
  const live = await liveBackup(app, server, 'shared-live');
  await fs.writeFile(path.join(source, 'world/level.dat'), 'shared-live');
  await app.importExisting(source, true);
  const b = (await app.getState()).server;
  assert.equal(b.snapshotId, live.id);
  await fs.writeFile(path.join(b.serverDir,'world/level.dat'), 'later B');
  await app.createSnapshot();
  await assert.rejects(app.deleteSnapshot(b.id, live.id), /other world|another world/i);
  await materializeSnapshot(server.storeDir, live.id, path.join(root, 'fresh'));
  assert.equal(await fs.readFile(path.join(root, 'fresh','world/level.dat'), 'utf8'), 'shared-live');
});

test('unpin followed by a failed post-rename acknowledgement cannot unprotect the backup after reopening', async t => {
  const { app, server, profile, root, reopen } = await fixture(t);
  await app.saveServerHostingPrefs(server.id, {backupRetentionCount:1});
  await app.pinSnapshot(server.id, server.snapshotId, true);
  const rename = fs.rename;
  let denied = false;
  fs.rename = async (from,to) => {
    await rename(from,to);
    if (!denied && to === path.join(profile,'hosting-preferences.json')) {
      denied = true;
      throw Object.assign(new Error('unconfirmed save'), {code:'EIO'});
    }
  };
  syncBuiltinESMExports();
  try { await assert.rejects(app.pinSnapshot(server.id,server.snapshotId,false), /unconfirmed save/); }
  finally { fs.rename = rename; syncBuiltinESMExports(); }
  assert.ok(denied);
  const host = await reopen();
  await fs.writeFile(path.join(server.serverDir,'world/level.dat'), 'later A');
  await host.createSnapshot();
  await materializeSnapshot(server.storeDir, server.snapshotId, path.join(root,'fresh'));
  assert.equal(await fs.readFile(path.join(root,'fresh','world/level.dat'),'utf8'),'map A');
});
