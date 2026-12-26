import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  buildRustLaunchArgs,
  defaultRustConfig,
  readRustConfig,
  redactRustConfigForUi,
  sanitizeRustLogLine,
  validateRustConfig,
  writeRustConfig,
} from '../src/core/rust-config.js';
import { isRustSnapshotExcludedPath, isRustSnapshotIncludedPath } from '../src/core/rust-snapshots.js';
import { RustWebRconClient, type RustRconSocketLike } from '../src/core/rust-rcon.js';
import { wipeRustServer } from '../src/core/rust-wipe.js';
import {
  installRustPluginFromFile,
  installRustPluginFromSource,
  listRustPlugins,
  readRustPluginConfig,
  removeRustPlugin,
  setRustPluginEnabled,
  writeRustPluginConfig,
} from '../src/core/rust-plugins.js';
import {
  installOrUpdateOxide,
  installOrUpdateRustServer,
  parseSteamCmdProgressLine,
  readOxideMetadata,
  readRustRuntimeMetadata,
  removeOxideToVanilla,
} from '../src/core/rust-steamcmd.js';
import { ensureRustTunnel, removeRustTunnels, rustConnectCommand } from '../src/core/rust-tunnel.js';
import { writeZip } from '../src/core/zip.js';
import { createSnapshot } from '../src/core/snapshots.js';

async function makeTempDir(prefix: string): Promise<string> {
  const base = process.env.TMPDIR || path.join(os.tmpdir(), 'seedhost-test-scratch');
  await mkdir(base, { recursive: true });
  return mkdtemp(path.join(base, prefix));
}

