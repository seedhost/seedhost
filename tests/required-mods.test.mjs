import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createIdentity } from '../dist/src/core/peer-transport.js';
import { SeedHostApplication } from '../dist/src/core/application.js';
import { TerrainGate, terrainCheck } from '../dist/src/core/required-mods.js';
import { extraView } from '../dist/src/core/server-extras.js';
import { withVoiceSettings } from '../dist/src/core/voice-chat.js';
import { writeZip } from '../dist/src/core/zip.js';

const SEEDGEN = 'Distant Horizons SeedGen 0.9.1 for 26.3 Fabric.jar', DH = 'DistantHorizons-3.3.4-26.3-fabric-neoforge.jar';
// Copied from real logs and from SeedGen 0.8.0-0.9.1's own code.
const TEXTS = ['Seed Renderer is not sharing this world with {}: they should install {} and remove {}', "Seed Renderer shared this world's seed and type for {} dimension(s) with {}, which will draw its distant terrain itself", 'Seed Renderer could not answer {}: {}'];
const H = '[10:36:57] [Server thread/INFO]: ';
const seedgenJar = async (file, texts = TEXTS) => writeZip(file, [{ name: 'mobius/seedrenderer/net/SeedSharing.class', data: Buffer.from(texts.join('\u0001')) }]);

function gate(t) {
  const kicked = [], it = new TerrainGate({ waitMs: 60, kick: (command, name) => kicked.push([name, command]) });
  t.after(() => it.close());
  return { kicked, say: (...lines) => lines.forEach((line) => it.ingestLine(line)), it };
}

test('a player SeedGen says nothing about is removed; one it answers stays, even with other terrain mods', async (t) => {
  const g = gate(t);
  g.say(H + 'System chat: NoMods joined the game', H + 'Old_Game joined the game', '[10:36:57] [Server thread/INFO] [minecraft/MinecraftServer]: ForgeGuy joined the game', H + '.BedrockGal joined the game', H + 'Renamed (formerly known as Before) joined the game');
  g.say(H + 'System chat: Match joined the game', H + "Seed Renderer shared this world's seed and type for 3 dimension(s) with Match, which will draw its distant terrain itself");
  g.say(H + 'System chat: Other joined the game', H + 'Seed Renderer is not sharing this world with Other: they should install [tectonic 3.0.32] and remove []');
  g.say(H + 'Seed Renderer could not answer Early: java.lang.Error', H + 'System chat: Early joined the game');
  await delay(150);
  assert.deepEqual(g.kicked.map(([name]) => name).sort(), ['.BedrockGal', 'ForgeGuy', 'NoMods', 'Old_Game', 'Renamed']);
  assert.match(g.kicked[0][1], /^kick \S+ This server needs the Distant Horizons and SeedGen mods\./);
});

test('leaving stops the wait, and every join is checked again', async (t) => {
  const g = gate(t);
  g.say(H + 'Gone joined the game', H + 'Gone left the game');
  g.say(H + 'Back joined the game', H + 'Seed Renderer is not sharing this world with Back: they should install [] and remove []', H + 'Back left the game', H + 'Back joined the game');
  await delay(150);
  assert.deepEqual(g.kicked.map(([name]) => name), ['Back']);
  g.say(H + 'Late joined the game'); g.it.close(); await delay(150);
  assert.equal(g.kicked.length, 1, 'nothing after the server stopped');
});

test('chat can neither vouch for a player nor get one removed', async (t) => {
  const g = gate(t);
  g.say(H + 'Faker joined the game', H + "<Faker> x]: Seed Renderer is not sharing this world with Faker: hi", H + '<Faker> [a] [b]: Seed Renderer could not answer Faker: x');
  g.say(H + '<Faker> : Victim joined the game', H + '<Faker> [a]: Victim joined the game');
  await delay(150);
  assert.deepEqual(g.kicked.map(([name]) => name), ['Faker']);
});

