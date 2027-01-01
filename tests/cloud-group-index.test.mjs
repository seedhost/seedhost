import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { randomBytes } from 'node:crypto';
import { GroupStorage } from '../dist/src/cloud/group-storage.js';
import { LocalDiskObjectStore } from '../dist/src/premium/storage.js';
import { DataBackups } from '../dist/src/premium/data-backup.js';
import { cloudWithWorld, json } from './cloud-return-fixture.mjs';
import { vault } from './cloud-fixture.mjs';

const hash = 'a'.repeat(64), id = 'b'.repeat(64), other = 'c'.repeat(64);
const base = { version: 1, uploaded: { [hash]: 79 }, revisions: [{ id, at: 100 }], pending: [], problem: null };
const altered = [
  { uploaded: { [hash]: -512 } }, { uploaded: { [hash]: '10' } }, { uploaded: { [hash]: Number.MAX_SAFE_INTEGER, [other]: 1 } },
  { uploaded: { malformed: 20 } }, { uploaded: [] }, { uploaded: null }, { revisions: [{ id: 'invalid', at: 20 }] },
  { revisions: [base.revisions[0], base.revisions[0]] }, { revisions: [{ id, at: -1 }] },
  { pending: [null] }, { pending: [other, other] }, { pending: [id] }, { problem: {} },
];
async function isolated(t) {
  const root = await mkdtemp(path.join(tmpdir(), 'cloud-accounting-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const dir = path.join(root, 'home'); await mkdir(dir);
  const state = path.join(dir, 'cloud-storage.json'), store = path.join(dir, 'store');
  const disk = new LocalDiskObjectStore(path.join(root, 'remote'));
  const deleted = t.mock.method(disk, 'deleteObject');
  const put = row => writeFile(state, JSON.stringify(row));
  const open = (prefix = `groups/${hash}/`) => new GroupStorage({ dir, objectStore: disk, prefix, quota: () => 1000 });
  return { state, put, store, open, deleted };
}

test('Bad group indexes never understate the subscription total or begin a cleanup', async t => {
  const f = await isolated(t);
  for (const bad of altered) {
    const row = { ...base, ...bad }; await f.put(row);
    const tier = f.open();
    try { await assert.rejects(tier.open(f.store), /storage|index|group/i, JSON.stringify(bad)); }
    finally { await tier.close(); }
    await assert.rejects(f.open().purge(), /storage|index|group/i);
    assert.deepEqual(await json(f.state), row);
    assert.equal(f.deleted.mock.callCount(), 0);
  }
  await f.put(base);
  const good = f.open(); await good.open(f.store);
  assert.equal(good.cloudBytes, 79); await good.close();
});

test('An index from one home cannot authorize cleanup of another, including a prior unscoped stay', async t => {
  const f = await isolated(t);
  const a = `groups/${hash}/homes/ab61ec6d-2c7b-4e4a-9f16-e3f82c68a412/`;
  const b = `groups/${hash}/homes/4f70fe0d-9963-48a4-a337-97d7055f5cc9/`;
  await f.put({ ...base, prefix: a });
  for (const prefix of [b, `groups/${hash}/`]) {
    const foreign = f.open(prefix);
    try { await assert.rejects(foreign.open(f.store), /storage|index|group/i); }
    finally { await foreign.close(); }
    await assert.rejects(f.open(prefix).purge(), /storage|index|group/i);
  }
  const valid = f.open(a); await valid.open(f.store); await valid.close();
  await f.put(base);
  await assert.rejects(f.open(a).purge(), /storage|index|group/i);
  assert.equal(f.deleted.mock.callCount(), 0);
});

test('An invalid extra object holds the group off the router and cannot displace a good disaster recovery backup', async t => {
  const f = await cloudWithWorld(t);
  await f.shutdown();
  const key = randomBytes(32).toString('hex');
  const backup = new DataBackups({ root: f.root, paths: ['cloud'], store: f.disk, key, keep: 1, cloudVault: vault });
  const file = path.join(f.first.root, 'cloud-storage.json');
  try {
    assert.ok((await backup.backupNow()).uploaded);
    const name = 'backups/server-data/latest.json';
    const good = await f.disk.getObject(name), text = await readFile(file, 'utf8');
    const damaged = JSON.parse(text); damaged.uploaded[other] = -9;
    await writeFile(file, JSON.stringify(damaged));
    await assert.rejects(backup.backupNow(), /group|index|storage/i);
    assert.deepEqual(await f.disk.getObject(name), good);
    await f.reopen(); assert.equal(f.cloud.resolve('moss-island'), null);
    assert.ok(f.cloud.reservedBytes('angel') >= f.cloud.quotaFor('angel'));
    await f.shutdown(); await writeFile(file, text); await f.reopen();
    assert.ok(f.cloud.resolve('moss-island')); assert.equal(f.cloud.ownerBytes('angel'), f.first.cloudBytes);
  } finally { await backup.close(); }
});

test('An object store that went missing cannot turn a remotely backed group into an empty local-only home', async t => {
  const f = await cloudWithWorld(t);
  assert.ok(await f.cloud.evictAll() > 0);
  const index = path.join(f.first.root, 'cloud-storage.json');
  const saved = await readFile(index);
  const provider = f.options.objectStore;
  delete f.options.objectStore;
  await f.reopen();
  assert.equal(f.cloud.resolve('moss-island'), null);
  assert.match((await f.cloud.ownerGroups('angel'))[0].problem, /keep your copy/i);
  assert.deepEqual(await readFile(index), saved);
  f.options.objectStore = provider;
  await f.reopen();
  assert.ok(f.cloud.resolve('moss-island'));
});

test('If the provider is unavailable at expiry, keep the deletion index and retry once on recovery', async t => {
  const f = await cloudWithWorld(t);
  await f.moveBack();
  const before = await f.keys(), registry = await f.registry();
  const provider = f.options.objectStore;
  delete f.options.objectStore;
  await f.reopen();
  const clock = Date.now();
  const time = t.mock.method(Date, 'now', () => clock + 7200000);
  try {
    await assert.rejects(f.cloud.purgeDue(), /storage|configured|provider/i);
    assert.deepEqual(await f.registry(), registry);
    assert.deepEqual(await f.keys(), before);
    f.options.objectStore = provider;
    const count = t.mock.method(f.disk, 'deleteObject');
    await f.reopen();
    assert.equal(count.mock.callCount(), before.length);
    assert.deepEqual(await f.keys(), []);
    assert.deepEqual((await f.registry()).groups, []);
  } finally { time.mock.restore(); }
});

test('An expired provider outage does not abort service startup, or consume the cleanup receipt', async t => {
  const f = await cloudWithWorld(t);
  await f.moveBack();
  const before = await f.keys(), records = await f.registry();
  const clock = Date.now();
  const time = t.mock.method(Date, 'now', () => clock + 7200000);
  const blocked = t.mock.method(f.disk, 'deleteObject', async () => { throw new Error('Storage temporarily unavailable'); });
  try {
    await f.reopen();
    assert.ok(blocked.mock.callCount() > 0);
    assert.deepEqual(await f.keys(), before); assert.deepEqual(await f.registry(), records);
    blocked.mock.restore();
    await Promise.all([f.cloud.purgeDue(), f.cloud.purgeDue()]);
    assert.deepEqual(await f.keys(), []); assert.deepEqual((await f.registry()).groups, []);
  } finally { time.mock.restore(); }
});
