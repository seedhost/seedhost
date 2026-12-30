// A PC that loses contact with its group while its server loads: somebody else may take the world by then. The first PC
// must notice when it is back online, instead of running a second copy until somebody presses Stop.
// Loopback relay and stand-in server processes only.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createIdentity } from '../dist/src/core/peer-transport.js';
import { loadIdentity } from '../dist/src/core/identity-store.js';
import { SeedHostApplication } from '../dist/src/core/application.js';
import { RelayNode } from '../dist/src/core/relay.js';
import { relayStatus } from '../dist/src/core/relay-client.js';
import { serverFixture, readHandshake, statusResponse } from './fixtures/minecraft-status-fixtures.mjs';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const until = async (check, ms = 20000) => { for (const end = Date.now() + ms; Date.now() < end; await sleep(50)) if (await check()) return true; return false; };
const vault = { encrypt: v => Buffer.from([...Buffer.from(v)].map(b => b ^ 0x5a)), decrypt: v => Buffer.from([...v].map(b => b ^ 0x5a)).toString() };
// Loads for a while, writes what it is told to chat.txt, and lets a player join or leave on request.
const SERVER = `import {createInterface} from 'node:readline';import {appendFileSync} from 'node:fs';
setTimeout(()=>console.log('[12:00:00] [Server thread/INFO]: Done (1.0s)! For help, type "help"'),Number(process.argv[2]));const life=setTimeout(()=>process.exit(0),120000);
createInterface({input:process.stdin}).on('line',c=>{appendFileSync('chat.txt',c+'\\n');if(/^(join|leave) /.test(c))console.log('[12:00:01] [Server thread/INFO]: '+c.split(' ')[1]+(c.startsWith('join')?' joined the game':' left the game'));
if(c==='save-all flush'||c==='save-all')console.log('[12:00:01] [Server thread/INFO]: Saved the game');if(c==='stop'){clearTimeout(life);process.exit(0);}});`;

