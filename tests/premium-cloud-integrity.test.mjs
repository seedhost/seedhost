import test from 'node:test';
import assert from 'node:assert/strict';
import fs, { mkdtemp, rm, readdir } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { PremiumService } from '../dist/src/premium/server.js';

const gib = 1024 ** 3;
const plan = { agent: 'none', cloudSync: 'sync_15gb' };
const bytes = Buffer.from('opaque backup sample');
const account = 'c'.repeat(32);
async function fixture(t) {
  const root = await mkdtemp(join(process.env.TMPDIR || tmpdir(), 'cloud-commit-'));
  const cloud = { bytes: 0, useQuota(check) { this.quota = check; }, ownerBytes() { return this.bytes; } };
  const service = new PremiumService({ root, cloud, maxSnapshotBytes: 1024 * 1024 });
  const { baseUrl } = await service.start();
  t.after(async () => { await service.close(); await rm(root, { recursive: true, force: true, maxRetries: 5 }); });
  const { store, objectStore } = service;
  const { token } = store.createSession('river');
  store.linkAccount(account, 'river');
  store.upsertUserSubscription({ username: 'river', status: 'active', selection: plan });
  const headers = { authorization: `Bearer ${token}`, 'x-seedhost-server-id': 'a'.repeat(32),
    'x-seedhost-snapshot-id': 'b'.repeat(64), 'x-seedhost-encrypted': '1' };
  const api = (method, path = '', body, extra) => fetch(baseUrl + '/v1/cloud-sync/snapshots' + path,
    { method, headers: { ...headers, ...extra }, body });
  const upload = (body = bytes, extra) => api('POST', '', body, extra);
  const list = async () => (await api('GET')).json();
  const subscription = async () => (await (await fetch(baseUrl + '/v1/subscription', { headers })).json()).cloudSync;
  const rename = () => store.moveAccount({ from: 'river', to: 'forest', account });
  return { root, service, store, objectStore, cloud, baseUrl, headers, api, upload, list, subscription, rename };
}

for (const reason of ['renamed', 'plan lapsed', 'group grew', 'storage lost acknowledgement', 'disk full']) {
  test(`A solo upload cannot publish a stale or unconfirmed object: ${reason}`, async t => {
    const f = await fixture(t);
    const original = await (await f.upload()).json();
    const put = f.objectStore.putFile.bind(f.objectStore);
    let key;
    t.mock.method(f.objectStore, 'putFile', async (...args) => {
      key = args[0];
      await put(...args);
      if (reason === 'renamed') f.rename();
      if (reason === 'plan lapsed') f.store.upsertUserSubscription({ username: 'river', status: 'past_due', selection: plan });
      if (reason === 'group grew') f.cloud.bytes = 15 * gib - bytes.length;
      if (reason === 'storage lost acknowledgement') throw new Error('Storage did not confirm the upload');
      if (reason === 'disk full') throw Object.assign(new Error('ENOSPC: path must not be shown'), { code: 'ENOSPC' });
    });
    const reply = await f.upload();
    assert.ok(key);
    assert.equal(reply.ok, false);
    if (reason === 'disk full') {
      assert.equal(reply.status, 507);
      const { error } = await reply.json();
      assert.match(error, /space|storage/i);
      assert.doesNotMatch(error, /path must not be shown/);
    }
    assert.equal(await f.objectStore.getObject(key), null, 'no orphan after a failed commit');
    const rows = ['river', 'forest'].flatMap(owner => f.store.listCloudSnapshots(owner));
    assert.deepEqual(rows.map(row => row.id), [original.snapshot.id]);
    assert.deepEqual(await f.objectStore.getObject(rows[0].objectKey), bytes);
    assert.ok(!(await readdir(f.root)).some(name => name.startsWith('incoming-')));
    f.cloud.bytes = 0;
    f.store.upsertUserSubscription({ username: rows[0].username, status: 'active', selection: plan });
    t.mock.restoreAll();
    assert.equal((await f.upload()).status, 201, 'a clean retry works');
  });
}

test('A lost metadata acknowledgement cannot erase an already committed copy', async t => {
  const f = await fixture(t);
  const insert = f.store.insertCloudSnapshot.bind(f.store);
  t.mock.method(f.store, 'insertCloudSnapshot', input => { insert(input); throw new Error('Commit reply lost'); });
  assert.equal((await f.upload()).ok, false);
  const { snapshots } = await f.list();
  assert.equal(snapshots.length, 1);
  assert.deepEqual(await f.objectStore.getObject(snapshots[0].objectKey), bytes);
});

