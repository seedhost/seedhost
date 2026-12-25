// Rust servers do what Minecraft servers do: friends take turns hosting one in a group, and it can stop when empty.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { promisify } from 'node:util';
import { SeedHostApplication } from '../dist/src/core/application.js';
import { createIdentity } from '../dist/src/core/peer-transport.js';
import { RelayNode } from '../dist/src/core/relay.js';

const windows = process.platform === 'win32';
/** A stand-in for RustDedicated: takes any arguments, says it is up, and ends once a file named "quit" appears. */
async function standIn(dir) {
  const file = path.join(dir, windows ? 'stand-in.exe' : 'stand-in');
  if (!windows) {
    await writeFile(file, "#!/bin/sh\necho 'Server startup complete'\nwhile [ ! -e quit ]; do sleep 0.05; done\nrm -f quit\necho 'Saving complete'\necho '[Raknet] Server Shutting Down (quit)'\n");
    await chmod(file, 0o755);
    return file;
  }
  const source = path.join(dir, 'stand-in.cs');
  await writeFile(source, `using System; using System.IO; using System.Threading;
class StandIn { static int Main() { Console.WriteLine("Server startup complete"); while (!File.Exists("quit")) Thread.Sleep(50);
  Thread.Sleep(50); File.Delete("quit");
  Console.WriteLine("Saving complete"); Console.WriteLine("[Raknet] Server Shutting Down (quit)"); return -1; } }`);
  await promisify(execFile)(path.join(process.env.SystemRoot ?? 'C:/Windows', 'Microsoft.NET/Framework/v4.0.30319/csc.exe'), ['/nologo', `/out:${file}`, source], { windowsHide: true, timeout: 60_000 });
  return file;
}

/** A stand-in for SteamCMD that installs the stand-in server. */
async function steamWith(dir) {
  const steam = path.join(dir, 'steam.mjs'), name = windows ? 'RustDedicated.exe' : 'RustDedicated';
  await writeFile(steam, `import { copyFileSync, mkdirSync, chmodSync } from 'node:fs'; import path from 'node:path';
    const target = process.argv[process.argv.indexOf('+force_install_dir') + 1]; mkdirSync(target, { recursive: true });
    copyFileSync(${JSON.stringify(await standIn(dir))}, path.join(target, ${JSON.stringify(name)})); chmodSync(path.join(target, ${JSON.stringify(name)}), 0o755);`);
  return steam;
}

/** The control connection to a stand-in running in `folder()`. */
const console_ = (folder, players = () => '[]') => () => {
  const listeners = new Map(), fire = (event, value = {}) => { for (const fn of [...(listeners.get(event) ?? [])]) fn(value); };
  let readyState = 0;
  setImmediate(() => { readyState = 1; fire('open'); });
  return {
    get readyState() { return readyState; },
    send(raw) {
      const { Identifier, Message } = JSON.parse(raw);
      if (Message === 'quit') void writeFile(path.join(folder(), 'quit'), '');
      queueMicrotask(() => fire('message', { data: JSON.stringify({ Identifier, Message: Message === 'playerlist' ? players() : 'ok' }) }));
    },
    close() { if (readyState === 3) return; readyState = 3; fire('close'); },
    addEventListener(event, fn) { if (!listeners.has(event)) listeners.set(event, new Set()); listeners.get(event).add(fn); },
    removeEventListener(event, fn) { listeners.get(event)?.delete(fn); },
  };
};

