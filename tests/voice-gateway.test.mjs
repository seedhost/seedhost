import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import net from 'node:net';
import { createSocket } from 'node:dgram';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { createIdentity } from '../dist/src/core/peer-transport.js';
import { SeedHostApplication } from '../dist/src/core/application.js';
import { RelayNode } from '../dist/src/core/relay.js';
import { OwnershipLedger } from '../dist/src/core/ownership.js';
import { startHostVoiceGateway, relayVoiceAddress } from '../dist/src/core/voice-gateway.js';

// Real relays, TLS connections and UDP sockets on loopback. An echo stands in for the voice chat mod; playit is faked.
const fakeServer = path.resolve('tools/fake-java-server.mjs');
const healthy = { executable: process.execPath, args: [fakeServer, '--lifetime-ms=60000'] };

async function udp(t, onMessage) {
  const socket = createSocket('udp4');
  await new Promise((resolve) => socket.bind(0, '127.0.0.1', resolve));
  let open = true;
  const close = () => { if (open) { open = false; socket.close(); } };
  t.after(close);
  if (onMessage) socket.on('message', (message, from) => onMessage(socket, message, from));
  return { socket, port: socket.address().port, close };
}
async function voiceMod(t, name) {
  const seen = new Set();
  const server = await udp(t, (socket, message, from) => { seen.add(from.port); socket.send(`${name}:${from.port}:${message}`, from.port, from.address); });
  return { ...server, seen };
}
/** Send until an answer comes back (UDP, and the route may still be opening). */
async function say(player, port, text, ms = 8000) {
  return new Promise((resolve) => {
    const finish = (value) => { clearInterval(again); clearTimeout(end); player.socket.off('message', heard); resolve(value); };
    const heard = (message) => { if (String(message).endsWith(text)) finish(String(message)); };
    const send = () => player.socket.send(text, port, '127.0.0.1');
    const again = setInterval(send, 100), end = setTimeout(() => finish(null), ms);
    player.socket.on('message', heard); send();
  });
}
async function checkedOut(root, relay, owner) {
  const ledger = new OwnershipLedger(path.join(root, 'ownership.sqlite'), relay.identity.fingerprint);
  await ledger.initialize('a'.repeat(64));
  const offer = await ledger.prepareTransfer(owner.fingerprint, 'a'.repeat(64));
  await ledger.confirmTransfer(offer.id, owner.fingerprint);
  const { generation, lineage } = await ledger.status();
  return { generation, lineage };
}

