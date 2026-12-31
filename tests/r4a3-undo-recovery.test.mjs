import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import { SeedHostApplication } from '../dist/src/core/application.js';
import { createIdentity } from '../dist/src/core/peer-transport.js';
import { createSnapshot } from '../dist/src/core/snapshots.js';
import { readPcRecord, writePcRecord, readWorldUndo, writeWorldUndo, undoWorld, UNDO_DIR, OPTIMIZE_LEVEL } from '../dist/src/core/optimize-service.js';
import { versionJar } from './zip-fixture.mjs';
import { patchOptimizationProperties } from '../dist/src/core/server-properties.js';

const target = { loader: 'fabric', gameVersion: '1.21.1' };
const meta = { ...target, previousTarget: target, switchedToFabric: false, at: 1, modsAdded: [], properties: {}, summary: null };
async function inject(name, replacement, work) {
  const original = fs[name];
  fs[name] = (...args) => replacement(original, ...args);
  syncBuiltinESMExports();
  try { return await work(); } finally { fs[name] = original; syncBuiltinESMExports(); }
}
const fail = () => { throw Object.assign(Error('fixture disk interrupted'), {code: 'EIO'}); };

for (const fault of ['PC read', 'world read', 'foreign PC record', 'normal', 'new version', 'target during backup', 'record during backup']) {
  test(`Undo must not revert only half the changes after ${fault}`, async t => {
    const home = await fs.mkdtemp(path.join(process.env.TMPDIR, 'undo-read-'));
    const profile = path.join(home, 'profile'), source = path.join(home, 'source');
    const identity = await createIdentity();
    const open = () => new SeedHostApplication(profile, identity, { groupHandbackCheckMs: 0 });
    let app = open();
    const reopen = async () => { await app.close(); app = open(); await app.open(); };
    t.after(async () => { await app.close(); await fs.rm(home, { recursive: true, force: true, maxRetries: 5 }); });
    await fs.mkdir(source);
    await fs.writeFile(path.join(source, 'marker'), 'original');
    await app.open(); await app.importExisting(source, true); await app.saveModTarget(target);
    const { serverDir, storeDir, id, snapshotId } = app.activeServer();
    const previousProfile = { executable: process.execPath, args: ['-Xmx2G', '-jar', 'server.jar', 'nogui'], startTimeoutSeconds: 90, stopTimeoutSeconds: 90 };
    const appliedArgs = ['-Xmx4G', '-jar', 'server.jar', 'nogui'];
    await app.saveProfile({ ...previousProfile, args: appliedArgs });
    await fs.writeFile(path.join(serverDir, 'marker'), 'optimized');
    await writeWorldUndo(serverDir, storeDir, snapshotId, ['marker'], meta);
    await writePcRecord(profile, { version: 1, level: OPTIMIZE_LEVEL, at: 1, serverId: id, previousProfile, appliedArgs, ...target, summary: null, before: null, after: null });
    if (fault === 'new version') await app.saveModTarget({ ...target, gameVersion: '1.21.2' });
    await reopen();
    const pcFile = path.join(profile, 'optimize', id + '.json');
    const blocked = fault === 'PC read' ? pcFile : path.join(serverDir, UNDO_DIR, 'undo.json');
    const savedPc = await fs.readFile(pcFile, 'utf8');
    if (fault === 'foreign PC record') await fs.writeFile(pcFile, JSON.stringify({ ...JSON.parse(savedPc), serverId: 'different' }));
    let fired = false;
    if (fault.endsWith('during backup')) {
      const pin = app.pinNamedBackup.bind(app);
      t.mock.method(app, 'pinNamedBackup', async (...args) => {
        await pin(...args);
        fired = true;
        if (fault === 'target during backup') {
          const { writeModIndex } = await import('../dist/src/core/mod-index.js');
          await writeModIndex(serverDir, { version: 1, target: { ...target, gameVersion: '1.21.2' }, mods: [] });
        } else await fs.writeFile(blocked, JSON.stringify({ ...await readWorldUndo(serverDir), at: 3 }));
      }, { times: 1 });
    }
    const outcome = await inject('readFile', async (read, file, ...args) => {
      if (!fired && fault.endsWith('read') && file === blocked) { fired = true; fail(); }
      return read(file, ...args);
    }, () => app.undoOptimize(id).catch(error => error));
    await reopen();
    const marker = () => fs.readFile(path.join(serverDir, 'marker'), 'utf8');
    t.diagnostic(`${fault}: receipt=${outcome.message || 'success'}, on disk=${await marker()}, heap=${app.activeServer().profile.args[0]}`);
    if (fault !== 'normal') {
      if (fault.endsWith('read') || fault.endsWith('during backup')) assert.ok(fired);
      assert.ok(outcome instanceof Error);
      assert.deepEqual(app.activeServer().profile.args, appliedArgs);
      assert.equal(await marker(), 'optimized');
      if (fault === 'foreign PC record') await fs.writeFile(pcFile, savedPc);
      assert.ok(await readWorldUndo(serverDir)); assert.ok(await readPcRecord(profile, id));
      if (fault === 'record during backup') assert.equal((await readWorldUndo(serverDir)).at, 3);
      if (fault === 'new version' || fault === 'target during backup') await app.saveModTarget(target);
      await app.undoOptimize(id);
    }
    await reopen();
    assert.equal(await marker(), 'original');
    assert.deepEqual(app.activeServer().profile, previousProfile);
    assert.equal(await readPcRecord(profile, id), null);
    assert.equal(await readWorldUndo(serverDir), null);
    assert.equal(await fs.readFile(path.join(source, 'marker'), 'utf8'), 'original');
  });
}

