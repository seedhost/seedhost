import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { exportClientMrpack } from '../dist/src/core/mrpack.js';
import { readZip } from '../dist/src/core/zip.js';

test('offline export refuses a same-size mod replacement during lookup and preserves the last pack', async t => {
  const root = await mkdtemp(path.join(process.env.TMPDIR, 'pack-export-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const server = path.join(root, 'server'), target = path.join(root, 'last.mrpack');
  await mkdir(server);
  const filePath = path.join(server, 'lights.jar');
  await writeFile(filePath, 'selected');
  const prepared = { mods: [{ name: 'lights.jar', versionId: 'LightV01', filePath, clientSide: 'required' }], files: [], dependencies: { minecraft: '1.21.4' } };
  const options = { serverName: 'Scratch', prepared };
  await exportClientMrpack(server, target, options);
  const original = await readFile(target);
  const client = { async version() {
    await writeFile(filePath, 'switched');
    throw new Error('Offline');
  } };
  await assert.rejects(exportClientMrpack(server, target, { ...options, client }), /lights.jar/);
  assert.deepEqual(await readFile(target), original);
  assert.deepEqual((await readdir(root)).sort(), ['last.mrpack', 'server']);
  const result = await exportClientMrpack(server, target, options);
  assert.equal(result.overrideMods, 1);
  const mod = (await readZip(target)).find(entry => entry.name === 'overrides/mods/lights.jar');
  assert.equal(mod.data.toString(), 'switched');
});

test('Modrinth handoff merges a supplied server list once, without changing a separate share export', async t => {
  const { SeedHostApplication } = await import('../dist/src/core/application.js');
  const { createIdentity } = await import('../dist/src/core/peer-transport.js');
  const { fabricServerDir, fakeModrinth } = await import('./fabric-fixtures.mjs');
  const { readServerList, withServer } = await import('../dist/src/core/server-list-file.js');
  const root = await mkdtemp(path.join(process.env.TMPDIR, 'pack-list-'));
  const home = path.join(root, 'fake-host');
  const file = path.join(home, 'Modrinth App', 'Modrinth App.exe');
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, 'fixture marker only');
  const handed = [];
  const launcherHost = { platform: 'win32', home, cores: 8, totalMiB: 16384, env: { APPDATA: home, LOCALAPPDATA: home },
    open: async (cmd, args) => { handed.push({ cmd, args }); }, isRunning: async () => false, fetchJson: async () => { throw new Error('Offline'); } };
  const { client } = await fakeModrinth(t, []);
  const app = new SeedHostApplication(path.join(root, 'profile'), await createIdentity(), {
    launcherHost, modrinth: client, playerAddress: async () => 'world.example', groupHandbackCheckMs: 0,
  });
  t.after(async () => { try { await app.close(); } finally { await rm(root, { recursive: true, force: true, maxRetries: 5 }); } });
  const source = await fabricServerDir(root, path.join(root, 'source'), { mods: [{ id: 'lights', name: 'Lights' }] });
  const supplied = withServer(null, { name: 'My friend', address: 'friend.example' });
  await mkdir(path.join(source, 'seedhost-client-files'));
  await writeFile(path.join(source, 'seedhost-client-files', 'Servers.dat'), supplied);
  await app.open();
  await app.importExisting(source, true);
  const result = await app.addPackToLauncher('modrinth', { downloadsDir: home });
  assert.equal(result.state, 'handed');
  assert.equal(handed.length, 1);
  assert.equal(handed[0].cmd, file);
  const servers = async archive => {
    const lists = (await readZip(archive)).filter(entry => entry.name.toLowerCase() === 'client-overrides/servers.dat');
    assert.equal(lists.length, 1);
    return readServerList(lists[0].data).map(row => row.ip).sort();
  };
  assert.deepEqual(await servers(handed[0].args[0]), ['friend.example', 'world.example']);
  const share = path.join(root, 'share.mrpack');
  await app.exportClientMrpack(share);
  assert.deepEqual(await servers(share), ['friend.example']);
});
