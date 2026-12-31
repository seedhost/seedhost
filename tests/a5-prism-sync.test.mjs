import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, readFile, writeFile, rm, readdir } from 'node:fs/promises';
import path from 'node:path';
import { launcherEnvironment, addPackToLauncher } from '../dist/src/core/launchers.js';
import { PACK_MARKER, fileHash, markerData, syncLauncherPack } from '../dist/src/core/launcher-sync.js';

async function fixture(t) {
  const home = await mkdtemp(path.join(process.env.TMPDIR, 'prism-version-'));
  t.after(() => rm(home, { recursive: true, force: true, maxRetries: 5 }));
  const host = launcherEnvironment({ platform: 'win32', home, env: { APPDATA: home, LOCALAPPDATA: home },
    cores: 8, totalMiB: 16384, isRunning: async () => false, open: async () => {} });
  await mkdir(path.join(home, 'PrismLauncher'));
  await writeFile(path.join(home, 'PrismLauncher/prismlauncher.cfg'), '[General]\n');
  const id = randomUUID(), old = path.join(home, 'old.jar'), next = path.join(home, 'new.jar');
  await writeFile(old, 'original mod');
  await writeFile(next, 'new mod');
  const target = { gameVersion: '1.21.1', loader: 'fabric', loaderVersion: '0.16.0' };
  const { instance } = await addPackToLauncher('prism', { ...target, name: 'Hills', files: [{ name: 'mods/old.jar', path: old }],
    extra: [{ name: PACK_MARKER, data: markerData(id) }] }, { writeMrpack: async () => {}, handoverDir: home, downloadsDir: home }, host);
  const folder = path.join(home, 'PrismLauncher/instances', instance);
  const pack = { ...target, id, serverId: 'world-a', launcher: 'prism', instance, files: { 'mods/old.jar': await fileHash(old) },
    serverName: 'Hills', address: null, addedAt: Date.now(), found: true, signature: null, syncedAt: null, problem: null };
  const want = { serverName: 'Hills', address: null, gameVersion: '1.21.4', loader: 'fabric', loaderVersion: '0.16.9',
    files: [{ name: 'mods/new.jar', path: next }] };
  return { pack, want, host, next, manifest: path.join(folder, 'mmc-pack.json'), mods: path.join(folder, 'minecraft/mods') };
}

for (const problem of ['missing source', 'blocked destination', 'missing config', 'blocked config', 'player version', 'player loader']) {
  test(`Prism keeps the previous instance usable on a version sync with ${problem}`, async t => {
    const { pack, want, host, next, manifest, mods } = await fixture(t);
    const original = await readFile(manifest, 'utf8');
    if (problem.endsWith('config')) {
      want.files.push({ name: 'config/video.json', path: next + '.json' });
      if (problem === 'blocked config') {
        await writeFile(next + '.json', '{}');
        await mkdir(path.join(mods, '../config/video.json'));
      }
    }
    if (problem === 'missing source') await rm(next);
    if (problem === 'blocked destination') await mkdir(path.join(mods, 'new.jar'));
    if (problem.startsWith('player')) {
      const data = JSON.parse(original);
      if (problem === 'player version') data.components[0].version = '1.21.2';
      else data.components[1].version = '0.17.0';
      await writeFile(manifest, JSON.stringify(data));
    }
    const before = await readFile(manifest, 'utf8');
    const result = await syncLauncherPack(pack, want, 'new', host).catch(error => error);
    assert.equal(await readFile(manifest, 'utf8'), before, 'must not commit a new Minecraft or loader version');
    assert.equal(await readFile(path.join(mods, 'old.jar'), 'utf8'), 'original mod');
    assert.match(result.message ?? result.pack.problem, /changed|unexpected|again|paused/i);
    if (problem === 'missing config') await writeFile(next + '.json', '{}');
    if (problem === 'blocked config') await rm(path.join(mods, '../config/video.json'), { recursive: true });
    if (problem === 'missing source') await writeFile(next, 'new mod');
    if (problem === 'blocked destination') await rm(path.join(mods, 'new.jar'), { recursive: true });
    if (problem.startsWith('player')) await writeFile(manifest, original);
    const retry = await syncLauncherPack(result.pack ?? pack, want, 'new', host);
    assert.equal(retry.pack.problem, null);
    assert.deepEqual(await readdir(mods), ['new.jar']);
    assert.deepEqual(JSON.parse(await readFile(manifest, 'utf8')).components.map(c => c.version), ['1.21.4', '0.16.9']);
  });
}