async function setup(t) {
  const root = await fs.mkdtemp(path.join(process.env.TMPDIR, 'undo-original-'));
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const dir = path.join(root, 'world'), store = path.join(root, 'store');
  await fs.mkdir(dir);
  const paths = ['one.cfg', 'two.cfg'];
  const save = async prefix => { for (const name of paths) await fs.writeFile(path.join(dir, name), `${prefix}:${name}`); };
  const values = () => Promise.all(paths.map(name => fs.readFile(path.join(dir, name), 'utf8')));
  await save('old'); const snapshot = await createSnapshot(dir, store);
  await save('new');
  await writeWorldUndo(dir, store, snapshot.id, paths, meta);
  const undo = async () => undoWorld(dir, await readWorldUndo(dir), patchOptimizationProperties);
  return { dir, store, paths, save, values, undo };
}

for (const fault of ['missing', 'wrong bytes']) {
  test(`a ${fault} saved original does not undo half the world or overwrite the working files`, async t => {
    const { dir, values, undo } = await setup(t);
    const original = path.join(dir, UNDO_DIR, 'before', 'two.cfg');
    if (fault === 'missing') await fs.rm(original); else await fs.writeFile(original, 'bad:two.cfg');
    const result = await undo().catch(error => error);
    t.diagnostic(`${fault}: ${result.message || 'success'}, files=${await values()}`);
    assert.ok(result instanceof Error);
    assert.deepEqual(await values(), ['new:one.cfg', 'new:two.cfg']);
    await fs.writeFile(original, 'old:two.cfg');
    await undo();
    assert.deepEqual(await values(), ['old:one.cfg', 'old:two.cfg']);
  });
}

for (const fault of ['failed first-copy reuse', 'failed record write', 'normal']) {
  test(`a repeat Optimize keeps the first undo point after ${fault}`, async t => {
    const { dir, store, paths, save, values, undo } = await setup(t);
    const prior = await readWorldUndo(dir);
    const second = await createSnapshot(dir, store);
    await save('third');
    const repeat = () => writeWorldUndo(dir, store, second.id, paths, { ...meta, at: 2 });
    if (fault !== 'normal') {
      let fired = false;
      const work = fault === 'failed record write' ? 'writeFile' : 'copyFile';
      await inject(work, async (real, name, ...args) => {
        if (!fired && path.basename(name) === (work === 'writeFile' ? 'undo.json' : 'two.cfg')) { fired = true; fail(); }
        return real(name, ...args);
      }, () => assert.rejects(repeat(), /fixture disk interrupted/));
      assert.ok(fired);
      const surviving = await readWorldUndo(dir);
      t.diagnostic(`${fault}: first record still reachable=${Boolean(surviving)}`);
      assert.deepEqual(surviving, prior);
    }
    await repeat();
    await undo();
    assert.deepEqual(await values(), ['old:one.cfg', 'old:two.cfg']);
    assert.deepEqual((await fs.readdir(dir)).sort(), paths);
  });
}

