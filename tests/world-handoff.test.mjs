import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import { javaProbeFixture } from './java-probe-fixture.mjs';
import { fabricServerDir, modJar } from './fabric-fixtures.mjs';
import { SeedHostApplication } from '../dist/src/core/application.js';
import { ServerSetupClient } from '../dist/src/core/server-setup.js';
import { createIdentity } from '../dist/src/core/peer-transport.js';
import { copyClosedWorld, copyServerSideMods, forgetWorldHandoff, parseWorldHandoffLink, readWorldHandoff } from '../dist/src/core/world-handoff.js';

// The SeedHost mod hands a closed singleplayer world to the app: a request file plus a link that carries only its id.
const scratchDir = async (t, name) => { const dir = await mkdtemp(path.join(process.env.TMPDIR, name)); t.after(() => rm(dir, { recursive: true, force: true })); return dir; };
async function save(root, name = 'New World') {
  const world = path.join(root, 'saves', name);
  for (const [file, data] of [['level.dat', 'level'], ['session.lock', '☃'], ['region/r.0.0.mca', Buffer.alloc(4096, 7)], ['playerdata/a.dat', 'inventory'], ['datapacks/session.lock', 'kept']]) {
    await mkdir(path.dirname(path.join(world, file)), { recursive: true });
    await writeFile(path.join(world, file), data);
  }
  await mkdir(path.join(world, 'DIM1'));
  return world;
}
async function request(dir, worldDir, extra = {}) {
  const id = randomUUID();
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, id + '.json'), JSON.stringify({ format: 1, createdAt: Date.now(), worldDir, worldName: '§aMy World', gameVersion: '26.4', loader: 'fabric', mods: [], gameMode: 'creative', difficulty: 'hard', hardcore: false, ...extra }));
  return id;
}

test('the link carries an id and nothing else: a path in it is never read', () => {
  const id = randomUUID();
  assert.equal(parseWorldHandoffLink(`seedhost://import-world?id=${id}`), id);
  assert.equal(parseWorldHandoffLink(`seedhost://import-world/?id=${id.toUpperCase()}&path=C:/Users`), id);
  for (const bad of [null, undefined, '', 'seedhost://import-world', 'seedhost://import-world?id=../../x', 'seedhost://import-world?path=C:/Users/me', `https://seedhost.org/import-world?id=${id}`, `seedhost://join?id=${id}`, `seedhost://import-world?id=${id}${'x'.repeat(600)}`]) assert.equal(parseWorldHandoffLink(bad), null, String(bad));
});

test('a request is read once checked, with the world name cleaned up', async t => {
  const dir = await scratchDir(t, 'sh-handoff-'), requests = path.join(dir, 'world-handoff'), world = await save(dir);
  const read = await readWorldHandoff(requests, await request(requests, world));
  assert.deepEqual({ ...read, id: null }, { id: null, worldDir: path.resolve(world), worldName: 'My World', gameVersion: '26.4', loader: 'fabric', mods: [], gameMode: 'creative', difficulty: 'hard', hardcore: false });
});

test('unsafe or stale requests are refused', async t => {
  const dir = await scratchDir(t, 'sh-handoff-'), requests = path.join(dir, 'world-handoff'), world = await save(dir);
  const refused = async (extra, pattern) => assert.rejects(readWorldHandoff(requests, await request(requests, world, extra)), pattern, JSON.stringify(extra));
  await refused({ worldDir: '\\\\evil.example\\share\\world' }, /folder on this PC/);
  await refused({ worldDir: '//evil.example/share/world' }, /folder on this PC/);
  await refused({ worldDir: 'saves/New World' }, /folder on this PC/);
  await refused({ worldDir: path.join(dir, 'nothing') }, /isn’t there/);
  await refused({ mods: ['\\\\evil.example\\share\\a.jar'] }, /mod list/);
  await refused({ mods: [path.join(dir, 'a.exe')] }, /mod list/);
  await refused({ createdAt: Date.now() - 25 * 3600_000 }, /no longer waiting/);
  await refused({ createdAt: Date.now() + 3600_000 }, /no longer waiting/);
  await refused({ gameVersion: '26w14a' }, /snapshots/);
  await refused({ loader: 'forge' }, /Fabric/);
  await refused({ format: 2 }, /Update SeedHost/);
  await assert.rejects(readWorldHandoff(requests, randomUUID()), /no longer waiting/);
  await assert.rejects(readWorldHandoff(requests, '../state'), /no longer waiting/);
});

