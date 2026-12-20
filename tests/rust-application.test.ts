import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { SeedHostApplication } from '../src/core/application.js';
import { createIdentity } from '../src/core/peer-transport.js';
import { RelayNode } from '../src/core/relay.js';
import { writeZip } from '../src/core/zip.js';
import type { RustRconSocketLike } from '../src/core/rust-rcon.js';
import { loadManifest } from '../src/core/snapshots.js';

async function makeTempDir(prefix: string): Promise<string> {
  const base = process.env.TMPDIR || path.join(os.tmpdir(), 'seedhost-test-scratch');
  await mkdir(base, { recursive: true });
  return mkdtemp(path.join(base, prefix));
}

function makeFakeRconFactory(onCommand?: (cmd: string) => void) {
  return (_url: string): RustRconSocketLike => {
    const listeners = new Map<string, Set<(ev: any) => void>>();
    let openState = 0;
    return {
      get readyState() { return openState; },
      send(raw: string) {
        const msg = JSON.parse(raw);
        onCommand?.(msg.Message);
        let reply = 'ok';
        if (msg.Message === 'status') {
          reply = 'hostname: Rust Squad\nversion : 2540\nmap     : Procedural Map\nplayers : 1 (50 max)\n30 fps\n50000 entities';
        } else if (msg.Message === 'playerlist') {
          reply = JSON.stringify([
            { SteamID: '76561198000000099', DisplayName: 'Rusty', Address: '10.0.0.2:1234', Ping: 21, ConnectedSeconds: 120, ViolationLevel: 0, Health: 100 },
          ]);
        }
        queueMicrotask(() => {
          for (const fn of listeners.get('message') ?? []) {
            fn({ data: JSON.stringify({ Identifier: msg.Identifier, Message: reply, Type: 'Generic' }) });
          }
        });
      },
      close() {
        openState = 3;
        for (const fn of listeners.get('close') ?? []) fn({});
      },
      addEventListener(event, fn) {
        if (!listeners.has(event)) listeners.set(event, new Set());
        listeners.get(event)!.add(fn);
        if (event === 'open') {
          queueMicrotask(() => { openState = 1; fn({}); });
        }
      },
      removeEventListener(event, fn) { listeners.get(event)?.delete(fn); },
    };
  };
}

