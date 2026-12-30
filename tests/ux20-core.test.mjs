import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { SeedHostApplication } from '../dist/src/core/application.js';
import { createIdentity } from '../dist/src/core/peer-transport.js';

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
async function setup(t, { flags = '', regions = 0, onCleanStop } = {}) {
  const dir = await mkdtemp(path.join(process.env.TMPDIR, 'live-backup-')),
    source = path.join(dir, 'source');
  await mkdir(path.join(source, 'world/region'), { recursive: true });
  for (const [name, text] of Object.entries({
    'server.cjs': SERVER,
    flags,
    'eula.txt': 'eula=true\n',
    'server.properties': 'server-port=0\n',
    'plugins.db': 'calm',
    'world/level.dat': 'old',
    'world/session.lock': 'x',
    'world/region/r.0.0.mca': 'chunk 0',
  }))
    await writeFile(path.join(source, name), text);
  for (let i = 1; i <= regions; i++) await writeFile(path.join(source, `world/region/r.${i}.0.mca`), `region ${i}`);
  const app = new SeedHostApplication(path.join(dir, 'app'), await createIdentity(), {
    groupHandbackCheckMs: 0,
    onCleanStop,
  });
  await app.open();
  t.after(async () => {
    await app.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  await app.importExisting(source, true);
  await app.saveProfile({ executable: process.execPath, args: ['server.cjs'] });
  const id = (await app.getState()).server.id;
  const start = () => app.startServer(true);
  const commands = async () =>
    (await readFile(path.join((await app.getState()).server.serverDir, 'commands.txt'), 'utf8')).trim().split('\n');
  // The server reads its console a moment after a command was sent.
  const savingIsBackOn = async () => {
    for (let i = 0; i < 500 && (await commands()).at(-1) !== 'save-on'; i++)
      await new Promise((r) => setTimeout(r, 10));
    return commands();
  };
  return { app, dir, id, start, commands, savingIsBackOn };
}

const delay = (ms) => new Promise((ok) => setTimeout(ok, ms));
const job = { name: 'Hourly', action: 'backup', intervalMinutes: 60, enabled: true };
import { validateCall } from '../dist/src/core/ipc-policy.js';
test('out-of-range map size', async (t) => {
  const dir = await mkdtemp(path.join(process.env.TMPDIR, 'ux-rust-')),
    identity = await createIdentity();
  const open = async () => {
    const a = new SeedHostApplication(dir, identity);
    await a.open();
    return a;
  };
  let app = await open();
  t.after(async () => {
    await app.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  const { serverId: id } = await app.createRustServer({ name: 'Scratch Rust', installNow: false });
  const s = (await app.getState()).server;
  const folder = path.join(s.serverDir, 'server', 'seedhost');
  await mkdir(folder, { recursive: true });
  for (const name of ['test.sav', 'test.map', 'player.blueprints.5.db'])
    await writeFile(path.join(folder, name), 'old progress');
  const opts = { id, mode: 'full', worldSize: 6500, seed: 42 };
  await assert.rejects(app.wipeRustServer(id, opts), /world size/i);
  assert.deepEqual((await readdir(folder)).sort(), ['cfg', 'player.blueprints.5.db', 'test.map', 'test.sav']);
  assert.throws(
    () =>
      validateCall('wipeRustServer', opts, 'file:///index.html', 'file:///index.html', {
        senderId: 1,
        expectedSenderId: 1,
        isMainFrame: true,
      }),
    /size|wipe/i,
  );
});
test('World reset with a second world', async (t) => {
  const { app, id } = await setup(t);
  const s = (await app.getState()).server;
  for (const name of ['Creative', 'ArchivedSeason', 'world_nether']) {
    await mkdir(path.join(s.serverDir, name));
    await writeFile(path.join(s.serverDir, name, 'level.dat'), 'level-' + name);
  }
  const out = await app.resetWorld(id, { seedMode: 'random' });
  assert.deepEqual(out.removedFolders.sort(), ['world', 'world_nether']);
  for (const name of ['Creative', 'ArchivedSeason'])
    assert.equal(await readFile(path.join(s.serverDir, name, 'level.dat'), 'utf8'), 'level-' + name);
});
import { AgenticHelper } from '../dist/src/core/agentic-helper.js';
for (const when of ['reply', 'backup'])
  test(`Engineer aborts if the world changes during ${when}`, async (t) => {
    const { app, dir } = await setup(t);
    const a = (await app.getState()).server;
    const bdir = path.join(dir, 'Second');
    await mkdir(bdir);
    await writeFile(path.join(bdir, 'server.properties'), 'motd=B\nserver-port=0\n');
    await writeFile(path.join(bdir, 'eula.txt'), 'eula=true\n');
    await app.importExisting(bdir, true);
    const b = (await app.getState()).server;
    await app.selectServer(a.id);
    const received = Promise.withResolvers(),
      respond = Promise.withResolvers();
    let turns = 0;
    const helper = new AgenticHelper(app, {
      async chatAgent(input) {
        received.resolve();
        await respond.promise;
        return {
          toolCalls: turns++
            ? []
            : [
                {
                  id: 'case1',
                  type: 'function',
                  function: {
                    name: 'edit_server_property',
                    arguments: JSON.stringify({ key: 'motd', value: 'ForWorldA' }),
                  },
                },
              ],
          content: '',
          model: 'test-only',
          quota: null,
        };
      },
    });
    if (when === 'backup') {
      const save = app.createSnapshot.bind(app);
      app.createSnapshot = async (...args) => {
        await save(...args);
        await app.selectServer(b.id);
      };
    }
    helper.setAutoApproveSafeFixes(true);
    const task = helper.sendUserMessage('Set this world MOTD to ForWorldA');
    await received.promise;
    if (when === 'reply') await app.selectServer(b.id);
    respond.resolve();
    await task.catch((e) => assert.match(e.message, /world|server/i));
    const read = async (s) =>
      (await readFile(path.join(s.serverDir, 'server.properties'), 'utf8')).match(/motd=.*/)?.[0] || '(unset)';
    assert.equal(await read(b), 'motd=B');
    assert.equal(await read(a), '(unset)');
  });
test('overlap', async (t) => {
  const f = await setup(t, { flags: 'mute' });
  await f.start();
  const real = global.setTimeout;
  global.setTimeout = (fn, ms, ...args) => real(fn, ms === 180000 ? 650 : ms, ...args);
  try {
    const first = f.app.tickLiveBackups(Date.now() + 7300000);
    for (let n = 0; n < 100 && !(await f.commands()).includes('save-all flush'); n++) await delay(10);
    const second = await f.app.createSnapshot().then(
      () => 'RESOLVED',
      (e) => e.message,
    );
    await first;
    assert.notEqual(second, 'RESOLVED');
    assert.equal((await f.app.listSnapshots()).filter((x) => x.live).length, 0);
  } finally {
    global.setTimeout = real;
  }
});
test('bad schedules', async (t) => {
  const f = await setup(t);
  await f.start();
  let count = 0;
  const orig = f.app.tickLiveBackups.bind(f.app);
  f.app.tickLiveBackups = async () => {
    count++;
    return orig();
  };
  await delay(2150);
  const before = count;
  await writeFile(path.join(f.dir, 'app/schedules.json'), '{broken');
  await delay(1350);
  const start = count;
  await delay(2350);
  assert.ok(before > 0);
  assert.ok(count > start);
  assert.match(f.app.scheduleError, /disabled/i);
});
test('retention', async (t) => {
  const f = await setup(t);
  const [j] = await f.app.saveServerSchedule(f.id, job);
  const state = (await f.app.getState()).server;
  for (let i = 1; i <= 9; i++) {
    await writeFile(path.join(state.serverDir, 'world/level.dat'), 'v' + i);
    await f.app.runServerSchedule(f.id, j.id);
  }
  assert.equal((await f.app.listSnapshots()).length, 5);
  assert.equal((await readdir(path.join(state.storeDir, 'snapshots'))).length, 5);
});
test('mirror and deletion', async (t) => {
  const f = await setup(t);
  const folder = path.join(f.dir, 'usb');
  await mkdir(folder);
  await f.app.setBackupMirrorDir(f.id, folder);
  await f.start();
  const [j] = await f.app.saveServerSchedule(f.id, job);
  await f.app.runServerSchedule(f.id, j.id);
  const zips = async () => (await readdir(folder, { recursive: true })).filter((x) => x.endsWith('.zip')).length;
  const during = await zips();
  await f.app.stopServer();
  const row = (await f.app.listSnapshots()).find((x) => x.live);
  await f.app.deleteSnapshot(f.id, row.id);
  assert.equal(during, 1);
  assert.equal((await f.app.getState()).server.liveBackupAt, null);
});
test('paused Run now', async (t) => {
  const f = await setup(t);
  await f.start();
  const [j] = await f.app.saveServerSchedule(f.id, { ...job, action: 'restart', enabled: false, warnSeconds: 1 });
  const [after] = await f.app.runServerSchedule(f.id, j.id);
  await delay(100);
  assert.ok(after.lastOutcome);
  assert.doesNotMatch((await f.commands()).join(' '), /cancelled/);
});
test('Overview freshness', async (t) => {
  const { app, id, start } = await setup(t);
  await start();
  const before = (await app.getServerDashboard(id)).overview?.lastBackupAt;
  await app.createSnapshot();
  const after = (await app.getServerDashboard(id)).overview?.lastBackupAt;
  const newest = (await app.listSnapshots()).find((x) => x.live);
  assert.ok(after > before);
  assert.equal(after, newest.savedAt);
  await app.stopServer();
});

test('a clean stop captures its revision even when selection changes before upload', async (t) => {
  const pending = Promise.withResolvers();
  const seen = [];
  const { app, id, start, dir } = await setup(t, {
    onCleanStop: async (saved) => {
      await pending.promise;
      seen.push(saved);
    },
  });
  await start();
  await app.stopServer();
  const stopped = (await app.getState()).server;
  try {
    const other = path.join(dir, 'Other');
    await mkdir(other);
    await writeFile(path.join(other, 'server.properties'), 'motd=B\nserver-port=0\n');
    await writeFile(path.join(other, 'eula.txt'), 'eula=true\n');
    await app.importExisting(other, true);
    assert.notEqual((await app.getState()).server.id, id);
  } finally {
    pending.resolve();
  }
  await delay(25);
  assert.deepEqual(
    seen.map((s) => [s.id, s.snapshotId]),
    [[id, stopped.snapshotId]],
  );
});
test('a scheduled stop publishes its verified snapshot once', async (t) => {
  const seen = [];
  const { app, id, start } = await setup(t, {
    onCleanStop: async (saved) => {
      seen.push(saved.id);
    },
  });
  await start();
  const [j] = await app.saveServerSchedule(id, { ...job, action: 'stop' });
  await app.runServerSchedule(id, j.id);
  assert.deepEqual(seen, [id]);
});

for (const mode of ['auto', 'manual'])
  test(`Engineer rejects a stale ${mode} change to the same world after a restore`, async (t) => {
    const { app } = await setup(t),
      original = (await app.getState()).server;
    const received = Promise.withResolvers(),
      respond = Promise.withResolvers();
    const helper = new AgenticHelper(app, {
      async chatAgent() {
        received.resolve();
        await respond.promise;
        return {
          model: 'test',
          quota: null,
          content: '',
          toolCalls: [
            {
              id: 'one',
              type: 'function',
              function: { name: 'edit_server_property', arguments: JSON.stringify({ key: 'motd', value: 'stale' }) },
            },
          ],
        };
      },
    });
    helper.setAutoApproveSafeFixes(mode === 'auto');
    const request = helper.sendUserMessage('Set MOTD on the current version.');
    await received.promise;
    if (mode === 'manual') respond.resolve();
    const proposal = mode === 'manual' ? (await request).reply.proposals[0] : null;
    await app.restoreSnapshot(original.snapshotId);
    const after = (await app.getState()).server;
    assert.equal(after.id, original.id);
    assert.notEqual(after.snapshotId, original.snapshotId);
    if (proposal) {
      const response = await helper.approveProposal(proposal.id);
      assert.equal(response.status, 'failed');
    } else {
      respond.resolve();
      await request.catch((e) => assert.match(e.message, /world|server|revision/i));
    }
    assert.doesNotMatch(await readFile(path.join(after.serverDir, 'server.properties'), 'utf8'), /motd=stale/);
  });

test('an in-flight stop backup cannot be removed by deleting the last world', async (t) => {
  const pending = Promise.withResolvers(),
    started = Promise.withResolvers();
  const { app, id, start } = await setup(t, {
    onCleanStop: async (saved) => {
      started.resolve(saved);
      await pending.promise;
    },
  });
  await start();
  await app.stopServer();
  const saved = await started.promise;
  try {
    await assert.rejects(app.deleteServer(id), /cloud|upload/i);
    assert.ok((await readFile(path.join(saved.storeDir, 'snapshots', saved.snapshotId + '.json'))).length > 0);
  } finally {
    pending.resolve();
  }
  await delay(25);
  await app.deleteServer(id);
});

test('two manual callers share the same verified backup and re-enable saving', async (t) => {
  const { app, start, savingIsBackOn } = await setup(t);
  await start();
  await Promise.all([app.createSnapshot(), app.createSnapshot()]);
  assert.equal((await app.listSnapshots()).filter((s) => s.live).length, 1);
  const commands = await savingIsBackOn();
  for (const cmd of ['save-all flush', 'save-on']) assert.equal(commands.filter((c) => c === cmd).length, 1);
});

test('both concurrent backup requests report an interruption when Stop cancels the flush', async (t) => {
  const { app, start, commands } = await setup(t, { flags: 'mute' });
  await start();
  const result = Promise.allSettled([app.createSnapshot(), app.createSnapshot()]);
  for (let n = 0; n < 120 && !(await commands()).includes('save-all flush'); n++) await delay(20);
  assert.ok((await commands()).includes('save-all flush'));
  await app.stopServer();
  assert.deepEqual(
    (await result).map((x) => x.status),
    ['rejected', 'rejected'],
  );
  assert.equal((await app.listSnapshots()).filter((s) => s.live).length, 0);
});

test('Minecraft reset rolls back a failed library write without touching other maps or settings', async (t) => {
  const { app, id } = await setup(t);
  const { serverDir } = (await app.getState()).server;
  const p = (...parts) => path.join(serverDir, ...parts);
  await mkdir(p('world_nether'));
  await writeFile(p('world_nether', 'level.dat'), 'nether');
  await mkdir(p('Archives'));
  await writeFile(p('Archives', 'level.dat'), 'other save');
  const props = 'server-port=0\nlevel-seed=12345\n';
  await writeFile(p('server.properties'), props);
  const persist = app.persist.bind(app);
  let interrupted = false;
  app.persist = async () => {
    if (!interrupted && (await readFile(p('server.properties'), 'utf8')).includes('654321')) {
      interrupted = true;
      throw new Error('test library write failed');
    }
    await persist();
  };
  await assert.rejects(app.resetWorld(id, { seedMode: 'custom', customSeed: '654321' }), /library write failed/);
  assert.equal(interrupted, true);
  assert.equal(await readFile(p('Archives', 'level.dat'), 'utf8'), 'other save');
  assert.equal(await readFile(p('world', 'level.dat'), 'utf8'), 'old');
  assert.equal(await readFile(p('world_nether', 'level.dat'), 'utf8'), 'nether');
  assert.equal(await readFile(p('server.properties'), 'utf8'), props);
  const current = (await app.listSnapshots()).find((s) => s.current);
  assert.equal(current.canRestoreCurrent, true);
  await app.renameSnapshot(id, current.id, 'Before season 2');
  assert.equal((await app.listSnapshots()).find((s) => s.current).canRestoreCurrent, true);
  assert.equal(
    (await readdir(path.dirname(serverDir))).some((name) => name.startsWith('.seedhost-reset-')),
    false,
  );
});
test('Minecraft reset refuses a collection of maps even when level-name points to the parent', async (t) => {
  const { app, id } = await setup(t);
  const { serverDir } = (await app.getState()).server;
  await writeFile(path.join(serverDir, 'server.properties'), 'server-port=0\nlevel-name=saves\n');
  for (const name of ['Archive', 'Adventure']) {
    const dest = path.join(serverDir, 'saves', name);
    await mkdir(dest, { recursive: true });
    await writeFile(path.join(dest, 'level.dat'), name);
  }
  await assert.rejects(app.resetWorld(id, { seedMode: 'random' }), /other (?:maps|worlds)|contains .*map|level-name/i);
  for (const name of ['Archive', 'Adventure'])
    assert.equal(await readFile(path.join(serverDir, 'saves', name, 'level.dat'), 'utf8'), name);
});
test('the reset preview follows Java properties and cannot reset a different map after confirmation', async (t) => {
  const { app, id } = await setup(t);
  const { serverDir } = (await app.getState()).server;
  await writeFile(
    path.join(serverDir, 'server.properties'),
    'server-port=0\nlevel-name=first\nlevel-name=saves/Adventure\n',
  );
  const preview = await app.getServerDashboard(id);
  assert.equal(preview.resetLevelName, 'saves/Adventure');
  const input = { id, seedMode: 'random', expectedLevelName: preview.resetLevelName };
  const check = (data) =>
    validateCall('resetWorld', data, 'file:///index.html', 'file:///index.html', {
      senderId: 1,
      expectedSenderId: 1,
      isMainFrame: true,
    });
  assert.deepEqual(check(input), input);
  assert.throws(() => check({ ...input, expectedLevelName: 'a\nfolder' }));
  await writeFile(path.join(serverDir, 'server.properties'), 'server-port=0\nlevel-name=world\n');
  await assert.rejects(app.resetWorld(id, input), /map.*changed|level-name/i);
  assert.equal(await readFile(path.join(serverDir, 'world', 'level.dat'), 'utf8'), 'old');
});
