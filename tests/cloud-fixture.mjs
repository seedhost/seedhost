// Shared fixture for SeedHost Cloud tests (not a test file itself).
import assert from 'node:assert/strict';
import path from 'node:path';
import net from 'node:net';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { loadIdentity } from '../dist/src/core/identity-store.js';
import { createIdentity } from '../dist/src/core/peer-transport.js';
import { SeedHostApplication } from '../dist/src/core/application.js';
import { RelayNode } from '../dist/src/core/relay.js';
import { relayKeepOnlineApprove } from '../dist/src/core/keep-online.js';
import { CloudHome } from '../dist/src/cloud/cloud-home.js';
import { CloudAddressRouter } from '../dist/src/cloud/address-router.js';

// SeedHost Cloud as a group's always-on home (docs/cloud-groups.md). Real pinned TLS relays, ledgers, home move and
// game tunnels; TCP echo servers stand in for Minecraft (NOT real Minecraft).
export const fakeServer = path.resolve('tools/fake-java-server.mjs');
export const healthy = { executable: process.execPath, args: [fakeServer, '--lifetime-ms=60000'] };
export const vault = { encrypt: v => Buffer.from([...Buffer.from(v)].map(b => b ^ 0x5a)), decrypt: v => Buffer.from([...v].map(b => b ^ 0x5a)).toString() };
export const SUFFIX = 'play.seedhost.org';

export const varint = v => { const o = []; do { let b = v & 0x7f; v >>>= 7; if (v) b |= 0x80; o.push(b); } while (v); return Buffer.from(o); };
export const str = s => { const d = Buffer.from(s, 'utf8'); return Buffer.concat([varint(d.length), d]); };
export const packet = (id, body) => { const p = Buffer.concat([varint(id), body]); return Buffer.concat([varint(p.length), p]); };
export const handshake = (host, state) => packet(0, Buffer.concat([varint(767), str(host), Buffer.from([0x63, 0xdd]), varint(state)]));

export async function freePort() { const s = net.createServer(); await new Promise(r => s.listen(0, '127.0.0.1', r)); const { port } = s.address(); await new Promise(r => s.close(r)); return port; }
export async function echo(port, name) {
  const server = net.createServer(socket => { socket.on('error', () => {}); socket.on('data', data => socket.write(`${name}:${data.length}`)); });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', resolve); });
  return { close: () => new Promise(r => { server.close(r); }) };
}
export async function talk(port, bytes, want) {
  const socket = net.connect(port, '127.0.0.1');
  const reply = await new Promise(resolve => {
    let got = '';
    socket.on('data', d => { got += d.toString('latin1'); if (got.includes(want)) resolve(got); });
    socket.on('error', () => resolve(got)); socket.on('close', () => resolve(got));
    socket.on('connect', () => socket.write(bytes));
    setTimeout(() => resolve(got), 4000);
  });
  socket.destroy();
  return reply;
}
export async function eventually(check, what, ms = 20000) {
  const end = Date.now() + ms; let last;
  for (;;) { try { last = await check(); if (last === true) return; } catch (e) { last = e; } if (Date.now() > end) assert.fail(`${what}: ${last?.message ?? JSON.stringify(last)}`); await new Promise(r => setTimeout(r, 150)); }
}

export async function fixture(t, cloudOptions = {}) {
  const root = await mkdtemp(path.join(process.env.TMPDIR, 'cloud-home-'));
  const relay = new RelayNode(path.join(root, 'owner-home'), await createIdentity(), { log() {}, name: 'Friends' });
  const apps = [], closers = [];
  const make = async (name) => { const app = new SeedHostApplication(path.join(root, name), await createIdentity(), { resolveGroupLaunchProfile: async () => healthy, groupHandbackCheckMs: 0 }); apps.push(app); await app.open(); return app; };
  t.after(async () => {
    for (const c of closers.reverse()) await c.close().catch(() => {});
    for (const app of apps) await app.close().catch(() => {});
    await relay.close().catch(() => {});
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  });
  const owner = await make('owner'), friend = await make('friend');
  await relay.open(); await relay.listen();
  await relay.trust('Angel', owner.identity.fingerprint); await relay.setOwner(owner.identity.fingerprint);
  await owner.addPeer({ name: relay.name, fingerprint: relay.identity.fingerprint, ...relay.endpoint });
  const minecraftPort = await freePort();
  const source = path.join(root, 'source'); await mkdir(source);
  await writeFile(path.join(source, 'world.bin'), 'the owner built a castle');
  await writeFile(path.join(source, 'eula.txt'), 'eula=true\n');
  await writeFile(path.join(source, 'server.properties'), `server-port=${minecraftPort}\n`);
  await owner.importExisting(source, true);
  await owner.saveRelay({ fingerprint: relay.identity.fingerprint, parkOnStop: false });
  await friend.joinHostingGroup({ code: (await owner.createInvite()).code, name: 'pugsy' });
  await owner.parkAtRelay(); await relay.settled();
  const peer = { fingerprint: relay.identity.fingerprint, ...relay.endpoint };
  const cloudRoot = path.join(root, 'cloud');
  const cloudIdentity = await loadIdentity(path.join(cloudRoot, 'device'), vault);
  const openCloud = async () => {
    const cloud = new CloudHome(cloudRoot, { identity: cloudIdentity, vault, suffix: SUFFIX, log() {}, ...cloudOptions });
    await cloud.open(); closers.push(cloud);
    const router = new CloudAddressRouter({ suffix: SUFFIX, resolve: label => cloud.resolve(label) });
    const address = await router.listen({ host: '127.0.0.1', port: 0 }); closers.push(router);
    return { cloud, router, routerPort: address.port };
  };
  // The owner's app answers the cloud's keep-online request in the same click that turned the feature on.
  const approveWhenAsked = (cloudFingerprint) => eventually(async () => {
    await relayKeepOnlineApprove(owner.identity, peer, cloudFingerprint, true);
    return true;
  }, 'the owner approved SeedHost Cloud');
  const takeOver = async (cloud, label = 'moss-island') => {
    const taking = cloud.takeOver({ invite: (await owner.createInvite()).code, label, owner: 'angel' });
    await approveWhenAsked(cloud.fingerprint);
    return taking;
  };
  return { root, relay, owner, friend, peer, minecraftPort, openCloud, approveWhenAsked, takeOver, closers, cloudIdentity, cloudRoot };
}
