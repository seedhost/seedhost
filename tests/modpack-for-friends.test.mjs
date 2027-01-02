// Modpacks and the pack for friends: Quilt packs run on Quilt, files only players need reach them, and the pack says
// which game, loader and address to use. Loopback stand-ins for Mojang, Quilt and Modrinth; no Minecraft.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { javaProbeFixture } from './java-probe-fixture.mjs';
import { ServerSetupClient } from '../dist/src/core/server-setup.js';
import { SeedHostApplication } from '../dist/src/core/application.js';
import { createIdentity } from '../dist/src/core/peer-transport.js';
import { detectServer } from '../dist/src/core/server-zip.js';
import { detectModTarget } from '../dist/src/core/modrinth.js';
import { applyPreparedServerUpgrade, previewServerUpgrade } from '../dist/src/core/server-upgrade.js';
import { validateCall } from '../dist/src/core/ipc-policy.js';
import { exportClientPack } from '../dist/src/core/mods.js';
import { exportClientMrpack, parseMrpackArchive, populateServerDirFromMrpack } from '../dist/src/core/mrpack.js';
import { readZip, writeZip } from '../dist/src/core/zip.js';

const hash = (bytes, kind) => createHash(kind).update(bytes).digest('hex');
async function scratch(t) { const dir = await mkdtemp(path.join(process.env.TMPDIR, 'sh-pack-')); t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5 })); return dir; }
async function serve(t, handle) {
  const asked = [], http = createServer((req, res) => { asked.push(req.url); const body = handle(req.url, origin); if (body === undefined) { res.statusCode = 404; return res.end(); } res.end(Buffer.isBuffer(body) ? body : typeof body === 'string' ? body : JSON.stringify(body)); });
  await new Promise(resolve => http.listen(0, '127.0.0.1', resolve)); t.after(() => { http.closeAllConnections(); return new Promise(resolve => http.close(resolve)); });
  const origin = `http://127.0.0.1:${http.address().port}`; return { origin, asked };
}
const JAR = Buffer.from('PK not a real server'), LIB = Buffer.from('PK not a real library');
/** Mojang and Quilt for Minecraft 1.21.1; Quilt Loader 0.29.2 is published, 0.30.0-beta.1 is a test version. */
const quilt = (t, { tamper = false, mainClass = 'org.quiltmc.loader.impl.launch.knot.KnotServer' } = {}) => serve(t, (url, origin) => {
  const version = JSON.stringify({ id: '1.21.1', javaVersion: { majorVersion: 21 }, downloads: { server: { url: origin + '/server.jar', size: JAR.length, sha1: hash(JAR, 'sha1') } } });
  if (url === '/mc/game/version_manifest_v2.json') return { latest: { release: '1.21.1' }, versions: [{ id: '1.21.1', type: 'release', url: origin + '/version.json', sha1: hash(version, 'sha1') }] };
  if (url === '/version.json') return version;
  if (url === '/server.jar') return JAR;
  if (url === '/v3/versions/game') return [{ version: '26.9-snapshot-1', stable: false }, { version: '1.21.1', stable: true }];
  if (url === '/v3/versions/loader/1.21.1') return [{ loader: { version: '0.30.0-beta.1' } }, { loader: { version: '0.29.2' } }, { loader: { version: '0.28.0' } }];
  const asked = /^\/v3\/versions\/loader\/1\.21\.1\/(0\.29\.2|0\.28\.0)\/server\/json$/.exec(url)?.[1];
  if (asked) return { id: `quilt-loader-${asked}-1.21.1`, inheritsFrom: '1.21.1', mainClass, launcherMainClass: 'org.quiltmc.loader.impl.launch.server.QuiltServerLauncher', libraries: [
    { name: 'org.ow2.asm:asm:9.8', url: origin + '/' }, { name: 'org.quiltmc:quilt-json5:1.0.4+final', url: origin + '/repository/release/' },
    { name: `org.quiltmc:quilt-loader:${asked}`, url: origin + '/repository/release/' }, { name: 'org.quiltmc:hashed:1.21.1', url: origin + '/repository/release/' }, { name: 'net.fabricmc:intermediary:1.21.1', url: origin + '/' }] };
  if (url.endsWith('.jar.sha256')) return hash(LIB, 'sha256');
  if (url.endsWith('.jar')) return tamper ? Buffer.from('changed') : LIB;
});
async function setup(t, options) {
  const dir = await scratch(t), web = await quilt(t, options), stage = path.join(dir, 'stage'); await mkdir(stage);
  const java = await javaProbeFixture(dir), client = new ServerSetupClient({ testOnly: { origin: web.origin } });
  const prepare = loaderVersion => client.prepare(stage, { name: 'Quilt', loader: 'quilt', gameVersion: '1.21.1', javaExecutable: java, memoryMiB: 2048, eulaAccepted: true }, { loaderVersion });
  return { dir, stage, web, prepare };
}
async function pack(t, { dependencies = { minecraft: '1.21.1', 'fabric-loader': '0.19.5' }, files = [], entries = [] } = {}) {
  const file = path.join(await scratch(t), 'pack.mrpack');
  await writeZip(file, [{ name: 'modrinth.index.json', data: Buffer.from(JSON.stringify({ formatVersion: 1, game: 'minecraft', name: 'Pack', versionId: '1', dependencies, files })) }, ...entries.map(([name, data]) => ({ name, data: Buffer.from(data) }))]);
  return file;
}
const item = (origin, name, env) => { const data = Buffer.from('bytes of ' + name); return { path: name, hashes: { sha1: hash(data, 'sha1'), sha512: hash(data, 'sha512') }, env, downloads: [`${origin}/${name}`], fileSize: data.length }; };

