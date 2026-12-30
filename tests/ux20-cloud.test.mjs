import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { SeedHostApplication } from '../dist/src/core/application.js';
import { downloadCloudSnapshotToFolder, uploadServerSnapshotToCloud } from '../dist/src/core/cloud-sync.js';
import { createIdentity } from '../dist/src/core/peer-transport.js';
import { PremiumClient } from '../dist/src/core/premium-client.js';
import { createSnapshot } from '../dist/src/core/snapshots.js';
import { PremiumService } from '../dist/src/premium/server.js';

// Every backup Cloud Sync accepts must come back, as a world that starts.
async function setup(t) {
  const root = await mkdtemp(path.join(process.env.TMPDIR, 'cloud-restore-'));
  const service = new PremiumService({ root: path.join(root, 'service'), devMock: true });
  t.after(async () => {
    await service.close();
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  });
  const { baseUrl } = await service.start();
  const client = new PremiumClient(path.join(root, 'pc'), { baseUrl });
  await client.signIn('builder', 'pass1234');
  await client.checkout({ agent: 'none', cloudSync: 'sync_15gb' });
  const world = async (files) => {
    const dir = path.join(root, 'world');
    for (const [name, data] of Object.entries(files)) {
      await mkdir(path.dirname(path.join(dir, name)), { recursive: true });
      await writeFile(path.join(dir, name), data);
    }
    return (await createSnapshot(dir, path.join(root, 'store'), null)).id;
  };

  const restore = (cloudSnapshotId, extra = {}) =>
    downloadCloudSnapshotToFolder({ client, cloudSnapshotId, destinationDir: path.join(root, 'restored'), ...extra });
  return { root, service, client, world, restore };
}

const js = await readFile('dist/apps/desktop/main.js', 'utf8');
function runCase(method, next, args) {
  const code = js.split(`case '${method}':`)[1].split(`case '${next}':`)[0];
  const fn = new (async () => {}).constructor(...Object.keys(args), code);
  return fn(...Object.values(args));
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
test('manual cloud roundtrip after saved setting', async (t) => {
  const f = await setup(t),
    backend = new SeedHostApplication(path.join(f.root, 'app'), await createIdentity());
  try {
    await backend.open();
    await f.world({
      'world/level.dat': 'ok',
      'server.properties': 'max-players=10\nserver-port=0\n',
      'eula.txt': 'eula=true',
    });
    await backend.importExisting(path.join(f.root, 'world'), true);
    const s = (await backend.getState()).server;
    await backend.saveServerSettings(s.id, { 'max-players': 24 });
    const read = async (folder) =>
      (await readFile(path.join(folder, 'server.properties'), 'utf8')).match(/max-players=.*/)[0];
    const upload = await runCase('cloudSyncUpload', 'cloudSyncRestore', {
      backend,
      premiumClient: f.client,
      p: { serverId: s.id },
      uploadServerSnapshotToCloud,
    });
    await f.restore(upload.snapshot.id);
    assert.equal(await read(path.join(f.root, 'restored')), 'max-players=24');
  } finally {
    await backend.close();
  }
});

for (const before of ['world lookup', 'local snapshot'])
  test(`changing the Premium account during ${before} cancels the original manual upload`, async (t) => {
    const f = await setup(t),
      app = new SeedHostApplication(path.join(f.root, 'app'), await createIdentity());
    try {
      await app.open();
      await f.world({ 'world/level.dat': 'one', 'server.properties': 'server-port=0\n', 'eula.txt': 'eula=true' });
      await app.importExisting(path.join(f.root, 'world'), true);
      const id = (await app.getState()).server.id;
      const entered = Promise.withResolvers(),
        leave = Promise.withResolvers();
      const method = before === 'world lookup' ? 'getState' : 'createSnapshot';
      const original = app[method].bind(app);
      app[method] = async (...args) => {
        entered.resolve();
        await leave.promise;
        return original(...args);
      };
      const submit = runCase('cloudSyncUpload', 'cloudSyncRestore', {
        backend: app,
        premiumClient: f.client,
        p: { serverId: id, note: 'A draft', passphrase: 'dummy' },
        uploadServerSnapshotToCloud,
      });
      await entered.promise;
      try {
        await f.client.signOut();
        await f.client.signIn('second', 'pass1234');
        await f.client.checkout({ agent: 'none', cloudSync: 'sync_15gb' });
      } finally {
        leave.resolve();
      }
      const result = await Promise.allSettled([submit]);
      assert.equal(
        (await f.client.listCloudSnapshots()).snapshots.length,
        0,
        'no draft from the previous account reaches the next account',
      );
      assert.equal(result[0].status, 'rejected');
      assert.match(result[0].reason.message, /account|sign in/i);
    } finally {
      await app.close();
    }
  });

test('the manual upload keeps the exact requested revision through local retention and Quit waits for it', async (t) => {
  const f = await setup(t),
    backend = new SeedHostApplication(path.join(f.root, 'app'), await createIdentity());
  let release;
  try {
    await backend.open();
    await f.world({
      'world/level.dat': 'file content at click',
      'server.properties': 'server-port=0\n',
      'eula.txt': 'eula=true',
    });
    await backend.importExisting(path.join(f.root, 'world'), true);
    const server = (await backend.getState()).server;
    await backend.saveServerHostingPrefs(server.id, { backupRetentionCount: 1 });
    const entered = Promise.withResolvers(),
      go = Promise.withResolvers();
    release = () => go.resolve();
    const request = runCase('cloudSyncUpload', 'cloudSyncRestore', {
      backend,
      premiumClient: f.client,
      p: { serverId: server.id },
      async uploadServerSnapshotToCloud(options) {
        entered.resolve(options);
        await go.promise;
        return uploadServerSnapshotToCloud(options);
      },
    });
    const saved = await entered.promise;
    await writeFile(path.join(server.serverDir, 'world/level.dat'), 'newer content');
    await backend.createSnapshot();
    const hasSnapshot = (await backend.listSnapshots()).some((s) => s.id === saved.snapshotId);
    let closed = false;
    const close = backend.close().then(() => {
      closed = true;
    });
    await wait(60);
    const endedEarly = closed;
    release();
    const [uploaded, finished] = await Promise.allSettled([request, close]);
    assert.equal(finished.status, 'fulfilled', finished.reason?.message);
    assert.equal(closed, true);
    assert.ok(hasSnapshot, 'retention removed a revision that is being uploaded');
    assert.equal(endedEarly, false);
    assert.equal(uploaded.status, 'fulfilled', uploaded.reason?.message);
    await f.restore(uploaded.value.snapshot.id);
    assert.equal(await readFile(path.join(f.root, 'restored/world/level.dat'), 'utf8'), 'file content at click');
  } finally {
    release?.();
    if (backend.opened) await backend.close();
  }
});