test('voice reaches the hosting PC through the group, each player at an address of their own, and survives a reconnect', async (t) => {
  const root = await mkdtemp(path.join(process.env.TMPDIR, 'voice-gateway-'));
  const host = await createIdentity(), stranger = await createIdentity();
  const relay = new RelayNode(root, await createIdentity(), { log() {} });
  t.after(async () => { await relay.close(); await rm(root, { recursive: true, force: true }); });
  await relay.open(); await relay.trust('A', host.fingerprint); await relay.trust('B', stranger.fingerprint); await relay.listen();
  await relay.setOwner(host.fingerprint); await relay.setAlwaysOn(host.fingerprint, 'address');
  const peer = { ...relay.endpoint, fingerprint: relay.identity.fingerprint };
  const endpoint = { address: 'voice.at.ply.gg', port: 41234 };
  assert.equal((await relayVoiceAddress(host, peer)).state, 'off', 'nothing here makes a voice address yet');
  relay.onVoiceAddress = async () => { await relay.listenVoice(); return { state: 'ready', endpoint, detail: 'ok' }; };
  assert.deepEqual(await relayVoiceAddress(host, peer), { state: 'ready', endpoint, detail: 'ok' });
  const route = await checkedOut(root, relay, host), port = await relay.listenVoice();

  const mod = await voiceMod(t, 'mod');
  const bad = [];
  const intruder = startHostVoiceGateway(stranger, peer, mod.port, { expectedRoute: route, onStatus: (ready, detail) => bad.push([ready, detail]) });
  while (!bad.length) await delay(20);
  await intruder.close();
  assert.equal(bad[0][0], false, 'a member that does not host never gets the audio');

  const states = [];
  const gateway = startHostVoiceGateway(host, peer, mod.port, { expectedRoute: route, onStatus: (ready) => states.push(ready) });
  t.after(() => gateway.close());
  const ann = await udp(t), ben = await udp(t);
  const [a, b] = await Promise.all([say(ann, port, 'hi'), say(ben, port, 'hi')]);
  assert.match(a, /^mod:\d+:hi$/); assert.match(b, /^mod:\d+:hi$/);
  assert.notEqual(a, b, 'the mod tells the two players apart');
  assert.equal(mod.seen.size, 2);
  const big = 'x'.repeat(1400);
  assert.equal(await say(ann, port, big), a.replace('hi', big));

  // The group connection drops: voice comes back by itself, and the mod still sees the same two players.
  relay.voice.host.socket.destroy();
  assert.equal(await say(ann, port, 'again'), a.replace('hi', 'again'));
  assert.equal(await say(ben, port, 'again'), b.replace('hi', 'again'));
  assert.equal(mod.seen.size, 2);
  assert.ok(states.filter(Boolean).length >= 2, 'it reconnected');

  // A stranger who knows the address can't fill every place: players who keep talking stay connected.
  const talking = setInterval(() => ann.socket.send('keep', port, '127.0.0.1'), 20);
  for (let i = 0; i < 150; i++) { const stranger = createSocket('udp4'); await new Promise((resolve) => stranger.send('x', port, '127.0.0.1', resolve)); stranger.close(); if (i % 20 === 0) await delay(30); }
  clearInterval(talking);
  assert.equal(await say(ann, port, 'still here'), a.replace('hi', 'still here'));

  // Nor in one burst between two packets of a player.
  for (let i = 0; i < 150; i++) { const stranger = createSocket('udp4'); await new Promise((resolve) => stranger.send('x', port, '127.0.0.1', resolve)); stranger.close(); }
  assert.equal(await say(ann, port, 'after the burst'), a.replace('hi', 'after the burst'));

  // This PC no longer holds the world: the always-on PC cuts it off without being asked.
  await rm(path.join(root, 'ownership.sqlite'), { force: true });
  await delay(1500);
  assert.equal(await say(ann, port, 'gone', 1500), null);
});

async function freePort() { const s = net.createServer(); await new Promise((r) => s.listen(0, '127.0.0.1', r)); const { port } = s.address(); await new Promise((r) => s.close(r)); return port; }

