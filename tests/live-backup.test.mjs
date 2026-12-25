import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { SeedHostApplication } from '../dist/src/core/application.js';
import { createIdentity } from '../dist/src/core/peer-transport.js';
import { liveBackupsToKeep } from '../dist/src/core/live-backup.js';
import { readHostingPrefs, writeHostingPrefs, defaultServerHostingPrefs } from '../dist/src/core/hosting-prefs.js';

// Backups while a server runs. The stand-in "server" (not Minecraft) answers the save commands and, like the real one,
// keeps writing: its log and a plugin database always, the world only while saving is on.
const SERVER = `
const fs = require('node:fs'), readline = require('node:readline');
const say = text => console.log('[12:00:00] [Server thread/INFO]: ' + text);
let saving = true, tick = 0; const flags = fs.existsSync('flags') ? fs.readFileSync('flags', 'utf8') : '';
fs.mkdirSync('logs', { recursive: true });
fs.writeFileSync('commands.txt', '');
const timer = setInterval(() => { tick++;
  fs.appendFileSync('logs/latest.log', 'line ' + tick + '\\n');
  if (!flags.includes('slow-writer')) fs.writeFileSync('plugins.db', 'busy ' + tick);
  if (saving || flags.includes('never-pauses')) fs.writeFileSync('world/region/r.0.0.mca', 'chunk ' + tick);
}, 2);
// Minecraft writes the mobs and villager data of places players leave even while saving is off (Paper doesn't).
if (flags.includes('exploring')) { for (const kind of ['entities', 'poi']) fs.mkdirSync('world/' + kind, { recursive: true });
  setInterval(() => { for (const kind of ['entities', 'poi']) fs.writeFileSync('world/' + kind + '/r.0.0.mca', kind + ' ' + String(tick).padStart(9, '0')); }, 25); }
// Empties its file and writes it a moment later, over and over.
if (flags.includes('slow-writer')) setInterval(() => { fs.writeFileSync('plugins.db', ''); setTimeout(() => fs.writeFileSync('plugins.db', 'busy ' + tick), flags.includes('very') ? 250 : 20); }, flags.includes('very') ? 300 : 40);
readline.createInterface({ input: process.stdin }).on('line', line => {
  fs.appendFileSync('commands.txt', line + '\\n');
  if (line === 'save-off') { saving = false; say('Automatic saving is now disabled'); }
  if (line === 'save-on') { saving = true; say('Automatic saving is now enabled'); }
  if (line === 'save-all flush' && !flags.includes('mute')) { say('<Bob> Saved the game'); setTimeout(() => { fs.writeFileSync('world/level.dat', 'flushed'); say((flags.includes('26') ? 'System chat: ' : '') + 'Saved the game'); }, 60); }
  if (line === 'stop') { clearInterval(timer); say('Stopping the server'); process.exit(0); }
});
console.log('Done (0.1s)! For help, type "help"');
`;
async function setup(t, { flags = '', regions = 0 } = {}) {
  const dir = await mkdtemp(path.join(process.env.TMPDIR, 'live-backup-')), source = path.join(dir, 'source');
  await mkdir(path.join(source, 'world/region'), { recursive: true });
  for (const [name, text] of Object.entries({ 'server.cjs': SERVER, flags, 'eula.txt': 'eula=true\n', 'server.properties': 'server-port=0\n', 'plugins.db': 'calm', 'world/level.dat': 'old', 'world/session.lock': 'x', 'world/region/r.0.0.mca': 'chunk 0' })) await writeFile(path.join(source, name), text);
  for (let i = 1; i <= regions; i++) await writeFile(path.join(source, `world/region/r.${i}.0.mca`), `region ${i}`);
  const app = new SeedHostApplication(path.join(dir, 'app'), await createIdentity(), { groupHandbackCheckMs: 0 });
  await app.open();
  t.after(async () => { await app.close(); await rm(dir, { recursive: true, force: true, maxRetries: 5 }); });
  await app.importExisting(source, true);
  await app.saveProfile({ executable: process.execPath, args: ['server.cjs'] });
  const id = (await app.getState()).server.id;
  const start = () => app.startServer(true);
  const commands = async () => (await readFile(path.join((await app.getState()).server.serverDir, 'commands.txt'), 'utf8')).trim().split('\n');
  // The server reads its console a moment after a command was sent.
  const savingIsBackOn = async () => { for (let i = 0; i < 500 && (await commands()).at(-1) !== 'save-on'; i++) await new Promise((r) => setTimeout(r, 10)); return commands(); };
  return { app, dir, id, start, commands, savingIsBackOn };
}

