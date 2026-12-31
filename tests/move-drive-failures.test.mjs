import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
const core = name => import(`../dist/src/core/${name}.js`);
const { SeedHostApplication } = await core('application');
const { createIdentity } = await core('peer-transport');
const { materializeSnapshot } = await core('snapshots');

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

const exists = file => fs.stat(file).then(() => true, () => false);

test('afterCopy: new region while copying backups cannot be discarded', async t => {
  const hooks = {};
  const { app, drive, server } = await fixture(t, hooks);
  const addition = path.join('world', 'late.mca');
  hooks.afterCopy = () => fs.writeFile(path.join(server.serverDir, addition), 'late save');
  await assert.rejects(app.moveServerFiles(server.id, drive).then(async moved => {
    t.diagnostic(`old removed=${moved.oldFolderRemoved}, late region reached target=${await exists(path.join(moved.serverDir, addition))}`);
  }), /changed while|changed during/i);
  assert.equal(await fs.readFile(path.join(server.serverDir, addition), 'utf8'), 'late save');
  delete hooks.afterCopy;
  const moved = await app.moveServerFiles(server.id, drive);
  assert.equal(await fs.readFile(path.join(moved.serverDir, addition), 'utf8'), 'late save');
});

for (const interrupted of [false, true]) {
  test(`afterSwitch: destination disappears before cleanup, preserve originals (${interrupted ? 'crash/reopen' : 'normal return'})`, async t => {
    const hooks = {};
    const { app, drive, server, reopen, profile, root } = await fixture(t, hooks);
    const offline = drive + '-offline';
    const oldSave = path.join(server.serverDir, 'world', 'level.dat');
    const oldBackup = path.join(server.storeDir, 'snapshots', server.snapshotId + '.json');
    const journal = path.join(profile, 'server-move.json');
    hooks.afterSwitch = async () => {
      await fs.rename(drive, offline);
      if (interrupted) throw new Error('simulate crash');
    };
    const result = await app.moveServerFiles(server.id, drive).catch(error => error);
    if (interrupted) {
      assert.match(result.message, /simulate crash/);
      assert.ok(await exists(journal));
      await reopen();
    }
    t.diagnostic(`move returned success=${!!result.serverDir}, oldSave=${await exists(oldSave)}, oldBackup=${await exists(oldBackup)}, journal=${await exists(journal)}`);
    assert.equal(await fs.readFile(oldSave, 'utf8'), 'map A');
    await materializeSnapshot(server.storeDir, server.snapshotId, path.join(root, 'rescue'));
    assert.equal(await fs.readFile(path.join(root, 'rescue', 'world', 'level.dat'), 'utf8'), 'map A');
    assert.ok(await exists(journal));
    if (!interrupted) assert.match(String(result.leftover || result.message), /reconnect|unavailable|missing|disconnected|drive/i);
    await fs.rename(offline, drive);
    const next = await reopen();
    const current = (await next.getState()).server;
    assert.equal(await fs.readFile(path.join(current.serverDir, 'world', 'level.dat'), 'utf8'), 'map A');
    await materializeSnapshot(current.storeDir, server.snapshotId, path.join(root, 'fresh'));
    assert.equal(await fs.readFile(path.join(root, 'fresh', 'world', 'level.dat'), 'utf8'), 'map A');
    assert.equal(await exists(journal), false);
  });
}

for (const fault of ['lost folder', 'bad working file', 'bad backup', 'other drive', 'late original']) {
  for (const interrupted of [true, false]) {
    test(`move ${interrupted ? 'after crash' : 'before cleanup'}: ${fault} must preserve the old world and its backups`, async t => {
      const hooks = {};
      const { app, drive, server, reopen, profile, root } = await fixture(t, hooks);
      const original = path.join(server.serverDir, 'world', 'level.dat');
      const journal = path.join(profile, 'server-move.json');
      let repair;
      hooks.afterSwitch = async () => {
        const { to, toStore } = JSON.parse(await fs.readFile(journal, 'utf8'));
        const changeFile = async file => {
          const bytes = await fs.readFile(file);
          await fs.writeFile(file, Buffer.alloc(bytes.length, 33));
          repair = async () => fs.writeFile(file, bytes);
        };
        if (fault === 'lost folder') {
          await fs.rename(path.join(to, 'world'), path.join(root, 'hidden'));
          repair = () => fs.rename(path.join(root, 'hidden'), path.join(to, 'world'));
        } else if (fault === 'bad working file') await changeFile(path.join(to, 'world', 'level.dat'));
        else if (fault === 'bad backup') {
          const record = JSON.parse(await fs.readFile(path.join(toStore, 'snapshots', server.snapshotId + '.json'), 'utf8'));
          await changeFile(path.join(toStore, 'objects', record.files.find(file => file.path === 'world/level.dat').hash));
        } else if (fault === 'other drive') await changeFile(path.join(path.dirname(to), '.seedhost-profile'));
        else {
          await fs.writeFile(path.join(server.serverDir, 'late.data'), 'new spawn');
          repair = () => fs.rename(path.join(server.serverDir, 'late.data'), path.join(root, 'rescued'));
        }
        if (interrupted) throw new Error('power cut');
      };
      const result = await app.moveServerFiles(server.id, drive).catch(e => e);
      if (interrupted) {
        assert.match(result.message, /power cut/);
        await reopen();
      }
      t.diagnostic(`old=${await exists(original)} journal=${await exists(journal)} returned=${result.message || 'success'}`);
      assert.equal(await fs.readFile(original, 'utf8'), 'map A');
      if (fault === 'late original') assert.equal(await fs.readFile(path.join(server.serverDir, 'late.data'), 'utf8'), 'new spawn');
      assert.ok(await exists(journal));
      await materializeSnapshot(server.storeDir, server.snapshotId, path.join(root, 'before-recovery'));
      if (!interrupted) assert.match(result.message, /kept|preserved/i);
      await repair();
      const {server: current} = await (await reopen()).getState();
      assert.equal(await fs.readFile(path.join(current.serverDir, 'world', 'level.dat'), 'utf8'), 'map A');
      await materializeSnapshot(current.storeDir, server.snapshotId, path.join(root, 'after-recovery'));
      assert.equal(await fs.readFile(path.join(root, 'after-recovery', 'world', 'level.dat'), 'utf8'), 'map A');
      assert.equal(await exists(journal), false);
    });
  }
}

