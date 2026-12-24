// Backups and server files after something ordinary went wrong: a damaged backup file, a drive without hard links, a
// move, a reset, an import that was cut off. Fixture servers and disposable folders only: never a real JVM or Minecraft.
import test from 'node:test';
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createIdentity } from '../dist/src/core/peer-transport.js';
import { SeedHostApplication } from '../dist/src/core/application.js';
import { ServerSetupClient } from '../dist/src/core/server-setup.js';
import { importServer } from '../dist/src/core/snapshots.js';
import { resolveImportTarget } from '../dist/src/core/server-zip.js';
import { copyServerFolder, scanServerFolder } from '../dist/src/core/server-location.js';
import { javaProbeFixture } from './java-probe-fixture.mjs';
import { versionJar } from './zip-fixture.mjs';

async function setup(t, options = {}) {
  const dir = await mkdtemp(path.join(process.env.TMPDIR, 'sh-usable-'));
  const java = await javaProbeFixture(dir), root = path.join(dir, 'app'), identity = await createIdentity();
  const serverSetup = new ServerSetupClient(); serverSetup.javaForRelease = async () => ({ executable: java, major: 21, version: '21.0.4' });
  const make = () => new SeedHostApplication(root, identity, { serverSetup, groupHandbackCheckMs: 0, serverMoveReserveBytes: 0, ...options });
  const f = { dir, root, make, app: make() };
  t.after(async () => { await f.app.close().catch(() => {}); await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  await f.app.open();
  f.source = async (name, level = 'world') => {
    const source = path.join(dir, name); await mkdir(path.join(source, level), { recursive: true });
    await writeFile(path.join(source, 'server.jar'), versionJar('1.21.1')); await writeFile(path.join(source, 'eula.txt'), 'eula=true\n');
    await writeFile(path.join(source, 'server.properties'), `level-name=${level}\nlevel-seed=1\nserver-port=25990\n`);
    await writeFile(path.join(source, level, 'level.dat'), `${name} v1`);
    return source;
  };
  f.server = async () => (await f.app.getState()).server;
  f.add = async (name, level) => { await f.app.importServerFolder(await f.source(name, level), { name, eulaAccepted: true }); return f.server(); };
  f.play = async text => { await f.app.startServer(true); await writeFile(path.join((await f.server()).serverDir, 'world', 'level.dat'), text); await f.app.stopServer(); };
  f.edit = async text => writeFile(path.join((await f.server()).serverDir, 'world', 'level.dat'), text);
  f.folder = async name => { const folder = path.join(dir, name); await mkdir(folder); return folder; };
  return f;
}

test('a server can be moved after a manual backup was replaced by newer ones', async t => {
  const f = await setup(t), server = await f.add('A');
  await f.app.createSnapshot(); await f.play('played');
  await f.app.moveServerFiles(server.id, await f.folder('D'));
  assert.equal(await readFile(path.join((await f.server()).serverDir, 'world', 'level.dat'), 'utf8'), 'played');
});

test('the backup made before a reset is still there after playing, even when every pin is used', async t => {
  const f = await setup(t), server = await f.add('B');
  for (let i = 0; i < 19; i++) { await f.edit(`pinned ${i}`); await f.app.createSnapshot(); await f.app.pinSnapshot(server.id, (await f.server()).snapshotId, true); }
  await f.edit('years of work');
  const { backupSnapshotId } = await f.app.resetWorld(server.id, { seedMode: 'random' });
  const start = async () => { await f.app.startServer(true); await f.app.stopServer(); };
  await start(); await start();
  assert.ok((await f.app.listSnapshots()).some(row => row.id === backupSnapshotId && row.deleteBlock === null), 'listed, and can be deleted by hand');
  assert.equal((await f.app.listSnapshots()).length, 21);
  await f.app.restoreSnapshot(backupSnapshotId);
  assert.equal(await readFile(path.join((await f.server()).serverDir, 'world', 'level.dat'), 'utf8'), 'years of work');
});

test('a reset removes a world kept in a folder of its own', async t => {
  const f = await setup(t), server = await f.add('nested', 'saves/world');
  const result = await f.app.resetWorld(server.id, { seedMode: 'random' });
  assert.deepEqual(result.removedFolders, ['saves/world']);
  assert.equal(existsSync(path.join((await f.server()).serverDir, 'saves', 'world')), false);
});

test('a drive without hard links (exFAT) can hold a server: move, play, stop, back up', async t => {
  const f = await setup(t), server = await f.add('C'), link = fsp.link;
  fsp.link = async () => { throw Object.assign(new Error('EISDIR: illegal operation on a directory, link'), { code: 'EISDIR' }); }; syncBuiltinESMExports();
  t.after(() => { fsp.link = link; syncBuiltinESMExports(); });
  await f.app.moveServerFiles(server.id, await f.folder('usb'));
  await f.play('on the stick');
  assert.equal((await f.server()).ownership.state, 'owned');
  await f.app.createSnapshot(); await f.app.moveServerFiles(server.id, null);
  assert.equal(await readFile(path.join((await f.server()).serverDir, 'world', 'level.dat'), 'utf8'), 'on the stick');
});

test('a damaged backup list entry never traps the world: Stop works and older backups stay restorable', async t => {
  const f = await setup(t); let server = await f.add('M');
  await f.app.saveServerHostingPrefs(server.id, { backupRetentionCount: 3 });
  const first = server.snapshotId;
  await f.edit('second'); await f.app.createSnapshot(); server = await f.server();
  const damaged = path.join(server.storeDir, 'snapshots', `${server.snapshotId}.json`);
  await f.app.startServer(true); await writeFile(damaged, ''); await f.edit('third');
  await f.app.stopServer();
  assert.equal((await f.server()).ownership.state, 'owned');
  assert.ok((await f.app.listSnapshots()).some(row => row.id === first), 'the good older backup is still offered');
  assert.deepEqual((await readdir(path.join(server.storeDir, 'damaged'))).filter(name => name.startsWith(server.snapshotId)).length, 1, 'the damaged file is kept aside');
  await f.app.restoreSnapshot(first);
  assert.equal(await readFile(path.join((await f.server()).serverDir, 'world', 'level.dat'), 'utf8'), 'M v1');
});

test('the backup list still opens while its newest entry is damaged', async t => {
  const f = await setup(t); let server = await f.add('L');
  await f.app.saveServerHostingPrefs(server.id, { backupRetentionCount: 3 });
  const first = server.snapshotId; await f.edit('second'); await f.app.createSnapshot(); server = await f.server();
  await writeFile(path.join(server.storeDir, 'snapshots', `${server.snapshotId}.json`), '{"half');
  assert.deepEqual((await f.app.listSnapshots()).map(row => row.id), [first]);
  await f.app.restoreSnapshot(first);
  assert.equal(await readFile(path.join((await f.server()).serverDir, 'world', 'level.dat'), 'utf8'), 'L v1');
});

test('a damaged backup file is replaced from the good file in the world', async t => {
  const f = await setup(t), server = await f.add('O');
  const objects = path.join(server.storeDir, 'objects'), text = 'O v1';
  let victim; for (const name of await readdir(objects)) if (await readFile(path.join(objects, name), 'utf8') === text) victim = path.join(objects, name);
  await f.app.startServer(true); await writeFile(victim, 'x v1'); await f.edit(text);
  await f.app.stopServer();
  assert.equal((await f.server()).ownership.state, 'owned');
  assert.equal(await readFile(victim, 'utf8'), text);
  assert.equal((await readdir(path.join(server.storeDir, 'damaged'))).length, 1);
});

test('deleting one world keeps every backup another world lists', async t => {
  const f = await setup(t), a = await f.add('A1'), b = await f.add('B1');
  await f.app.saveServerHostingPrefs(b.id, { backupRetentionCount: 3 });
  for (const text of ['b2', 'b3']) { await f.edit(text); await f.app.createSnapshot(); }
  await f.app.deleteSnapshot(b.id, (await f.app.listSnapshots())[1].id);
  const before = (await f.app.listSnapshots()).map(row => row.id);
  await f.app.deleteServer(a.id);
  assert.deepEqual((await f.app.listSnapshots()).map(row => row.id), before);
});

test('an import cut off by a crash leaves no backup behind; other worlds keep theirs', async t => {
  const f = await setup(t), kept = await f.add('kept');
  await f.app.saveServerHostingPrefs(kept.id, { backupRetentionCount: 1 });
  await importServer(await f.source('cut off'), path.join(f.root, 'managed')); // Killed before it reached the library.
  await f.app.close(); f.app = f.make(); await f.app.open();
  assert.deepEqual(await readdir(path.join(kept.storeDir, 'snapshots')), [`${kept.snapshotId}.json`]);
  await f.play('still fine');
  await f.app.close(); f.app = f.make(); await f.app.open();
  assert.equal((await f.app.listSnapshots()).length, 1);
});

test('a moved or restored server uses the program in its own folder', async t => {
  const f = await setup(t), server = await f.add('J');
  const saved = f.app.selectedServer(server.id), java = path.join(server.serverDir, 'java', path.basename(saved.profile.executable));
  await mkdir(path.dirname(java)); await fsp.copyFile(saved.profile.executable, java);
  saved.profile = { ...saved.profile, executable: java }; await f.app.createSnapshot();
  await f.app.moveServerFiles(server.id, await f.folder('D'));
  let now = await f.server(); assert.equal(now.profile.executable, path.join(now.serverDir, 'java', path.basename(java))); assert.ok(existsSync(now.profile.executable));
  await f.app.restoreSnapshot(now.snapshotId);
  now = await f.server(); assert.equal(path.dirname(path.dirname(now.profile.executable)), now.serverDir);
});

test('a failed copy to another drive has stopped writing by the time it is cleaned up', async t => {
  const f = await setup(t), source = await f.source('W'); for (const n of [1, 2, 3]) await writeFile(path.join(source, `b${n}`), Buffer.alloc(60e6, n));
  await writeFile(path.join(source, 'a-bad'), '1'); const scan = await scanServerFolder(source); await writeFile(path.join(source, 'a-bad'), 'changed');
  const to = path.join(f.dir, 'staging'); let failed = false, late = 0;
  await assert.rejects(copyServerFolder(source, to, scan, () => { if (failed) late++; }));
  failed = true; await new Promise(resolve => setTimeout(resolve, 1500));
  assert.equal(late, 0, 'nothing was still being copied after the failure was reported');
});

test('choosing an archive Seed Hosting cannot open says so instead of importing the folder around it', async t => {
  const f = await setup(t), downloads = await f.source('Downloads');
  for (const name of ['backup.tar.gz', 'backup.7z', 'backup.rar', 'backup.tgz']) {
    await writeFile(path.join(downloads, name), 'x');
    await assert.rejects(resolveImportTarget(path.join(downloads, name)), /unpack it first/i, name);
  }
});
