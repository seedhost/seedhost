// Start checks must not refuse modpacks that really run. Each case is reduced from a popular pack: Backrooms: Found
// Footage (Fabric), Create+ (Forge) and Better MC (wrong size in its index). Fixture jars and loopback only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { checkMods, mavenRangeSatisfies, readServerMods } from '../dist/src/core/mod-preflight.js';
import { runModPreflight } from '../dist/src/core/mod-safety.js';
import { writeZip } from '../dist/src/core/zip.js';

const folder = async t => { const dir = await mkdtemp(path.join(process.env.TMPDIR, 'real-packs-')); t.after(() => rm(dir, { recursive: true, force: true })); return dir; };
const jar = (dir, name, entries) => writeZip(path.join(dir, name), Object.entries(entries).map(([entry, data]) => ({ name: entry, data: Buffer.from(data) })));
const bytes = async (dir, entries) => { await jar(dir, 'inner.tmp', entries); const data = await readFile(path.join(dir, 'inner.tmp')); await rm(path.join(dir, 'inner.tmp')); return data; };
const fabric = over => ({ 'fabric.mod.json': JSON.stringify({ schemaVersion: 1, version: '1.0.0', ...over }) });
const issues = async (dir, platform, gameVersion) => checkMods({ platform, gameVersion, loaderVersion: null, javaMajor: 17 }, await readServerMods(dir)).map(issue => `${issue.kind} ${issue.file} ${issue.dependency?.id ?? ''}`.trim());

test('Fabric: needing a client-only part of an installed mod is fine, as it is for Fabric Loader', async t => {
  const dir = await folder(t);
  const screen = await bytes(dir, fabric({ id: 'fabric-screen-api-v1', environment: 'client' }));
  await jar(dir, 'fabric-api.jar', { ...fabric({ id: 'fabric-api', jars: [{ file: 'META-INF/jars/screen.jar' }] }), 'META-INF/jars/screen.jar': screen });
  await jar(dir, 'chat.jar', fabric({ id: 'nochatreports', depends: { 'fabric-screen-api-v1': '*' } }));
  assert.deepEqual(await issues(dir, 'fabric', '1.20.1'), []);
  await jar(dir, 'needy.jar', fabric({ id: 'needy', depends: { 'really-absent': '*' } }));
  assert.deepEqual(await issues(dir, 'fabric', '1.20.1'), ['missing needy.jar really-absent'], 'what is not there at all is still reported');
});

test('Fabric: a client-only mod another mod needs stays; moving it out would break that mod', async t => {
  const dir = await folder(t);
  await jar(dir, 'modmenu.jar', fabric({ id: 'modmenu', environment: 'client' }));
  assert.deepEqual(await issues(dir, 'fabric', '1.20.1'), ['client-only modmenu.jar']);
  await jar(dir, 'config.jar', fabric({ id: 'config', depends: { modmenu: '*' } }));
  assert.deepEqual(await issues(dir, 'fabric', '1.20.1'), []);
});

test('Forge: a library jar that carries its mod inside (Kotlin for Forge) counts as installed', async t => {
  const dir = await folder(t);
  const toml = (id, version, deps = '') => `modLoader="javafml"\nloaderVersion="[43,)"\n[[mods]]\nmodId="${id}"\nversion="${version}"\n${deps}`;
  const inner = await bytes(dir, { 'META-INF/mods.toml': toml('kotlinforforge', '3.12.0') });
  await jar(dir, 'kff-all.jar', { 'META-INF/MANIFEST.MF': 'Manifest-Version: 1.0\r\nFMLModType: LIBRARY\r\n', 'META-INF/jarjar/metadata.json': JSON.stringify({ jars: [{ path: 'META-INF/jarjar/kffmod.jar' }] }), 'META-INF/jarjar/kffmod.jar': inner });
  await jar(dir, 'jetpack.jar', { 'META-INF/mods.toml': toml('create_jetpack', '3.4.2', '[[dependencies.create_jetpack]]\nmodId="kotlinforforge"\nmandatory=true\nversionRange="[3.9.1,)"\nside="BOTH"\n') });
  assert.deepEqual(await issues(dir, 'forge', '1.19.2'), []);
});

test('Forge version ranges follow Maven, the way Forge itself compares them', () => {
  const ok = [['1.19.2-5.1.6.4', '[1.19-5.1.0.0,)'], ['1.8.2-55', '[1.8-54,)'], ['1.0.12a', '[1.0.12,)'], ['1.19.2-3.0.0.6', '[1.19-3.0.0.3,)'],
    ['1.0.0-beta.47+1.20.1', '[1.0.0-beta.18,)'], ['1.0', '[1.0.0]'], ['1.0', '[1.0-rc1,)'], ['1.0-rc1', '[1.0-beta5,)'], ['1.20.1', '[1.20,1.21)'], ['1.10', '[1.9,)'], ['2.0-SNAPSHOT', '(,2.0)']];
  const no = [['1.19-5.1.0.0', '[1.19.2-5.1.0.0,)'], ['1.0-beta', '[1.0,)'], ['1.0-alpha2', '[1.0-beta1,)'], ['1.20.2', '[1.20.1,1.20.2)'], ['5.1.6', '[5.1.7,)'], ['1.9', '[1.10,)']];
  for (const [version, range] of ok) assert.equal(mavenRangeSatisfies(version, range), true, `${version} in ${range}`);
  for (const [version, range] of no) assert.equal(mavenRangeSatisfies(version, range), false, `${version} not in ${range}`);
});

