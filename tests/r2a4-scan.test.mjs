import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
import { SeedHostApplication } from '../dist/src/core/application.js';
import { createIdentity } from '../dist/src/core/peer-transport.js';
import { createSnapshot, deleteSnapshots, materializeSnapshot } from '../dist/src/core/snapshots.js';
import { assertCleanupBackups, treeInfo } from '../dist/src/core/storage-cleanup.js';

for (const op of ['readdir', 'lstat']) {
  test(`Unfinished cleanup skips a tree when ${op} fails and hides recent work`, async t => {
    const root = await fs.mkdtemp(path.join(process.env.TMPDIR, 'r2a4-age-'));
    const app = new SeedHostApplication(root, await createIdentity(), { groupHandbackCheckMs: 0 });
    t.after(async () => { await app.close(); await fs.rm(root, { recursive: true, force: true, maxRetries: 4 }); });
    await app.open();
    const staging = path.join(root, 'zip-import-pending');
    const inner = path.join(staging, 'world');
    const fresh = path.join(inner, 'level.dat');
    await fs.mkdir(inner, { recursive: true });
    const old = new Date(Date.now() - 3600_000);
    const log = path.join(staging, 'prior.txt');
    await fs.writeFile(log, 'old');
    await fs.writeFile(fresh, 'new');
    for (const file of [log, inner, staging]) await fs.utimes(file, old, old);
    const original = fs[op];
    let hits = 0;
    fs[op] = async (file, ...args) => {
      if (file === (op === 'readdir' ? inner : fresh)) {
        hits++;
        throw Object.assign(new Error('interrupted scan'), { code: 'EIO' });
      }
      return original(file, ...args);
    };
    syncBuiltinESMExports();
    try {
      const partial = await treeInfo(staging);
      const cleared = await app.freeUpSpace({ scope: 'app', categories: ['unfinished'] });
      t.diagnostic(`sized=${partial?.bytes}, freed=${cleared.freedBytes}, nested file survived=${await fs.access(fresh).then(() => true, () => false)}`);
      assert.ok(hits >= 2);
      assert.equal(partial, null);
      assert.equal(cleared.freedBytes, 0);
    } finally { fs[op] = original; syncBuiltinESMExports(); }
    assert.equal(await fs.readFile(fresh, 'utf8'), 'new');
    assert.equal((await treeInfo(staging)).bytes, 6);
    await fs.utimes(fresh, old, old);
    const retry = await app.freeUpSpace({ scope: 'app', categories: ['unfinished'] });
    assert.equal(retry.freedBytes, 6);
    await assert.rejects(fs.access(staging), { code: 'ENOENT' });
  });
}

test('All affected heads are checked before deleting an old snapshot; a held revision stays readable', async t => {
  const root = await fs.mkdtemp(path.join(process.env.TMPDIR, 'r2a4-direct-'));
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 4 }));
  const store = path.join(root, 'store'), source = path.join(root, 'source');
  await fs.mkdir(source);
  const save = async (text, parentId) => {
    await fs.writeFile(path.join(source, 'level.dat'), text);
    return createSnapshot(source, store, parentId);
  };
  const check = async (id, text) => {
    const restored = path.join(root, 'restore-' + id);
    await materializeSnapshot(store, id, restored);
    assert.equal(await fs.readFile(path.join(restored, 'level.dat'), 'utf8'), text);
  };
  const old = await save('old A', null);
  const held = await save('held A', old.id);
  const latest = await save('new A', held.id);
  const b = await save('map B', null);
  const obj = path.join(store, 'objects', b.files[0].hash);
  const clean = async () => {
    await assertCleanupBackups(store, [latest.id, b.id]);
    return deleteSnapshots(store, [old.id]);
  };
  await fs.writeFile(obj, 'xxxxx');
  await assert.rejects(clean(), /backup could not be verified/);
  await check(old.id, 'old A');
  await fs.rm(obj);
  await assert.rejects(clean(), /backup could not be verified/);
  await fs.writeFile(obj, 'map B');
  assert.equal((await clean()).snapshotsRemoved, 1);
  await check(held.id, 'held A');
  await check(latest.id, 'new A');
  await check(b.id, 'map B');
});
