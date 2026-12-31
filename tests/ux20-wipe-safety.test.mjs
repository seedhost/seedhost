import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { SeedHostApplication } from '../dist/src/core/application.js';
import { createIdentity } from '../dist/src/core/peer-transport.js';

import fsp from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { validateCall } from '../dist/src/core/ipc-policy.js';

async function disposableRust(t) {
  const dir = await mkdtemp(path.join(process.env.TMPDIR, 'wipe-safety-'));
  const identity = await createIdentity();
  const app = new SeedHostApplication(dir, identity);
  await app.open();
  t.after(async () => {
    await app.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  const { serverId: id } = await app.createRustServer({ name: 'Wipe test', installNow: false, seed: 42 });
  const { server } = await app.getState();
  const folder = path.join(server.serverDir, 'server', 'seedhost');
  const files = ['mysave.sav', 'mymap.map', 'player.blueprints.5.db'];
  for (const n of files) await writeFile(path.join(folder, n), 'original ' + n);
  const originals = async () => {
    for (const n of files) assert.equal(await readFile(path.join(folder, n), 'utf8'), 'original ' + n);
  };
  return { dir, app, server, id, folder, originals };
}

test('a rejected Rust wipe cannot lose saves, and boundary sizes are usable', async (t) => {
  const { app, server, id, originals } = await disposableRust(t);
  const validate = (p) =>
    validateCall('wipeRustServer', p, 'file:///index.html', 'file:///index.html', {
      senderId: 1,
      expectedSenderId: 1,
      isMainFrame: true,
    });
  for (const invalid of [
    { worldSize: 999 },
    { worldSize: 6001 },
    { worldSize: 2000.25 },
    { seed: -1 },
    { seed: 2147483648 },
    { mode: 'both' },
  ]) {
    const request = { id, mode: 'full', ...invalid };
    assert.throws(() => validate(request));
    await assert.rejects(app.wipeRustServer(id, request));
    await originals();
    assert.equal(
      (await app.getState()).server.snapshotId,
      server.snapshotId,
      `a rejected wipe must not change the revision: ${JSON.stringify(invalid)}`,
    );
  }
  for (const [worldSize, seed] of [
    [1000, 0],
    [6000, 2147483647],
  ]) {
    const request = { id, mode: 'full', worldSize, seed };
    validate(request);
    const result = await app.wipeRustServer(id, request);
    assert.equal(result.config.worldSize, worldSize);
    assert.equal(result.config.seed, seed);
    await app.restoreSnapshot(result.safetySnapshotId);
    await originals();
  }
});

test('a failed Rust wipe must leave unrelated Oxide files as well as saves untouched', async (t) => {
  const { app, server, id, originals } = await disposableRust(t);
  const cache = path.join(server.serverDir, 'oxide', 'temp', 'addon-cache.bin');
  await mkdir(path.dirname(cache), { recursive: true });
  await writeFile(cache, 'not part of a map wipe');
  const rename = fsp.rename;
  let denied = 0;
  fsp.rename = async (src, dst) => {
    if (!denied && dst === path.join(server.serverDir, 'seedhost-rust.json')) {
      denied++;
      throw Object.assign(new Error('test drive full'), { code: 'ENOSPC' });
    }
    return rename(src, dst);
  };
  syncBuiltinESMExports();
  try {
    await assert.rejects(app.wipeRustServer(id, { mode: 'full', seed: 1000 }), /drive full/);
  } finally {
    fsp.rename = rename;
    syncBuiltinESMExports();
  }
  assert.equal(denied, 1);
  await originals();
  assert.equal(await readFile(cache, 'utf8'), 'not part of a map wipe');
});

test('a Rust wipe fails closed if its safety revision cannot be marked for retention', async (t) => {
  const { app, dir, id, originals } = await disposableRust(t);
  const rename = fsp.rename;
  let denied = 0;
  fsp.rename = async (src, dst) => {
    if (dst === path.join(dir, 'backup-notes.json')) {
      denied++;
      throw Object.assign(new Error('cannot record safety copy'), { code: 'ENOSPC' });
    }
    return rename(src, dst);
  };
  syncBuiltinESMExports();
  try {
    await assert.rejects(app.wipeRustServer(id, { mode: 'map', seed: 400 }), /safety|backup/i);
  } finally {
    fsp.rename = rename;
    syncBuiltinESMExports();
  }
  assert.ok(denied > 0);
  await originals();
});
test('a failed post-wipe library write rolls back only the intended files and remains restorable', async (t) => {
  const { app, server, id, originals } = await disposableRust(t);
  const persist = app.persist.bind(app);
  const cfg = path.join(server.serverDir, 'seedhost-rust.json');
  const before = await readFile(cfg, 'utf8');
  let failed = false;
  app.persist = async () => {
    if (!failed && JSON.parse(await readFile(cfg, 'utf8')).config.seed === 6543) {
      failed = true;
      throw new Error('test final write failed');
    }
    return persist();
  };
  await assert.rejects(app.wipeRustServer(id, { mode: 'full', seed: 6543 }), /final write failed/);
  assert.ok(failed);
  await originals();
  assert.equal(await readFile(cfg, 'utf8'), before);
  const safety = (await app.listSnapshots()).find((row) => row.current);
  await app.renameSnapshot(id, safety.id, 'My restore point');
  const row = (await app.listSnapshots()).find((row) => row.id === safety.id);
  assert.equal(row.canRestoreCurrent, true, 'editing a title must not hide Rust recovery');
});
