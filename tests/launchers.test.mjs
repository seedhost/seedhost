import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { addPackToLauncher, listLaunchers, launcherEnvironment } from '../dist/src/core/launchers.js';
import { validateCall } from '../dist/src/core/ipc-policy.js';
import { clientPackContents, exportClientMrpack } from '../dist/src/core/mrpack.js';
import { exportClientPack } from '../dist/src/core/mods.js';
import { readZip } from '../dist/src/core/zip.js';
import { makePng } from './png-fixture.mjs';

const PHOTO = makePng(64, 64);

async function setup(t) {
  const home = await mkdtemp(path.join(process.env.TMPDIR, 'pack-test-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const opens = [];
  const host = launcherEnvironment({ platform: 'win32', home, cores: 12, totalMiB: 16384,
    env: { APPDATA: home, LOCALAPPDATA: home, JAVA_TOOL_OPTIONS: '-XX:+UseG1GC' },
    isRunning: async () => false, open: async (...args) => { opens.push(args); },
    fetchJson: async () => ({ id: 'fabric-loader-0.20.1-26.3', inheritsFrom: '26.3' }) });
  async function put(name, value = '') {
    const file = path.join(home, name);
    await mkdir(path.dirname(file), { recursive: true }); await writeFile(file, value); return file;
  }
  const pack = { name: 'Hills', gameVersion: '26.3', loader: 'fabric', loaderVersion: '0.20.1',
    files: [{ name: 'mods/demo.jar', path: await put('demo.jar', 'mod') }, { name: 'config/iris.properties', path: await put('iris.properties', 'preset') }] };
  const options = { handoverDir: home, downloadsDir: home, writeMrpack: file => writeFile(file, 'pack') };
  return { home, host, put, opens, pack, options, add: id => addPackToLauncher(id, pack, options, host) };
}

test('Prism uses the configured folder and creates new instances without changing existing ones or forcing a second GC', async t => {
  const { home, host, put, add } = await setup(t);
  await put('PrismLauncher/prismlauncher.cfg', '[General]\nInstanceDir=custom\n');
  assert.equal((await listLaunchers('fabric', host))[0].id, 'prism');
  const first = await add('prism'), second = await add('prism');
  assert.notEqual(first.instance, second.instance);
  for (const { instance } of [first, second]) {
    const get = rel => readFile(path.join(home, 'PrismLauncher/custom', instance, rel), 'utf8');
    assert.equal(await get('minecraft/config/iris.properties'), 'preset');
    assert.equal(JSON.parse(await get('mmc-pack.json')).components[1].version, '0.20.1');
    assert.doesNotMatch(await get('instance.cfg'), /UseZGC/);
  }
});

test('Minecraft adds a separate installation, preserving existing profiles and refusing concurrent edits', async t => {
  const { home, host, put, add } = await setup(t);
  const original = { profiles: { current: { name: 'Original' } }, settings: { custom: 123 } };
  const file = await put('.minecraft/launcher_profiles.json', JSON.stringify(original));
  host.isRunning = async () => true;
  await assert.rejects(add('minecraft'), /Close/);
  host.isRunning = async () => false;
  const first = await add('minecraft');
  const saved = JSON.parse(await readFile(file, 'utf8'));
  assert.deepEqual(saved.profiles.current, original.profiles.current);
  assert.deepEqual(saved.settings, original.settings);
  const profile = Object.values(saved.profiles).find(p => p.name === first.instance);
  assert.equal(await readFile(path.join(profile.gameDir, 'mods/demo.jar'), 'utf8'), 'mod');
  host.fetchJson = async () => { await writeFile(file, JSON.stringify(original)); return { id: 'fabric-loader-0.20.1-26.3' }; };
  await assert.rejects(add('minecraft'), /changed/);
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), original);
  assert.deepEqual(await readdir(path.join(home, '.minecraft/seedhost')), [first.instance]);
});

test('A world without player mods still makes an instance, and a missing Downloads folder is created', async t => {
  const { home, put, pack, options, host } = await setup(t);
  await put('PrismLauncher/prismlauncher.cfg', '[General]\n'); await put('Programs/CurseForge Windows/CurseForge.exe');
  const { instance } = await addPackToLauncher('prism', { ...pack, files: [] }, options, host);
  assert.ok((await readdir(path.join(home, 'PrismLauncher/instances', instance))).includes('mmc-pack.json'));
  const downloadsDir = path.join(home, 'No', 'Downloads');
  const { file } = await addPackToLauncher('curseforge', pack, { ...options, downloadsDir }, host);
  assert.deepEqual(await readdir(downloadsDir), [path.basename(file)]);
});

test('Linux: the pack goes to the same copy of the launcher that SeedHost opens', async t => {
  const { home, put, pack, options, host, opens } = await setup(t);
  Object.assign(host, { platform: 'linux', env: { PATH: '' } });
  // Prism from Flatpak was installed but never opened; the native one is in use. For Minecraft it is the other way round.
  await put('.local/share/flatpak/exports/bin/org.prismlauncher.PrismLauncher');
  const native = await put('.local/bin/prismlauncher'); await put('.local/share/PrismLauncher/prismlauncher.cfg', '[General]\n');
  await addPackToLauncher('prism', pack, options, host);
  assert.equal(opens.at(-1)[0], native);
  await put('.minecraft/launcher_profiles.json', '{"profiles":{}}');
  const flatpak = await put('.local/share/flatpak/exports/bin/com.mojang.Minecraft'), used = await put('.var/app/com.mojang.Minecraft/.minecraft/launcher_profiles.json', '{"profiles":{}}');
  await addPackToLauncher('minecraft', pack, options, host);
  assert.equal(opens.at(-1)[0], flatpak);
  assert.equal(Object.keys(JSON.parse(await readFile(used, 'utf8')).profiles).length, 1);
});