for (const action of ['cleanup', 'second move', 'delete other', 'overwrite pending']) {
  test(`a pending drive move survives ${action} from the second world`, async t => {
    const hooks = {};
    const { app, drive, server, root, source, profile, reopen } = await fixture(t, hooks);
    await fs.writeFile(path.join(source, 'world', 'level.dat'), 'B-untouched');
    await app.importExisting(source, true);
    const b = (await app.getState()).server;
    await app.selectServer(server.id);
    hooks.afterSwitch = async () => { await fs.rename(drive, drive+'-offline'); throw new Error('power cut'); };
    await assert.rejects(app.moveServerFiles(server.id, drive), /power cut/);
    delete hooks.afterSwitch;
    const before = await fs.readFile(path.join(profile, 'server-move.json'));
    const host = await reopen();
    if (action === 'overwrite pending') {
      await assert.rejects(host.createSnapshot(), /drive|mov|reconnect|availab|missing/i);
      assert.equal(await exists(drive), false, 'do not create a fake mount point');
    } else {
      await host.selectServer(b.id);
      assert.equal(await fs.readFile(path.join(b.serverDir, 'world', 'level.dat'), 'utf8'), 'B-untouched');
      if (action === 'cleanup') await assert.rejects(host.cleanUp(), /move|drive|reconnect/i);
      if (action === 'second move') {
        const other = path.join(root, 'other'); await fs.mkdir(other);
        await assert.rejects(host.moveServerFiles(b.id, other), /move|drive|reconnect/i);
      }
      if (action === 'delete other') await host.deleteServer(b.id);
    }
    assert.ok(before.equals(await fs.readFile(path.join(profile, 'server-move.json'))));
    assert.equal(await fs.readFile(path.join(server.serverDir, 'world', 'level.dat'), 'utf8'), 'map A');
    await materializeSnapshot(server.storeDir, server.snapshotId, path.join(root, 'a-protected'));
    await fs.rename(drive+'-offline', drive);
    await reopen();
    assert.equal(await exists(path.join(profile, 'server-move.json')), false);
  });
}

test('a dedicated history that gains a new branch during a move must not be silently dropped', async t => {
  const hooks = {};
  const { app, drive, server, root } = await fixture(t, hooks);
  const { createSnapshot } = await core('snapshots');
  const first = await app.moveServerFiles(server.id, drive);
  const branch = path.join(root, 'apart');
  await fs.mkdir(branch); await fs.writeFile(path.join(branch, 'other.sav'), 'unpublished copy');
  let extra;
  hooks.afterCopy = async () => { extra = await createSnapshot(branch, first.storeDir, null); };
  await assert.rejects(app.moveServerFiles(server.id, null), /changed|backup/i);
  await materializeSnapshot(first.storeDir, extra.id, path.join(root, 'found'));
  assert.equal(await fs.readFile(path.join(root, 'found', 'other.sav'), 'utf8'), 'unpublished copy');
  delete hooks.afterCopy;
  const retry = await app.moveServerFiles(server.id, null);
  await materializeSnapshot(retry.storeDir, extra.id, path.join(root, 'checked'));
  assert.equal(await fs.readFile(path.join(root, 'checked', 'other.sav'), 'utf8'), 'unpublished copy');
});

test('reopening after switching drives explains a failed verification and does not recreate a missing drive', async t => {
  const hooks = {};
  const { app, drive, server, reopen } = await fixture(t, hooks);
  hooks.afterSwitch = async () => { await fs.rename(drive, drive + '-offline'); throw new Error('power cut'); };
  await assert.rejects(app.moveServerFiles(server.id, drive), /power cut/);
  const next = await reopen();
  const state = await next.getState();
  const move = await next.serverMoveInfo(state.server.id);
  assert.match(move.blocker ?? '', /reconnect|reopen/i);
  assert.equal(await exists(drive), false);
  await fs.rename(drive + '-offline', drive);
  const recovered = await reopen();
  assert.equal((await recovered.serverMoveInfo(server.id)).blocker, null);
  await recovered.createSnapshot();
});