for (const fault of ['late edit', 'short restore', 'legacy v1']) {
  test(`Undo publication protects actual bytes: ${fault}`, async t => {
    const { dir, values, undo } = await setup(t);
    const target = path.join(dir, 'one.cfg');
    if (fault === 'legacy v1') {
      const record = await readWorldUndo(dir);
      for (const file of record.files) delete file.beforeHash;
      await fs.writeFile(path.join(dir, UNDO_DIR, 'undo.json'), JSON.stringify(record));
      await undo();
      assert.deepEqual(await values(), ['old:one.cfg', 'old:two.cfg']);
      return;
    }
    let fired = false;
    const receipt = await inject('writeFile', async (write, file, data, ...rest) => {
      if (!fired && file.startsWith(target + '.seedhost-')) {
        fired = true;
        if (fault === 'short restore') return write(file, data.slice(0, 1), ...rest);
        await write(target, 'user edit');
      }
      return write(file, data, ...rest);
    }, () => undo().catch(error => error));
    t.diagnostic(`${fault}: receipt=${receipt.message || 'success'}, actual=${await values()}`);
    assert.ok(fired);
    assert.ok(receipt instanceof Error);
    assert.deepEqual(await values(), [fault === 'late edit' ? 'user edit' : 'new:one.cfg', 'new:two.cfg']);
    assert.ok(await readWorldUndo(dir));
    const retry = await undo();
    assert.deepEqual(retry.kept, fault === 'late edit' ? ['one.cfg'] : []);
    assert.deepEqual(await values(), [fault === 'late edit' ? 'user edit' : 'old:one.cfg', 'old:two.cfg']);
  });
}

for (const fault of ['short record', 'stage rename failed', 'stage rename acknowledgement']) {
  test(`repeat Optimize preserves a readable Undo point after ${fault}`, async t => {
    const { dir, store, paths, save, values, undo } = await setup(t);
    const prior = await readWorldUndo(dir);
    const second = await createSnapshot(dir, store);
    await save('third');
    const repeat = () => writeWorldUndo(dir, store, second.id, paths, { ...meta, at: 2 });
    let fired = false;
    const work = fault === 'short record' ? 'writeFile' : 'rename';
    const receipt = await inject(work, async (real, file, to, ...args) => {
      if (!fired && work === 'writeFile' && path.basename(file) === 'undo.json') {
        fired = true;
        return real(file, to.slice(0, 3), ...args);
      }
      if (!fired && work === 'rename' && to === path.join(dir, UNDO_DIR)) {
        fired = true;
        if (fault === 'stage rename acknowledgement') await real(file, to, ...args);
        fail();
      }
      return real(file, to, ...args);
    }, () => repeat().catch(error => error));
    const live = await readWorldUndo(dir).catch(error => error);
    t.diagnostic(`${fault}: receipt=${receipt.message || 'success'}, undo=${live?.at || live?.message}`);
    assert.ok(fired);
    if (receipt instanceof Error) { assert.deepEqual(live, prior); await repeat(); }
    else { assert.equal(fault, 'stage rename acknowledgement'); assert.equal(live.at, 2); }
    await undo();
    assert.deepEqual(await values(), ['old:one.cfg', 'old:two.cfg']);
    assert.deepEqual((await fs.readdir(dir)).sort(), paths);
  });
}