test('a running server is backed up without stopping it, and the backup restores', async (t) => {
  const f = await setup(t);
  await f.start();
  await f.app.createSnapshot();
  assert.deepEqual(await f.savingIsBackOn(), ['save-off', 'save-all flush', 'save-on']);
  const state = (await f.app.getState()).server;
  assert.equal(state.state, 'running');
  const row = (await f.app.listSnapshots()).find((entry) => entry.live);
  assert.ok(row && !row.current && row.savedAt > Date.now() - 60_000);
  await f.app.stopServer();
  await writeFile(path.join(state.serverDir, 'world/level.dat'), 'griefed');
  await f.app.restoreSnapshot(row.id);
  const { serverDir } = (await f.app.getState()).server;
  assert.equal(await readFile(path.join(serverDir, 'world/level.dat'), 'utf8'), 'flushed', 'taken after the server really saved, not when a player said so');
  assert.match(await readFile(path.join(serverDir, 'world/region/r.0.0.mca'), 'utf8'), /^chunk \d+$/);
  assert.match(await readFile(path.join(serverDir, 'plugins.db'), 'utf8'), /^(calm|busy \d+)$/, 'a file that never rests is whole, or the last good copy');
  assert.deepEqual((await readdir(path.join(serverDir, 'world'))).sort(), ['level.dat', 'region']);
});

for (const flags of ['slow-writer', 'very slow-writer']) test(`a file caught between being emptied and written again is taken from the last good copy (${flags})`, async (t) => {
  const f = await setup(t, { flags });
  await f.start();
  for (let i = 0; i < 6; i++) {
    await f.app.createSnapshot();
    await new Promise((r) => setTimeout(r, 7 * i));
  }
  const ids = (await f.app.listSnapshots()).filter((entry) => entry.live).map((entry) => entry.id);
  assert.ok(ids.length);
  const { serverDir } = (await f.app.getState()).server;
  await f.app.stopServer();
  for (const id of ids) {
    await f.app.restoreSnapshot(id);
    const { serverDir: now } = (await f.app.getState()).server;
    assert.match(await readFile(path.join(now ?? serverDir, 'plugins.db'), 'utf8'), /^(calm|busy \d+)$/);
  }
});

test('the save message of Minecraft 26 is understood', async (t) => {
  const f = await setup(t, { flags: '26' });
  await f.start();
  await f.app.createSnapshot();
  assert.equal((await f.app.listSnapshots()).filter((entry) => entry.live).length, 1);
});

test('players exploring don’t stop a backup: mobs and villager data are written even while saving is off', async (t) => {
  const f = await setup(t, { flags: 'exploring', regions: 40 });
  await f.start();
  for (let i = 0; i < 5; i++) await f.app.createSnapshot();
  const row = (await f.app.listSnapshots()).find((entry) => entry.live);
  await f.app.stopServer();
  await f.app.restoreSnapshot(row.id);
  const { serverDir } = (await f.app.getState()).server;
  for (const kind of ['entities', 'poi']) assert.match(await readFile(path.join(serverDir, `world/${kind}/r.0.0.mca`), 'utf8'), new RegExp(`^${kind} \\d{9}$`), 'whole');
});

test('a world that keeps changing is never saved half-written, and saving is switched back on', async (t) => {
  // Enough region files that the server always writes again before the copy is done.
  const f = await setup(t, { flags: 'never-pauses', regions: 400 });
  await f.start();
  await assert.rejects(f.app.createSnapshot(), /world kept changing/i);
  assert.equal((await f.savingIsBackOn()).at(-1), 'save-on');
  assert.equal((await f.app.listSnapshots()).some((entry) => entry.live), false);
});

test('Stop never waits for a backup or fails because of one', async (t) => {
  const f = await setup(t, { flags: 'mute' }); // The server never confirms its save.
  await f.start();
  const backup = f.app.createSnapshot();
  backup.catch(() => undefined);
  while (!(await f.commands()).includes('save-all flush')) await new Promise((r) => setTimeout(r, 10));
  assert.equal((await f.app.getState()).busy, null, 'the buttons stay usable');
  const started = Date.now();
  await f.app.stopServer();
  assert.ok(Date.now() - started < 5000);
  await assert.rejects(backup, /interrupted/i);
  assert.equal((await f.app.getState()).server.state, 'offline');
});

