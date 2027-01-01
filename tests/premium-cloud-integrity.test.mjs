import test from 'node:test';
import assert from 'node:assert/strict';
import fs, { mkdtemp, rm, readdir } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { PremiumService } from '../dist/src/premium/server.js';
import { PremiumClient } from '../dist/src/core/premium-client.js';
import { validateCall } from '../dist/src/core/ipc-policy.js';

const gib = 1024 ** 3;
const plan = { agent: 'none', cloudSync: 'sync_15gb' };
const bytes = Buffer.from('opaque backup sample');
const account = 'c'.repeat(32);
async function fixture(t) {
  const root = await mkdtemp(join(process.env.TMPDIR || tmpdir(), 'cloud-commit-'));
  const cloud = { bytes: 0, useQuota(check) { this.quota = check; }, ownerBytes() { return this.bytes; } };
  const service = new PremiumService({ root, cloud, maxSnapshotBytes: 1024 * 1024, verifyAccountCredentials: async name => name === 'river' });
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
  assert.equal('objectKey' in snapshots[0], false);
  assert.deepEqual(await f.objectStore.getObject(f.store.getCloudSnapshot('river', snapshots[0].id).objectKey), bytes);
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
  assert.equal('objectKey' in b, false);
  assert.deepEqual(await f.objectStore.getObject(f.store.getCloudSnapshot('forest', b.id).objectKey), bytes);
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

test('Subscription, inventory and delete receipts agree on solo, group and reserved capacity', async t => {
  const f = await fixture(t);
  f.cloud.bytes = 2 * gib;
  f.cloud.reservedBytes = () => 1024;
  const saved = await (await f.upload()).json();
  for (const data of [await f.subscription(), await f.list(), saved]) {
    assert.equal(data.usedBytes, f.cloud.bytes + bytes.length);
    assert.equal(data.soloBytes, bytes.length);
    assert.equal(data.groupBytes, f.cloud.bytes);
    assert.equal(data.reservedBytes, 1024);
    assert.equal(data.availableBytes, 13 * gib - bytes.length - 1024);
    assert.equal(data.snapshotCount, 1);
  }
  const removed = await (await f.api('DELETE', '/' + saved.snapshot.id)).json();
  assert.equal(removed.usedBytes, f.cloud.bytes);
  assert.equal(removed.availableBytes, 13 * gib - 1024);
  assert.equal(removed.snapshotCount, 0);
});

test('A busy account sees all of its usage even past the 200 most recent backups', async t => {
  const f = await fixture(t);
  for (let i = 0; i < 205; i++) {
    f.store.insertCloudSnapshot({ username: 'river', serverId: String(i % 2).repeat(32), serverName: 'World ' + i,
      snapshotId: i.toString(16).padStart(64, '0'), objectKey: 'backup-' + i, sizeBytes: 10,
      sha256: '1'.repeat(64), encrypted: true, note: null, game: i % 2 ? 'rust' : 'minecraft' });
  }
  const summary = await f.subscription();
  assert.equal(summary.snapshotCount, 205);
  assert.equal(summary.usedBytes, 2050);
  const inventory = await f.list();
  assert.equal(inventory.snapshots.length, 200);
  assert.equal(inventory.snapshotCount, 205);
  assert.deepEqual(inventory.worlds.map(row => [row.game, row.snapshotCount, row.sizeBytes, row.serverName]).sort(), [
    ['minecraft', 103, 1030, 'World 204'], ['rust', 102, 1020, 'World 203'],
  ]);
});

test('Older backups stay reachable across equal timestamps, new uploads and per-world filters', async t => {
  const f = await fixture(t);
  const client = new PremiumClient(join(f.root, 'desktop'), { baseUrl: f.baseUrl });
  await client.signIn('river', 'fixture-only');
  const serverId = '7'.repeat(32);
  const insert = (i, username = 'river') => f.store.insertCloudSnapshot({ username, serverId, serverName: `Ridge ${i}`,
    snapshotId: i.toString(16).padStart(64, '0'), objectKey: 'old-' + i, sizeBytes: 10,
    sha256: '1'.repeat(64), encrypted: true, note: null, game: 'minecraft' });
  const now = Date.now();
  const clock = t.mock.method(Date, 'now', () => now);
  const ids = Array.from({ length: 205 }, (_, i) => insert(i).id);
  const foreign = insert(205, 'forest');
  clock.mock.restore();
  const first = await client.listCloudSnapshots(serverId);
  assert.deepEqual(first.snapshots.map(row => row.id), ids.slice(5).reverse());
  assert.equal(first.nextCursor, ids[5]);
  insert(206);
  const older = await client.listCloudSnapshots(serverId, first.nextCursor);
  assert.deepEqual(older.snapshots.map(row => row.id), ids.slice(0, 5).reverse());
  assert.equal(older.nextCursor, null);
  assert.equal(older.snapshotCount, 206);
  assert.equal((await client.listCloudSnapshots(undefined, undefined, ids[0])).snapshots[0].id, ids[0]);
  assert.deepEqual((await client.listCloudSnapshots(undefined, undefined, foreign.id)).snapshots, []);
  await assert.rejects(client.listCloudSnapshots(serverId, foreign.id), /list|older|cursor/i);
  await assert.rejects(client.listCloudSnapshots('3'.repeat(32), first.nextCursor), /list|older|cursor/i);
});

test('Only an opaque backup id can cross the IPC history boundary', () => {
  const validate = p => validateCall('cloudSyncList', p, 'file:///index.html', 'file:///index.html',
    { senderId: 1, expectedSenderId: 1, isMainFrame: true });
  const cursor = '3'.repeat(32);
  assert.equal(validate({ cursor }).cursor, cursor);
  for (const bad of ['', 7, '../other', '4'.repeat(33)]) assert.throws(() => validate({ cursor: bad }));
  assert.throws(() => validate({ cursor, username: 'different' }));
});

for (const change of ['revoke', 'rename', 'delete']) {
  test(`A waiting download does not release backup data after ${change}`, async t => {
    const f = await fixture(t);
    const { snapshot } = await (await f.upload()).json();
    const stream = f.objectStore.openStream.bind(f.objectStore);
    let opened;
    t.mock.method(f.objectStore, 'openStream', async key => {
      opened = await stream(key);
      if (change === 'revoke') f.store.revokeSession(f.headers.authorization.slice('Bearer '.length));
      if (change === 'rename') f.rename();
      if (change === 'delete') f.store.finishCloudDeletion(f.store.getCloudSnapshot('river', snapshot.id));
      return opened;
    });
    const reply = await f.api('GET', `/${snapshot.id}/download`);
    assert.ok(opened);
    assert.ok([401, 404, 409].includes(reply.status), `${change}: unexpected ${reply.status}`);
    assert.equal((await reply.text()).includes(bytes.toString('utf8')), false);
    assert.equal(opened.destroyed, true);
  });
}

test('Service shutdown drains a pending object upload before closing the ledger or taking the final backup', async t => {
  const f = await fixture(t);
  const gate = Promise.withResolvers(), reached = Promise.withResolvers();
  const put = f.objectStore.putFile.bind(f.objectStore);
  let stored;
  t.mock.method(f.objectStore, 'putFile', async (...args) => {
    stored = args[0]; await put(...args); reached.resolve(); await gate.promise;
  });
  const pending = f.upload().catch(() => null);
  await reached.promise;
  const first = f.service.close();
  const second = f.service.close();
  let closed = false;
  first.then(() => { closed = true; });
  second.then(() => { closed = true; });
  try {
    await pending;
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(closed, false, 'both callers wait for object cleanup');
  } finally {
    gate.resolve();
    await Promise.all([first, second]);
  }
  assert.equal(await f.objectStore.getObject(stored), null);
  assert.equal((await readdir(f.root)).some(name => name.startsWith('incoming-')), false);
});

test('The cloud upload slot stays reserved until its staging file is gone, even after an interrupted write', async t => {
  const f = await fixture(t);
  const entered = Promise.withResolvers(), finish = Promise.withResolvers();
  const remove = fs.rm;
  let pending = true;
  t.mock.method(fs, 'rm', async (file, ...rest) => {
    if (pending && String(file).startsWith(join(f.root, 'incoming-'))) {
      pending = false;
      entered.resolve();
      await finish.promise;
    }
    return remove(file, ...rest);
  });
  syncBuiltinESMExports();
  const first = f.upload(bytes, { 'x-seedhost-content-sha256': 'f'.repeat(64) });
  try {
    await entered.promise;
    assert.ok((await readdir(f.root)).some(name => name.startsWith('incoming-')));
    assert.equal(f.service.uploads.size, 1, 'slot was returned before freeing space');
    assert.equal((await f.upload()).status, 429, 'no second staging file for the same owner');
  } finally {
    finish.resolve();
    await first;
    t.mock.restoreAll(); syncBuiltinESMExports();
  }
  assert.equal((await first).status, 400);
  assert.equal(f.service.uploads.size, 0);
  assert.equal((await f.upload()).status, 201);
  assert.equal(f.service.uploads.size, 0, 'a successful receipt releases the slot for immediate retry');
  assert.equal((await readdir(f.root)).some(name => name.startsWith('incoming-')), false);
});

test('Disconnect during the free space check does not allocate a late staging file', async t => {
  const f = await fixture(t);
  const entered = Promise.withResolvers(), finish = Promise.withResolvers(), closed = Promise.withResolvers();
  const stat = fs.statfs, open = fs.open;
  let created = false;
  f.service.server.once('request', req => req.socket.once('close', () => closed.resolve()));
  t.mock.method(fs, 'statfs', async (...args) => { entered.resolve(); await finish.promise; return stat(...args); });
  t.mock.method(fs, 'open', async (file, ...args) => {
    if (String(file).startsWith(join(f.root, 'incoming-'))) created = true;
    return open(file, ...args);
  });
  syncBuiltinESMExports();
  try {
    const controller = new AbortController();
    const pending = fetch(f.baseUrl + '/v1/cloud-sync/snapshots', { method: 'POST', body: bytes, headers: f.headers,
      signal: controller.signal }).catch(error => error);
    await entered.promise;
    controller.abort();
    await Promise.all([pending, closed.promise]);
    finish.resolve();
    await Promise.all(f.service.requests);
    assert.equal(created, false);
    assert.equal(f.service.uploads.size, 0);
  } finally { finish.resolve(); t.mock.restoreAll(); syncBuiltinESMExports(); }
});
