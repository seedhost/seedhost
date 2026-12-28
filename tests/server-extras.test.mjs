import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { createIdentity } from '../dist/src/core/peer-transport.js';
import { SeedHostApplication } from '../dist/src/core/application.js';
import { ModrinthClient } from '../dist/src/core/modrinth.js';
import { DISTANT_HORIZONS_PROJECT as DH, SEEDGEN_PROJECT as SEEDGEN, pairedVersion } from '../dist/src/core/server-extras.js';
import { VOICE_CHAT_PROJECT as VOICE, ownVoiceHost, readVoiceSettings, saveVoiceSettings } from '../dist/src/core/voice-chat.js';
import { modsDirectory } from '../dist/src/core/mods.js';
import { FABRIC_API_PROJECT as FABRIC_API } from '../dist/src/core/bedrock.js';
import { validateCall } from '../dist/src/core/ipc-policy.js';

// A loopback Modrinth with the real publish order: Distant Horizons 3.4 and 3.5 came out after SeedGen 0.9.1 and break it.
const NAMES = { [DH]: 'Distant Horizons', [SEEDGEN]: 'Distant Horizons SeedGen', [VOICE]: 'Simple Voice Chat', [FABRIC_API]: 'Fabric API' };
const zip = (label) => Buffer.concat([Buffer.from([0x50, 0x4b, 3, 4]), Buffer.from(label)]);
async function modrinth(t, { broken = new Set() } = {}) {
  const versions = [], files = new Map(); let base;
  const add = (id, project, number, type, date, name, loaders = ['fabric'], games = ['26.3']) => { files.set(name, zip(name)); versions.push({ id, project, number, type, date, name, loaders, games }); };
  add('dh334', DH, '3.3.4-26.3', 'release', '2026-09-29T02:28:00Z', 'DistantHorizons-3.3.4-26.3-fabric-neoforge.jar');
  add('dh350', DH, '3.5.0-26.3', 'release', '2026-12-24T04:53:00Z', 'DistantHorizons-3.5.0-26.3-fabric-neoforge.jar');
  add('sg080', SEEDGEN, '0.8.0', 'beta', '2026-09-28T20:43:00Z', 'Distant Horizons SeedGen 0.8.0 for 26.3 Fabric.jar');
  add('sg091', SEEDGEN, '0.9.1', 'beta', '2026-10-12T10:41:00Z', 'Distant Horizons SeedGen 0.9.1 for 26.3 Fabric.jar');
  add('vc2628', VOICE, 'fabric-2.6.28+26.3', 'beta', '2026-12-01T00:00:00Z', 'voicechat-fabric-2.6.28+26.3.jar');
  add('vcbukkit', VOICE, 'bukkit-2.6.28', 'beta', '2026-12-01T00:00:00Z', 'voicechat-bukkit-2.6.28.jar', ['paper']);
  add('fapi', FABRIC_API, '0.170.0+26.3', 'release', '2026-12-01T00:00:00Z', 'fabric-api-0.170.0+26.3.jar');
  const json = (v) => { const bytes = files.get(v.name); return { id: v.id, project_id: v.project, version_number: v.number, version_type: v.type, date_published: v.date, loaders: v.loaders, game_versions: v.games, dependencies: [],
    files: [{ url: `${base}/files/${encodeURIComponent(v.name)}`, filename: v.name, size: bytes.length, primary: true, hashes: { sha512: createHash('sha512').update(bytes).digest('hex'), sha1: '0'.repeat(40) } }] }; };
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1'), send = (value) => res.end(JSON.stringify(value));
    let m;
    if ((m = /^\/files\/(.+)$/.exec(url.pathname))) { const name = decodeURIComponent(m[1]); return res.end(broken.has(name) ? 'tampered' : files.get(name)); }
    if ((m = /^\/v2\/project\/([^/]+)\/version$/.exec(url.pathname))) { const loaders = JSON.parse(url.searchParams.get('loaders')), games = JSON.parse(url.searchParams.get('game_versions')); return send(versions.filter((v) => v.project === m[1] && v.loaders.some((l) => loaders.includes(l)) && v.games.some((g) => games.includes(g))).map(json)); }
    if ((m = /^\/v2\/project\/([^/]+)$/.exec(url.pathname)) && NAMES[m[1]]) return send({ id: m[1], slug: m[1].toLowerCase(), title: NAMES[m[1]], project_type: 'mod', client_side: 'optional', server_side: 'optional' });
    if (url.pathname === '/v2/projects') return send(JSON.parse(url.searchParams.get('ids')).filter((id) => NAMES[id]).map((id) => ({ id, slug: id.toLowerCase(), title: NAMES[id], project_type: 'mod', client_side: 'optional', server_side: 'optional' })));
    if ((m = /^\/v2\/version\/([^/]+)$/.exec(url.pathname))) { const found = versions.find((v) => v.id === m[1]); if (found) return send(json(found)); }
    if (url.pathname === '/v2/version_files') return send({});
    res.statusCode = 404; res.end('{}');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
  t.after(() => { server.closeAllConnections(); return new Promise((resolve) => server.close(resolve)); });
  return { client: new ModrinthClient({ apiBase: `${base}/v2`, downloadHosts: [new URL(base).host] }), add, broken };
}
async function world(t, target = { loader: 'fabric', gameVersion: '26.3' }, options) {
  const root = await mkdtemp(path.join(process.env.TMPDIR, 'seedhost-extras-')), provider = await modrinth(t, options);
  const download = provider.client.download.bind(provider.client);
  provider.client.download = async (file, dir) => {
    if (file.filename !== VOXY) return download(file, dir);
    const target = path.join(dir, file.filename);
    await writeFile(target, zip(file.filename));
    return target;
  };
  const app = new SeedHostApplication(path.join(root, 'profile'), await createIdentity(), { modrinth: provider.client });
  t.after(async () => { await app.close(); await rm(root, { recursive: true, force: true }); });
  await app.open();
  const source = path.join(root, 'source'); await mkdir(source);
  await writeFile(path.join(source, 'server.properties'), 'server-port=25579\n'); await writeFile(path.join(source, 'eula.txt'), 'eula=true\n'); await writeFile(path.join(source, 'world.bin'), 'w');
  await app.importExisting(source, true); await app.saveModTarget(target);
  const id = (await app.getState()).server.id;
  const names = async (kind) => (await app.getState()).server.mods[kind].map((mod) => mod.name).sort();
  return { app, id, names, provider, view: async (extra) => (await app.getState()).server[extra] };
}
const VOXY = 'Voxy SeedGen 0.3.1 26.3 Fabric.jar';
const PAIR = ['Distant Horizons SeedGen 0.9.1 for 26.3 Fabric.jar', 'DistantHorizons-3.3.4-26.3-fabric-neoforge.jar', 'fabric-api-0.170.0+26.3.jar'];

