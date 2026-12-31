import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { SeedHostApplication } from '../dist/src/core/application.js';
import { createIdentity } from '../dist/src/core/peer-transport.js';
import { writeZip } from '../dist/src/core/zip.js';
import { detectServer } from '../dist/src/core/server-zip.js';

async function setup(t) {
  const root = await fs.mkdtemp(path.join(process.env.TMPDIR, 'library-retry-'));
  const profile = path.join(root, 'profile');
  const identity = await createIdentity();
  let app;
  const reopen = async () => {
    if (app) await app.close();
    app = new SeedHostApplication(profile, identity, { groupHandbackCheckMs: 0 });
    await app.open();
    return app;
  };
  t.after(async () => { await app.close(); await fs.rm(root, { recursive: true, force: true, maxRetries: 5 }); });
  const failOnce = async (create) => {
    const original = fs.rename;
    let fired = false;
    fs.rename = async (from, to) => {
      if (!fired && to === path.join(profile, 'state.json')) {
        fired = true;
        throw Object.assign(new Error('no space for library'), { code: 'ENOSPC' });
      }
      return original(from, to);
    };
    syncBuiltinESMExports();
    try { await assert.rejects(create(), /no space for library/); }
    finally { fs.rename = original; syncBuiltinESMExports(); }
    assert.ok(fired);
  };
  return { root, profile, app: await reopen(), reopen, failOnce };
}

for (const method of ['createRustServer', 'importExisting']) {
  test(`${method}: a failed final library write followed by retry and reopen creates one entry`, async t => {
    const { root, app, reopen, failOnce } = await setup(t);
    const source = path.join(root, 'Marker-B');
    await fs.mkdir(source);
    const marker = path.join(source, 'server.properties');
    await fs.writeFile(marker, 'motd=untouched-B');
    const create = () => method === 'createRustServer' ? app.createRustServer({ name: 'Marker-B', installNow: false, seed: 952 }) : app.importExisting(source, true);
    await failOnce(create);
    const failed = await app.getState();
    await create();
    const result = await (await reopen()).getState();
    assert.equal(await fs.readFile(marker, 'utf8'), 'motd=untouched-B');
    assert.deepEqual(result.servers.map(s=>s.name), ['Marker-B']);
    assert.equal(failed.servers.length, 0);
  });
}

for (const method of ['importServerFolder', 'importServerZip']) {
  test(`${method}: a failed final library write preserves the active world on disk and in memory`, async t => {
    const { root, app, reopen, failOnce } = await setup(t);
    await app.createRustServer({ name: 'Marker-A', installNow: false, seed: 951 });
    await app.createRustServer({ name: 'Marker-B', installNow: false, seed: 952 });
    assert.equal((await app.getState()).server.name, 'Marker-B');
    const folder = path.join(root, 'Marker-C'), zip = path.join(root, 'source.zip');
    await fs.mkdir(folder);
    await fs.writeFile(path.join(folder, 'server.properties'), 'motd=source-C');
    await fs.writeFile(path.join(folder, 'paper-1.21.1-9.jar'), 'placeholder');
    await writeZip(zip, [{ name: 'server.properties', data: Buffer.from('motd=source-C') }, { name: 'paper-1.21.1-9.jar', data: Buffer.from('placeholder') }]);
    const original = await fs.readFile(zip);
    // Isolate library publication without real game files, Java, or accepting any license.
    app.planImport = async (root, from) => ({ detected: await detectServer(root, from), java: { executable: process.execPath, major: 21 }, memoryMiB: 1024 });
    app.prepareImportedFiles = async () => false;
    await failOnce(() => app[method](method.endsWith('Zip') ? zip : folder, { name: 'Marker-C', eulaAccepted: false }));
    const failed = await app.getState(), reopened = await (await reopen()).getState();
    assert.equal(await fs.readFile(path.join(folder, 'server.properties'), 'utf8'), 'motd=source-C');
    assert.ok(original.equals(await fs.readFile(zip)));
    assert.deepEqual(reopened.servers.map(s=>s.name), ['Marker-A','Marker-B']);
    assert.equal(reopened.server.name, 'Marker-B');
    assert.equal(failed.server.name, 'Marker-B');
  });
}

