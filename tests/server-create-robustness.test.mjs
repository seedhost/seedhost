// Creating a server must work for the names, packs, versions and slow PCs people really have, and a failed attempt must
// leave nothing behind. Loopback fixtures only: never a real JVM, Minecraft, Modrinth or SteamCMD.
import test from 'node:test';
import assert from 'node:assert/strict';
import fsPromises, { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import vm from 'node:vm';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { javaProbeFixture } from './java-probe-fixture.mjs';
import { SeedHostApplication } from '../dist/src/core/application.js';
import { ServerSetupClient, mojangRuntimePlatform, probeJava } from '../dist/src/core/server-setup.js';
import { ModrinthClient } from '../dist/src/core/modrinth.js';
import * as mrpack from '../dist/src/core/mrpack.js';
import { createIdentity } from '../dist/src/core/peer-transport.js';
import { patchServerProperties, readServerProperties } from '../dist/src/core/server-properties.js';
import { writeZip } from '../dist/src/core/zip.js';

const scratch = process.env.TMPDIR;
assert.ok(scratch, 'Tests require TMPDIR; never use application state');
const hash = (bytes, algorithm = 'sha1') => createHash(algorithm).update(bytes).digest('hex');
const listen = async (t, handler) => {
  const http = createServer(handler);
  await new Promise(resolve => http.listen(0, '127.0.0.1', resolve));
  t.after(() => { http.closeAllConnections(); return new Promise(resolve => http.close(resolve)); });
  return `http://127.0.0.1:${http.address().port}`;
};
const temp = async (t, prefix) => {
  const dir = await mkdtemp(path.join(scratch, prefix));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
};

/** An app whose official downloads come from loopback. `route` answers (or fails) anything the defaults don't. */
async function fixture(t, { gameVersion = '1.21.1', javaMajor = 21, javaVersion = '21.0.4', metadata, tamper = false, route, appOptions = {}, modrinth } = {}) {
  const dir = await mkdtemp(path.join(scratch, 'server-create-'));
  const java = await javaProbeFixture(dir, { server: false, version: javaVersion });
  const jar = Buffer.from('Verified fixture bytes, NOT Minecraft');
  const requests = [];
  let origin;
  const meta = () => JSON.stringify({ id: gameVersion, javaVersion: { majorVersion: javaMajor }, downloads: { server: { url: origin + '/server.jar', size: jar.length, sha1: hash(jar) } }, ...metadata });
  const http = createServer((req, res) => {
    requests.push(req.url);
    if (route?.(req, res, origin)) return;
    if (req.url === '/mc/game/version_manifest_v2.json') return res.end(JSON.stringify({ latest: { release: gameVersion }, versions: [{ id: gameVersion, type: 'release', url: origin + '/version', sha1: hash(meta()) }] }));
    if (req.url === '/version') return res.end(meta());
    if (req.url === '/server.jar') return res.end(tamper ? 'broken' : jar);
    res.statusCode = 404; res.end('missing');
  });
  await new Promise(resolve => http.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${http.address().port}`;
  const root = path.join(dir, 'app');
  const app = new SeedHostApplication(root, await createIdentity(), { serverSetup: new ServerSetupClient({ testOnly: { origin } }), ...(modrinth ? { modrinth: modrinth(origin) } : {}), ...appOptions });
  await app.open();
  t.after(async () => { await app.close(); http.closeAllConnections(); await new Promise(resolve => http.close(resolve)); await rm(dir, { recursive: true, force: true }); });
  return { app, dir, root, java, jar, requests, origin, input: { name: 'Friends world', loader: 'vanilla', gameVersion, javaExecutable: java, memoryMiB: 1024, eulaAccepted: true } };
}
const leftovers = async root => (await readdir(root)).filter(name => /^(?:server-setup-|mrpack-setup-|ownership-)/.test(name));
const serverFolders = root => readdir(path.join(root, 'managed', 'servers')).catch(() => []);

// ------------------------------------------------------------------------------------------------ names

test('a world can have any ordinary display name: punctuation, a trailing space or dot, or a reserved word', async t => {
  const f = await fixture(t);
  for (const name of ['Survival: Season 2', 'Who’s online?', 'Friends world ', 'The end...', 'Con', 'a/b "c" <d>']) {
    const { serverId } = await f.app.createServer({ ...f.input, name });
    assert.equal((await f.app.getState()).servers.find(server => server.id === serverId).name, name.trim());
  }
  const before = f.requests.length;
  await assert.rejects(f.app.createServer({ ...f.input, name: '   ' }), /name/i);
  assert.equal(f.requests.length, before, 'a blank name is refused before anything is downloaded');
});

// ------------------------------------------------------------------------------------------------ failed attempts

test('a failed create leaves no folder behind in the chosen download folder or the app storage', async t => {
  const f = await fixture(t, { tamper: true });
  const downloads = path.join(f.dir, 'downloads'); await mkdir(downloads); await writeFile(path.join(downloads, 'mine.txt'), 'keep');
  await assert.rejects(f.app.createServer(f.input, downloads), /integrity/i);
  await assert.rejects(f.app.createServer(f.input), /integrity/i);
  assert.deepEqual(await readdir(downloads), ['mine.txt']);
  assert.deepEqual(await leftovers(f.root), []);
  assert.deepEqual((await f.app.getState()).servers, []);
});

test('a create that fails after the managed copy was made removes that copy too', async t => {
  const f = await fixture(t);
  const rename = fsPromises.rename, open = fsPromises.open;
  t.after(() => { fsPromises.rename = rename; fsPromises.open = open; syncBuiltinESMExports(); });
  const { OwnershipLedger } = await import('../dist/src/core/ownership.js');
  const initialize = OwnershipLedger.prototype.initialize;
  OwnershipLedger.prototype.initialize = async () => { throw new Error('ledger disk error'); };
  try { await assert.rejects(f.app.createServer(f.input), /ledger disk error/); }
  finally { OwnershipLedger.prototype.initialize = initialize; }
  assert.deepEqual(await serverFolders(f.root), []);
  assert.deepEqual(await leftovers(f.root), []);
  await f.app.createServer(f.input);
  assert.equal((await f.app.getState()).servers.length, 1, 'the next attempt works');
});

test('a brief antivirus lock on state.json or on a downloaded jar does not fail the create', { skip: process.platform !== 'win32' && 'Windows file locks only' }, async t => {
  const f = await fixture(t);
  const rename = fsPromises.rename; const locked = new Map();
  fsPromises.rename = async (from, to) => {
    const key = path.basename(String(to));
    if (['state.json', 'server.jar'].includes(key) && (locked.get(key) ?? 0) < 2) { locked.set(key, (locked.get(key) ?? 0) + 1); throw Object.assign(new Error('EPERM: operation not permitted, rename'), { code: 'EPERM', syscall: 'rename' }); }
    return rename(from, to);
  };
  syncBuiltinESMExports();
  try { await f.app.createServer(f.input); } finally { fsPromises.rename = rename; syncBuiltinESMExports(); }
  assert.deepEqual(Object.fromEntries(locked), { 'server.jar': 2, 'state.json': 2 });
  assert.equal((await f.app.getState()).server.ownership.state, 'owned');
});

// ------------------------------------------------------------------------------------------------ versions

test('a version the server type has no build for is explained, not reported as a metadata failure', async t => {
  const f = await fixture(t);
  for (const [loader, label] of [['paper', 'Paper'], ['purpur', 'Purpur'], ['fabric', 'Fabric']]) {
    await assert.rejects(f.app.createServer({ ...f.input, loader }), error => error.message.includes(label) && /1\.21\.1/.test(error.message) && /choose another/i.test(error.message), loader);
  }
  const outage = await fixture(t, { route(req, res) { if (!req.url.includes('/projects/paper/')) return false; res.statusCode = 403; res.end('no'); return true; } });
  await assert.rejects(outage.app.createServer({ ...outage.input, loader: 'paper' }), /HTTP 403/, 'other failures name the real status');
});

test('releases without a server or without a Java requirement: a clear refusal, and Java 8 for the old ones', async t => {
  const none = await fixture(t, { gameVersion: '1.2.1', javaMajor: 8, javaVersion: '1.8.0_51', metadata: { downloads: { client: {} } } });
  await assert.rejects(none.app.createServer(none.input), /Minecraft 1\.2\.1/);
  const old = await fixture(t, { gameVersion: '1.6.4', javaVersion: '1.8.0_51', metadata: { javaVersion: undefined } });
  await old.app.createServer(old.input);
  assert.equal((await old.app.getState()).servers.length, 1);
});

test('Minecraft 1.13 and older get the difficulty as the number they understand', async t => {
  const f = await fixture(t, { gameVersion: '1.12.2', javaMajor: 8, javaVersion: '1.8.0_51' });
  const properties = async () => readFile(path.join((await f.app.getState()).server.serverDir, 'server.properties'), 'utf8');
  await f.app.createServer({ ...f.input, difficulty: 'hard' });
  assert.match(await properties(), /^difficulty=3$/m);
  await f.app.createServer({ ...f.input, hardcore: true });
  assert.match(await properties(), /^difficulty=3$/m);
  const modern = await fixture(t);
  await modern.app.createServer({ ...modern.input, difficulty: 'hard' });
  assert.match(await readFile(path.join((await modern.app.getState()).server.serverDir, 'server.properties'), 'utf8'), /^difficulty=hard$/m);
  // The Settings page reads and writes the same old files.
  const old = 'gamemode=0\ndifficulty=1\nmotd=old\n';
  assert.equal(readServerProperties(old).difficulty, 'easy'); assert.equal(readServerProperties(old).gamemode, 'survival');
  assert.equal(patchServerProperties(old, { difficulty: 'hard', gamemode: 'creative' }), 'gamemode=1\ndifficulty=3\nmotd=old\n');
  assert.equal(patchServerProperties('difficulty=easy\n', { difficulty: 'hard' }), 'difficulty=hard\n');
});

test('legacy Forge: the old "-<version>" download path and the "-universal.jar" launcher both work', async t => {
  for (const [gameVersion, forge, suffixed] of [['1.7.10', '10.13.4.1614', true], ['1.10.2', '12.18.3.2511', false]]) {
    const full = `${gameVersion}-${forge}${suffixed ? '-' + gameVersion : ''}`, installer = Buffer.from('fixture installer');
    const base = `/net/minecraftforge/forge/${full}/forge-${full}-installer.jar`;
    const f = await fixture(t, { gameVersion, javaMajor: 8, javaVersion: '1.8.0_51', route(req, res) {
      if (req.url.endsWith('/promotions_slim.json')) { res.end(JSON.stringify({ promos: { [`${gameVersion}-recommended`]: forge } })); return true; }
      if (req.url === base + '.sha1') { res.end(hash(installer)); return true; }
      if (req.url === base) { res.end(installer); return true; }
      return false;
    } });
    const run = ServerSetupClient.prototype.runInstaller;
    ServerSetupClient.prototype.runInstaller = async (_java, _jar, cwd) => { await writeFile(path.join(cwd, `forge-${full}-universal.jar`), 'jar'); };
    try { await f.app.createServer({ ...f.input, loader: 'forge' }); } finally { ServerSetupClient.prototype.runInstaller = run; }
    assert.deepEqual((await f.app.getState()).server.profile.args.slice(-3), ['-jar', `forge-${full}-universal.jar`, 'nogui']);
  }
});

// ------------------------------------------------------------------------------------------------ Java

test('a slow first run of the Java that SeedHost just installed is waited for, not thrown away', async t => {
  const dir = await temp(t, 'slow-java-');
  const slow = await readFile(await javaProbeFixture(dir, { version: '21.0.7', server: false, delayMs: 4000 }));
  const platform = mojangRuntimePlatform(), exe = platform.startsWith('windows') ? 'bin/java.exe' : platform.startsWith('mac') ? 'jre.bundle/Contents/Home/bin/java' : 'bin/java';
  let origin, downloads = 0;
  const jar = Buffer.from('PK fixture');
  const manifest = () => JSON.stringify({ files: { [exe]: { type: 'file', executable: true, downloads: { raw: { url: origin + '/java', sha1: hash(slow), size: slow.length } } } } });
  const meta = () => JSON.stringify({ id: '1.21.1', javaVersion: { component: 'java-runtime-delta', majorVersion: 21 }, downloads: { server: { url: origin + '/server.jar', size: jar.length, sha1: hash(jar) } } });
  origin = await listen(t, (req, res) => {
    if (req.url === '/mc/game/version_manifest_v2.json') return res.end(JSON.stringify({ latest: { release: '1.21.1' }, versions: [{ id: '1.21.1', type: 'release', url: origin + '/version', sha1: hash(meta()) }] }));
    if (req.url === '/version') return res.end(meta());
    if (req.url === '/server.jar') return res.end(jar);
    if (req.url.endsWith('/all.json')) return res.end(JSON.stringify({ [platform]: { 'java-runtime-delta': [{ manifest: { sha1: hash(manifest()), url: origin + '/manifest' } }] } }));
    if (req.url === '/manifest') return res.end(manifest());
    if (req.url === '/java') { downloads++; return res.end(slow); }
    res.statusCode = 404; res.end();
  });
  const saved = { PATH: process.env.PATH, JAVA_HOME: process.env.JAVA_HOME };
  process.env.PATH = ''; delete process.env.JAVA_HOME;
  try {
    const client = new ServerSetupClient({ testOnly: { origin } }), stage = path.join(dir, 'stage'); await mkdir(stage);
    const input = { name: 'Slow', loader: 'vanilla', gameVersion: '1.21.1', javaExecutable: '', memoryMiB: 1024, eulaAccepted: true };
    const options = { runtimeRoot: path.join(dir, 'runtimes') };
    await client.prepare(stage, input, options);
    await client.prepare(stage, input, options);
    assert.equal(downloads, 1, 'the installed runtime is reused');
  } finally { process.env.PATH = saved.PATH; if (saved.JAVA_HOME !== undefined) process.env.JAVA_HOME = saved.JAVA_HOME; }
});

test('a 32-bit Java on this PC is recognised, so automatic Java never picks one that cannot hold the memory', async t => {
  const dir = await temp(t, 'java-bits-');
  const stderr = vmLine => `java version "1.8.0_401"\nJava(TM) SE Runtime Environment (build 1.8.0_401-b10)\n${vmLine}\n`;
  const probe = async (name, line) => probeJava(await javaProbeFixture(await temp(t, name), { server: false, stderr: stderr(line) }));
  assert.equal((await probe('client-', 'Java HotSpot(TM) Client VM (build 25.401-b10, mixed mode, sharing)')).is32Bit, true);
  assert.equal((await probe('server-', 'Java HotSpot(TM) 64-Bit Server VM (build 25.401-b10, mixed mode)')).is32Bit, undefined);
  // Automatic Java: the only system Java is 32-bit and no official runtime is offered, so setup refuses instead of using it.
  const home = path.join(dir, 'home');
  await javaProbeFixture(dir, { server: false, stderr: stderr('Java HotSpot(TM) Client VM (build 25.401-b10, mixed mode)'), executable: path.join(home, 'bin', process.platform === 'win32' ? 'java.exe' : 'java') });
  const f = await fixture(t, { gameVersion: '1.12.2', javaMajor: 8, javaVersion: '1.8.0_51' });
  const saved = { PATH: process.env.PATH, JAVA_HOME: process.env.JAVA_HOME };
  process.env.PATH = ''; process.env.JAVA_HOME = home;
  try { await assert.rejects(f.app.createServer({ ...f.input, javaExecutable: '' }), /Java 8/); }
  finally { process.env.PATH = saved.PATH; if (saved.JAVA_HOME === undefined) delete process.env.JAVA_HOME; else process.env.JAVA_HOME = saved.JAVA_HOME; }
});

// ------------------------------------------------------------------------------------------------ modpacks

const packIndex = (over = {}) => ({ formatVersion: 1, game: 'minecraft', versionId: '1.0', name: 'Pack', dependencies: { minecraft: '1.21.1' }, files: [], ...over });
async function packBytes(dir, index) {
  const file = path.join(dir, 'source.mrpack');
  await writeZip(file, [{ name: 'modrinth.index.json', data: Buffer.from(JSON.stringify(index)) }, { name: 'overrides/config/pack.toml', data: Buffer.from('ok = true\n') }]);
  return readFile(file);
}

test('a Modrinth pack installs whatever its file is called, and whatever its title contains', async t => {
  const bytes = await packBytes(await temp(t, 'pack-'), packIndex());
  let filename;
  const f = await fixture(t, {
    modrinth: origin => new ModrinthClient({ apiBase: `${origin}/v2`, downloadHosts: [new URL(origin).host] }),
    route(req, res, origin) {
      if (req.url.startsWith('/v2/project/pack1/version')) { res.end(JSON.stringify([{ id: 'ver1', project_id: 'pack1', version_number: '1', version_type: 'release', date_published: '2026-05-01T10:00:00Z', game_versions: ['1.21.1'], loaders: ['fabric'], files: [{ filename, primary: true, size: bytes.length, url: `${origin}/pack-file`, hashes: { sha512: hash(bytes, 'sha512') } }] }])); return true; }
      if (req.url === '/pack-file') { res.end(bytes); return true; }
      return false;
    },
  });
  for (filename of ['Cobblemon Official Modpack [Fabric] 1.8.4.mrpack', 'Prominence™ II Hasturian Era v4.3.0.mrpack', '红石生电优化 26.3-4.0.mrpack', '..\\..\\evil: name?.mrpack', 'plain-1.0.mrpack']) {
    const { serverId } = await f.app.createServerFromMrpack({ name: 'Prominence II: Hasturian Era', javaExecutable: f.java, memoryMiB: 1024, eulaAccepted: true, source: 'modrinth', projectId: 'pack1' });
    const server = (await f.app.getState()).servers.find(entry => entry.id === serverId);
    assert.equal(server.name, 'Prominence II: Hasturian Era');
    assert.equal(await readFile(path.join((await f.app.getState()).server.serverDir, 'config', 'pack.toml'), 'utf8'), 'ok = true\n');
  }
  assert.deepEqual((await leftovers(f.root)).filter(name => name.startsWith('mrpack-')), []);
});

test('a failed modpack create removes the managed copy it already made', async t => {
  const dir = await temp(t, 'pack-'), local = path.join(dir, 'Local pack (1).mrpack');
  await writeFile(local, await packBytes(dir, packIndex()));
  const f = await fixture(t);
  const { OwnershipLedger } = await import('../dist/src/core/ownership.js');
  const initialize = OwnershipLedger.prototype.initialize;
  OwnershipLedger.prototype.initialize = async () => { throw new Error('ledger disk error'); };
  try { await assert.rejects(f.app.createServerFromMrpack({ name: 'Pack', javaExecutable: f.java, memoryMiB: 1024, eulaAccepted: true, source: 'local', mrpackPath: local }), /ledger disk error/); }
  finally { OwnershipLedger.prototype.initialize = initialize; }
  assert.deepEqual(await serverFolders(f.root), []);
  assert.deepEqual(await leftovers(f.root), []);
});

test('pack downloads may come from every host the .mrpack format allows, including GitHub’s file host', () => {
  for (const url of ['https://cdn.modrinth.com/a.jar', 'https://github.com/o/r/releases/download/1/a.jar', 'https://release-assets.githubusercontent.com/x?sig=1', 'https://objects.githubusercontent.com/x', 'https://raw.githubusercontent.com/o/r/a.jar', 'https://gitlab.com/o/r/a.jar']) {
    assert.equal(mrpack.isAllowedMrpackUrl(new URL(url)), true, url);
  }
  for (const url of ['http://cdn.modrinth.com/a.jar', 'https://evil.example/a.jar', 'https://githubusercontent.com.evil.example/a', 'https://cdn.modrinth.com:8443/a.jar', 'https://u:p@github.com/a']) {
    assert.equal(mrpack.isAllowedMrpackUrl(new URL(url)), false, url);
  }
});

test('a Forge pack that needs a newer Forge than the recommended one gets the Forge it names', async t => {
  const installer = Buffer.from('fixture installer');
  const dir = await temp(t, 'pack-'), local = path.join(dir, 'forge.mrpack');
  const make = async forge => writeFile(local, await packBytes(dir, packIndex({ dependencies: { minecraft: '1.21.1', forge } })));
  const f = await fixture(t, { route(req, res) {
    if (req.url.endsWith('/promotions_slim.json')) { res.end(JSON.stringify({ promos: { '1.21.1-recommended': '52.0.10' } })); return true; }
    if (/\/forge-1\.21\.1-52\.(?:0\.10|1\.3)-installer\.jar$/.test(req.url)) { res.end(installer); return true; }
    if (/\/forge-1\.21\.1-52\.(?:0\.10|1\.3)-installer\.jar\.sha1$/.test(req.url)) { res.end(hash(installer)); return true; }
    return false;
  } });
  const run = ServerSetupClient.prototype.runInstaller; const installed = [];
  ServerSetupClient.prototype.runInstaller = async (_java, jar, cwd) => {
    const version = /forge-(.+)-installer\.jar$/.exec(jar)[1]; installed.push(version);
    const folder = path.join(cwd, 'libraries', 'net', 'minecraftforge', 'forge', version); await mkdir(folder, { recursive: true });
    for (const name of ['win_args.txt', 'unix_args.txt']) await writeFile(path.join(folder, name), 'args');
  };
  try {
    for (const forge of ['52.1.3', '52.0.1', '52.9.9']) {
      await make(forge);
      await f.app.createServerFromMrpack({ name: 'Forge pack', javaExecutable: f.java, memoryMiB: 1024, eulaAccepted: true, source: 'local', mrpackPath: local });
    }
  } finally { ServerSetupClient.prototype.runInstaller = run; }
  assert.deepEqual(installed, ['1.21.1-52.1.3', '1.21.1-52.0.10', '1.21.1-52.0.10'], 'newer is honoured; older or unpublished keeps the recommended build');
});

// ------------------------------------------------------------------------------------------------ Rust

test('a failed Rust install does not leave gigabytes of partial files behind', async t => {
  const dir = await temp(t, 'rust-create-'), steam = path.join(dir, 'steam.mjs');
  await writeFile(steam, `import {mkdirSync,writeFileSync} from 'node:fs';import path from 'node:path';const d=process.argv[process.argv.indexOf('+force_install_dir')+1];mkdirSync(d,{recursive:true});writeFileSync(path.join(d,'partial.bundle'),'x'.repeat(1000));console.log('Error! App 258550 state is 0x202');process.exit(8);`);
  const f = await fixture(t, { appOptions: { rustInstaller: { steamCmdExecutable: steam, platform: 'win32' } } });
  await assert.rejects(f.app.createRustServer({ name: 'Iron Pines' }), /SteamCMD/);
  assert.deepEqual(await serverFolders(f.root), []);
  assert.deepEqual(await leftovers(f.root), []);
  assert.equal((await f.app.getState()).servers.length, 0);
});

test('a Rust server can be named like real Rust servers, so a Cloud Sync restore of one works', async t => {
  const f = await fixture(t);
  for (const name of ['[US] Rusty | 2x: Solo/Duo? (Cloud)', 'Iron Pines ']) {
    await f.app.createRustServer({ name, installNow: false });
    assert.equal((await f.app.getState()).server.name, name.trim());
  }
  await assert.rejects(f.app.createRustServer({ name: ' ', installNow: false }), /name/i);
  // Cloud restore now creates its own entry in core, not through createRustServer
  // in main. Check the real saved name rather than looking for an obsolete slice.
  const { defaultRustConfig, writeRustConfig } = await import('../dist/src/core/rust-config.js');
  const cloud = path.join(f.dir, 'portable');
  const hostname = 'H'.repeat(90);
  await writeRustConfig(cloud, defaultRustConfig({ hostname, identity: 'lake', seed: 1, modFramework: 'vanilla' }));
  const { serverId } = await f.app.restoreRustCloudBackup(cloud);
  const expected = 'H'.repeat(72) + ' (Cloud)';
  const row = (await f.app.getState()).servers.find(server => server.id === serverId);
  assert.equal(row.name, expected, 'the long name fits, including the Cloud suffix');
  const saved = JSON.parse(await readFile(path.join(f.root, 'state.json'), 'utf8'));
  assert.equal(saved.servers.find(server => server.id === serverId).name, expected);
  assert.equal(saved.servers.length, 3, 'restoring must not replace either existing server');
});

test('Rust and Premium errors are shown without Electron’s internal prefix', async () => {
  for (const file of ['rust.js', 'premium.js']) {
    const source = await readFile(new URL(`../apps/desktop/${file}`, import.meta.url), 'utf8');
    assert.doesNotMatch(source, /\w+\?\.message \|\| String\(\w+\)/, `${file} shows raw IPC errors`);
    const line = source.match(/const errorText = .*;/)?.[0];
    assert.ok(line, `${file} has one error formatter`);
    const errorText = vm.runInNewContext(`${line} errorText`);
    assert.equal(errorText(new Error("Error invoking remote method 'seedhost:call': Error: SteamCMD exited with code 8")), 'SteamCMD exited with code 8');
    assert.equal(errorText('plain'), 'plain');
  }
});

// ------------------------------------------------------------------------------------------------ big packs, old servers

test('popular pack sizes are accepted: thousands of config files, a large override and a large mod', async t => {
  const dir = await temp(t, 'pack-size-'), file = path.join(dir, 'big.mrpack');
  const index = packIndex({ files: [{ path: 'mods/huge.jar', hashes: { sha512: 'a'.repeat(128) }, downloads: ['https://cdn.modrinth.com/huge.jar'], fileSize: 400 * 1024 ** 2 }] });
  await writeZip(file, [{ name: 'modrinth.index.json', data: Buffer.from(JSON.stringify(index)) },
    ...Array.from({ length: 5000 }, (_, i) => ({ name: `overrides/config/c${i}.toml`, data: Buffer.from('a') })),
    { name: 'overrides/resourcepacks/music.zip', data: Buffer.alloc(70 * 1024 ** 2) }]);
  const parsed = await mrpack.parseMrpackArchive(file);
  assert.equal(parsed.overrideEntries.length, 5001); assert.equal(parsed.serverFileCount, 1);
  await writeZip(file, [{ name: 'modrinth.index.json', data: Buffer.from(JSON.stringify(packIndex({ files: [{ ...index.files[0], fileSize: 513 * 1024 ** 2 }] }))) }]);
  await assert.rejects(mrpack.parseMrpackArchive(file), /file size/, 'still bounded');
});

test('Minecraft 1.6 and older report ready on stderr in their own log format', async t => {
  const { ServerProcess } = await import('../dist/src/core/launcher.js');
  const dir = await temp(t, 'old-ready-');
  const start = line => {
    const script = `process.stderr.write(${JSON.stringify(line + '\n')});process.stdin.on('data',()=>process.exit(0));`;
    return new ServerProcess({ executable: process.execPath, args: ['-e', script], cwd: dir, startTimeoutMs: 2500, stopTimeoutMs: 5000 });
  };
  const old = start('2026-12-23 21:23:29 [INFO] Done (2.336s)! For help, type "help" or "?"');
  await old.start(); assert.equal(old.state, 'running'); await old.stop();
  // Anything else on stderr is still no proof, including a chat line quoting the text.
  for (const line of ['Done (2.336s)! For help', '2026-12-23 21:23:29 [INFO] <Alex> Done (1s)!']) await assert.rejects(start(line).start(), /readiness timed out/);
});

test('a pack file whose listed size is slightly wrong installs when its checksum matches, and never when it does not', async t => {
  const mod = Buffer.from('fixture mod bytes, not a real jar'), dir = await temp(t, 'pack-size-off-');
  const origin = await listen(t, (_req, res) => res.end(mod));
  const install = async (sha512, fileSize) => {
    const file = path.join(dir, 'off.mrpack'), target = await mkdtemp(path.join(dir, 'server-'));
    await writeZip(file, [{ name: 'modrinth.index.json', data: Buffer.from(JSON.stringify(packIndex({ files: [{ path: 'mods/balm.jar', hashes: { sha512 }, downloads: [origin + '/balm.jar'], fileSize }] }))) }]);
    await mrpack.populateServerDirFromMrpack(await mrpack.parseMrpackArchive(file), target, { testOrigin: origin });
    return readFile(path.join(target, 'mods', 'balm.jar'));
  };
  assert.deepEqual(await install(hash(mod, 'sha512'), mod.length - 1), mod);
  assert.deepEqual(await install(hash(mod, 'sha512'), mod.length + 5), mod);
  await assert.rejects(install('a'.repeat(128), mod.length), /balm\.jar/);
});