test('far terrain: SeedGen with the Distant Horizons it works with, for the server and for players, and gone when turned off', async (t) => {
  const f = await world(t);
  assert.deepEqual(await f.view('terrain'), { supported: true, reason: null, enabled: false, seedSharing: false, mods: ['Distant Horizons', 'Distant Horizons SeedGen'], playersMissing: [] });
  await f.app.setServerExtra(f.id, 'terrain', true);
  assert.deepEqual(await f.names('server'), [...PAIR, VOXY].sort(), 'not Distant Horizons 3.5.0, the newest');
  assert.deepEqual(await f.names('client'), PAIR, 'players get the same versions');
  assert.equal((await f.view('terrain')).enabled, true);
  assert.equal((await f.view('terrain')).seedSharing, true);
  await f.app.setServerExtra(f.id, 'terrain', false);
  assert.equal((await f.view('terrain')).seedSharing, false);
  assert.deepEqual([await f.names('server'), await f.names('client')], [[VOXY, PAIR[2]], [PAIR[2]]], 'Fabric API stays: other mods use it');
});

test('far terrain: updates never pull Distant Horizons past SeedGen, and do once SeedGen catches up', async (t) => {
  const f = await world(t);
  await f.app.setServerExtra(f.id, 'terrain', true);
  const kind = 'server', name = PAIR[1];
  assert.equal((await f.app.updateMod({ kind, name })).updated, false);
  assert.equal((await pairedVersion(f.provider.client, DH, { loader: 'fabric', gameVersion: '26.3' }, 'DH', [DH, SEEDGEN])).id, 'dh334', 'a Minecraft version switch follows the same rule');
  assert.equal((await pairedVersion(f.provider.client, DH, { loader: 'fabric', gameVersion: '26.3' }, 'DH', [DH])).id, 'dh350', 'on its own it is not held back');
  f.provider.add('sg100', SEEDGEN, '1.0.0', 'beta', '2026-12-30T00:00:00Z', 'Distant Horizons SeedGen 1.0.0 for 26.3 Fabric.jar');
  assert.equal((await f.app.updateMod({ kind, name: PAIR[0] })).updated, true);
  assert.equal((await f.app.updateMod({ kind, name })).to, '3.5.0-26.3');
});