test('a group kept online: Start writes the group’s voice address into the world, and audio follows whoever hosts', async (t) => {
  const root = await mkdtemp(path.join(process.env.TMPDIR, 'voice-app-'));
  const relay = new RelayNode(path.join(root, 'home'), await createIdentity(), { log() {}, name: 'Friends' }), apps = [];
  t.after(async () => { for (const app of apps) await app.close().catch(() => {}); await relay.close(); await rm(root, { recursive: true, force: true }); });
  const mods = { owner: await voiceMod(t, 'owner'), friend: await voiceMod(t, 'friend') };
  const pings = [];
  const make = async (name) => {
    // The echo already listens where the mod would, so "free" means that port here.
    const app = new SeedHostApplication(path.join(root, name), await createIdentity(), { resolveGroupLaunchProfile: async () => healthy, groupHandbackCheckMs: 0,
      voicePortFree: async (port) => port === mods[name].port, voicePing: async (endpoint) => { pings.push(endpoint); return 12; } });
    apps.push(app); await app.open(); return app;
  };
  const owner = await make('owner'), friend = await make('friend');
  await relay.open(); await relay.listen();
  await relay.trust('Angel', owner.identity.fingerprint); await relay.setOwner(owner.identity.fingerprint);
  await relay.setAlwaysOn(owner.identity.fingerprint, 'address'); await relay.listenGame({ host: '127.0.0.1', port: 0 });
  let asked = 0;
  const endpoint = { address: 'voice.at.ply.gg', port: 41234 };
  relay.onVoiceAddress = async () => { await relay.listenVoice(); return ++asked === 1 ? { state: 'pending', endpoint: null, detail: 'soon' } : { state: 'ready', endpoint, detail: 'ok' }; };
  await owner.addPeer({ name: relay.name, fingerprint: relay.identity.fingerprint, ...relay.endpoint });
  const source = path.join(root, 'source'), config = (dir) => path.join(dir, 'config', 'voicechat', 'voicechat-server.properties');
  await mkdir(path.join(source, 'mods'), { recursive: true }); await mkdir(path.dirname(config(source)), { recursive: true });
  await writeFile(path.join(source, 'world.bin'), 'w'); await writeFile(path.join(source, 'eula.txt'), 'eula=true\n');
  await writeFile(path.join(source, 'server.properties'), `server-port=${await freePort()}\n`);
  await writeFile(path.join(source, 'mods', 'voicechat-fabric-2.6.28+26.3.jar'), Buffer.concat([Buffer.from([0x50, 0x4b, 5, 6]), Buffer.alloc(18)]));
  await writeFile(config(source), `# keep me\nport=${mods.owner.port}\nvoice_host=\ncodec=VOIP\n`);
  await owner.importExisting(source, true);
  await owner.saveModTarget({ loader: 'fabric', gameVersion: '26.3' });
  await owner.saveRelay({ fingerprint: relay.identity.fingerprint, parkOnStop: false });
  await friend.joinHostingGroup({ code: (await owner.createInvite()).code, name: 'pugsy' });
  await owner.parkAtRelay(); await relay.settled();
  const pin = relay.identity.fingerprint, voicePort = await relay.listenVoice(), player = await udp(t);

  await owner.startGroup(pin, true);
  const running = (await owner.getState()).server;
  assert.equal(await readFile(config(running.serverDir), 'utf8'), `# keep me\nport=${mods.owner.port}\nvoice_host=voice.at.ply.gg:41234\ncodec=VOIP\n`);
  assert.ok(asked >= 2, 'it waited for playit to finish the address');
  assert.match(await say(player, voicePort, 'hi'), /^owner:/);
  for (let i = 0; i < 100 && (await owner.getState()).server.voice.live?.state !== 'ready'; i++) await delay(20);
  assert.deepEqual((await owner.getState()).server.voice.live, { port: mods.owner.port, address: 'voice.at.ply.gg:41234', state: 'ready', detail: null });
  assert.deepEqual(pings[0], endpoint);
  await owner.stopServer(); await relay.settled();
  assert.equal((await owner.getState()).server.voice.live, null);
  assert.equal(await say(player, voicePort, 'anyone', 600), null, 'nobody hosts');

  // The friend hosts next: same public address, the audio now goes to the friend's PC.
  mods.friend.close();
  const friendMod = createSocket('udp4');
  await friend.claimPendingGroup(pin).catch(() => undefined);
  await new Promise((resolve) => friendMod.bind(mods.friend.port, '127.0.0.1', resolve));
  t.after(() => friendMod.close());
  friendMod.on('message', (message, from) => friendMod.send(`friend:${message}`, from.port, from.address));
  const wanted = (await friend.getState()).server.serverDir;
  await writeFile(config(wanted), (await readFile(config(wanted), 'utf8')).replace(/^port=.*$/m, `port=${mods.friend.port}`));
  await friend.startServer(true);
  assert.match(await readFile(config((await friend.getState()).server.serverDir), 'utf8'), /^voice_host=voice\.at\.ply\.gg:41234$/m);
  assert.match(String(await say(player, voicePort, 'hello')), /^friend:/);
  await friend.stopServer();
});