for (const change of ['no change', 'folder replaced', 'launcher changed']) {
  test('import plan while waiting for Java: '+change, async t => {
    const { root, app, reopen } = await setup(t);
    const dir = path.join(root, 'Picked'), original = path.join(root,'Original');
    const make = async (folder, label) => {
      await fs.mkdir(path.join(folder, 'world'), { recursive: true });
      await fs.writeFile(path.join(folder, 'server.properties'), 'motd='+label);
      await fs.writeFile(path.join(folder, 'world', 'level.dat'), label);
      await fs.writeFile(path.join(folder, 'paper-1.20.4-2.jar'), 'fake jar');
    };
    await make(dir, 'marker-A');
    // Same detector as planImport; no license, Java, or game. Insert a deliberate change in the Java wait window.
    let changed = false;
    app.planImport = async (source, from) => {
      const detected = await detectServer(source, from);
      if (!changed && change === 'folder replaced') {
        await fs.rename(dir, original);
        await make(dir, 'marker-B');
      } else if (!changed && change === 'launcher changed') {
        await fs.rename(path.join(dir, 'paper-1.20.4-2.jar'), path.join(dir, 'paper-1.21.1-4.jar'));
      }
      changed = true;
      return { detected, java: { executable: process.execPath, major: 21 }, memoryMiB: 1024 };
    };
    app.prepareImportedFiles = async () => false;
    const attempt = () => app.importServerFolder(dir, { name:'Marker-A', eulaAccepted:false });
    const result = await attempt().catch(err => err);
    if (change === 'folder replaced') assert.equal(await fs.readFile(path.join(original, 'world/level.dat'), 'utf8'), 'marker-A');
    assert.equal(await fs.readFile(path.join(dir, 'world/level.dat'), 'utf8'), change === 'folder replaced' ? 'marker-B':'marker-A');
    if (result instanceof Error) {
      assert.notEqual(change, 'no change');
      assert.match(result.message,/changed|again/i);
      assert.equal((await app.getState()).servers.length, 0);
      if (change === 'folder replaced') { await fs.rename(dir,path.join(root,'Other')); await fs.rename(original,dir); }
      await attempt();
    }
    const state = await (await reopen()).getState(), {server} = state;
    const marker = await fs.readFile(path.join(server.serverDir, 'world/level.dat'), 'utf8');
    const jar = server.profile.args.at(-2);
    const present = await fs.stat(path.join(server.serverDir, jar)).then(() => true, () => false);
    assert.equal(state.servers.length,1);
    assert.equal(marker,'marker-A');
    assert.ok(present, 'the saved launch JAR must exist');
    if (change!=='no change') assert.ok(result instanceof Error);
  });
}

test('a failed first addition keeps the pending group available for the intended first world', async t => {
  const { root, app, reopen, failOnce } = await setup(t);
  const pin = (await createIdentity()).fingerprint;
  await app.addPeer({ name: 'Test relay', fingerprint: pin, host: '127.0.0.1', port: 32303 });
  await app.saveRelay({ fingerprint: pin, parkOnStop: true });
  const source = path.join(root, 'First');
  await fs.mkdir(source);
  await fs.writeFile(path.join(source, 'world.bin'), 'first');
  await failOnce(() => app.importExisting(source, true));
  assert.equal(app.saved.pendingGroups[0]?.fingerprint, pin);
  assert.equal((await app.getState()).servers.length, 0);
  const again = await reopen();
  assert.equal(again.saved.pendingGroups[0]?.fingerprint, pin);
  await again.importExisting(source, true);
  assert.equal(again.activeServer().group?.fingerprint, pin);
  assert.equal(again.saved.pendingGroups.length, 0);
});