test('forgetting a request also clears ones left from earlier days, and nothing else', async t => {
  const dir = await scratchDir(t, 'sh-handoff-'), world = await save(dir), requests = path.join(dir, 'world-handoff');
  const [done, waiting, old] = [await request(requests, world), await request(requests, world), await request(requests, world)];
  await utimes(path.join(requests, old + '.json'), new Date(0), new Date(0));
  await writeFile(path.join(requests, 'notes.txt'), 'mine');
  await forgetWorldHandoff(requests, done);
  assert.deepEqual((await readdir(requests)).sort(), [waiting + '.json', 'notes.txt'].sort());
  await forgetWorldHandoff(path.join(dir, 'never-made'), null);
});

test('a closed world is copied whole, without its lock; one that changes meanwhile is refused', async t => {
  const dir = await scratchDir(t, 'sh-handoff-'), world = await save(dir);
  const total = await copyClosedWorld(world, path.join(dir, 'copy'));
  assert.equal(total.files, 4);
  assert.deepEqual((await readdir(path.join(dir, 'copy'))).sort(), ['DIM1', 'datapacks', 'level.dat', 'playerdata', 'region']);
  assert.equal(await readFile(path.join(dir, 'copy', 'datapacks', 'session.lock'), 'utf8'), 'kept', 'only the world’s own lock is left out');
  await assert.rejects(copyClosedWorld(world, path.join(dir, 'copy2'), done => { if (done.files === 1) return writeFileSync(path.join(world, 'level.dat'), 'saved again while copying'); }), /still open in Minecraft/);
});