test('a Quilt modpack is a Quilt server, not a Fabric one', async t => {
  const parsed = await parseMrpackArchive(await pack(t, { dependencies: { minecraft: '1.21.1', 'quilt-loader': '0.28.0' } }));
  assert.deepEqual([parsed.loader, parsed.loaderVersion], ['quilt', '0.28.0']);
});

test('Quilt is set up from its own official files, with the loader the pack names', async t => {
  const f = await setup(t), { sourceDir, profile } = await f.prepare('0.28.0');
  assert.deepEqual(profile.args.slice(-3), ['-jar', 'quilt-server-launch.jar', 'nogui']);
  const jar = await readZip(path.join(sourceDir, 'quilt-server-launch.jar')), manifest = jar.find(e => e.name === 'META-INF/MANIFEST.MF').data.toString().replaceAll('\r\n ', '');
  assert.match(manifest, /Main-Class: org\.quiltmc\.loader\.impl\.launch\.server\.QuiltServerLauncher\r\n/);
  for (const file of /Class-Path: (.*)\r\n/.exec(manifest)[1].split(' ')) assert.deepEqual(await readFile(path.join(sourceDir, file)), LIB, file);
  assert.deepEqual(await readFile(path.join(sourceDir, 'server.jar')), JAR);
  assert.equal((await detectModTarget(sourceDir)).loader, 'quilt'); assert.equal((await detectServer(sourceDir, 'folder')).loader, 'quilt');
  assert.deepEqual(await readdir(path.join(sourceDir, 'libraries', 'org', 'quiltmc', 'quilt-loader')), ['0.28.0']);
});

test('a Quilt version that is not published for this Minecraft becomes the newest released one', async t => {
  const f = await setup(t), { sourceDir } = await f.prepare('0.17.0');
  assert.deepEqual(await readdir(path.join(sourceDir, 'libraries', 'org', 'quiltmc', 'quilt-loader')), ['0.29.2'], 'never a test version');
});

