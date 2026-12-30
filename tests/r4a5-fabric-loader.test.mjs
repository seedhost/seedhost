import assert from 'node:assert/strict';
import test from 'node:test';
import path from 'node:path';
import fs from 'node:fs/promises';
import { fabricLauncherClassPath, readInstalledFabricLoader } from '../dist/src/core/fabric-loader.js';
import { clientPackContents } from '../dist/src/core/mrpack.js';
import { preflightContext } from '../dist/src/core/mod-safety.js';
import { detectServer } from '../dist/src/core/server-zip.js';
import { fabricServerDir, jarBytes, loaderJar, modJar } from './fabric-fixtures.mjs';
import { versionJar } from './zip-fixture.mjs';

const library = version => `libraries/net/fabricmc/fabric-loader/${version}/fabric-loader-${version}.jar`;
const active = '0.19.5';
async function fixture(t, selected = active) {
  const root = await fs.mkdtemp(path.join(process.env.TMPDIR, 'launch-version-'));
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const server = path.join(root, 'server');
  await fs.mkdir(path.join(server, 'mods'), { recursive: true });
  await fs.writeFile(path.join(server, 'mods/tools.jar'), await modJar(root, { id: 'tools', name: 'Tools' }));
  await fs.writeFile(path.join(server, 'server.jar'), versionJar('26.4'));
  await fs.writeFile(path.join(server, 'fabric-server-launcher.properties'), 'serverJar=server.jar');
  await fs.writeFile(path.join(server, 'seedhost-mods.json'), JSON.stringify({ version: 1, target: { loader: 'fabric', gameVersion: '26.4' }, mods: [] }));
  for (const version of ['0.18.0', active, '0.20.1']) {
    const file = path.join(server, library(version));
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, await loaderJar(root, version));
  }
  if (selected) {
    const manifest = 'Manifest-Version: 1.0\r\nMain-Class: net.fabricmc.loader.impl.launch.server.FabricServerLauncher\r\nClass-Path: ' + library(selected).replace('fabric-loader/', 'fabric-\r\n loader/') + '\r\n\r\n';
    await fs.writeFile(path.join(server, 'fabric-server-launch.jar'), await jarBytes(root, { 'META-INF/MANIFEST.MF': manifest }));
  }
  return { server, root };
}

for (const consumer of ['preflight', 'friends pack']) {
  test(`the ${consumer} follows the Fabric launcher, not a newer unused library`, async t => {
    const { server } = await fixture(t);
    assert.equal(await fabricLauncherClassPath(server), null, 'external files must not become SeedHost-managed');
    const version = consumer === 'preflight' ? (await preflightContext(server, null)).context.loaderVersion
      : (await clientPackContents(server)).dependencies['fabric-loader'];
    assert.equal(version, active);
    assert.deepEqual(await readInstalledFabricLoader(server), { layout: 'other', version: active });
  });
}

for (const fault of ['empty', 'missing']) {
  test(`${fault} active Fabric loader is not replaced by a guess from stale Maven folders`, async t => {
    const { server } = await fixture(t);
    const file = path.join(server, library(active));
    if (fault === 'empty') await fs.writeFile(file, ''); else await fs.rm(file);
    assert.deepEqual(await readInstalledFabricLoader(server), { layout: 'other', version: null });
  });
  test(`${fault} active Fabric loader stops a whole-server import before Java selection`, async t => {
    const { server } = await fixture(t);
    const file = path.join(server, library(active));
    if (fault === 'empty') await fs.writeFile(file, ''); else await fs.rm(file);
    await assert.rejects(detectServer(server, 'folder'), /missing|launcher|incomplete/i);
  });
}

test('without an explicit class path an abandoned empty Maven directory is not an installed loader', async t => {
  const { server } = await fixture(t, null);
  await fs.rm(path.join(server, library('0.20.1')));
  assert.deepEqual(await readInstalledFabricLoader(server), { layout: 'other', version: active });
});

test('SeedHost-managed libraries remain authoritative, and eligible for loader updates', async t => {
  const { root } = await fixture(t);
  const server = await fabricServerDir(root, path.join(root, 'managed'), { loader: active });
  assert.deepEqual(await fabricLauncherClassPath(server), ['libraries/lib-0.jar', 'libraries/lib-1.jar']);
  assert.deepEqual(await readInstalledFabricLoader(server), { layout: 'seedhost', version: active });
});
