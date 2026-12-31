import assert from 'node:assert/strict';
import test from 'node:test';
import path from 'node:path';
import fs from 'node:fs/promises';
import { detectServer, extractZip, findServerRoot, resolveImportTarget } from '../dist/src/core/server-zip.js';
import { buildZip, versionJar } from './zip-fixture.mjs';

const one = (name, data) => buildZip([{ name, data }]);
const mod = one('fabric.mod.json', JSON.stringify({ schemaVersion: 1, id: 'paper_planes', version: '1.0' }));
const settings = { 'server.properties': 'level-name=season', 'season/level.dat': 'Season A' };
async function source(t, files, from = 'folder') {
  const root = await fs.mkdtemp(path.join(process.env.TMPDIR, 'detect-launch-'));
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const dir = path.join(root, 'Server');
  await fs.mkdir(dir);
  if (from === 'zip') {
    const archive = path.join(root, 'Server.zip');
    await fs.writeFile(archive, buildZip(Object.entries(files).map(([name, data]) => ({ name: 'Server/' + name, data }))));
    await extractZip(archive, dir);
    return findServerRoot(dir);
  }
  for (const [name, data] of Object.entries(files)) {
    const dest = path.join(dir, name);
    await fs.mkdir(path.dirname(dest), { recursive: true });
    await fs.writeFile(dest, data);
  }
  return dir;
}

for (const [name, jar] of [
  ['mods/paper-1.21.1.jar', mod], ['mods/server.jar', mod],
  ['plugins/paper-1.21.1.jar', one('plugin.yml', 'name: PaperTools')],
  ['mods/forge-1.20.1-47.1.1.jar', one('META-INF/mods.toml', '[[mods]]\nmodId="library"')],
]) {
  test(`selecting ${name} means the containing server, not the add-on directory`, async t => {
    const root = await source(t, { ...settings, 'server.jar': versionJar('1.21.1'), [name]: jar });
    const target = await resolveImportTarget(path.join(root, name));
    assert.equal(target.path, root);
    assert.equal(await fs.readFile(path.join(target.path, 'season/level.dat'), 'utf8'), 'Season A');
    assert.equal((await detectServer(target.path, 'folder')).loader, 'vanilla');
  });
  test(`a ZIP of just ${name} is not a complete server`, async t => {
    const root = await source(t, { [name]: jar }, 'zip');
    await assert.rejects(detectServer(root), /Mods tab|mod or plugin/i);
  });
}

test('a launcher client version JAR is not a standalone dedicated server', async t => {
  const client = versionJar('26.4', [{ name: 'net/minecraft/client/main/Main.class', data: 'client marker' }]);
  const root = await source(t, { '26.4.jar': client });
  await assert.rejects(detectServer(root, 'folder'), /client|player.s game|dedicated server/i);
});

for (const loader of ['fabric', 'quilt']) {
  const launch = `${loader}-server-launch.jar`, config = `${loader}-server-launcher.properties`;
  const base = { ...settings, [launch]: one('META-INF/MANIFEST.MF', 'Manifest-Version: 1.0\r\n'),
    'server.jar': versionJar('1.16.5'), '.fabric/server/1.21.2-server.jar': versionJar('1.21.2'), 'mods/tools.jar': mod };
  for (const from of ['zip', 'folder']) {
    test(`${from}: ${loader} imports the version actually named in launcher properties`, async t => {
      const root = await source(t, { ...base, [config]: '# serverJar=ignored.jar\nserverJar=server.jar\nserverJar = Current Vanilla.jar\n', 'Current Vanilla.jar': versionJar('26.4') }, from);
      assert.deepEqual(await detectServer(root, from), { loader, gameVersion: '26.4', args: ['-jar', launch, 'nogui'], mods: 1 });
    });
  }
  for (const problem of ['missing', 'empty', 'add-on', 'self', 'outside']) {
    test(`${loader}: ${problem} launcher dependency does not fall back to a stale server.jar`, async t => {
      const jar = problem === 'outside' ? '../sibling.jar' : problem === 'self' ? launch : 'vanilla.jar';
      const files = { ...base, [config]: `serverJar=${jar}\n` };
      if (problem === 'empty' || problem === 'add-on') files[jar] = problem === 'empty' ? '' : mod;
      const root = await source(t, files);
      await fs.writeFile(path.join(root, '../sibling.jar'), versionJar('1.20.1'));
      await assert.rejects(detectServer(root, 'folder'), /serverJar|launcher|missing|mod or plugin/i);
      assert.equal(await fs.readFile(path.join(root, 'season/level.dat'), 'utf8'), 'Season A');
    });
  }
}

test('a one-file Fabric launch does not silently upgrade a release candidate to the final game', async t => {
  const jar = 'fabric-server-mc.26.4-rc-2-loader.0.19.5-launcher.1.0.1.jar';
  const root = await source(t, { ...settings, [jar]: one('meta', 'fixture') });
  assert.equal((await detectServer(root)).gameVersion, '26.4-rc-2');
});

test('one-file Fabric installers ignore a stale split-launcher config', async t => {
  const jar = 'fabric-server-mc.1.21.4-loader.0.19.5-launcher.1.0.1.jar';
  const root = await source(t, { ...settings, [jar]: one('meta', 'fixture'), 'fabric-server-launcher.properties': 'serverJar=removed.jar' });
  assert.equal((await detectServer(root)).gameVersion, '1.21.4');
});

for (const build of ['minecraftforge/forge/1.20.1-47.3.0', 'neoforged/neoforge/21.1.77']) {
  test(`empty ${build} argument file cannot be launched`, async t => {
    const file = `libraries/net/${build}/${process.platform === 'win32' ? 'win' : 'unix'}_args.txt`;
    const root = await source(t, { ...settings, [file]: '', 'run.bat': `java @${file}` });
    await assert.rejects(detectServer(root, 'folder'), /empty|arguments|incomplete/i);
    await fs.writeFile(path.join(root, file), 'fixture arguments');
    assert.equal((await detectServer(root, 'folder')).args[0], '@' + file);
  });
}

for (const file of ['server.jar', 'libraries/lib-0.jar']) {
  test(`a missing ${file} cannot hide behind a cached version on a SeedHost Fabric server`, async t => {
    const jar = one('META-INF/MANIFEST.MF', 'Manifest-Version: 1.0\r\nMain-Class: net.fabricmc.loader.impl.launch.server.FabricServerLauncher\r\nClass-Path: libraries/lib-0.jar\r\n\r\n');
    const root = await source(t, { ...settings, 'server.jar': versionJar('26.4'), 'libraries/lib-0.jar': 'fixture',
      'fabric-server-launch.jar': jar, '.fabric/server/1.21.1-server.jar': versionJar('1.21.1') });
    assert.equal((await detectServer(root)).gameVersion, '26.4');
    await fs.rm(path.join(root, file));
    await assert.rejects(detectServer(root), /incomplete|launcher|missing/i);
  });
}