test('friends take turns hosting a Rust world', { timeout: 180_000 }, async t => {
  assert.ok(process.env.TMPDIR, 'disposable scratch TMPDIR required');
  const dir = await mkdtemp(path.join(process.env.TMPDIR, 'rust-turns-'));
  const steam = await steamWith(dir);
  const relayId = await createIdentity(), relay = new RelayNode(path.join(dir, 'relay'), relayId), apps = [];
  // Another program on the port Minecraft would use must not matter to Rust.
  const busy = net.createServer(); await new Promise(resolve => busy.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    for (const app of apps) { await app.process?.forceStop?.().catch(() => undefined); await app.close().catch(() => undefined); }
    await relay.close(); await new Promise(resolve => busy.close(resolve));
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });
  await relay.open();
  await relay.listen({ host: '127.0.0.1', port: 0 });
  const pc = async label => {
    let app;
    app = new SeedHostApplication(path.join(dir, label), await createIdentity(), {
      rustInstaller: { steamCmdExecutable: steam, platform: process.platform }, groupHandbackCheckMs: 60_000,
      rustRconSocketFactory: console_(() => app.activeServer().serverDir),
    });
    await app.open(); apps.push(app);
    return app;
  };
  const invite = async () => (await relay.createInvite({ advertise: { host: '127.0.0.1', port: relay.endpoint.port } })).code;
  const world = async app => (await app.getState()).server;
  const save = async app => path.join((await world(app)).serverDir, 'server', 'seedhost', 'proceduralmap.1000.7.291.sav');

  const ann = await pc('ann');
  const { serverId, config } = await ann.createRustServer({ name: 'Our Rust', seed: 7, worldSize: 1000 });
  assert.equal(config.identity, 'seedhost');
  await writeFile(await save(ann), 'base by ann');
  await writeFile(path.join((await world(ann)).serverDir, 'server.properties'), `server-ip=127.0.0.1\nserver-port=${busy.address().port}\n`);
  await ann.createSnapshot();
  await ann.joinHostingGroup({ code: await invite(), name: 'Ann', serverId, parkOnStop: true });
  await ann.parkAtRelay();

  await ann.startGroup(relayId.fingerprint, true);
  assert.equal((await world(ann)).state, 'running');
  await writeFile(await save(ann), 'tower by ann');
  await ann.stopServer();

  const bob = await pc('bob');
  await bob.joinHostingGroup({ code: await invite(), name: 'Bob', serverId: null });
  // Bob's PC has no Rust files yet: it says so, and the world stays free for everyone.
  await assert.rejects(bob.startGroup(relayId.fingerprint, true), /Rust .*(?:not installed|download).*world went back to the group/is);
  await bob.updateRustServer((await world(bob)).id);
  await bob.startGroup(relayId.fingerprint, true);
  assert.equal((await world(bob)).state, 'running');
  assert.equal(await readFile(await save(bob), 'utf8'), 'tower by ann');
  await writeFile(await save(bob), 'walls by bob');
  await bob.stopServer();

  await ann.startGroup(relayId.fingerprint, true);
  assert.equal(await readFile(await save(ann), 'utf8'), 'walls by bob');
  await ann.stopServer();
});

test('a Rust server stops when empty, and only when its player list says so', { timeout: 120_000 }, async t => {
  assert.ok(process.env.TMPDIR, 'disposable scratch TMPDIR required');
  const dir = await mkdtemp(path.join(process.env.TMPDIR, 'rust-empty-'));
  const steam = await steamWith(dir);
  let players = JSON.stringify([{ SteamID: '76561198000000099', DisplayName: 'Rusty' }]), app;
  app = new SeedHostApplication(path.join(dir, 'app'), await createIdentity(), {
    rustInstaller: { steamCmdExecutable: steam, platform: process.platform }, rustRconSocketFactory: console_(() => app.activeServer().serverDir, () => players),
  });
  t.after(async () => { await app.process?.forceStop?.().catch(() => undefined); await app.close().catch(() => undefined); await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); });
  await app.open();
  const { serverId } = await app.createRustServer({ name: 'Quiet Rust', seed: 7, worldSize: 1000 });
  await app.saveServerSchedule(serverId, { name: 'Stop when empty', action: 'idle', intervalMinutes: 5, enabled: true });
  await app.startServer(true);
  const start = Date.now(), minute = 60_000, state = async () => (await app.getState()).server.state;
  const look = async at => { await app.tickServerSchedules(start + at * minute); return state(); };
  assert.equal(await look(1), 'running');
  assert.equal(await look(10), 'running', 'someone is playing');
  players = 'the player list is not ready';
  assert.equal(await look(20), 'running');
  assert.equal(await look(30), 'running', 'an unreadable list is not an empty server');
  players = '[]';
  assert.equal(await look(40), 'running', 'just became empty');
  assert.equal(await look(46), 'offline');
});