for (const vanilla of [null, { loader: 'paper', gameVersion: '1.21.1' }]) for (const cutAt of ['before cleanup', 'halfway through cleanup', 'before the launch settings', 'after the launch settings'])
  test(`an Undo of the switch to Fabric cut short ${cutAt} can be finished (${vanilla ? 'recorded' : 'Vanilla, no'} earlier loader)`, async t => {
  const home = await fs.mkdtemp(path.join(process.env.TMPDIR, 'undo-resume-'));
  const profile = path.join(home, 'profile'), source = path.join(home, 'source');
  const app = new SeedHostApplication(profile, await createIdentity(), { groupHandbackCheckMs: 0 });
  t.after(async () => { await app.close(); await fs.rm(home, { recursive: true, force: true, maxRetries: 5 }); });
  await fs.mkdir(source);
  await fs.writeFile(path.join(source, 'marker'), 'original');
  await fs.writeFile(path.join(source, 'server.jar'), versionJar('1.21.1'));
  await app.open(); await app.importExisting(source, true);
  const { readModIndex, MOD_INDEX_FILE } = await import('../dist/src/core/mod-index.js');
  const { serverDir, storeDir, id } = app.activeServer();
  const index = value => fs.writeFile(path.join(serverDir, MOD_INDEX_FILE), JSON.stringify({ version: 1, target: value, mods: [] }));
  await index(vanilla);
  await app.createSnapshot();
  const { snapshotId } = app.activeServer();
  const previousProfile = { executable: process.execPath, args: ['-Xmx2G', '-jar', 'server.jar', 'nogui'], startTimeoutSeconds: 90, stopTimeoutSeconds: 90 };
  const appliedArgs = ['-Xmx4G', '-jar', 'server.jar', 'nogui'];
  await app.saveProfile({ ...previousProfile, args: appliedArgs });
  await fs.writeFile(path.join(serverDir, 'marker'), 'optimized');
  await index(target);
  await writeWorldUndo(serverDir, storeDir, snapshotId, ['marker', MOD_INDEX_FILE], { ...meta, previousTarget: vanilla, switchedToFabric: true });
  await writePcRecord(profile, { version: 1, level: OPTIMIZE_LEVEL, at: 1, serverId: id, previousProfile, appliedArgs, ...target, summary: null, before: null, after: null });
  const undoFolder = path.join(serverDir, UNDO_DIR);
  let cut = false;
  const pcFile = path.join(profile, 'optimize', id + '.json'), pinned = app.pinNamedBackup.bind(app);
  let restoring = false;
  app.pinNamedBackup = async (...args) => { await pinned(...args); restoring = true; };
  const persist = app.persist.bind(app);
  app.persist = async (...args) => {
    if (!cut && restoring && cutAt === 'before the launch settings') { cut = true; app.activeServer().profile = { ...app.activeServer().profile, args: appliedArgs }; fail(); }
    return persist(...args);
  };
  const first = await inject('rm', async (rm, file, ...args) => {
    const originals = path.join(undoFolder, 'before');
    if (!cut && cutAt === 'before cleanup' && (file === undoFolder || file === originals)) { cut = true; fail(); }
    if (!cut && cutAt === 'halfway through cleanup' && file === undoFolder) {
      cut = true;
      // A recursive delete has no fixed order: while the originals are there too, the record can be the first to go.
      if (await fs.stat(originals).catch(() => null)) await rm(path.join(undoFolder, 'undo.json'));
      fail();
    }
    if (!cut && file === pcFile && cutAt === 'after the launch settings') { cut = true; fail(); }
    return rm(file, ...args);
  }, () => app.undoOptimize(id).catch(error => error));
  assert.ok(cut); assert.ok(first instanceof Error);
  assert.deepEqual((await readModIndex(serverDir)).target, vanilla);
  assert.ok(await readWorldUndo(serverDir), 'there is still something to finish');
  const done = await app.undoOptimize(id);
  assert.deepEqual(done.kept, []);
  assert.deepEqual(app.activeServer().profile.args, previousProfile.args);
  assert.equal(await fs.readFile(path.join(serverDir, 'marker'), 'utf8'), 'original');
  assert.equal(await readWorldUndo(serverDir), null);
  assert.equal(await readPcRecord(profile, id), null);
});

test('Undo still refuses when another version was installed since, even with the same empty mod list', async t => {
  const home = await fs.mkdtemp(path.join(process.env.TMPDIR, 'undo-version-'));
  const source = path.join(home, 'source'), app = new SeedHostApplication(path.join(home, 'profile'), await createIdentity(), { groupHandbackCheckMs: 0 });
  t.after(async () => { await app.close(); await fs.rm(home, { recursive: true, force: true, maxRetries: 5 }); });
  await fs.mkdir(source);
  await fs.writeFile(path.join(source, 'marker'), 'original');
  await fs.writeFile(path.join(source, 'server.jar'), versionJar('1.21.4'));
  await app.open(); await app.importExisting(source, true);
  const { serverDir, storeDir, id, snapshotId } = app.activeServer();
  await fs.writeFile(path.join(serverDir, 'marker'), 'optimized');
  await writeWorldUndo(serverDir, storeDir, snapshotId, ['marker'], { ...meta, previousTarget: null, switchedToFabric: true });
  await assert.rejects(app.undoOptimize(id), /version or loader changed/);
  assert.equal(await fs.readFile(path.join(serverDir, 'marker'), 'utf8'), 'optimized');
});