test('running servers are backed up by themselves every two hours, unless switched off', async (t) => {
  const f = await setup(t);
  await f.start();
  const live = async () => (await f.app.listSnapshots()).filter((entry) => entry.live).length, hour = 60 * 60 * 1000;
  await f.app.tickLiveBackups(Date.now() + hour);
  assert.equal(await live(), 0);
  await f.app.tickLiveBackups(Date.now() + 2 * hour + 1000);
  assert.equal(await live(), 1);
  await f.app.tickLiveBackups(Date.now() + 2 * hour + 2000);
  assert.equal(await live(), 1, 'one per interval');
  await f.app.saveServerHostingPrefs(f.id, { liveBackups: false });
  assert.equal((await f.app.getState()).server.hostingPrefs.liveBackups, false);
  await f.app.tickLiveBackups(Date.now() + 9 * hour);
  assert.equal(await live(), 1);
});

test('a backup schedule works while the server runs', async (t) => {
  const f = await setup(t);
  await f.start();
  const [job] = await f.app.saveServerSchedule(f.id, { name: 'Hourly', action: 'backup', intervalMinutes: 60, enabled: true });
  await f.app.runServerSchedule(f.id, job.id);
  assert.equal((await f.app.listSnapshots()).filter((entry) => entry.live).length, 1);
});

test('backups made while running are kept to the chosen number, spread over earlier days, apart from the ones Stop makes', async (t) => {
  const hour = 60 * 60 * 1000, now = new Date(2026, 11, 24, 20).getTime();
  const all = Array.from({ length: 40 }, (_, i) => ({ id: String(i), at: now - i * 2 * hour })); // Newest first, over 3+ days.
  const kept = liveBackupsToKeep(all, 5).map((entry) => entry.id);
  assert.deepEqual(kept.slice(0, 3), ['0', '1', '2']);
  assert.deepEqual(kept.slice(3), ['11', '23'], 'the last one of each day before');
  assert.equal(liveBackupsToKeep(all.slice(0, 4), 5).length, 4);
  assert.deepEqual(liveBackupsToKeep(all.slice(0, 8), 5).map((entry) => entry.id), ['0', '1', '2', '3', '4'], 'one day only: simply the newest');
  assert.deepEqual(liveBackupsToKeep(all, 1).map((entry) => entry.id), ['0']);
  const f = await setup(t);
  await f.app.saveServerHostingPrefs(f.id, { backupRetentionCount: 2 });
  await f.start();
  for (let i = 0; i < 4; i++) await f.app.createSnapshot();
  assert.equal((await f.app.listSnapshots()).filter((entry) => entry.live).length, 2);
  await f.app.stopServer();
  await f.app.cleanUp?.();
  assert.equal((await f.app.listSnapshots()).filter((entry) => entry.live).length, 2, 'cleaning up keeps them');
  const removed = (await f.app.listSnapshots()).find((entry) => entry.live);
  await f.app.deleteSnapshot(f.id, removed.id);
  assert.equal((await f.app.listSnapshots()).filter((entry) => entry.live).length, 1);
});

test('worlds that kept one backup under the old default now keep five; a choice made afterwards stays', async (t) => {
  const f = await setup(t), root = path.join(f.dir, 'app');
  assert.equal((await f.app.getState()).server.hostingPrefs.backupRetentionCount, 5);
  await f.app.close();
  await rm(path.join(root, 'live-backups.json'), { force: true }); // As left by 1.1.3.
  await writeHostingPrefs(root, { version: 1, startMinimizedToTray: false, servers: { [f.id]: { ...defaultServerHostingPrefs(), backupRetentionCount: 1 } } });
  const reopen = async () => { const app = new SeedHostApplication(root, await createIdentity(), { groupHandbackCheckMs: 0 }); await app.open(); return app; };
  let app = await reopen();
  await app.close();
  assert.equal((await readHostingPrefs(root)).servers[f.id].backupRetentionCount, 5);
  app = await reopen();
  await writeHostingPrefs(root, { version: 1, startMinimizedToTray: false, servers: { [f.id]: { ...defaultServerHostingPrefs(), backupRetentionCount: 1 } } });
  await app.close();
  app = await reopen();
  await app.close();
  assert.equal((await readHostingPrefs(root)).servers[f.id].backupRetentionCount, 1);
});