test('The new instance carries the server photo, and keeps the launcher’s own picture when there is none', async t => {
  const { home, put, pack, add } = await setup(t);
  await put('PrismLauncher/prismlauncher.cfg', '[General]\nIconsDir=pictures\n');
  const profiles = await put('.minecraft/launcher_profiles.json', '{"profiles":{}}');
  const config = async ({ instance }) => readFile(path.join(home, 'PrismLauncher/instances', instance, 'instance.cfg'), 'utf8');
  const plain = await add('prism');
  assert.match(await config(plain), /^iconKey=default$/m);
  await add('minecraft');
  assert.equal(Object.values(JSON.parse(await readFile(profiles, 'utf8')).profiles)[0].icon, 'Grass');

  pack.icon = PHOTO;
  const key = /^iconKey=(seedhost_[a-f0-9]{16})$/m.exec(await config(await add('prism')))?.[1];
  assert.ok(key);
  assert.deepEqual(await readFile(path.join(home, 'PrismLauncher/pictures', `${key}.png`)), PHOTO);
  assert.match(await config(await add('prism')), new RegExp(`^iconKey=${key}$`, 'm'), 'the same photo is stored once');
  assert.equal((await readdir(path.join(home, 'PrismLauncher/pictures'))).length, 1);
  const added = await add('minecraft');
  assert.equal(Object.values(JSON.parse(await readFile(profiles, 'utf8')).profiles).find(p => p.name === added.instance).icon, `data:image/png;base64,${PHOTO.toString('base64')}`);
});

test('The shared pack holds the server photo; with a shader it leaves out SeedGen, which crashes the game', async t => {
  const { home, put } = await setup(t);
  await put('world/server-icon.png', PHOTO);
  await put('world/mods/Distant Horizons SeedGen 0.9.1 for 26.3 Fabric.jar', 'seedgen');
  await put('world/mods/DistantHorizons-3.3.4-26.3-fabric-neoforge.jar', 'horizons');
  await put('world/seedhost-client-mods/Distant Horizons SeedGen 0.9.1 for 26.3 Fabric.jar', 'seedgen');
  await put('world/libraries/net/fabricmc/fabric-loader/0.20.1/fabric-loader-0.20.1.jar', '');
  const world = path.join(home, 'world'), names = async () => (await clientPackContents(world)).mods.map(mod => mod.name).sort();
  assert.equal((await names()).length, 2, 'without a shader players keep SeedGen');
  await put('world/seedhost-client-mods/iris-fabric-1.11.7+mc26.3.jar', 'iris');
  assert.deepEqual(await names(), ['DistantHorizons-3.3.4-26.3-fabric-neoforge.jar', 'iris-fabric-1.11.7+mc26.3.jar']);
  const file = path.join(home, 'friends.mrpack');
  await exportClientMrpack(world, file, { serverName: 'Hills' });
  assert.deepEqual((await readZip(file)).find(entry => entry.name === 'client-overrides/icon.png')?.data, PHOTO);
  await exportClientPack(world, path.join(home, 'friends.zip'));
  assert.ok(!(await readZip(path.join(home, 'friends.zip'))).some(entry => /SeedGen/.test(entry.name)));
});

test('Modrinth receives the pack by path, not a shell command. Only launcher IDs cross IPC', async t => {
  const { put, opens, add } = await setup(t);
  const exe = await put('Modrinth App/Modrinth App.exe');
  assert.equal((await add('modrinth')).state, 'handed');
  assert.equal(opens[0][0], exe); assert.equal(opens[0][1].length, 1);
  assert.match(opens[0][1][0], /\.mrpack$/); assert.equal(await readFile(opens[0][1][0], 'utf8'), 'pack');
  const url = 'file:///desktop/index.html';
  const invoke = p => validateCall('addPackToLauncher', p, url, url, { senderId: 1, expectedSenderId: 1, isMainFrame: true });
  assert.deepEqual(invoke({ launcher: 'prism' }), { launcher: 'prism' });
  assert.throws(() => invoke({ launcher: 'modrinth', path: exe }), /Invalid launcher/);
  assert.throws(() => invoke({ launcher: exe }), /Invalid launcher/);
});

test('Windows 26.3 Voxy SeedGen uses conservative startup concurrency without forcing a collector',async t=>{
 const {home,pack,put,add}=await setup(t);await put('PrismLauncher/prismlauncher.cfg','[General]');
 pack.files.push({name:'mods/Voxy SeedGen 0.3.1 26.3 Fabric.jar',path:await put('addon.jar','addon')});
 const {instance}=await add('prism');const text=await readFile(path.join(home,'PrismLauncher/instances',instance,'instance.cfg'),'utf8');
 assert.match(text,/ActiveProcessorCount=4/);assert.doesNotMatch(text,/UseZGC/);
});
