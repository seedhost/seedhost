// Exercises compiled desktop IPC case bodies, local backend + HTTP, synthetic account and disk errors.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { syncBuiltinESMExports } from 'node:module';
const load = name => import(pathToFileURL(path.resolve(`dist/src/${name}.js`)));
const { PremiumService } = await load('premium/server');
const { PremiumClient } = await load('core/premium-client');
const { SeedHostApplication } = await load('core/application');
const { createIdentity } = await load('core/peer-transport');
const { materializeSnapshot } = await load('core/snapshots');
const { uploadServerSnapshotToCloud, downloadCloudSnapshotToFolder } = await load('core/cloud-sync');
const main = await fs.readFile('dist/apps/desktop/main.js', 'utf8');
function ipc(backend, premiumClient, method, p) {
  const code = main.split(`case '${method}':`)[1].split('case ')[0];
  const args = { backend, premiumClient, p, path, os, mkdtemp: fs.mkdtemp, rm: fs.rm, uploadServerSnapshotToCloud, downloadCloudSnapshotToFolder };
  const fn = new (async () => {}).constructor(...Object.keys(args), code);
  return fn(...Object.values(args));
}

for (const mode of ['normal', 'ENOSPC', 'post-rename EIO', 'account during final write', 'state silently lost', 'managed file damaged']) {
  test(`cloud backup to restored library under ${mode}`, { timeout: 60000 }, async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cloud-publication-'));
    const profile = path.join(root, 'app'), identity = await createIdentity();
    const service = new PremiumService({ root: path.join(root, 'service'), host: '127.0.0.1', port: 0, devMock: true });
    const { baseUrl } = await service.start();
    const client = new PremiumClient(path.join(root, 'client'), { baseUrl });
    const make = () => new SeedHostApplication(profile, identity, { groupHandbackCheckMs: 0 });
    let app = make();
    t.after(async () => {
      await app.close(); await service.close();
      await fs.rm(root, { recursive: true, force: true, maxRetries: 5 });
    });
    await app.open(); await client.signIn('fixture', 'test-tmp-only');
    service.store.upsertUserSubscription({ username: 'fixture', status: 'active', selection: { agent: 'none', cloudSync: 'sync_15gb' }, cancelAtPeriodEnd: false });
    async function add(name, marker) {
      const source = path.join(root, name);
      await fs.mkdir(path.join(source, 'world'), { recursive: true });
      await fs.writeFile(path.join(source, 'world', 'level.dat'), marker);
      await fs.writeFile(path.join(source, 'server.properties'), 'server-port=0\n');
      await app.importExisting(source, true);
      return app.activeServer().id;
    }
    const A = await add('A', 'prior A');
    await fs.writeFile(path.join(app.activeServer().serverDir, 'world', 'level.dat'), 'saved A');
    const uploaded = await ipc(app, client, 'cloudSyncUpload', { serverId: A });
    assert.equal(uploaded.snapshot.snapshotId, app.activeServer().snapshotId);
    const B = await add('B', 'unrelated B');
    const revisionB = app.activeServer().snapshotId;
    const restore = () => ipc(app, client, 'cloudSyncRestore', { cloudSnapshotId: uploaded.snapshot.id });
    // Real unsupported-launcher fallback without running Java, installing anything, or accepting an EULA.
    app.planImport = async () => { throw Error('no loader in fixture'); };
    const rename = fs.rename, generation = client.accountGeneration;
    let fired = false;
    fs.rename = async (from, to) => {
      if (!fired && to === path.join(profile, 'state.json')) {
        const candidate = JSON.parse(await fs.readFile(from, 'utf8'));
        if (candidate.servers.length === 3) {
          fired = true;
          if (mode === 'ENOSPC') throw Object.assign(Error('no disk space'), {code:'ENOSPC'});
          if (mode === 'post-rename EIO') { await rename(from, to); throw Object.assign(Error('after publication'), {code:'EIO'}); }
          if (mode === 'account during final write') await client.signOut();
          if (mode === 'state silently lost') await fs.copyFile(to, from);
          if (mode === 'managed file damaged') await fs.writeFile(path.join(candidate.servers.at(-1).serverDir, 'world', 'level.dat'), 'wrong X');
        }
      }
      return rename(from, to);
    };
    syncBuiltinESMExports();
    let result;
    try { result = await restore().catch(error => error); }
    finally { fs.rename = rename; syncBuiltinESMExports(); }
    assert.ok(fired, result.message);
    const memory = (await app.getState()).servers.length;
    await app.close(); app = make(); await app.open();
    app.planImport = async () => { throw Error('no loader in fixture'); };
    const seen = (await app.getState()).servers;
    const saved = app.saved.servers.find(item => item.id === result.serverId);
    const read = dir => fs.readFile(path.join(dir, 'world', 'level.dat'), 'utf8');
    t.diagnostic(`${mode}: receipt=${result.restored || result.message}, accountChanged=${generation !== client.accountGeneration}, memory=${memory}, reopened=${seen.length}, active file=${saved ? await read(saved.serverDir) : 'not published'}`);
    await app.selectServer(B);
    assert.equal(app.activeServer().snapshotId, revisionB);
    assert.equal(await read(app.activeServer().serverDir), 'unrelated B');
    assert.equal(await read(path.join(root, 'A')), 'prior A');
    if (mode === 'normal') assert.ok(result.restored);
    if (mode === 'account during final write') assert.notEqual(generation, client.accountGeneration);
    if (mode !== 'normal') {
      assert.ok(result instanceof Error, 'do not report success for uncommitted, mismatched, or stale-account data');
      assert.equal(seen.length, 2); assert.equal(memory, 2);
      if (generation !== client.accountGeneration) await client.signIn('fixture', 'test-tmp-only');
      result = await restore();
    }
    assert.equal(result.restored, true);
    assert.equal((await app.getState()).servers.length, 3);
    await app.selectServer(result.serverId);
    const recovered = app.activeServer();
    assert.equal(await read(recovered.serverDir), 'saved A');
    assert.equal((await app.ledger().status()).snapshotId, recovered.snapshotId);
    await materializeSnapshot(recovered.storeDir, recovered.snapshotId, path.join(root, 'fresh'));
    assert.equal(await read(path.join(root, 'fresh')), 'saved A');
  });
}