test('switching the version of a Quilt server keeps it on Quilt', async t => {
  const f = await setup(t), { sourceDir } = await f.prepare('0.29.2'), app = new SeedHostApplication(path.join(f.dir, 'profile'), await createIdentity(), { groupHandbackCheckMs: 0, serverSetup: new ServerSetupClient({ testOnly: { origin: f.web.origin } }) });
  await app.open(); t.after(() => app.close().catch(() => undefined));
  await writeFile(path.join(sourceDir, 'server.properties'), 'server-port=0\n');
  await writeFile(path.join(sourceDir, 'seedhost-mods.json'), JSON.stringify({ version: 1, target: { loader: 'quilt', gameVersion: '1.21.1' }, mods: [] }));
  await app.importExisting(sourceDir, true); const { server } = await app.getState();
  const list = await app.listUpgradeVersions(server.id); assert.equal(list.loader, 'quilt'); assert.deepEqual(list.versions.map(v => v.id), ['1.21.1']);
  assert.equal((await previewServerUpgrade(server.serverDir, {}, { targetGameVersion: '1.21.1' })).targetLoader, 'quilt');
  const url = 'file:///x', call = payload => validateCall('upgradeServer', payload, url, url, { senderId: 1, expectedSenderId: 1, isMainFrame: true });
  assert.equal(call({ id: server.id, targetGameVersion: '1.21.1', targetLoader: 'quilt', updateMods: true }).targetLoader, 'quilt');
  await app.saveProfile({ executable: process.execPath, args: ['-Xmx2048M', '-jar', 'quilt-server-launch.jar', 'nogui'] });
  let asked; app.options.serverSetup = { prepare: async (_dir, input) => { asked = input.loader; throw new Error('far enough'); } };
  await assert.rejects(app.upgradeServer(server.id, { targetGameVersion: '1.21.1', updateMods: false }), /far enough/); assert.equal(asked, 'quilt');
});

test('a Quilt server moved to Fabric is no longer taken for Quilt', async t => {
  const f = await setup(t), { sourceDir, profile } = await f.prepare('0.29.2'), next = path.join(f.dir, 'next'); await mkdir(next);
  await writeFile(path.join(next, 'fabric-server-launch.jar'), 'x'); await writeFile(path.join(next, 'fabric-server-launcher.properties'), 'serverJar=server.jar\n');
  await applyPreparedServerUpgrade(sourceDir, profile, { sourceDir: next, loader: 'fabric', gameVersion: '1.21.1', profile });
  assert.equal((await detectModTarget(sourceDir)).loader, 'fabric');
});

test('changed Quilt files are refused and nothing is left behind', async t => {
  const changed = await setup(t, { tamper: true }); await assert.rejects(changed.prepare('0.29.2'), /integrity/i); assert.deepEqual(await readdir(changed.stage), []);
  const odd = await setup(t, { mainClass: 'evil.Main' }); await assert.rejects(odd.prepare('0.29.2'), /Quilt/); assert.deepEqual(await readdir(odd.stage), []);
});

test('files only players need are kept for them and handed out with both packs, never loaded by the server', async t => {
  const web = await serve(t, url => Buffer.from('bytes of ' + url.slice(1)));
  const only = { client: 'required', server: 'unsupported' }, both = { client: 'required', server: 'required' };
  const file = await pack(t, { files: [item(web.origin, 'mods/lithium.jar', both), item(web.origin, 'mods/iris.jar', only), item(web.origin, 'resourcepacks/faithful.zip', only), item(web.origin, 'shaderpacks/bliss.zip', only)],
    entries: [['overrides/config/both.toml', 'both'], ['client-overrides/options.txt', 'fov:1'], ['client-overrides/config/iris.properties', 'shaderPack=bliss.zip'], ['client-overrides/mods/minimap.jar', 'PK minimap']] });
  const dir = path.join(await scratch(t), 'server'); await mkdir(dir); await writeFile(path.join(dir, 'fabric-server-launch.jar'), 'x');
  await populateServerDirFromMrpack(await parseMrpackArchive(file), dir, { testOrigin: web.origin });
  assert.deepEqual((await readdir(path.join(dir, 'mods'))), ['lithium.jar']); assert.deepEqual((await readdir(dir)).filter(name => /pack|options/.test(name)), [], 'the server folder itself stays clean');
  assert.deepEqual((await readdir(path.join(dir, 'seedhost-client-mods'))).sort(), ['iris.jar', 'minimap.jar']);
  for (const name of ['options.txt_old', 'OptionsShaders.txt', 'servers.essential.dat', 'servers.dat_old']) {
    await writeFile(path.join(dir, 'seedhost-client-files', name), 'private');
  }
  const out = await scratch(t), zip = path.join(out, 'pack.zip'), mrpack = path.join(out, 'pack.mrpack'), extras = ['config/iris.properties', 'resourcepacks/faithful.zip', 'shaderpacks/bliss.zip'];
  await exportClientPack(dir, zip, { name: 'Valley', gameVersion: '1.21.1', loader: 'fabric', loaderVersion: '0.19.5', address: 'valley.joinmc.link' });
  assert.deepEqual((await readZip(zip)).map(e => e.name).sort(), ['README.txt', ...extras, 'mods/iris.jar', 'mods/minimap.jar'].sort());
  await exportClientMrpack(dir, mrpack, { serverName: 'Valley' }); const names = (await readZip(mrpack)).map(e => e.name);
  for (const name of extras) assert.ok(names.includes('client-overrides/' + name), name);
  // A friend who opens that pack in SeedHost gets the same files again.
  const again = path.join(out, 'again'); await mkdir(again); await populateServerDirFromMrpack(await parseMrpackArchive(mrpack), again);
  assert.equal(await readFile(path.join(dir, 'seedhost-client-files', 'options.txt'), 'utf8'), 'fov:1', 'original untouched');
  assert.ok(!names.some(name => /options\.txt/i.test(name)));
  await assert.rejects(readFile(path.join(again, 'seedhost-client-files', 'options.txt')), { code: 'ENOENT' });
  assert.equal(await readFile(path.join(again, 'seedhost-client-files', 'config', 'iris.properties'), 'utf8'), 'shaderPack=bliss.zip');
});