for (const phase of ['write', 'sync', 'after rename', 'after rename and during rollback']) {
  test(`a failed library publication leaves no phantom or dangling files: ${phase}`, async t => {
    const { app, profile, reopen } = await setup(t);
    await app.createRustServer({ name: 'Keep A', installNow: false });
    const original = (await app.getState()).server;
    const state = path.join(profile, 'state.json');
    let triggered = 0, libraryAtRename;
    const rename = fs.rename, open = fs.open;
    const partial = phase.includes('during rollback');
    fs.rename = async (from, to) => {
      if (phase.startsWith('after') && to === state) {
        if (!triggered) {
          libraryAtRename = (await app.getState()).servers.map(row => row.name);
          await rename(from, to);
          triggered++;
          throw new Error('uncertain rename');
        }
        if (partial) { triggered++; throw new Error('rollback refused'); }
      }
      return rename(from, to);
    };
    fs.open = async (file, ...args) => {
      const fh = await open(file, ...args);
      if (!triggered && ['write', 'sync'].includes(phase) && String(file).startsWith(state + '.') && String(file).endsWith('.tmp')) {
        fh[phase === 'sync' ? 'sync' : 'writeFile'] = async () => { triggered++; throw new Error('fixture full drive'); };
      }
      return fh;
    };
    syncBuiltinESMExports();
    let error;
    try { error = await app.createRustServer({ name: 'Candidate B', installNow: false }).catch(e => e); }
    finally { fs.rename = rename; fs.open = open; syncBuiltinESMExports(); }
    assert.equal(triggered, partial ? 2 : 1);
    assert.ok(error instanceof Error);
    if (phase.startsWith('after')) assert.deepEqual(libraryAtRename, ['Keep A'], 'the library must not offer a server before publication');
    assert.deepEqual((await fs.readdir(profile)).filter(name => /^state\.json\..*\.tmp$/.test(name)), []);
    if (partial) {
      assert.match(error.message, /reopen/i);
      await assert.rejects(app.createRustServer({ name: 'Candidate B', installNow: false }), /reopen/i);
    } else {
      assert.equal((await app.getState()).server.id, original.id);
      assert.deepEqual((await app.getState()).servers.map(s => s.name), ['Keep A']);
    }
    const after = await reopen();
    const disk = await after.getState();
    assert.equal(disk.servers.length, partial ? 2 : 1);
    assert.equal(disk.servers[0].id, original.id);
    if (partial) assert.equal(disk.server.ownership.state, 'uncertain', 'a possibly committed copy must not be treated as safe');
    for (const entry of after.saved.servers) {
      await fs.access(path.join(entry.serverDir, 'seedhost-rust.json'));
      await fs.access(path.join(entry.storeDir, 'snapshots', entry.snapshotId + '.json'));
      await fs.access(entry.ledgerFile);
    }
    if (!partial) {
      const file = JSON.parse(await fs.readFile(path.join(profile, 'state.last-good.json'), 'utf8'));
      assert.deepEqual(file.servers.map(s => s.id), [original.id]);
      await after.createRustServer({ name: 'Candidate B', installNow: false });
      assert.deepEqual((await (await reopen()).getState()).servers.map(s => s.name), ['Keep A', 'Candidate B']);
    }
  });
}

for (const mode of ['unsupported launcher', 'publish failure', 'account switch during planning', 'account switch before fallback']) {
  test('Minecraft cloud publication: ' + mode, async t => {
    const { root, app, profile, reopen, failOnce } = await setup(t);
    const cloud = path.join(root, 'seedhost-cloud-restore-xy');
    await fs.mkdir(path.join(cloud, 'world'), { recursive: true });
    await fs.writeFile(path.join(cloud, 'world/level.dat'), 'A saved bytes');
    await fs.writeFile(path.join(cloud, 'server.properties'), 'motd=preserve cloud');
    await fs.writeFile(path.join(cloud, 'paper-1.21.1-9.jar'), 'placeholder');
    await app.createRustServer({ name: 'Unrelated', installNow: false, seed: 972 });
    let accountChanged = false;
    app.planImport = async (src, type) => {
      accountChanged = mode.startsWith('account');
      if (mode.endsWith('fallback') || mode === 'unsupported launcher') throw new Error('unrecognized launcher');
      return { detected: await detectServer(src, type), java: { executable: process.execPath, major: 21 }, memoryMiB: 1024 };
    };
    app.prepareImportedFiles = async () => false;
    const restore = () => app.restoreCloudBackup(cloud, 'Recovered A', () => { if (accountChanged) throw new Error('Cloud account changed'); });
    if (mode === 'publish failure') await failOnce(restore);
    else if (mode.startsWith('account')) await assert.rejects(restore(), /account changed/i);
    else {
      // Capture the first published name. Closing between import and a later rename must not expose a random staging path.
      const rename = fs.rename, names = [];
      fs.rename = async (from, to) => {
        if (to === path.join(profile, 'state.json')) names.push(JSON.parse(await fs.readFile(from, 'utf8')).servers.at(-1).name);
        return rename(from, to);
      };
      syncBuiltinESMExports();
      let receipt;
      try { receipt = await restore(); }
      finally { fs.rename = rename; syncBuiltinESMExports(); }
      assert.match(receipt.needsSetup, /unrecognized launcher/);
      const { server } = await (await reopen()).getState();
      assert.equal(server.name, 'Recovered A');
      assert.equal(server.id, receipt.serverId);
      assert.equal(await fs.readFile(path.join(server.serverDir, 'world/level.dat'), 'utf8'), 'A saved bytes');
      assert.deepEqual(names, ['Recovered A']);
      return;
    }
    const state = await (await reopen()).getState();
    assert.deepEqual(state.servers.map(s => s.name), ['Unrelated']);
    assert.equal(state.server.rust.config.seed, 972);
    assert.equal(await fs.readFile(path.join(cloud, 'world/level.dat'), 'utf8'), 'A saved bytes');
  });
}