/** moe's server is still loading when moe loses the internet; bob takes the world; `f.back()` brings moe back. */
async function split(t, { taken = true, available = true } = {}) {
  const root = await mkdtemp(path.join(process.env.TMPDIR, 'sh-wenton-')), apps = {};
  const id = await loadIdentity(path.join(root, 'relay'), vault), relay = new RelayNode(path.join(root, 'relay'), id, { log: () => {}, name: 'Friends', vault, idleReleaseMs: 700 });
  t.after(async () => { for (const app of Object.values(apps)) { await app.process?.forceStop?.().catch(() => {}); await Promise.race([app.close().catch(() => {}), sleep(4000)]); } await relay.close().catch(() => {}); await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  await relay.open(); await relay.listen({ port: 0 }); const peer = { fingerprint: id.fingerprint, ...relay.endpoint };
  await writeFile(path.join(root, 'server.mjs'), SERVER);
  for (const [name, ms] of [['owner', 20], ['moe', 5000], ['bob', 20]]) {
    apps[name] = new SeedHostApplication(path.join(root, name), await createIdentity(), { groupHandbackCheckMs: 500, groupHostReconnectMs: 50, resolveGroupLaunchProfile: async () => ({ executable: process.execPath, args: [path.join(root, 'server.mjs'), String(ms)], startTimeoutSeconds: 60, stopTimeoutSeconds: 20 }) });
    await apps[name].open();
  }
  const { owner, moe, bob } = apps;
  await relay.trust('Owner', owner.identity.fingerprint); await relay.setOwner(owner.identity.fingerprint); await owner.addPeer({ name: 'Friends', ...peer });
  const source = path.join(root, 'source'); await mkdir(source); await writeFile(path.join(source, 'world.bin'), 'v0'); await writeFile(path.join(source, 'eula.txt'), 'eula=true\n'); await writeFile(path.join(source, 'server.properties'), 'server-port=0\nserver-ip=127.0.0.1\n');
  await owner.importExisting(source, true); await owner.saveRelay({ fingerprint: id.fingerprint, parkOnStop: false });
  for (const name of ['moe', 'bob']) await apps[name].joinHostingGroup({ code: (await owner.createInvite()).code, name });
  await owner.parkAtRelay(); await relay.settled();
  const events = []; moe.onEvent(event => { if (event.type === 'group-went-on') events.push(event); });
  const start = moe.startGroup(peer.fingerprint, true); assert.ok(await until(() => moe.process?.pid));
  const link = moe.saved.peers.find(entry => entry.fingerprint === peer.fingerprint), port = link.port;
  link.port = 1; await sleep(1500);
  if (taken) { await bob.startGroup(peer.fingerprint, true); assert.equal((await bob.getState()).server.state, 'running'); }
  await start; assert.equal(moe.process.state, 'running', 'moe can’t know yet');
  // The script above emits logs but no server-list response. Use an actual disposable
  // status endpoint, not a missing service on the default port, to prove zero players.
  const status = await serverFixture(t, (socket, request) => {
    if (!readHandshake(request)) return;
    socket.end(statusResponse(JSON.stringify(available ? { players: { online: 0, max: 8 } } : {})));
  });
  moe.launchHeap.port = status.port;
  return { root, relay, moe, bob, events, peer, back: () => { link.port = port; }, resumeStatus: () => { available = true; } };
}

test('a PC the group went on without stops its own copy once it is back online, and keeps it as a backup', async t => {
  const f = await split(t);
  await writeFile(path.join((await f.moe.getState()).server.serverDir, 'world.bin'), 'moe’s evening');
  f.back();
  assert.ok(await until(async () => !(await f.moe.getState()).server.processAlive), 'the second copy stops by itself');
  assert.ok(await until(() => f.events.length)); assert.equal(f.events[0].stopped, true);
  assert.equal((await f.bob.getState()).server.state, 'running', 'the group’s host is left alone');
  const kept = (await f.moe.listSnapshots()).find(row => /without the group/.test(row.note ?? row.label ?? JSON.stringify(row)));
  assert.ok(kept, 'what was played is in Backups');
  assert.equal((await relayStatus(f.bob.identity, f.peer)).owner, f.bob.identity.fingerprint);
});

test('with players on, it tells them and the host first, and stops when they have left', async t => {
  const f = await split(t); f.moe.process.sendCommand('join Alex'); await sleep(200);
  f.back();
  assert.ok(await until(() => f.events.length), 'the host is told'); assert.equal(f.events[0].stopped, false);
  assert.equal(f.moe.process.state, 'running', 'nobody is thrown out');
  const chat = await readFile(path.join((await f.moe.getState()).server.serverDir, 'chat.txt'), 'utf8');
  assert.match(chat, /^say .*backup/m, 'the players are told');
  f.moe.process.sendCommand('leave Alex');
  assert.ok(await until(() => f.events.at(-1).stopped), 'it stops once empty'); assert.equal((await f.moe.getState()).server.processAlive, false); assert.equal(chat.match(/^say /gm).length, 1);
});

test('a displaced host with no join logs waits for confirmed empty status before stopping', async t => {
  const f = await split(t, { available: false });
  f.back();
  assert.ok(await until(() => f.events.length));
  assert.equal(f.events[0].stopped, false);
  assert.equal(f.moe.process.state, 'running');
  f.resumeStatus();
  assert.ok(await until(() => f.events.at(-1).stopped));
  assert.equal((await f.moe.getState()).server.processAlive, false);
  assert.equal(f.events.filter(event => !event.stopped).length, 1);
  assert.equal((await relayStatus(f.bob.identity, f.peer)).owner, f.bob.identity.fingerprint);
});

test('a PC that was offline when its server finished loading is seen as the host once it is back', async t => {
  const f = await split(t, { taken: false });
  assert.equal((await relayStatus(f.bob.identity, f.peer)).hosting, null);
  f.back();
  assert.ok(await until(async () => (await relayStatus(f.bob.identity, f.peer)).hosting), 'the group sees it hosting');
  await assert.rejects(f.bob.startGroup(f.peer.fingerprint, true), /is hosting right now/);
  assert.equal(f.moe.process.state, 'running'); assert.equal(f.events.length, 0); await f.moe.stopServer();
});