test('Application supports full Rust server lifecycle: create, Oxide toggle, plugins, wipe, restore keeping binaries, WebRCON start/stop', async () => {
  const dir = await makeTempDir('rust-app-');
  const appRoot = path.join(dir, 'profile');
  const zipDir = path.join(dir, 'zips');
  await mkdir(zipDir, { recursive: true });

  const oxideZip = path.join(zipDir, 'Oxide.Rust.zip');
  await writeZip(oxideZip, [
    { name: 'RustDedicated_Data/Managed/Oxide.Core.dll', data: Buffer.from('OXIDE-TEST-DLL') },
  ]);
  const oxideBytes = await readFile(oxideZip);

  const httpServer = createServer((req, res) => {
    if (req.url === '/oxide/releases/latest') {
      const port = (httpServer.address() as { port: number }).port;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        tag_name: '2.0.7000',
        assets: [{ name: 'Oxide.Rust.zip', browser_download_url: `http://127.0.0.1:${port}/Oxide.Rust.zip` }],
      }));
      return;
    }
    if (req.url === '/Oxide.Rust.zip') {
      res.writeHead(200, { 'content-type': 'application/zip' });
      res.end(oxideBytes);
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${(httpServer.address() as { port: number }).port}`;

  // Fake steamcmd that writes a real runnable node script / fake binary marker + giant bundle file
  const fakeSteamCmd = path.join(dir, 'fake-steamcmd.mjs');
  await writeFile(fakeSteamCmd, `
    import { mkdirSync, writeFileSync } from 'node:fs';
    import path from 'node:path';
    const idx = process.argv.indexOf('+force_install_dir');
    const target = process.argv[idx + 1];
    mkdirSync(path.join(target, 'Bundles'), { recursive: true });
    writeFileSync(path.join(target, 'Bundles', 'huge.bundle'), 'BIG-BINARY-ASSET');
    writeFileSync(path.join(target, 'RustDedicated.exe'), 'FAKE-RUST-EXE');
  `);

  const rconCommands: string[] = [];
  const identity = await createIdentity();
  const app = new SeedHostApplication(appRoot, identity, {
    rustInstaller: { origin, steamCmdExecutable: fakeSteamCmd, platform: 'win32' },
    rustRconSocketFactory: makeFakeRconFactory((cmd) => rconCommands.push(cmd)),
  });

  try {
    await app.open();
    const created = await app.createRustServer({
      name: 'Rust Squad',
      worldSize: 3500,
      seed: 424242,
      maxPlayers: 60,
      modFramework: 'vanilla',
    });
    assert.equal(created.config.seed, 424242);
    assert.equal(created.config.modFramework, 'vanilla');

    const state = await app.getState();
    assert.equal(state.server?.game, 'rust');
    assert.equal(state.server?.rust?.runtimeInstalled, true);
    assert.equal(state.servers[0]?.game, 'rust');

    // Snapshot MUST exclude RustDedicated.exe and Bundles/huge.bundle
    const manifest = await loadManifest(state.server!.storeDir, state.server!.snapshotId);
    assert.equal(manifest.files.some((f) => f.path.includes('Bundles')), false);
    assert.equal(manifest.files.some((f) => f.path.includes('RustDedicated.exe')), false);
    assert.equal(manifest.files.some((f) => f.path === 'seedhost-rust.json'), true);

    // Enable Oxide & install a plugin
    const oxideRes = await app.setRustModFramework(created.serverId, 'oxide');
    assert.equal(oxideRes.modFramework, 'oxide');
    assert.equal(oxideRes.oxide?.version, '2.0.7000');

    await app.installRustPlugin(created.serverId, { filename: 'GatherRate.cs', code: 'class GatherRate {}' });
    await app.writeRustPluginConfig(created.serverId, 'GatherRate', '{"Rate": 2}');
    const plugins = await app.listRustPlugins(created.serverId);
    assert.equal(plugins.length, 1);
    assert.equal(plugins[0]!.hasConfig, true);

    // Create map & blueprint files, then run Map Wipe (keep blueprints)
    const idDir = path.join(state.server!.serverDir, 'server', created.config.identity);
    await writeFile(path.join(idDir, 'proceduralmap.3500.424242.250.sav'), 'OLD-SAVE');
    await writeFile(path.join(idDir, 'player.blueprints.5.db'), 'MY-BLUEPRINTS');

    const wipe = await app.wipeRustServer(created.serverId, { mode: 'map', seed: 999999 });
    assert.deepEqual(wipe.preservedBlueprintFiles, ['player.blueprints.5.db']);
    assert.equal(wipe.config.seed, 999999);

    // Restore pre-wipe safety snapshot: saves come back AND SteamCMD huge.bundle stays untouched!
    await app.restoreSnapshot(wipe.safetySnapshotId);
    const restoredSave = await readFile(path.join(idDir, 'proceduralmap.3500.424242.250.sav'), 'utf8');
    assert.equal(restoredSave, 'OLD-SAVE');
    const keptBinary = await readFile(path.join(state.server!.serverDir, 'Bundles', 'huge.bundle'), 'utf8');
    assert.equal(keptBinary, 'BIG-BINARY-ASSET');

    await app.close();

    // Verify ServerProcess WebRCON start, live commands, player admin, and clean server.save + quit stop!
    const { ServerProcess } = await import('../src/core/launcher.js');
    const stopMarker = path.join(dir, 'quit.marker');
    const fakeRustScript = path.join(dir, 'fake-rust-server.mjs');
    await writeFile(fakeRustScript, `
      import { existsSync } from 'node:fs';
      console.log('Booting +rcon.password supersecretpass123');
      console.log('Server startup complete');
      const iv = setInterval(() => {
        if (existsSync(${JSON.stringify(stopMarker)})) { clearInterval(iv); process.exit(0); }
      }, 20);
    `);
    const lines: string[] = [];
    const proc = new ServerProcess({
      executable: process.execPath,
      args: [fakeRustScript],
      cwd: dir,
      readyPatterns: ['Server startup complete'],
      rustRcon: {
        port: 28016,
        password: 'supersecretpass123',
        pollMs: 25,
        socketFactory: makeFakeRconFactory((cmd) => {
          rconCommands.push(cmd);
          if (cmd === 'quit') void writeFile(stopMarker, 'quit');
        }),
      },
    });
    try {
      proc.on('line', (l: string) => lines.push(l));
      await proc.start();
      assert.equal(proc.state, 'running');
      // Wait briefly for child stdout flush (fake WebRCON may report ready before stdout arrives)
      for (let i = 0; i < 60 && !lines.some((l) => l.includes('[REDACTED]')); i++) {
        await new Promise((r) => setTimeout(r, 25));
      }
      // Verify RCON password was redacted from console lines!
      assert.equal(lines.some((l) => l.includes('supersecretpass123')), false);
      assert.ok(lines.some((l) => l.includes('[REDACTED]')));

      // Wait briefly for WebRCON connect
      for (let i = 0; i < 40 && !proc.rcon?.isConnected; i++) {
        await new Promise((r) => setTimeout(r, 15));
      }
      assert.equal(proc.rcon?.isConnected, true);
      const livePlayers = await proc.rcon!.playerList();
      assert.equal(livePlayers.length, 1);
      assert.equal(livePlayers[0]!.displayName, 'Rusty');
      proc.sendCommand('say "Hello Rust"');
      await proc.stop();
      assert.equal(proc.state, 'offline');
      assert.ok(rconCommands.includes('server.save'));
      assert.ok(rconCommands.includes('quit'));
    } finally {
      if (proc.pid !== undefined) await proc.forceStop().catch(() => undefined);
    }
  } finally {
    await app.close().catch(() => undefined);
    httpServer.closeAllConnections();
    httpServer.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => undefined);
  }
});

test('Rust Hosting Group handoff transfers only compact saves/cfg/oxide (never SteamCMD binaries) and preserves game:rust on claim', async () => {
  const dir = await makeTempDir('rust-group-');
  const relayDir = path.join(dir, 'relay');
  const hostADir = path.join(dir, 'host-a');
  const hostBDir = path.join(dir, 'host-b');

  const fakeSteamCmd = path.join(dir, 'fake-steamcmd.mjs');
  await writeFile(fakeSteamCmd, `
    import { mkdirSync, writeFileSync } from 'node:fs';
    import path from 'node:path';
    const idx = process.argv.indexOf('+force_install_dir');
    const target = process.argv[idx + 1];
    mkdirSync(path.join(target, 'Bundles'), { recursive: true });
    writeFileSync(path.join(target, 'Bundles', 'huge.bundle'), '10GB-BINARY-PLACEHOLDER');
    writeFileSync(path.join(target, 'RustDedicated.exe'), 'RUST-EXE');
  `);

  const relayId = await createIdentity();
  const hostAId = await createIdentity();
  const hostBId = await createIdentity();
  const relay = new RelayNode(relayDir, relayId);
  const hostA = new SeedHostApplication(hostADir, hostAId, {
    rustInstaller: { steamCmdExecutable: fakeSteamCmd, platform: 'win32' },
  });
  const hostB = new SeedHostApplication(hostBDir, hostBId, {
    rustInstaller: { steamCmdExecutable: fakeSteamCmd, platform: 'win32' },
  });

  try {
    await relay.open();
    await relay.listen({ host: '127.0.0.1', port: 0 });
    const relayPort = relay.endpoint!.port;
    const invA = await relay.createInvite({ advertise: { host: '127.0.0.1', port: relayPort } });
    const invB = await relay.createInvite({ advertise: { host: '127.0.0.1', port: relayPort } });

    await hostA.open();
    await hostB.open();

    const created = await hostA.createRustServer({
      name: 'Shared Rust Wipe',
      seed: 77777,
      worldSize: 3000,
    });
    const stateA = await hostA.getState();
    const idDirA = path.join(stateA.server!.serverDir, 'server', created.config.identity);
    await writeFile(path.join(idDirA, 'proceduralmap.3000.77777.250.sav'), 'SQUAD-BASE-SAVE');
    await writeFile(path.join(idDirA, 'player.blueprints.5.db'), 'SQUAD-BPS');
    await hostA.createSnapshot();

    // Host A joins the relay group attached to this Rust server and parks the Rust world
    await hostA.joinHostingGroup({ code: invA.code, name: 'Host A', serverId: created.serverId, parkOnStop: true });
    await hostA.parkAtRelay();

    // Host B joins the relay group (no local copy yet) and claims the Rust world into a brand-new library entry
    await hostB.joinHostingGroup({ code: invB.code, name: 'Host B', serverId: null });
    await hostB.claimPendingGroup(relayId.fingerprint);

    const stateB = await hostB.getState();
    assert.equal(stateB.server?.game, 'rust');
    assert.equal(stateB.server?.rust?.config?.seed, 77777);
    assert.equal(stateB.server?.rust?.runtimeInstalled, false); // Binaries were NOT sent over the network!
    const claimedSave = await readFile(path.join(stateB.server!.serverDir, 'server', created.config.identity, 'proceduralmap.3000.77777.250.sav'), 'utf8');
    assert.equal(claimedSave, 'SQUAD-BASE-SAVE');
    const claimedBps = await readFile(path.join(stateB.server!.serverDir, 'server', created.config.identity, 'player.blueprints.5.db'), 'utf8');
    assert.equal(claimedBps, 'SQUAD-BPS');

    // Host B installs local Rust binaries via SteamCMD without losing the claimed saves
    await hostB.updateRustServer(stateB.server!.id);
    const stateBAfter = await hostB.getState();
    assert.equal(stateBAfter.server?.rust?.runtimeInstalled, true);
    const saveStillThere = await readFile(path.join(stateB.server!.serverDir, 'server', created.config.identity, 'proceduralmap.3000.77777.250.sav'), 'utf8');
    assert.equal(saveStillThere, 'SQUAD-BASE-SAVE');
  } finally {
    await hostA.close().catch(() => undefined);
    await hostB.close().catch(() => undefined);
    await relay.close().catch(() => undefined);
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => undefined);
  }
});

// A real RustDedicated.exe on Windows logs "Saving complete" and "[Raknet] Server Shutting Down (quit)" after a
// WebRCON quit, then exits with code -1 (4294967295). Found by the first real Rust run; the fixtures exited 0.
async function rustQuitFixture(savesFirst: boolean) {
  const { ServerProcess } = await import('../src/core/launcher.js');
  const dir = await mkdtemp(path.join(process.env.TMPDIR || os.tmpdir(), 'rust-quit-'));
  const marker = path.join(dir, 'quit.marker');
  const script = path.join(dir, 'real-like-rust.mjs');
  await writeFile(script, `
    import { existsSync } from 'node:fs';
    console.log('Server startup complete');
    const iv = setInterval(() => {
      if (!existsSync(${JSON.stringify(marker)})) return;
      clearInterval(iv);
      ${savesFirst ? "console.log('Saved 686 ents, cache(0.01), write(0.01), disk(0.01), navmesh(0.01).'); console.log('Saving complete'); console.log('Config Saved'); console.log('[Raknet] Server Shutting Down (quit)');" : "console.log('NullReferenceException: Object reference not set to an instance of an object');"}
      setTimeout(() => process.exit(-1), 50);
    }, 20);
  `);
  const proc = new ServerProcess({
    executable: process.execPath, args: [script], cwd: dir, readyPatterns: ['Server startup complete'],
    rustRcon: { port: 28016, password: 'supersecretpass123', pollMs: 25,
      socketFactory: makeFakeRconFactory((cmd) => { if (cmd === 'quit') void writeFile(marker, 'quit'); }) },
  });
  await proc.start();
  for (let i = 0; i < 40 && !proc.rcon?.isConnected; i++) await new Promise((r) => setTimeout(r, 15));
  return { proc, cleanup: () => rm(dir, { recursive: true, force: true }) };
}

test('a real Rust quit (saved, then exit code -1 on Windows) is a clean stop', async () => {
  const { proc, cleanup } = await rustQuitFixture(true);
  try {
    await proc.stop();
    assert.equal(proc.state, 'offline');
  } finally { await cleanup(); }
});

test('a Rust exit with code -1 and no confirmed save is still reported as unconfirmed', async () => {
  const { proc, cleanup } = await rustQuitFixture(false);
  try {
    await assert.rejects(proc.stop(), /save completion is unconfirmed/);
    assert.equal(proc.state, 'failed');
  } finally { await cleanup(); }
});
