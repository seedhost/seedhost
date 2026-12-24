import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { SeedHostApplication } from '../dist/src/core/application.js';
import { downloadCloudSnapshotToFolder, encryptCloudSyncBlob, uploadServerSnapshotToCloud } from '../dist/src/core/cloud-sync.js';
import { createIdentity } from '../dist/src/core/peer-transport.js';
import { PremiumClient } from '../dist/src/core/premium-client.js';
import { ServerSetupClient } from '../dist/src/core/server-setup.js';
import { createSnapshot } from '../dist/src/core/snapshots.js';
import { writeZip } from '../dist/src/core/zip.js';
import { PremiumService } from '../dist/src/premium/server.js';

// Every backup Cloud Sync accepts must come back, as a world that starts.
async function setup(t) {
  const root = await mkdtemp(path.join(process.env.TMPDIR, 'cloud-restore-'));
  const service = new PremiumService({ root: path.join(root, 'service'), devMock: true });
  t.after(async () => { await service.close(); await rm(root, { recursive: true, force: true, maxRetries: 5 }); });
  const { baseUrl } = await service.start();
  const client = new PremiumClient(path.join(root, 'pc'), { baseUrl });
  await client.signIn('builder', 'pass1234');
  await client.checkout({ agent: 'none', cloudSync: 'sync_15gb' });
  const world = async (files) => {
    const dir = path.join(root, 'world');
    for (const [name, data] of Object.entries(files)) { await mkdir(path.dirname(path.join(dir, name)), { recursive: true }); await writeFile(path.join(dir, name), data); }
    return (await createSnapshot(dir, path.join(root, 'store'), null)).id;
  };
  const upload = (snapshotId, extra = {}) => uploadServerSnapshotToCloud({ client, serverId: '1'.repeat(32), serverName: 'Moss Island', game: 'minecraft', storeDir: path.join(root, 'store'), snapshotId, ...extra });
  const restore = (cloudSnapshotId, extra = {}) => downloadCloudSnapshotToFolder({ client, cloudSnapshotId, destinationDir: path.join(root, 'restored'), ...extra });
  return { root, service, client, world, upload, restore };
}

test('a world with a very big file comes back', async (t) => {
  const f = await setup(t), size = 300 * 1024 * 1024;
  const up = await f.upload(await f.world({ 'world/region/r.0.0.mca': Buffer.alloc(size), 'world/level.dat': 'level' }));
  assert.equal((await f.restore(up.snapshot.id)).fileCount, 2);
  assert.equal((await stat(path.join(f.root, 'restored', 'world/region/r.0.0.mca'))).size, size);
});

test('a world with very many files comes back, including one uploaded by an earlier version', async (t) => {
  const f = await setup(t), zip = path.join(f.root, 'many.zip');
  await writeZip(zip, Array.from({ length: 16_500 }, (_, i) => ({ name: `world/f${i % 50}/${i}.dat`, data: Buffer.from(String(i)) })));
  const blob = encryptCloudSyncBlob(await readFile(zip), await f.client.getOrCreateSyncKey()); // The 1.1.3 format.
  const up = await f.client.uploadCloudSnapshot({ serverId: '1'.repeat(32), serverName: 'W', game: 'minecraft', snapshotId: 'a'.repeat(64), encrypted: true }, blob);
  assert.equal((await f.restore(up.snapshot.id)).fileCount, 16_500);
  assert.equal(await readFile(path.join(f.root, 'restored', 'world/f49/16499.dat'), 'utf8'), '16499');
});

test('the wrong passphrase or a changed backup restores nothing', async (t) => {
  const f = await setup(t);
  const up = await f.upload(await f.world({ 'world/level.dat': 'level' }), { passphrase: 'moss' });
  await assert.rejects(f.restore(up.snapshot.id, { passphrase: 'moos' }), /passphrase/);
  assert.deepEqual(await readdir(path.join(f.root, 'restored')).catch(() => []), []);
  assert.equal((await f.restore(up.snapshot.id, { passphrase: 'moss' })).fileCount, 1);
  await rm(path.join(f.root, 'restored'), { recursive: true });
  const record = f.service.store.getCloudSnapshot('builder', up.snapshot.id);
  const file = path.join(f.root, 'service', 'objects', record.objectKey), bytes = await readFile(file);
  bytes[bytes.length - 1] ^= 1;
  await writeFile(file, bytes);
  f.service.store.db.prepare('UPDATE cloud_snapshots SET sha256 = ? WHERE id = ?').run(createHash('sha256').update(bytes).digest('hex'), up.snapshot.id);
  await assert.rejects(f.restore(up.snapshot.id, { passphrase: 'moss' }), /passphrase/);
  assert.deepEqual(await readdir(path.join(f.root, 'restored')).catch(() => []), []);
});

test('the service lets a slow home connection finish a big upload', async (t) => {
  const f = await setup(t);
  assert.ok(f.service.server.requestTimeout === 0 || f.service.server.requestTimeout >= 6 * 60 * 60 * 1000);
  assert.ok(f.service.server.headersTimeout > 0 && f.service.server.headersTimeout <= 60_000, 'a stalled request header still ends');
});

test('a restored world keeps its name and is ready to start', async (t) => {
  const f = await setup(t), setupClient = new ServerSetupClient();
  setupClient.javaForRelease = async () => ({ executable: process.execPath, major: 25, version: '25' });
  const app = new SeedHostApplication(path.join(f.root, 'app'), await createIdentity(), { serverSetup: setupClient });
  t.after(() => app.close());
  await app.open();
  const files = { 'server.jar': 'x', 'versions/26.4.1/server-26.4.1.jar': 'x', 'eula.txt': 'eula=true\n', 'server.properties': 'server-port=25590\n', 'world/level.dat': 'level' };
  const up = await f.upload(await f.world(files));
  await f.restore(up.snapshot.id);
  const first = await app.restoreCloudBackup(path.join(f.root, 'restored'), 'Moss Island');
  assert.equal(first.needsSetup, null);
  let server = (await app.getState()).server;
  assert.equal(server.name, 'Moss Island');
  assert.deepEqual([server.profile.executable, server.profile.args.at(-2)], [process.execPath, 'server.jar']);
  // The original is still here: the second copy says which one it is.
  await app.restoreCloudBackup(path.join(f.root, 'restored'), 'Moss Island');
  server = (await app.getState()).server;
  assert.equal(server.name, 'Moss Island (restored)');
});

test('a backup Seed Hosting can’t set up by itself still comes back under its name', async (t) => {
  const f = await setup(t);
  const app = new SeedHostApplication(path.join(f.root, 'app'), await createIdentity());
  t.after(() => app.close());
  await app.open();
  const up = await f.upload(await f.world({ 'custom.bin': 'x', 'world/level.dat': 'level' }));
  await f.restore(up.snapshot.id);
  assert.match((await app.restoreCloudBackup(path.join(f.root, 'restored'), 'Odd one')).needsSetup, /\S/);
  const server = (await app.getState()).server;
  assert.equal(server.name, 'Odd one');
  assert.equal(await readFile(path.join(server.serverDir, 'world/level.dat'), 'utf8'), 'level');
});