test('A deletion finishing after a rename removes the original row, never a second backup', async t => {
  const f = await fixture(t);
  const { snapshot: a } = await (await f.upload()).json();
  const { snapshot: b } = await (await f.upload()).json();
  const remove = f.objectStore.deleteObject.bind(f.objectStore);
  t.mock.method(f.objectStore, 'deleteObject', async key => { await remove(key); f.rename(); });
  const deleted = await f.api('DELETE', '/' + a.id);
  assert.deepEqual((await f.list()).snapshots.map(row => row.id), [b.id]);
  assert.equal(deleted.status, 409, 'check again after the account changed');
  assert.deepEqual(await f.objectStore.getObject(b.objectKey), bytes);
});

test('Only one deletion of a snapshot is in flight; another upload cannot change its target', async t => {
  const f = await fixture(t);
  const { snapshot } = await (await f.upload()).json();
  const remove = f.objectStore.deleteObject.bind(f.objectStore);
  const ready = Promise.withResolvers(), release = Promise.withResolvers();
  let deletes = 0;
  t.mock.method(f.objectStore, 'deleteObject', async key => {
    if (++deletes === 1) { ready.resolve(); await release.promise; }
    return remove(key);
  });
  const first = f.api('DELETE', '/' + snapshot.id);
  await ready.promise;
  let second, newer;
  try {
    second = await f.api('DELETE', '/' + snapshot.id);
    newer = await (await f.upload()).json();
  } finally { release.resolve(); }
  assert.ok((await first).ok);
  assert.equal(second.status, 409);
  assert.equal(deletes, 1);
  assert.deepEqual((await f.list()).snapshots.map(row => row.id), [newer.snapshot.id]);
});

test('Concurrent disk checks cannot overbook the service upload slots', { timeout: 15_000 }, async t => {
  const f = await fixture(t);
  const inspect = fs.statfs;
  const gate = Promise.withResolvers();
  let reached = 0;
  t.mock.method(fs, 'statfs', async (target, ...args) => {
    if (target !== f.root) return inspect(target, ...args);
    if (++reached === 9) gate.resolve();
    await gate.promise;
    return { bavail: 10, bsize: gib };
  });
  syncBuiltinESMExports();
  try {
    const replies = await Promise.all(Array.from({ length: 9 }, (_, i) => {
      const username = `guest_${i}`;
      f.store.upsertUserSubscription({ username, status: 'active', selection: plan });
      return f.upload(bytes, { authorization: `Bearer ${f.store.createSession(username).token}` });
    }));
    assert.equal(replies.filter(r => r.status === 201).length, 8);
    assert.equal(replies.filter(r => r.status === 429).length, 1);
  } finally {
    gate.resolve(); t.mock.restoreAll(); syncBuiltinESMExports();
  }
  assert.equal((await f.upload()).status, 201);
});

test('An unreadable disk capacity is not unlimited space', async t => {
  const f = await fixture(t);
  t.mock.method(fs, 'statfs', async () => { throw new Error('volume offline'); });
  syncBuiltinESMExports();
  try {
    assert.equal((await f.upload()).status, 503);
    assert.equal((await f.list()).snapshots.length, 0);
  } finally { t.mock.restoreAll(); syncBuiltinESMExports(); }
  assert.equal((await f.upload()).status, 201);
});

test('Small uploads cannot spend a larger in-flight upload’s staging headroom', async t => {
  const f = await fixture(t);
  const entered = Promise.withResolvers(), resume = Promise.withResolvers();
  const put = f.objectStore.putFile.bind(f.objectStore);
  let first = true;
  t.mock.method(f.objectStore, 'putFile', async (...args) => {
    if (first) { first = false; entered.resolve(); await resume.promise; }
    return put(...args);
  });
  t.mock.method(fs, 'statfs', async () => ({ bavail: gib + 1000, bsize: 1 }));
  syncBuiltinESMExports();
  const large = f.upload(Buffer.alloc(900));
  await entered.promise;
  let small;
  try {
    const username = 'ridge';
    f.store.upsertUserSubscription({ username, status: 'active', selection: plan });
    small = await f.upload(Buffer.alloc(200), { authorization: `Bearer ${f.store.createSession(username).token}` });
  } finally { resume.resolve(); t.mock.restoreAll(); syncBuiltinESMExports(); }
  assert.equal((await large).status, 201);
  assert.equal(small.status, 503);
});