test('Rust config validation, launch args, server.cfg persistence, and RCON redaction', async () => {
  const dir = await makeTempDir('rust-cfg-');
  try {
    const cfg = defaultRustConfig({
      hostname: 'My Rust Squad',
      worldSize: 4000,
      seed: 133742,
      maxPlayers: 80,
      modFramework: 'oxide',
      pve: true,
      tags: 'monthly,modded',
    });
    await writeRustConfig(dir, cfg);
    const loaded = await readRustConfig(dir);
    assert.deepEqual(loaded, cfg);

    const serverCfg = await readFile(path.join(dir, 'server', cfg.identity, 'cfg', 'server.cfg'), 'utf8');
    assert.match(serverCfg, /server\.hostname "My Rust Squad"/);
    assert.match(serverCfg, /server\.seed 133742/);
    assert.match(serverCfg, /server\.pve true/);

    const args = buildRustLaunchArgs(cfg);
    assert.ok(args.includes('-batchmode'));
    assert.ok(args.includes('+rcon.web'));
    assert.equal(args[args.indexOf('+rcon.ip') + 1], '127.0.0.1');
    assert.equal(args[args.indexOf('+rcon.password') + 1], cfg.rconPassword);

    const uiCfg = redactRustConfigForUi(cfg);
    assert.equal('rconPassword' in uiCfg, false);
    assert.equal(uiCfg.hasRconPassword, true);

    const scrubbed = sanitizeRustLogLine(`Boot +rcon.password ${cfg.rconPassword} ready`, cfg.rconPassword);
    assert.equal(scrubbed.includes(cfg.rconPassword), false);
    assert.match(scrubbed, /\[REDACTED\]/);

    assert.throws(() => validateRustConfig({ ...cfg, port: cfg.rconPort }), /RCON port must be distinct/);
    assert.throws(() => validateRustConfig({ ...cfg, worldSize: 9000 }), /1000 to 6000/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('Rust snapshots include ONLY portable saves, blueprints, cfg, and oxide — never 10GB SteamCMD binaries', async () => {
  const dir = await makeTempDir('rust-snap-');
  const serverDir = path.join(dir, 'srv');
  const storeDir = path.join(dir, 'store');
  try {
    const cfg = defaultRustConfig({ identity: 'squad1' });
    await writeRustConfig(serverDir, cfg);
    await mkdir(path.join(serverDir, 'server', 'squad1'), { recursive: true });
    await writeFile(path.join(serverDir, 'server', 'squad1', 'proceduralmap.3500.12345.250.sav'), 'SAVE-BYTES');
    await writeFile(path.join(serverDir, 'server', 'squad1', 'player.blueprints.5.db'), 'BP-BYTES');
    await mkdir(path.join(serverDir, 'oxide', 'plugins'), { recursive: true });
    await writeFile(path.join(serverDir, 'oxide', 'plugins', 'GatherManager.cs'), 'class GatherManager {}');
    // Massive binary files that MUST be excluded
    await writeFile(path.join(serverDir, 'RustDedicated.exe'), 'FAKE-EXE');
    await mkdir(path.join(serverDir, 'Bundles'), { recursive: true });
    await writeFile(path.join(serverDir, 'Bundles', 'shared.bundle'), 'HUGE-BUNDLE');
    await mkdir(path.join(serverDir, 'RustDedicated_Data', 'Managed'), { recursive: true });
    await writeFile(path.join(serverDir, 'RustDedicated_Data', 'Managed', 'Assembly-CSharp.dll'), 'DLL');

    assert.equal(isRustSnapshotIncludedPath('server/squad1/player.blueprints.5.db', 100, 'squad1'), true);
    assert.equal(isRustSnapshotIncludedPath('oxide/plugins/GatherManager.cs', 50, 'squad1'), true);
    assert.equal(isRustSnapshotIncludedPath('Bundles/shared.bundle', 50, 'squad1'), false);
    assert.equal(isRustSnapshotIncludedPath('RustDedicated.exe', 50, 'squad1'), false);

    const manifest = await createSnapshot(serverDir, storeDir, null, {
      exclude: (rel, size) => isRustSnapshotExcludedPath(rel, size, 'squad1'),
    });
    const paths = manifest.files.map((f) => f.path).sort();
    assert.deepEqual(paths, [
      'oxide/plugins/GatherManager.cs',
      'seedhost-rust.json',
      'server/squad1/cfg/server.cfg',
      'server/squad1/player.blueprints.5.db',
      'server/squad1/proceduralmap.3500.12345.250.sav',
    ]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('Rust WebRCON client connects on loopback, exchanges commands, parses status & players, and streams logs', async () => {
  const sent: Array<{ Identifier: number; Message: string; Name: string }> = [];
  const listeners = new Map<string, Set<(ev: any) => void>>();
  let openState = 0;

  const fakeSocket: RustRconSocketLike = {
    get readyState() { return openState; },
    send(raw: string) {
      const msg = JSON.parse(raw);
      sent.push(msg);
      let reply = 'ok';
      if (msg.Message === 'status') {
        reply = 'hostname: My Rust Squad\nversion : 2540 secure\nmap     : Procedural Map\nplayers : 2 (50 max)\n30 fps\n142310 entities';
      } else if (msg.Message === 'playerlist') {
        reply = JSON.stringify([
          { SteamID: '76561198000000001', DisplayName: 'Alice', Address: '1.2.3.4:51234', Ping: 32, ConnectedSeconds: 420, ViolationLevel: 0, Health: 95 },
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
        queueMicrotask(() => {
          openState = 1;
          fn({});
        });
      }
    },
    removeEventListener(event, fn) {
      listeners.get(event)?.delete(fn);
    },
  };

  assert.throws(() => new RustWebRconClient({ host: '192.168.1.50', port: 28016, password: 'secretpassword123' }), /loopback/);

  const client = new RustWebRconClient({
    port: 28016,
    password: 'secretpassword123',
    socketFactory: () => fakeSocket,
  });

  const logs: string[] = [];
  client.on('log', (entry) => logs.push(entry.message));

  await client.connect();
  assert.equal(client.isConnected, true);

  // Unsolicited server log broadcast
  for (const fn of listeners.get('message') ?? []) {
    fn({ data: JSON.stringify({ Identifier: 0, Message: 'Server startup complete', Type: 'Generic' }) });
  }
  assert.deepEqual(logs, ['Server startup complete']);

  const status = await client.status();
  assert.equal(status.hostname, 'My Rust Squad');
  assert.equal(status.playersOnline, 2);
  assert.equal(status.maxPlayers, 50);
  assert.equal(status.fps, 30);
  assert.equal(status.entities, 142310);

  const players = await client.playerList();
  assert.equal(players.length, 1);
  assert.equal(players[0]!.displayName, 'Alice');
  assert.equal(players[0]!.steamId, '76561198000000001');

  await client.say('Restarting in 1 minute');
  await client.ban('76561198000000001', 'Alice', 'Cheating');
  await client.quit();
  assert.ok(sent.some((m) => m.Message === 'server.save'));
  assert.ok(sent.some((m) => m.Message === 'quit'));
  client.close();
});

test('Rust wipe supports Map Wipe (keep blueprints) and Full Wipe (remove blueprints, keep cfg & oxide)', async () => {
  const dir = await makeTempDir('rust-wipe-');
  try {
    const cfg = defaultRustConfig({ identity: 'wipe1', seed: 1001, worldSize: 3500 });
    await writeRustConfig(dir, cfg);
    const idDir = path.join(dir, 'server', 'wipe1');
    await writeFile(path.join(idDir, 'proceduralmap.3500.1001.250.map'), 'MAP');
    await writeFile(path.join(idDir, 'proceduralmap.3500.1001.250.sav'), 'SAV');
    await writeFile(path.join(idDir, 'sv.files.250.db'), 'SVDB');
    await writeFile(path.join(idDir, 'player.blueprints.5.db'), 'BPDB');

    const mapWipe = await wipeRustServer({ serverDir: dir, mode: 'map', seed: 2026, worldSize: 4000 });
    assert.deepEqual(mapWipe.removedFiles, [
      'proceduralmap.3500.1001.250.map',
      'proceduralmap.3500.1001.250.sav',
      'sv.files.250.db',
    ]);
    assert.deepEqual(mapWipe.preservedBlueprintFiles, ['player.blueprints.5.db']);
    assert.equal(mapWipe.config.seed, 2026);
    assert.equal(mapWipe.config.worldSize, 4000);

    // Re-create map and run full wipe
    await writeFile(path.join(idDir, 'proceduralmap.4000.2026.250.sav'), 'SAV2');
    const fullWipe = await wipeRustServer({ serverDir: dir, mode: 'full', seed: 'random' });
    assert.ok(fullWipe.removedFiles.includes('player.blueprints.5.db'));
    assert.ok(fullWipe.removedFiles.includes('proceduralmap.4000.2026.250.sav'));
    assert.equal(fullWipe.preservedBlueprintFiles.length, 0);
    // server.cfg must still exist
    const cfgText = await readFile(path.join(idDir, 'cfg', 'server.cfg'), 'utf8');
    assert.match(cfgText, /server\.worldsize 4000/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('Rust Oxide plugin manager installs, toggles, edits JSON config, and removes .cs plugins safely', async () => {
  const dir = await makeTempDir('rust-plugins-');
  const srv = path.join(dir, 'srv');
  try {
    await mkdir(srv, { recursive: true });
    const srcFile = path.join(dir, 'StackSizeController.cs');
    await writeFile(srcFile, 'namespace Oxide.Plugins { class StackSizeController {} }');

    const installed = await installRustPluginFromFile(srv, srcFile);
    assert.equal(installed.name, 'StackSizeController');
    assert.equal(installed.enabled, true);

    await installRustPluginFromSource(srv, 'QuickSmelt', 'namespace Oxide.Plugins { class QuickSmelt {} }');
    await writeRustPluginConfig(srv, 'QuickSmelt', '{"Multiplier": 2}');
    const cfgRaw = await readRustPluginConfig(srv, 'QuickSmelt');
    assert.equal(JSON.parse(cfgRaw!).Multiplier, 2);

    const disabled = await setRustPluginEnabled(srv, 'QuickSmelt', false);
    assert.equal(disabled.enabled, false);
    assert.equal(disabled.hasConfig, true);

    const listed = await listRustPlugins(srv);
    assert.equal(listed.length, 2);
    assert.equal(listed.find((p) => p.name === 'QuickSmelt')?.enabled, false);

    const removed = await removeRustPlugin(srv, 'QuickSmelt');
    assert.equal(removed.removed, true);
    assert.equal((await listRustPlugins(srv)).length, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('SteamCMD installer, progress parser, and Oxide.Rust install/vanilla revert work end-to-end against loopback server', async () => {
  const parsed = parseSteamCmdProgressLine('Update state (0x61) downloading, progress: 67.84 (1000 / 1500)');
  assert.deepEqual(parsed, { phase: 'rust-download', percent: 68, detail: 'SteamCMD downloading: 68%' });

  const dir = await makeTempDir('rust-steamcmd-');
  const srv = path.join(dir, 'rust-server');
  const steamDir = path.join(dir, 'steamcmd');
  const zipDir = path.join(dir, 'zips');
  await mkdir(zipDir, { recursive: true });
  const oxideZipPath = path.join(zipDir, 'Oxide.Rust.zip');
  await writeZip(oxideZipPath, [
    { name: 'RustDedicated_Data/Managed/Oxide.Core.dll', data: Buffer.from('OXIDE-DLL') },
  ]);
  const oxideZipBytes = await readFile(oxideZipPath);

  const server = createServer((req, res) => {
    if (req.url === '/oxide/releases/latest') {
      const port = (server.address() as { port: number }).port;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        tag_name: '2.0.6400',
        assets: [{ name: 'Oxide.Rust.zip', browser_download_url: `http://127.0.0.1:${port}/downloads/Oxide.Rust.zip` }],
      }));
      return;
    }
    if (req.url === '/downloads/Oxide.Rust.zip') {
      res.writeHead(200, { 'content-type': 'application/zip' });
      res.end(oxideZipBytes);
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

  try {
    // Fake SteamCMD script that writes RustDedicated.exe and emits progress
    const fakeSteamCmd = path.join(dir, 'fake-steamcmd.mjs');
    await writeFile(fakeSteamCmd, `
      import { mkdirSync, writeFileSync } from 'node:fs';
      import path from 'node:path';
      const idx = process.argv.indexOf('+force_install_dir');
      const target = process.argv[idx + 1];
      console.log('Update state (0x61) downloading, progress: 50.00 (50 / 100)');
      console.log('Update state (0x81) verifying update, progress: 100.00 (100 / 100)');
      mkdirSync(target, { recursive: true });
      writeFileSync(path.join(target, 'RustDedicated.exe'), 'RUST-BINARY');
    `);

    const phases: string[] = [];
    const runtime = await installOrUpdateRustServer({
      serverDir: srv,
      steamCmdDir: steamDir,
      onProgress: (p) => phases.push(p.phase),
      testOnly: { steamCmdExecutable: fakeSteamCmd, platform: 'win32' },
    });
    assert.equal(runtime.appId, '258550');
    assert.ok(phases.includes('rust-download'));
    assert.ok(phases.includes('rust-validate'));
    assert.ok(phases.includes('done'));
    assert.equal((await readRustRuntimeMetadata(srv))?.appId, '258550');

    const oxide = await installOrUpdateOxide({
      serverDir: srv,
      testOnly: { origin, platform: 'win32' },
    });
    assert.equal(oxide.version, '2.0.6400');
    assert.equal((await readOxideMetadata(srv))?.version, '2.0.6400');
    const oxideDll = await readFile(path.join(srv, 'RustDedicated_Data', 'Managed', 'Oxide.Core.dll'), 'utf8');
    assert.equal(oxideDll, 'OXIDE-DLL');

    await removeOxideToVanilla({
      serverDir: srv,
      steamCmdDir: steamDir,
      testOnly: { steamCmdExecutable: fakeSteamCmd, platform: 'win32' },
    });
    assert.equal(await readOxideMetadata(srv), null);
  } finally {
    server.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('Rust playit UDP tunnel ensures single tunnel, updates local port, and formats client.connect command', async () => {
  const agentId = '11111111-2222-3333-4444-555555555555';
  const tunnelId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
  const tunnels: any[] = [];

  const api = async (_key: string, route: string, payload?: any) => {
    if (route === '/v1/tunnels/list') return { tunnels };
    if (route === '/v1/tunnels/create') {
      // playit refuses a tunnel without a known type unless it says what it is for.
      assert.deepEqual(payload.protocol, { type: 'raw-ports', details: { port_type: 'udp', port_count: 1, software_description: 'Rust dedicated game server' } });
      const created = {
        id: tunnelId,
        name: payload.name,
        port_type: 'udp',
        tunnel_type: null,
        origin: {
          details: {
            agent_id: agentId,
            config_data: {
              fields: structuredClone(payload.origin.data.config.fields),
            },
          },
        },
        connect_addresses: [{ value: { address: 'rust-squad.gl.at.ply.gg:31234' } }],
      };
      tunnels.push(created);
      return { id: tunnelId };
    }
    if (route === '/tunnels/update') {
      const t = tunnels.find((x) => x.id === payload.tunnel_id);
      t.origin.details.config_data.fields = [
        { name: 'local_ip', value: payload.local_ip },
        { name: 'local_port', value: String(payload.local_port) },
      ];
      return {};
    }
    if (route === '/tunnels/delete') {
      const idx = tunnels.findIndex((x) => x.id === payload.tunnel_id);
      if (idx >= 0) tunnels.splice(idx, 1);
      return {};
    }
    throw new Error(`Unexpected route ${route}`);
  };

  const first = await ensureRustTunnel(api, 'secret-key', {
    agentId,
    name: 'Seed Hosting Rust Squad',
    localPort: 28015,
    pollMs: 5,
  });
  assert.equal(first.tunnelId, tunnelId);
  assert.deepEqual(first.endpoint, { address: 'rust-squad.gl.at.ply.gg', port: 31234 });
  assert.equal(first.connectCommand, 'client.connect rust-squad.gl.at.ply.gg:31234');
  assert.equal(rustConnectCommand(first.endpoint!), 'client.connect rust-squad.gl.at.ply.gg:31234');

  // Re-running with a different local port updates in place without making a second tunnel
  const second = await ensureRustTunnel(api, 'secret-key', {
    agentId,
    name: 'Seed Hosting Rust Squad',
    localPort: 28025,
    pollMs: 5,
  });
  assert.equal(tunnels.length, 1);
  assert.equal(second.tunnelId, tunnelId);

  const removed = await removeRustTunnels(api, 'secret-key', { agentId, pollMs: 5 });
  assert.equal(removed, 1);
  assert.equal(tunnels.length, 0);
});

// Real SteamCMD (Windows, fresh download) updates itself on its first run, prints "Update complete, launching..."
// and exits with code 7 before installing anything. Found by the first real Rust install; a retry must follow.
async function fakeSteamCmdThatSelfUpdates(dir: string, failingRuns: number): Promise<string> {
  const script = path.join(dir, 'fake-steamcmd-selfupdate.mjs');
  await writeFile(script, `
    import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
    import path from 'node:path';
    const counter = path.join(${JSON.stringify(dir)}, 'runs.txt');
    const runs = existsSync(counter) ? Number(readFileSync(counter, 'utf8')) + 1 : 1;
    writeFileSync(counter, String(runs));
    if (runs <= ${failingRuns}) {
      console.log('[----] Installing update...');
      console.log('[----] Cleaning up...');
      console.log('[----] Update complete, launching...');
      process.exit(7);
    }
    const target = process.argv[process.argv.indexOf('+force_install_dir') + 1];
    console.log('Update state (0x61) downloading, progress: 100.00 (100 / 100)');
    mkdirSync(target, { recursive: true });
    writeFileSync(path.join(target, 'RustDedicated.exe'), 'RUST-BINARY');
  `);
  return script;
}

test('a first-run SteamCMD self-update (exit code 7) is retried and the Rust install completes', async () => {
  const dir = await makeTempDir('rust-selfupdate-');
  try {
    const fake = await fakeSteamCmdThatSelfUpdates(dir, 1);
    const runtime = await installOrUpdateRustServer({
      serverDir: path.join(dir, 'srv'), steamCmdDir: path.join(dir, 'steamcmd'),
      testOnly: { steamCmdExecutable: fake, platform: 'win32' },
    });
    assert.equal(runtime.appId, '258550');
    assert.equal(await readFile(path.join(dir, 'runs.txt'), 'utf8'), '2');
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('SteamCMD that keeps exiting with code 7 fails after a few tries with a plain message', async () => {
  const dir = await makeTempDir('rust-selfupdate-');
  try {
    const fake = await fakeSteamCmdThatSelfUpdates(dir, 99);
    await assert.rejects(installOrUpdateRustServer({
      serverDir: path.join(dir, 'srv'), steamCmdDir: path.join(dir, 'steamcmd'),
      testOnly: { steamCmdExecutable: fake, platform: 'win32' },
    }), /SteamCMD kept updating itself/);
    assert.equal(await readFile(path.join(dir, 'runs.txt'), 'utf8'), '3');
  } finally { await rm(dir, { recursive: true, force: true }); }
});