test('Fabric: a mod whose metadata has raw tabs or line breaks in its text is still seen, as Fabric sees it', async t => {
  const dir = await folder(t);
  await jar(dir, 'better-end.jar', { 'fabric.mod.json': '{"schemaVersion":1,"id":"betterend","version":"4.0.14","description":"line one\n\tline \\"two\\""}' });
  await jar(dir, 'ships.jar', fabric({ id: 'ships', depends: { betterend: '*' } }));
  assert.deepEqual(await issues(dir, 'fabric', '1.20.1'), []);
});

test('a library the pack only gave to players is copied to the server when a server mod needs it', async t => {
  const dir = await folder(t), mods = path.join(dir, 'mods'), players = path.join(dir, 'seedhost-client-mods');
  await mkdir(mods); await mkdir(players); await mkdir(path.join(dir, 'staging'));
  await writeFile(path.join(dir, 'seedhost-mods.json'), JSON.stringify({ version: 1, target: { loader: 'fabric', gameVersion: '1.20.1' }, mods: [] }));
  await jar(mods, 'chipped.jar', fabric({ id: 'chipped', depends: { athena: '>=3.1.1', modmenu: '*', toolib: '>=2.0.0' } }));
  await jar(players, 'athena.jar', fabric({ id: 'athena', version: '3.1.2' }));
  await jar(players, 'modmenu.jar', fabric({ id: 'modmenu', environment: 'client' }));
  await jar(players, 'toolib.jar', fabric({ id: 'toolib', version: '1.0.0' }));
  const offline = new Proxy({}, { get: () => async () => { throw new Error('offline'); } });
  const report = await runModPreflight({ serverDir: dir, executable: null, stagingRoot: path.join(dir, 'staging'), modrinth: offline, serverSetup: offline, allowInstall: true, log: () => {} });
  assert.deepEqual((await readdir(mods)).sort(), ['athena.jar', 'chipped.jar', 'modmenu.jar']);
  assert.deepEqual((await readdir(players)).sort(), ['athena.jar', 'modmenu.jar', 'toolib.jar'], 'players keep theirs');
  assert.deepEqual(report.blocking.map(issue => issue.dependency.id), ['toolib'], 'a too-old copy is not used');
});

test('several bundled copies of a library: one that fits is enough, and a break counts only when none escapes it', async t => {
  const dir = await folder(t);
  const cloth = version => bytes(dir, fabric({ id: 'cloth-config', version }));
  const bundling = async (id, version, over = {}) => jar(dir, `${id}.jar`, { ...fabric({ id, jars: [{ file: 'c.jar' }], ...over }), 'c.jar': await cloth(version) });
  await bundling('elevator', '13.0.121'); await bundling('vinery', '11.1.136');
  await jar(dir, 'grave.jar', fabric({ id: 'grave', depends: { 'cloth-config': '^11.0.0' }, breaks: { 'cloth-config': '>=13' } }));
  assert.deepEqual(await issues(dir, 'fabric', '1.20.1'), []);
  await rm(path.join(dir, 'vinery.jar'));
  assert.deepEqual(await issues(dir, 'fabric', '1.20.1'), ['dependency-version grave.jar cloth-config', 'breaks grave.jar cloth-config']);
});

test('a pack that forgot Sinytra Connector gets it from its real Modrinth page', async t => {
  const dir = await folder(t); await mkdir(path.join(dir, 'mods')); await mkdir(path.join(dir, 'staging'));
  await writeFile(path.join(dir, 'seedhost-mods.json'), JSON.stringify({ version: 1, target: { loader: 'forge', gameVersion: '1.20.1' }, mods: [] }));
  await jar(path.join(dir, 'mods'), 'extras.jar', { 'META-INF/mods.toml': 'modLoader="javafml"\n[[mods]]\nmodId="connectorextras"\nversion="1.11.2"\n[[dependencies.connectorextras]]\nmodId="connectormod"\nmandatory=true\nversionRange="[1.0.0-beta.18,)"\nside="BOTH"\n' });
  const asked = [];
  const modrinth = new Proxy({}, { get: () => async (...args) => { asked.push(JSON.stringify(args)); throw new Error('offline'); } });
  await runModPreflight({ serverDir: dir, executable: null, stagingRoot: path.join(dir, 'staging'), modrinth, serverSetup: modrinth, allowInstall: true, log: () => {} });
  assert.ok(asked.some(call => /"connector"/.test(call)), asked.join(' | '));
});
