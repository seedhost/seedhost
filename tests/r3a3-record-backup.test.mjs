import { tmpdir } from 'node:os';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createSnapshot, materializeSnapshot } from '../dist/src/core/snapshots.js';
import { DataBackups, restoreDataBackup } from '../dist/src/premium/data-backup.js';
import { LocalDiskObjectStore } from '../dist/src/premium/storage.js';

const index = 'backups/server-data/latest.json';
async function fixture(t, keep = 1) {
  const home = await fs.mkdtemp(path.join(tmpdir(), 'record-backup-'));
  const root = path.join(home, 'service'), cloud = path.join(root, 'cloud');
  const store = new LocalDiskObjectStore(path.join(home, 'bucket'));
  const key = randomBytes(32).toString('hex');
  const records = new DataBackups({ root, store, key, keep, paths: ['cloud'] });
  t.after(async () => { await records.close(); await fs.rm(home, { recursive: true, force: true, maxRetries: 5 }); });
  await fs.mkdir(cloud, { recursive: true });
  const save = text => fs.writeFile(path.join(cloud, 'index.json'), text);
  const restore = async (folder, object) => {
    const root = path.join(home, folder);
    await restoreDataBackup({ root, store, key, object });
    return fs.readFile(path.join(root, 'cloud', 'index.json'), 'utf8');
  };
  await save('group A');
  return { home, cloud, store, records, restore, save };
}

test('an unuploaded SQLite world object must restore byte-for-byte, not as a new vacuumed database', async t => {
  const { home, cloud, records, restore } = await fixture(t);
  const live = path.join(home, 'map'), store = path.join(cloud, 'groups', 'g', 'store');
  await fs.mkdir(live);
  const file = path.join(live, 'players.sqlite');
  const db = new DatabaseSync(file);
  try { db.exec("CREATE TABLE items(i TEXT); INSERT INTO items VALUES ('marker-A'); CREATE TABLE obsolete(i BLOB); INSERT INTO obsolete VALUES(zeroblob(65536)); DROP TABLE obsolete"); }
  finally { db.close(); }
  const manifest = await createSnapshot(live, store, null);
  const original = await fs.readFile(file);
  await records.backupNow();
  assert.equal(await restore('recovered'), 'group A');
  const disk = path.join(home, 'recovered', 'cloud', 'groups', 'g', 'store');
  const size = (await fs.stat(path.join(disk, 'objects', manifest.files[0].hash))).size;
  t.diagnostic(`source object=${original.length} bytes, restored object=${size} bytes`);
  const fresh = path.join(home, 'fresh');
  await materializeSnapshot(disk, manifest.id, fresh);
  assert.ok((await fs.readFile(path.join(fresh, 'players.sqlite'))).equals(original));
  const copy = new DatabaseSync(path.join(fresh, 'players.sqlite'), { readOnly: true });
  try { assert.equal(copy.prepare('SELECT i FROM items').get().i, 'marker-A'); } finally { copy.close(); }
});

for (const fault of ['unacknowledged index', 'lost index write', 'lost archive write', 'damaged archive']) {
  test(`a ${fault} cannot expire the last restorable server backup`, async t => {
    const { records, store, save, restore } = await fixture(t);
    const a = await records.backupNow();
    await save('group B');
    const put = store.putObject.bind(store);
    let fired = false;
    store.putObject = async (key, data, type) => {
      if (key === index && fault.includes('index')) {
        fired = true;
        if (fault === 'lost index write') return;
        throw Error('index offline');
      }
      if (key.endsWith('.shb') && fault.includes('archive')) {
        fired = true;
        if (fault === 'lost archive write') return;
        data = Buffer.from(data); data[data.length - 1] ^= 1;
      }
      return put(key, data, type);
    };
    const result = await records.backupNow().catch(error => error);
    store.putObject = put;
    assert.ok(fired);
    const prior = await restore('before').catch(error => error.message);
    t.diagnostic(`backup=${result.message || result.uploaded}; latest restore=${prior}; old retained=${!!await store.getObject(a.key)}`);
    assert.ok(result instanceof Error);
    assert.equal(prior, 'group A');
    assert.equal(await restore('previous', a.key), 'group A');
    await records.backupNow();
    assert.equal(await restore('retry'), 'group B');
    assert.equal(await store.getObject(a.key), null);
  });
}

test('damaged backup history cannot prune the newly published index or unrelated stored bytes', async t => {
  const { records, store, save, restore } = await fixture(t);
  await records.backupNow();
  const previous = JSON.parse((await store.getObject(index)).toString());
  const foreign = 'backups/server-data/operator-note';
  await store.putObject(foreign, Buffer.from('private B'));
  previous.history.unshift(index, foreign);
  await store.putObject(index, Buffer.from(JSON.stringify(previous)));
  await save('group B');
  assert.ok((await records.backupNow()).uploaded);
  const restored = await restore('after').catch(error => error.message);
  t.diagnostic(`after malformed history: latest=${restored}, note retained=${Boolean(await store.getObject(foreign))}`);
  assert.equal(restored, 'group B');
  assert.equal((await store.getObject(foreign)).toString(), 'private B');
});

test('latest restore rejects a stale valid archive served in place of the indexed revision', async t => {
  const { records, store, save, restore } = await fixture(t, 2);
  const a = await records.backupNow();
  await save('group B');
  const b = await records.backupNow();
  await store.putObject(b.key, await store.getObject(a.key));
  const result = await restore('unrelated').catch(error => error);
  t.diagnostic(`expected B, restored=${result.message || result}`);
  assert.ok(result instanceof Error);
  assert.equal(await restore('explicit', a.key), 'group A');
});