// Probe the configured Java path too (real detector, fake Java). Keep both primary and recovery state in view.
for (const mode of ['configured', 'empty defaults', 'configured signout', 'changed properties', 'change at recovery write']) {
  test(`Cloud library approval lasts through publication: ${mode}`, async t => {
    const { root, app, profile, reopen } = await setup(t);
    const source = path.join(root, 'cloud');
    await fs.mkdir(path.join(source,'world'), {recursive:true});
    await fs.writeFile(path.join(source,'world/level.dat'),'red cap');
    if (mode !== 'empty defaults') {
      await fs.writeFile(path.join(source,'paper-1.21.1-9.jar'),'placeholder');
      await fs.writeFile(path.join(source,'server.properties'),'motd=banner');
    }
    await app.createRustServer({name:'Other game', installNow:false, seed:5});
    const other = app.activeServer().id;
    let session = true;
    app.planImport = async (src,type) => {
      if (mode === 'empty defaults' || mode === 'changed properties') throw new Error('unsupported manual');
      return { detected: await detectServer(src, type), java:{ executable:process.execPath, major:21 }, memoryMiB:1024 };
    };
    // Isolate the final write: no game, EULA, Java lookup or on-disk setup.
    app.prepareImportedFiles = async () => false;
    const restore = () => app.restoreCloudBackup(source, 'Map A', () => { if (!session) throw Error('Account changed'); });
    let fired = false;
    const rename = fs.rename;
    fs.rename = async (from,to) => {
      if (!fired && to === path.join(profile, 'state.last-good.json')) {
        const next = JSON.parse(await fs.readFile(from,'utf8'));
        if (next.servers.length === 2) {
          fired = true;
          if (mode === 'configured signout') session = false;
          if (mode === 'change at recovery write') await fs.writeFile(path.join(next.servers[1].serverDir,'world/level.dat'),'bad map');
          if (mode === 'changed properties') await fs.writeFile(path.join(next.servers[1].serverDir,'server.properties'),'motd=broken');
        }
      }
      return rename(from,to);
    };
    syncBuiltinESMExports();
    let receipt;
    try { receipt = await restore().catch(error => error); }
    finally { fs.rename = rename; syncBuiltinESMExports(); }
    assert.ok(fired, receipt.message);
    const succeeds = mode === 'configured' || mode === 'empty defaults';
    if (succeeds) {
      assert.ok(receipt.serverId, receipt.message);
      assert.equal(Boolean(receipt.needsSetup), mode === 'empty defaults');
    } else {
      assert.match(receipt.message ?? '', session ? /backup|restored|changed/i : /account changed/i);
      assert.equal(app.activeServer().id, other);
    }
    for (const file of ['state.json','state.last-good.json']) {
      const library = JSON.parse(await fs.readFile(path.join(profile, file),'utf8'));
      assert.equal(library.servers.length, succeeds ? 2 : 1);
      assert.equal(library.activeServerId, succeeds ? receipt.serverId : other);
    }
    const state = await (await reopen()).getState();
    assert.equal(state.server.id, succeeds ? receipt.serverId : other);
    assert.equal(await fs.readFile(path.join(source,'world/level.dat'),'utf8'), 'red cap');
    if (succeeds) assert.equal(await fs.readFile(path.join(state.server.serverDir,'world/level.dat'),'utf8'),'red cap');
  });
}