test('a client file can’t leave its folder', async t => {
  await assert.rejects(parseMrpackArchive(await pack(t, { files: [item('https://cdn.modrinth.com', '../evil.zip', { client: 'required', server: 'unsupported' })] })), /unsafe|invalid/i);
});

test('the pack for friends names the Minecraft version, the loader and the address', async t => {
  const dir = path.join(await scratch(t), 'server'), out = path.join(await scratch(t), 'p.zip'); await mkdir(path.join(dir, 'seedhost-client-mods'), { recursive: true }); await writeFile(path.join(dir, 'seedhost-client-mods', 'iris.jar'), 'PK iris');
  const readme = async info => { await rm(out, { force: true }); await exportClientPack(dir, out, info); return (await readZip(out)).find(e => e.name === 'README.txt').data.toString(); };
  const full = await readme({ name: 'Valley', gameVersion: '1.21.1', loader: 'neoforge', loaderVersion: '21.1.200', address: 'valley.joinmc.link' });
  assert.match(full, /Minecraft 1\.21\.1/); assert.match(full, /NeoForge 21\.1\.200/); assert.match(full, /valley\.joinmc\.link/); assert.match(full, /Valley/);
  const bare = await readme({ name: 'Valley' }); assert.match(bare, /address your host shared/); assert.doesNotMatch(bare, /undefined|null/);
});

test('the app fills those in by itself', async t => {
  const root = await scratch(t), source = path.join(root, 'source'); await mkdir(path.join(source, 'seedhost-client-mods'), { recursive: true });
  for (const [name, data] of [['server.properties', 'server-port=0\n'], ['eula.txt', 'eula=true\n'], ['seedhost-client-mods/iris.jar', 'PK iris'], ['seedhost-mods.json', JSON.stringify({ version: 1, target: { loader: 'fabric', gameVersion: '1.21.1' }, mods: [] })]]) await writeFile(path.join(source, name), data);
  const app = new SeedHostApplication(path.join(root, 'profile'), await createIdentity(), { groupHandbackCheckMs: 0 }); await app.open(); t.after(() => app.close().catch(() => undefined));
  await app.importExisting(source, true); await app.exportClientPack(path.join(root, 'p.zip'), { address: 'valley.joinmc.link' });
  const text = (await readZip(path.join(root, 'p.zip'))).find(e => e.name === 'README.txt').data.toString();
  assert.match(text, /Minecraft 1\.21\.1/); assert.match(text, /Fabric/); assert.match(text, /valley\.joinmc\.link/);
});
