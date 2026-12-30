import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { launcherEnvironment } from '../dist/src/core/launchers.js';
import { PACK_MARKER, markerData, syncLauncherPack, unlinkLauncherServer } from '../dist/src/core/launcher-sync.js';
import { readServerList, withServer } from '../dist/src/core/server-list-file.js';

const old = 'hills.invalid', next = 'coast.invalid';
async function setup(t, rows) {
  const home = await mkdtemp(path.join(process.env.TMPDIR, 'linked-world-'));
  t.after(() => rm(home, { recursive: true, force: true, maxRetries: 5 }));
  const host = launcherEnvironment({ platform: 'win32', home, cores: 8, totalMiB: 16384,
    env: { APPDATA: home, LOCALAPPDATA: home }, isRunning: async () => false, open: async () => assert.fail('no launcher') });
  const instance = 'Seaside (SeedHost)', dir = path.join(home, 'ModrinthApp', 'profiles', instance);
  await mkdir(path.dirname(path.join(dir, PACK_MARKER)), { recursive: true });
  const id = randomUUID();
  await writeFile(path.join(dir, PACK_MARKER), markerData(id));
  const list = path.join(dir, 'servers.dat');
  await writeFile(list, rows);
  const pack = { id, serverId: 'one', launcher: 'modrinth', instance, addedAt: Date.now(), found: true, files: {},
    serverName: 'Hills', address: old, gameVersion: '26.3', loader: 'fabric', loaderVersion: '0.20.1',
    signature: null, syncedAt: null, problem: null, ownsAddress: true };
  const sync = () => syncLauncherPack(pack, { serverName: 'Seaside', address: next, gameVersion: '26.3', loader: 'fabric', loaderVersion: '0.20.1', files: [] }, 'new-world-signature', host);
  return { host, list, sync };
}

function duplicatedAddress(playerName) {
  // Build a normal NBT list first, then give the player row the same address (as permitted in Minecraft).
  const data = withServer(withServer(null, { name: 'Hills', address: old }), { name: playerName, address: 'alias.invalid' });
  const offset = data.indexOf('alias.invalid');
  assert.ok(offset > 0);
  data.write(old, offset, 'ascii');
  return data;
}

test('launcher sync and unlink preserve a player row sharing the old address', async t => {
  const { host, list, sync } = await setup(t, duplicatedAddress('My own label'));
  const { pack } = await sync();
  assert.deepEqual(readServerList(await readFile(list)), [{ name: 'My own label', ip: old }, { name: 'Seaside', ip: next }]);
  await unlinkLauncherServer(pack, host);
  assert.deepEqual(readServerList(await readFile(list)), [{ name: 'My own label', ip: old }]);
});

test('two indistinguishable old rows are not safe to edit: leave bytes and a retryable link', async t => {
  const original = duplicatedAddress('Hills');
  const { list, sync } = await setup(t, original);
  const { pack } = await sync();
  assert.ok(original.equals(await readFile(list)), 'ambiguous duplicate must not move');
  assert.equal(pack.address, old);
  assert.ok(pack.problem);
  await writeFile(list, withServer(null, { name: 'Hills', address: old }));
  await sync();
  assert.deepEqual(readServerList(await readFile(list)), [{ name: 'Seaside', ip: next }]);
});

test('a new address already in the list is not renamed, claimed and deleted as the synced world', async t => {
  const original = withServer(withServer(null, { name: 'Hills', address: old }), { name: 'Hills', address: next });
  const { host, list, sync } = await setup(t, original);
  const { pack } = await sync();
  await unlinkLauncherServer(pack, host);
  assert.ok(readServerList(await readFile(list)).some(row => row.ip === next && row.name === 'Hills'), 'player entry lost on unlink');
});