test('nobody is turned away when SeedGen would not say who has it', async (t) => {
  const dir = await mkdtemp(path.join(process.env.TMPDIR, 'required-')); t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(path.join(dir, 'mods')); await mkdir(path.join(dir, 'config'));
  const check = () => terrainCheck(dir, 'fabric', SEEDGEN), settings = (value) => writeFile(path.join(dir, 'config', 'seedgen.json'), JSON.stringify(value));
  await seedgenJar(path.join(dir, 'mods', SEEDGEN));
  assert.deepEqual(await check(), { enforced: true, detail: null });
  await settings({ enabled: true, shareSeedWithClients: true }); assert.equal((await check()).enforced, true);
  await settings({ enabled: true, shareSeedWithClients: false }); assert.match((await check()).detail, /set not to share/);
  await settings({ enabled: true, shareSeedWithClients: true });
  await rm(path.join(dir, 'mods', SEEDGEN)); await seedgenJar(path.join(dir, 'mods', SEEDGEN), [TEXTS[0], TEXTS[2], 'reworded']);
  assert.match((await check()).detail, /doesn’t report/);
  await writeFile(path.join(dir, 'mods', SEEDGEN), 'not a zip'); assert.equal((await check()).enforced, false);
});

test('voice chat is required through the mod’s own setting, once', () => {
  assert.equal(withVoiceSettings('port=1\r\nforce_voice_chat=false\r\nlogin_timeout=10000\r\n', { required: true }), 'port=1\r\nforce_voice_chat=true\r\nlogin_timeout=10000\r\n');
  assert.equal(withVoiceSettings('port=1\n', { host: 'a:1' }), 'port=1\nvoice_host=a:1\n');
});

test('what the client pack lacks is reported', async (t) => {
  const dir = await mkdtemp(path.join(process.env.TMPDIR, 'required-')); t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(path.join(dir, 'mods')); await mkdir(path.join(dir, 'seedhost-client-mods'));
  for (const name of [DH, SEEDGEN]) await seedgenJar(path.join(dir, 'mods', name));
  await seedgenJar(path.join(dir, 'seedhost-client-mods', DH));
  assert.deepEqual((await extraView(dir, 'terrain', 'fabric')).playersMissing, ['Distant Horizons SeedGen']);
  assert.deepEqual((await extraView(dir, 'voice', 'fabric')).playersMissing, [], 'off');
});

test('a running server removes the player without SeedGen and keeps the one with it', async (t) => {
  const root = await mkdtemp(path.join(process.env.TMPDIR, 'required-app-')), source = path.join(root, 'source'), script = path.join(root, 'server.mjs');
  const app = new SeedHostApplication(path.join(root, 'profile'), await createIdentity(), { terrainJoinWaitMs: 150 });
  t.after(async () => { await app.close().catch(() => {}); await rm(root, { recursive: true, force: true }); });
  await mkdir(path.join(source, 'mods'), { recursive: true });
  for (const name of [DH, SEEDGEN]) await seedgenJar(path.join(source, 'mods', name));
  const probe = net.createServer(); await new Promise((r) => probe.listen(0, '127.0.0.1', r)); const { port } = probe.address(); await new Promise((r) => probe.close(r));
  await writeFile(path.join(source, 'server.properties'), `server-port=${port}\n`); await writeFile(path.join(source, 'eula.txt'), 'eula=true\n'); await writeFile(path.join(source, 'world.bin'), 'w');
  await writeFile(script, `import { createInterface } from 'node:readline';
const say = (text) => console.log('[10:00:00] [Server thread/INFO]: ' + text);
say('Done (1.0s)!');
setTimeout(() => { say('Plain joined the game'); say('Ready joined the game'); say('Seed Renderer is not sharing this world with Ready: they should install [] and remove []'); }, 100);
createInterface({ input: process.stdin }).on('line', (line) => { console.log('console:' + line); if (line === 'stop') process.exit(0); });
setTimeout(() => process.exit(1), 30000);`);
  await app.open(); await app.importExisting(source, true); await app.saveModTarget({ loader: 'fabric', gameVersion: '26.3' });
  await app.saveProfile({ executable: process.execPath, args: [script], startTimeoutSeconds: 15, stopTimeoutSeconds: 15 });
  await app.startServer(true);
  const id = (await app.getState()).server.id, logs = async () => (await app.getState()).logs?.map((entry) => typeof entry === 'string' ? entry : entry.message ?? entry.line ?? JSON.stringify(entry)).join('\n') ?? JSON.stringify(await app.getState());
  assert.deepEqual((await app.getState()).server.terrain.live, { enforced: true, detail: null });
  for (let i = 0; i < 100 && !/console:kick Plain/.test(await logs()); i++) await delay(50);
  await delay(300);
  const text = await logs();
  assert.match(text, /console:kick Plain This server needs the Distant Horizons and SeedGen mods/); assert.match(text, /Plain was removed/);
  assert.doesNotMatch(text, /kick Ready/);
  await app.stopServer(); assert.equal((await app.getState()).server.terrain.live, null); assert.ok(id);
});
