// Backup names, settings saves that never block the next click, and the SeedHost logo as every new server's picture.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { SeedHostApplication } from '../dist/src/core/application.js';
import { createIdentity } from '../dist/src/core/peer-transport.js';
import { DEFAULT_SERVER_ICON } from '../dist/src/core/default-server-icon.js';
import { isOwnServerIcon, validateServerIcon } from '../dist/src/core/server-icon.js';
import { validateCall } from '../dist/src/core/ipc-policy.js';
import { makePng } from './png-fixture.mjs';

async function setup(t, files = {}) {
  const root = await mkdtemp(path.join(process.env.TMPDIR, 'seed-qol-')), profile = path.join(root, 'profile'), identity = await createIdentity();
  const open = async () => { const app = new SeedHostApplication(profile, identity, { groupHandbackCheckMs: 0 }); await app.open(); return app; };
  const f = { root, open, app: await open() };
  t.after(async () => { await f.app.close().catch(() => {}); await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });
  const source = path.join(root, 'source'); await mkdir(source);
  for (const [name, value] of Object.entries({ 'eula.txt': 'eula=true\n', 'server.properties': 'pvp=true\nmax-players=20\n', 'world.bin': 'world', ...files })) await writeFile(path.join(source, name), value);
  await f.app.importExisting(source, true);
  f.server = async () => (await f.app.getState()).server;
  return f;
}

test('a backup can be named, renamed and put back to its date, and the name survives a restart', async t => {
  const f = await setup(t), server = await f.server(), [first] = await f.app.listSnapshots();
  const note = async () => (await f.app.listSnapshots()).find(row => row.id === first.id).note;
  assert.deepEqual(await f.app.renameSnapshot(server.id, first.id, '  Before the 2x0 Nether trip  '), { id: first.id, note: 'Before the 2x0 Nether trip' });
  assert.equal(await note(), 'Before the 2x0 Nether trip');
  await f.app.close(); f.app = await f.open();
  assert.equal(await note(), 'Before the 2x0 Nether trip');
  await f.app.renameSnapshot(server.id, first.id, ' ');
  assert.equal(await note(), null);
  await assert.rejects(f.app.renameSnapshot(server.id, 'f'.repeat(64), 'x'), /no longer there/);
  await assert.rejects(f.app.renameSnapshot(server.id, first.id, 'two\nlines'), /120 characters/);
});

test('only a plain name crosses from the window', () => {
  const url = 'file:///seedhost/index.html', call = p => validateCall('renameSnapshot', p, url, url, { senderId: 1, expectedSenderId: 1, isMainFrame: true });
  const ok = { id: 'a'.repeat(32), snapshotId: 'b'.repeat(64), name: 'Castle x07' };
  assert.deepEqual(call(ok), ok);
  for (const bad of [{ ...ok, name: 'a\u0000b' }, { ...ok, name: 'a'.repeat(121) }, { ...ok, snapshotId: 'b' }, { ...ok, more: 1 }, { ...ok, name: null }]) assert.throws(() => call(bad));
});

test('what is pressed during a settings save waits for it, and quick changes all land', async t => {
  const f = await setup(t), server = await f.server();
  const saves = [f.app.saveServerSettings(server.id, { pvp: false }), f.app.saveServerSettings(server.id, { 'max-players': 7 }), f.app.saveServerSettings(server.id, { motd: 'Hello' })];
  const backup = f.app.createSnapshot();
  await Promise.all([...saves, backup]);
  const text = await readFile(path.join(server.serverDir, 'server.properties'), 'utf8');
  assert.match(text, /^pvp=false$/m); assert.match(text, /^max-players=7$/m); assert.match(text, /^motd=Hello$/m);
  // During another action a save is refused at once instead of hanging, and the app stays usable.
  const busy = f.app.createSnapshot();
  await assert.rejects(f.app.saveServerSettings(server.id, { pvp: true }), /already in progress/);
  await busy; await f.app.saveServerSettings(server.id, { pvp: true });
});

test('a new server wears the SeedHost logo until its owner picks a picture; removing that brings the logo back', async t => {
  validateServerIcon(DEFAULT_SERVER_ICON);
  const f = await setup(t), logo = `data:image/png;base64,${DEFAULT_SERVER_ICON.toString('base64')}`, first = await f.server();
  assert.equal(first.icon, logo); assert.equal(first.ownIcon, false);
  assert.deepEqual(await readFile(path.join(first.serverDir, 'server-icon.png')), DEFAULT_SERVER_ICON, 'Minecraft’s server list shows it too');
  await f.app.setServerIcon(first.id, makePng(64, 64).toString('base64'));
  assert.equal((await f.server()).ownIcon, true);
  await f.app.setServerIcon(first.id, null);
  assert.equal((await f.server()).icon, logo); assert.equal(isOwnServerIcon((await f.server()).icon), false);
});

test('a server that brings its own picture keeps it', async t => {
  const own = makePng(64, 64, [10, 20, 30, 255]), f = await setup(t, { 'server-icon.png': own }), server = await f.server();
  assert.equal(server.ownIcon, true); assert.deepEqual(await readFile(path.join(server.serverDir, 'server-icon.png')), own);
});

test('launcher address uses the hosting PC only for a group without a shared address', async () => {
  const main = await readFile(new URL('../dist/apps/desktop/main.js', import.meta.url), 'utf8');
  const callback = main.split('playerAddress: ')[1].split(', confirmIncomingHandoff:')[0];
  const entry = { id:'one', group:{}, state:'running', sharedGroupAddress:false };
  let address = null;
  const lookup = Function('backend','publicAddress','return (' + callback + ')')({
    getState: async () => ({servers:[entry]}), groupAddressStatus: async () => ({address})
  }, { status: () => ({ reservedAddress:'local.example' }) });
  assert.equal(await lookup(entry.id), 'local.example');
  entry.state = 'offline'; assert.equal(await lookup(entry.id), null);
  entry.sharedGroupAddress = true; entry.state = 'running'; assert.equal(await lookup(entry.id), null);
  address = 'shared.example'; assert.equal(await lookup(entry.id), address);
});

test('renaming or clearing the name of a protected backup keeps it protected', async t => {
  const { readBackupNotes, readOriginalBackupNotes, saveBackupNote } = await import('../dist/src/core/backup-notes.js');
  const f = await setup(t), server = await f.server(), [first] = await f.app.listSnapshots(), profile = path.join(f.root, 'profile');
  await saveBackupNote(profile, server.id, first.id, 'Played here without the group');
  for (const name of ['My weekend', 'Second name', '']) {
    await f.app.renameSnapshot(server.id, first.id, name);
    assert.equal((await readBackupNotes(profile))[server.id]?.[first.id], name || undefined);
    assert.equal((await readOriginalBackupNotes(profile))[server.id][first.id], 'Played here without the group');
    assert.deepEqual(await f.app.resetBackups(f.app.activeServer()), [first.id], 'clean-up still leaves it');
  }
});
