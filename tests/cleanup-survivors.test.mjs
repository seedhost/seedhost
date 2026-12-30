import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
const core = name => import(`../dist/src/core/${name}.js`);
const { SeedHostApplication } = await core('application');
const { createIdentity } = await core('peer-transport');
const { readSnapshot, materializeSnapshot } = await core('snapshots');

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(process.env.TMPDIR, 'r2a4-clean-'));
  const identity = await createIdentity();
  let app;
  const open = async () => {
    await app?.close();
    app = new SeedHostApplication(path.join(root, 'profile'), identity, { groupHandbackCheckMs: 0 });
    await app.open();
    return app;
  };
  await open();
  t.after(async () => { await app.close(); await fs.rm(root, { recursive: true, force: true, maxRetries: 5 }); });
  const add = async name => {
    const src = path.join(root, name);
    await fs.mkdir(path.join(src, 'world'), { recursive: true });
    await fs.writeFile(path.join(src, 'world', 'level.dat'), name);
    await app.importExisting(src, true);
    const { server } = await app.getState();
    await app.saveServerHostingPrefs(server.id, { backupRetentionCount: 12 });
    return server;
  };
  const save = async (server, marker) => {
    await fs.writeFile(path.join(server.serverDir, 'world', 'level.dat'), marker);
    await app.createSnapshot(server.id);
    return (await app.getState()).server.snapshotId;
  };
  const check = async (server, id, expected) => {
    const target = path.join(root, `restore-${id}`);
    await materializeSnapshot(server.storeDir, id, target);
    assert.equal(await fs.readFile(path.join(target, 'world', 'level.dat'), 'utf8'), expected);
  };
  return { app, open, add, save, check };
}

for (const mode of ['cleanUp', 'world', 'app']) {
  test(`Cleanup ${mode} refuses a same-size damaged latest before deleting an intact older copy`, async t => {
    const { app, open, add, save, check } = await fixture(t);
    const a = await add('A');
    for (const marker of ['A1','A2','A3']) await save(a, marker);
    const latest = await save(a, 'A4');
    await app.saveServerHostingPrefs(a.id, { backupRetentionCount: 1 });
    const b = await add('B');
    await app.selectServer(a.id);
    if (mode !== 'cleanUp') {
      const scan = await app.scanStorage({ scope: mode });
      assert.ok(scan.categories.find(entry => entry.id === 'old-backups').items > 0);
    }
    const manifest = await readSnapshot(a.storeDir, latest);
    const hash = manifest.files.find(f => f.path === 'world/level.dat').hash;
    const file = path.join(a.storeDir, 'objects', hash);
    await fs.writeFile(file, 'xx');
    const clear = () => mode === 'cleanUp' ? app.cleanUp() : app.freeUpSpace({ scope: mode, categories: ['old-backups'] });
    const answer = await clear().catch(error => error);
    const oldExists = await fs.stat(path.join(a.storeDir, 'snapshots', `${a.snapshotId}.json`)).then(() => true, () => false);
    t.diagnostic(`refused=${answer instanceof Error}, previous copy present=${oldExists}, message=${answer.message}`);
    assert.ok(oldExists);
    assert.match(answer.message, /backup|integrity|damaged/i);
    await check(a, a.snapshotId, 'A');
    await check(b, b.snapshotId, 'B');
    await fs.writeFile(file, 'A4');
    await clear();
    const next = await open();
    assert.equal((await next.getState()).server.snapshotId, latest);
    await check(a, latest, 'A4');
    await assert.rejects(readSnapshot(a.storeDir, a.snapshotId), { code: 'ENOENT' });
  });
}

for (const mode of ['cleanUp', 'world', 'app']) {
  test(`Cleanup ${mode}: interrupt old manifest removal, hold an upload, verify bytes, retry and reopen`, async t => {
    const { app, open, add, save, check } = await fixture(t);
    const b = await add('B');
    const a = await add('A');
    const gate = Promise.withResolvers(), capture = Promise.withResolvers();
    await fs.writeFile(path.join(a.serverDir, 'world', 'level.dat'), 'held-A');
    const job = app.uploadCurrentSnapshot(a.id, async saved => { capture.resolve(saved); await gate.promise; return saved; });
    const held = await Promise.race([capture.promise, job]);
    let latest;
    try {
      for (const marker of ['old-1', 'old-2', 'old-3', 'old-4']) await save(a, marker);
      latest = await save(a, 'latest');
      await app.saveServerHostingPrefs(a.id, { backupRetentionCount: 1 });
      const clear = () => mode === 'cleanUp' ? app.cleanUp() : app.freeUpSpace({ scope: mode, categories: ['old-backups'] });
      const rm = fs.rm;
      let denials = 0;
      fs.rm = async (file, ...args) => {
        if (!denials && path.dirname(file) === path.join(a.storeDir, 'snapshots') && file.endsWith('.json')) {
          denials++;
          throw Object.assign(new Error('interrupted cleanup'), { code: 'EIO' });
        }
        return rm(file, ...args);
      };
      syncBuiltinESMExports();
      try { await assert.rejects(clear(), /interrupted cleanup/); }
      finally { fs.rm = rm; syncBuiltinESMExports(); }
      assert.equal(denials, 1);
      await check(a, held.snapshotId, 'held-A');
      await check(a, latest, 'latest');
      await clear();
      await check(b, b.snapshotId, 'B');
      await check(a, held.snapshotId, 'held-A');
      await check(a, latest, 'latest');
    } finally { gate.resolve(); await job; }
    const next = await open();
    assert.equal((await next.getState()).server.snapshotId, latest);
    await check(a, latest, 'latest');
  });
}

for (const mode of ['world', 'app']) {
  test(`Cleanup ${mode} keeps the last loadable backup if a newly added file is corrupt`, async t => {
    const { app, add, save, check } = await fixture(t);
    const world = await add('A');
    await fs.writeFile(path.join(world.serverDir, 'world', 'new.dat'), 'added');
    const latest = await save(world, 'A1');
    await app.saveServerHostingPrefs(world.id, { backupRetentionCount: 1 });
    const manifest = await readSnapshot(world.storeDir, latest);
    const hash = manifest.files.find(file => file.path === 'world/new.dat').hash;
    const file = path.join(world.storeDir, 'objects', hash);
    await fs.writeFile(file, 'error');
    const clear = () => app.freeUpSpace({ scope: mode, categories: ['old-backups'] });
    const result = await clear().catch(error => error);
    t.diagnostic(`refused=${result instanceof Error}, removed=${result.items ?? JSON.stringify(result.categories)}`);
    await check(world, world.snapshotId, 'A');
    assert.match(result.message, /backup|integrity|damaged/i);
    await fs.writeFile(file, 'added');
    await clear();
    await check(world, latest, 'A1');
  });
}