test('finishing an interrupted Undo reports the files the first try kept, and a new Optimize can follow', async t => {
  const root = await fs.mkdtemp(path.join(process.env.TMPDIR, 'undo-kept-'));
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const source = path.join(root, 'world'), store = path.join(root, 'store');
  await fs.mkdir(source);
  for (const name of ['one.cfg', 'two.cfg']) await fs.writeFile(path.join(source, name), 'old:' + name);
  const { createSnapshot } = await import('../dist/src/core/snapshots.js');
  const backup = await createSnapshot(source, store, null);
  for (const name of ['one.cfg', 'two.cfg']) await fs.writeFile(path.join(source, name), 'new:' + name);
  await writeWorldUndo(source, store, backup.id, ['one.cfg', 'two.cfg'], meta);
  await fs.writeFile(path.join(source, 'two.cfg'), 'my edit');
  const undo = async finish => undoWorld(source, await readWorldUndo(source), patchOptimizationProperties, finish);
  await assert.rejects(undo(async () => fail()));
  // Optimizing again instead of finishing must not need the originals that Undo is done with.
  await fs.cp(source, path.join(root, 'again'), { recursive: true });
  await fs.rm(path.join(root, 'again', UNDO_DIR, 'before'), { recursive: true });
  await writeWorldUndo(path.join(root, 'again'), store, backup.id, ['one.cfg'], meta);
  assert.deepEqual(await undo(), { restored: 1, kept: ['two.cfg'] });
  assert.equal(await fs.readFile(path.join(source, 'two.cfg'), 'utf8'), 'my edit');
  await fs.mkdir(path.join(source, UNDO_DIR));
  await writeWorldUndo(source, store, backup.id, ['one.cfg'], meta);
  assert.ok(await readWorldUndo(source));
});

test('an interrupted Undo does not put old launch settings on a version installed since', async t => {
  const home = await fs.mkdtemp(path.join(process.env.TMPDIR, 'undo-later-version-'));
  const profile = path.join(home, 'profile'), source = path.join(home, 'source');
  const app = new SeedHostApplication(profile, await createIdentity(), { groupHandbackCheckMs: 0 });
  t.after(async () => { await app.close(); await fs.rm(home, { recursive: true, force: true, maxRetries: 5 }); });
  await fs.mkdir(source);
  await fs.writeFile(path.join(source, 'marker'), 'original');
  await fs.writeFile(path.join(source, 'server.jar'), versionJar('1.21.4'));
  await app.open(); await app.importExisting(source, true);
  const { serverDir, storeDir, id, snapshotId } = app.activeServer();
  const previousProfile = { executable: process.execPath, args: ['-Xmx2G', '-jar', 'server.jar', 'nogui'], startTimeoutSeconds: 90, stopTimeoutSeconds: 90 };
  const appliedArgs = ['-Xmx4G', '-jar', 'server.jar', 'nogui'];
  await app.saveProfile({ ...previousProfile, args: appliedArgs });
  await writeWorldUndo(serverDir, storeDir, snapshotId, ['marker'], { ...meta, ...target, previousTarget: null, switchedToFabric: true });
  const file = path.join(serverDir, UNDO_DIR, 'undo.json');
  await fs.writeFile(file, JSON.stringify({ ...JSON.parse(await fs.readFile(file, 'utf8')), phase: 'undone' }));
  await writePcRecord(profile, { version: 1, level: OPTIMIZE_LEVEL, at: 1, serverId: id, previousProfile, appliedArgs, ...target, summary: null, before: null, after: null });
  await assert.rejects(app.undoOptimize(id), /version or loader changed/);
  assert.deepEqual(app.activeServer().profile.args, appliedArgs);
  assert.ok(await readPcRecord(profile, id));
});
