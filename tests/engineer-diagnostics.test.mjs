import test from 'node:test';
import assert from 'node:assert/strict';
import { link, mkdir, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { TickHealthTracker } from '../dist/src/core/tick-health.js';
import { writeZip } from '../dist/src/core/zip.js';
import { config, fixture, inspect } from './engineer-context-fixture.mjs';

const health = inspect('inspect_server_health');
async function report(f) {
  const { reply, tools } = await f.ask('Investigate recent lag');
  assert.ok(f.requests[0].tools.some(t => t.function.name === health.function.name), 'publish a health tool');
  assert.ok(reply.toolTrace.some(s => s.ok && s.tool === health.function.name), 'complete a read-only inspection');
  assert.equal(reply.proposals?.length ?? 0, 0);
  const result = JSON.parse(tools[0]);
  assert.ok(Buffer.byteLength(tools[0]) <= 6000, 'compact report, not a log dump');
  return result;
}
const meta = overrides => [{ name: 'fabric.mod.json', data: Buffer.from(JSON.stringify({ schemaVersion: 1, id: 'leaf',
  name: 'Leaf', version: '1.0', depends: { 'fabric-api': '*' }, ...overrides })) }];
async function active(t) {
  const f = await fixture(t, [health]);
  f.server.state = 'running';
  f.server.kind = { loader: 'fabric', gameVersion: '1.21.1' };
  f.server.profile.args = ['-Xmx1G'];
  await f.put('server.properties', 'view-distance=30\nsimulation-distance=28\nmax-players=8\nrcon.password=PRIVATE-SAMPLE');
  await mkdir(path.join(f.serverDir, 'mods'));
  return f;
}

test('Server health joins live tick evidence, optimizer trade-offs, crash diagnosis and installed Fabric dependencies', async t => {
  const f = await active(t);
  const tracker = new TickHealthTracker();
  tracker.ingestLine('TPS: 13.54 MSPT: 77.3');
  tracker.ingestLine("Can't keep up! Is the server overloaded? Running 6200ms or 124 ticks behind");
  f.server.tickHealth = tracker.snapshot(true);
  f.logs.push('[INFO] <Alex> Failed to load level.dat', 'java.lang.OutOfMemoryError: Java heap space PRIVATE-SAMPLE');
  await writeZip(path.join(f.serverDir, 'mods', 'leaf.jar'), meta());
  const r = await report(f);
  assert.equal(r.ticks.status, 'overloaded');
  assert.equal(r.ticks.tps1m, 13.5, 'same tenths as the Performance tab'); assert.equal(r.ticks.mspt, 77.3);
  assert.equal(r.ticks.overloadCount5m, 1);
  assert.equal(r.crash.category, 'oom'); assert.equal(r.crash.source, 'console');
  assert.equal(r.heap.fromMiB, 1024); assert.ok(r.heap.toMiB > 1024);
  assert.deepEqual(r.distanceOptions.map(o => o.key), ['view-distance', 'simulation-distance']);
  assert.match(r.distanceOptions[1].notice, /farms|mobs/i);
  assert.equal(r.mods.status, 'checked'); assert.equal(r.mods.scanned, 1);
  assert.equal(r.mods.issues[0].kind, 'missing'); assert.match(r.mods.issues[0].message, /fabric-api/i);
  assert.doesNotMatch(JSON.stringify(f.requests), /PRIVATE-SAMPLE|<Alex>|sync-chunk-writes|engineer-context-/);
});

test('Silent, healthy, stopped and old samples are distinct; no distance cuts without fresh pressure', async t => {
  for (const status of ['unknown', 'healthy', 'offline', 'stale']) {
    const f = await active(t), tracker = new TickHealthTracker();
    if (status === 'healthy') tracker.ingestLine('TPS: 20.0 MSPT: 9.2');
    if (status === 'offline') { f.server.state = 'offline'; tracker.ingestLine('TPS: 8.0 MSPT: 125'); }
    if (status === 'stale') tracker.ingestLine('TPS: 7.1 MSPT: 140', Date.now() - 180_000);
    f.server.tickHealth = tracker.snapshot(true);
    f.logs.push('[Server thread/INFO]: <Friend> java.lang.OutOfMemoryError: Java heap space');
    const r = await report(f);
    assert.equal(r.ticks.status, status);
    if (status !== 'healthy') assert.equal(r.ticks.tps1m, null);
    assert.deepEqual(r.distanceOptions, []); assert.equal(r.crash, null);
  }
});

test('Health distinguishes an older log diagnosis from a running crash, separates plugin servers and reports partial jars', async t => {
  const f = await active(t);
  f.server.kind.loader = 'purpur';
  await f.put('logs/latest.log', 'Caused by: java.lang.UnsupportedClassVersionError: compiled by a more recent version');
  const r = await report(f);
  assert.equal(r.mods.status, 'not-applicable');
  assert.equal(r.crash.source, 'latest.log'); assert.match(r.crash.headline, /java/i);
  const g = await active(t);
  await g.put('mods/broken.jar', 'not readable');
  const m = await report(g);
  assert.equal(m.mods.status, 'partial'); assert.equal(m.mods.unread, 1);
});

test('Mod metadata behind a hard link or linked folder is never included in health', async t => {
  for (const folder of [true, false]) {
    const f = await fixture(t, [health]);
    f.server.modTarget = { loader: 'fabric', gameVersion: '1.21' };
    const other = path.join(f.root, 'elsewhere');
    await mkdir(other);
    const jar = path.join(other, 'linked.jar');
    await writeZip(jar, meta({ name: 'UNRELATED-MOD' }));
    const mods = path.join(f.serverDir, 'mods');
    if (folder) await symlink(other, mods, process.platform === 'win32' ? 'junction' : 'dir');
    else { await mkdir(mods); await link(jar, path.join(mods, 'local.jar')); }
    const r = await report(f);
    assert.equal(r.mods.status, 'unavailable');
    assert.doesNotMatch(JSON.stringify(f.requests), /UNRELATED-MOD|elsewhere/);
  }
});

test('Unconfirmed custody cannot produce current health claims about a stale local group copy', async t => {
  const f = await active(t);
  f.server.ownership = { state: 'transferred', owner: 'another-pc' };
  f.logs.push('OutOfMemoryError: Java heap space');
  const r = await report(f);
  assert.equal(r.status, 'not-local'); assert.equal(r.heap, undefined); assert.equal(r.crash, undefined);
});

test('Rust health uses runtime, Oxide and RCON readiness, never JVM tuning, secrets or player sessions', async t => {
  const f = await fixture(t, [health]);
  f.server.game = 'rust'; f.server.state = 'running';
  f.server.rust = { config: { modFramework: 'oxide', rconPassword: 'PRIVATE-SAMPLE', tickrate: 30, seed: 123456789 },
    pluginCount: 9, oxide: { file: 'PRIVATE-SAMPLE' }, runtimeInstalled: true, runtimeIssue: null, rconConnected: false };
  f.logs.push('OutOfMemoryError: Java heap space');
  const r = await report(f);
  assert.equal(r.game, 'rust'); assert.equal(r.rust.pluginCount, 9); assert.equal(r.rust.rconConnected, false);
  assert.equal(r.rust.oxideInstalled, true); assert.equal(r.rust.tickrate, 30);
  assert.doesNotMatch(JSON.stringify(r), /heap|java|minecraft|PRIVATE-SAMPLE|123456789/i);
});

test('The config catalog covers Paper, Purpur, Spigot, Fabric and NeoForge settings without expanding to arbitrary files', async t => {
  const allowed = ['config/paper-global.yml', 'config/paper-world-defaults.yml', 'paper.yml', 'purpur.yml', 'spigot.yml',
    'fabric-server-launcher.properties', 'config/lithium.properties', 'config/ferritecore.mixin.properties',
    'config/c2me.toml', 'config/neoforge-common.toml', 'config/fml.toml', 'defaultconfigs/neoforge-server.toml', 'world/serverconfig/neoforge-server.toml'];
  const denied = ['config/private.toml', 'config/paper-global.yml.bak', 'fabric-server-launcher.properties/extra', '../purpur.yml', 'seedhost-rust.json'];
  for (const set of [allowed.slice(0, 7), allowed.slice(7), denied]) {
    const f = await fixture(t, set.map(config));
    for (const name of set) {
      if (name.includes('..') || name.endsWith('/extra')) continue;
      if (name === 'fabric-server-launcher.properties') await f.put(name, 'serverJar=vanilla.jar\npassword=PRIVATE-SAMPLE');
      else await f.put(name, name.endsWith('.yml') ? 'tick-rate: 17\nauth-token: PRIVATE-SAMPLE' : 'enabled = true\napiKey=PRIVATE-SAMPLE');
    }
    const { tools } = await f.ask();
    assert.equal(tools.length, set.length);
    for (const [i, text] of tools.entries()) {
      if (set === denied) assert.match(text, /allowlist|Invalid config/i, set[i]);
      else assert.match(text, /tick-rate: 17|vanilla.jar|enabled\s*=\s*true/, set[i]);
    }
    assert.doesNotMatch(JSON.stringify(f.requests), /PRIVATE-SAMPLE/);
  }
});

test('Multiline, private TOML sections and unrecognized values stay on disk; verified scalar options survive', async t => {
  const f = await fixture(t, [config('config/c2me.toml')]);
  await f.put('config/c2me.toml', '[io]\nthreads = 4\nopaque = """\nLOCALVALUE = 2345\n"""\n[credentials]\nport = 474747\n[async]\nenabled = true\n');
  const { tools } = await f.ask();
  assert.match(tools[0], /threads\s*=\s*4/); assert.match(tools[0], /enabled\s*=\s*true/);
  assert.doesNotMatch(tools[0], /LOCALVALUE|2345|474747/);
});

test('Strict config reads reject aliased files and Oxide paths with extra segments', async t => {
  for (const rust of [false, true]) {
    const file = rust ? 'oxide/config/Speed.json' : 'spigot.yml';
    const f = await fixture(t, [config(file), ...(rust ? [config('oxide/config/nested/Lights.json')] : [])]);
    if (rust) { f.server.game = 'rust'; await f.put('oxide/config/Lights.json', '{"foreign":"UNRELATED-CONFIG"}'); }
    const from = path.join(f.root, 'unrelated');
    await writeFile(from, rust ? '{"foreign":"UNRELATED-CONFIG"}' : 'motd: UNRELATED-CONFIG');
    await mkdir(path.dirname(path.join(f.serverDir, file)), { recursive: true });
    await link(from, path.join(f.serverDir, file));
    const { tools } = await f.ask();
    assert.doesNotMatch(JSON.stringify(f.requests), /UNRELATED-CONFIG/);
    assert.ok(tools.every(text => /could not verify|not permitted|invalid|link/i.test(text)));
  }
});

test('Read-only diagnostics omit player chat, player lists, backup notes and contact information', async t => {
  const f = await fixture(t, [inspect('read_latest_logs'), inspect('inspect_performance_and_backups'), inspect('read_crash_reports')]);
  f.logs.push('[Server thread/INFO]: <Alex> PRIVATE-SAMPLE at home', '[WARN] Too many chunks');
  await f.put('logs/latest.log', '[Async Chat Thread - #4/INFO]: Lily: PRIVATE-SAMPLE\n[INFO] Saving complete');
  f.app.getServerDashboard = async () => ({ players: { online: 2, names: ['PRIVATE-SAMPLE'] }, performance: { memoryMiB: 1500 } });
  f.app.listSnapshots = async () => [{ id: 'a'.repeat(64), note: 'PRIVATE-SAMPLE' }];
  const from = path.join(f.root, 'unrelated.txt');
  await writeFile(from, 'PRIVATE-SAMPLE'); await mkdir(path.join(f.serverDir, 'crash-reports'));
  await link(from, path.join(f.serverDir, 'crash-reports', 'crash-latest.txt'));
  const { tools } = await f.ask();
  assert.match(tools[0], /Too many chunks/); assert.match(tools[0], /Saving complete/);
  assert.match(tools[1], /1500/); assert.equal(JSON.parse(tools[1]).backupCount, 1);
  assert.doesNotMatch(JSON.stringify(f.requests), /PRIVATE-SAMPLE/);
});

test('Rust config and summary reveal operational settings, not command values, URLs, local paths or map seeds', async t => {
  const f = await fixture(t, [config('server.cfg'), config('seedhost-rust.json'), inspect('read_server_summary'), inspect('list_mods_or_plugins')]);
  f.server.game = 'rust';
  f.server.rust = { config: { tickrate: 23, identity: 'local', description: 'PRIVATE-SAMPLE', url: 'https://example.org/PRIVATE-SAMPLE', seed: 987654 },
    runtime: { path: '/mnt/PRIVATE-SAMPLE/rust' }, runtimeInstalled: true };
  await f.put('server/local/cfg/server.cfg', 'server.tickrate 23\nserver.seed 987654\ncustom.password "PRIVATE-SAMPLE"\n');
  await f.put('oxide/plugins/Speed.cs', '// example'); await f.put('oxide/config/Speed.json', '{"Speed":2}');
  const { tools } = await f.ask();
  assert.match(tools[0], /server.tickrate 23/); assert.equal(JSON.parse(tools[1]).tickrate, 23);
  assert.equal(JSON.parse(tools[3]).plugins[0].name, 'Speed');
  assert.doesNotMatch(JSON.stringify(f.requests), /PRIVATE-SAMPLE|987654|configPath/);
});