test('a world folder holding a link is refused', async t => {
  const dir = await scratchDir(t, 'sh-handoff-'), world = await save(dir);
  await mkdir(path.join(dir, 'elsewhere'));
  await symlink(path.join(dir, 'elsewhere'), path.join(world, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(copyClosedWorld(world, path.join(dir, 'copy')), /contains a link/);
});

test('players’-game-only mods stay out of the server, unless a server mod needs them', async t => {
  const dir = await scratchDir(t, 'sh-handoff-'), from = path.join(dir, 'mods'); await mkdir(from);
  const jar = async mod => { const file = path.join(from, mod.id + '.jar'); await writeFile(file, await modJar(dir, mod)); return file; };
  const files = [
    await jar({ id: 'lithium', name: 'Lithium' }), await jar({ id: 'sodium', name: 'Sodium', environment: 'client' }),
    await jar({ id: 'libgui', name: 'LibGui', environment: 'client' }), await jar({ id: 'machines', name: 'Machines', depends: { libgui: '*' } }), path.join(from, 'deleted.jar'),
  ];
  const result = await copyServerSideMods(files, path.join(dir, 'server-mods'));
  assert.deepEqual(result, { copied: 3, clientOnly: ['Sodium'], missing: ['deleted.jar'] });
  assert.deepEqual((await readdir(path.join(dir, 'server-mods'))).sort(), ['libgui.jar', 'lithium.jar', 'machines.jar']);
});

async function application(t) {
  const dir = await mkdtemp(path.join(process.env.TMPDIR, 'sh-handoff-app-'));
  const java = await javaProbeFixture(dir), setup = new ServerSetupClient(), asked = [];
  // Stands in for the official downloads only: the folder is laid out exactly as the real Fabric setup writes it.
  setup.prepare = async (staging, input) => {
    asked.push(input);
    const sourceDir = await fabricServerDir(dir, path.join(staging, 'server'), { gameVersion: input.gameVersion });
    await writeFile(path.join(sourceDir, 'eula.txt'), 'eula=true\n');
    return { sourceDir, assertSource: async () => {}, loader: input.loader, gameVersion: input.gameVersion, profile: { executable: java, args: [`-Xmx${input.memoryMiB}M`, '-jar', 'fabric-server-launch.jar', 'nogui'] } };
  };
  const root = path.join(dir, 'app'), app = new SeedHostApplication(root, await createIdentity(), { serverSetup: setup });
  await app.open();
  t.after(async () => { await app.close(); await rm(dir, { recursive: true, force: true }); });
  return { app, dir, root, asked };
}

test('a singleplayer world becomes a Fabric server that keeps its rules, players and mods; the save is untouched', async t => {
  const f = await application(t), world = await save(f.dir), requests = path.join(f.dir, 'world-handoff');
  const lithium = path.join(f.dir, 'lithium.jar'); await writeFile(lithium, await modJar(f.dir, { id: 'lithium', name: 'Lithium' }));
  const before = await stat(path.join(world, 'level.dat'));
  const handoff = await readWorldHandoff(requests, await request(requests, world, { mods: [lithium] }));
  const result = await f.app.importSingleplayerWorld(handoff, { name: 'Our World', eulaAccepted: true });
  assert.deepEqual({ ...result, serverId: null }, { serverId: null, loader: 'fabric', gameVersion: '26.4', mods: 1, clientOnlyMods: 0, missingMods: [] });
  const { server, zipImport, busy } = await f.app.getState();
  assert.equal(server.id, result.serverId); assert.equal(server.name, 'Our World'); assert.equal(zipImport, null); assert.equal(busy, null);
  assert.deepEqual(await readFile(path.join(server.serverDir, 'world', 'region', 'r.0.0.mca')), Buffer.alloc(4096, 7));
  assert.equal(await readFile(path.join(server.serverDir, 'world', 'playerdata', 'a.dat'), 'utf8'), 'inventory');
  assert.deepEqual(await readdir(path.join(server.serverDir, 'mods')), ['lithium.jar']);
  const properties = await readFile(path.join(server.serverDir, 'server.properties'), 'utf8');
  assert.doesNotMatch(properties, /^spawn-protection=/m);
  assert.match(properties, /^gamemode=creative$/m); assert.match(properties, /^difficulty=hard$/m);
  assert.deepEqual(f.asked.map(i => [i.loader, i.gameVersion]), [['fabric', '26.4']]);
  const after = await stat(path.join(world, 'level.dat'));
  assert.equal(after.mtimeMs, before.mtimeMs); assert.equal(after.size, before.size);
  assert.deepEqual((await readdir(f.root)).filter(name => name.startsWith('zip-import-')), [], 'no leftovers');
});

test('no EULA consent, or a failed download, leaves no server behind', async t => {
  const f = await application(t), world = await save(f.dir), requests = path.join(f.dir, 'world-handoff');
  const handoff = await readWorldHandoff(requests, await request(requests, world));
  await assert.rejects(f.app.importSingleplayerWorld(handoff, { name: 'X', eulaAccepted: false }), /EULA/);
  assert.equal(f.asked.length, 0);
  f.app.options.serverSetup.prepare = async () => { throw new Error('Official download timeout'); };
  await assert.rejects(f.app.importSingleplayerWorld(handoff, { name: 'X', eulaAccepted: true }), /timeout/);
  assert.equal((await f.app.getState()).servers.length, 0);
  assert.deepEqual((await readdir(f.root)).filter(name => /^zip-import-|^ownership-.*\.sqlite/.test(name)), []);
});

test('Linux: a world whose lock is held is refused, even though its files can be read', { skip: process.platform !== 'linux' }, async t => {
  const dir = await scratchDir(t, 'sh-handoff-'), world = await save(dir), lock = path.join(world, 'session.lock');
  const holder = spawn('flock', ['-x', lock, 'sh', '-c', 'echo held; exec sleep 30'], { stdio: ['ignore', 'pipe', 'inherit'], detached: true });
  t.after(() => { try { process.kill(-holder.pid, 'SIGKILL'); } catch { /* gone */ } });
  await new Promise(resolve => holder.stdout.once('data', resolve));
  await assert.rejects(copyClosedWorld(world, path.join(dir, 'copy')), /still open in Minecraft/);
});