test('far terrain: a Distant Horizons that is too new is swapped for one that works, or everything is put back', async (t) => {
  const f = await world(t);
  await f.app.installMod({ projectId: DH, targets: ['server'] });
  const before = await f.names('server');
  assert.deepEqual(before, ['DistantHorizons-3.5.0-26.3-fabric-neoforge.jar']);
  f.provider.broken.add(PAIR[0]);
  await assert.rejects(f.app.setServerExtra(f.id, 'terrain', true));
  assert.deepEqual([await f.names('server'), await f.names('client')], [before, []], 'a failed download changes nothing');
  f.provider.broken.clear();
  await f.app.setServerExtra(f.id, 'terrain', true);
  assert.deepEqual(await f.names('server'), [...PAIR, VOXY].sort());
});

test('voice chat: one switch on Fabric and Paper; other servers and versions say why not', async (t) => {
  const fabric = await world(t);
  await fabric.app.installMod({ projectId: VOICE, targets: ['server'] });
  assert.equal((await fabric.view('voice')).enabled, true, 'a copy installed from the Mods tab counts');
  await fabric.app.setServerExtra(fabric.id, 'voice', true);
  assert.deepEqual([await fabric.names('server'), await fabric.names('client')], [['voicechat-fabric-2.6.28+26.3.jar'], ['voicechat-fabric-2.6.28+26.3.jar']]);
  await fabric.app.setServerExtra(fabric.id, 'voice', false);
  assert.deepEqual([await fabric.names('server'), await fabric.names('client')], [[], []]);

  const paper = await world(t, { loader: 'paper', gameVersion: '26.3' });
  await paper.app.setServerExtra(paper.id, 'voice', true);
  assert.deepEqual(await readdir(path.join((await paper.app.getState()).server.serverDir, 'plugins')), ['voicechat-bukkit-2.6.28.jar']);
  await assert.rejects(paper.app.setServerExtra(paper.id, 'terrain', true), /needs a Fabric, Forge or NeoForge server/);
  const old = await world(t, { loader: 'fabric', gameVersion: '1.16.5' });
  await assert.rejects(old.app.setServerExtra(old.id, 'terrain', true), /isn’t available for Minecraft 1\.16\.5 on this server type yet\. Nothing was changed/);
  assert.deepEqual(await old.names('server'), []);
});

test('voice chat: off and on again gets a fresh address; a jar deleted by hand comes back; an unknown jar is never guessed', async (t) => {
  const f = await world(t), dir = (await f.app.getState()).server.serverDir;
  await f.app.setServerExtra(f.id, 'voice', true);
  await saveVoiceSettings(dir, 'fabric', 24454, { address: 'old.at.ply.gg', port: 40001 });
  await f.app.setServerExtra(f.id, 'voice', false);
  assert.equal((await readVoiceSettings(dir, 'fabric')).host, '', 'the address of a removed tunnel must not look like the person’s own');
  await f.app.setServerExtra(f.id, 'voice', true);
  assert.equal(await ownVoiceHost(dir, 'fabric'), null);

  const jar = 'voicechat-fabric-2.6.28+26.3.jar', client = modsDirectory(dir, 'client', 'fabric');
  await rm(path.join(client, jar));
  assert.deepEqual((await f.view('voice')).playersMissing, ['Simple Voice Chat']);
  await f.app.setServerExtra(f.id, 'voice', true);
  assert.deepEqual(await f.names('client'), [jar]);

  await f.app.setServerExtra(f.id, 'voice', false);
  await writeFile(path.join(modsDirectory(dir, 'server', 'fabric'), 'voicechat-fabric-2.5.0.jar'), zip('unknown'));
  await assert.rejects(f.app.setServerExtra(f.id, 'voice', true), /can’t tell which version of Simple Voice Chat/);
  assert.deepEqual([await f.names('server'), await f.names('client')], [['voicechat-fabric-2.5.0.jar'], []]);
});

test('only the two known switches cross the app boundary', () => {
  const id = 'a'.repeat(32), url = 'file:///trusted/index.html', call = (payload) => validateCall('setServerExtra', payload, url, url, { senderId: 1, expectedSenderId: 1, isMainFrame: true });
  assert.deepEqual(call({ id, extra: 'voice', enabled: true }), { id, extra: 'voice', enabled: true });
  for (const bad of [{ id, extra: 'other', enabled: true }, { id, extra: 'voice', enabled: 1 }, { id, extra: 'voice' }]) assert.throws(() => call(bad), /Invalid server setting/);
});
