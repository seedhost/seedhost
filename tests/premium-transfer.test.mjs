import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, createHash } from 'node:crypto';
import { mkdtemp, rm, readdir, copyFile, mkdir } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DataBackups, restoreDataBackup } from '../dist/src/premium/data-backup.js';
import { LocalDiskObjectStore } from '../dist/src/premium/storage.js';
import { PremiumService } from '../dist/src/premium/server.js';

async function setup(t) {
  const root = await mkdtemp(join(process.env.TMPDIR || tmpdir(), 'premium-transfer-'));
  const blobs = new Map();
  let rejectDeletes = false, waitForRead;
  const provider = createServer(async (req, res) => {
    if (req.method === 'DELETE') {
      if (rejectDeletes) { res.statusCode = 503; res.end(); return; }
      blobs.delete(req.url); res.end(); return;
    }
    if (req.method === 'GET') {
      if (waitForRead) await waitForRead();
      const bytes = blobs.get(req.url);
      if (!bytes) res.statusCode = 404;
      res.end(bytes); return;
    }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const bytes = Buffer.concat(chunks);
    if (Number(req.headers['content-length']) !== bytes.length ||
        req.headers['x-amz-content-sha256'] !== createHash('sha256').update(bytes).digest('hex')) res.statusCode = 400;
    else blobs.set(req.url, bytes);
    res.end();
  });
  await new Promise(resolve => provider.listen(0, '127.0.0.1', resolve));
  const service = new PremiumService({ root, maxSnapshotBytes: 1024 * 1024,
    s3: { endpoint: 'http://127.0.0.1:' + provider.address().port, bucket: 'snapshots', region: 'auto',
      accessKeyId: randomUUID(), secretAccessKey: randomUUID() } });
  t.after(async () => {
    try { if (service.address) await service.close(); }
    finally {
      provider.closeAllConnections();
      await new Promise(resolve => provider.close(resolve));
      await rm(root, { recursive: true, force: true, maxRetries: 6 });
    }
  });
  await service.start();
  const { token } = service.store.createSession('river');
  service.store.upsertUserSubscription({ username: 'river', status: 'active', selection: { agent: 'none', cloudSync: 'sync_15gb' } });
  const headers = { authorization: 'Bearer ' + token, 'x-seedhost-server-id': 'a'.repeat(32),
    'x-seedhost-snapshot-id': 'b'.repeat(64), 'x-seedhost-encrypted': '1' };
  const call = (method, suffix = '', body) => fetch(service.baseUrl + '/v1/cloud-sync/snapshots' + suffix, { method, headers, body });
  return { root, blobs, service, call, rejectDeletes(value = true) { rejectDeletes = value; },
    blockRead(block) { waitForRead = block; } };
}

test('R2 transfers use bounded streaming, preserve the signed length/hash, and clean temporary files', async t => {
  const f = await setup(t);
  f.service.objectStore.putObject = f.service.objectStore.getObject = () => { throw Error('whole-snapshot buffer used'); };
  const input = Buffer.alloc(800000, 35);
  const up = await f.call('POST', '', input);
  assert.equal(up.status, 201);
  const { snapshot } = await up.json();
  const response = await f.call('GET', '/' + snapshot.id + '/download');
  assert.equal(response.status, 200);
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), input);
  assert.equal((await f.call('POST', '', Buffer.alloc(1024 * 1024 + 1))).status, 413);
  assert.equal(f.blobs.size, 1);
  assert.ok(!(await readdir(f.root)).some(name => name.startsWith('incoming-')));
});

test('deleting a duplicate cannot destroy the first copy and a failed R2 deletion remains retryable', async t => {
  const f = await setup(t);
  const upload = async () => (await (await f.call('POST', '', Buffer.from('encrypted backup'))).json()).snapshot;
  const a = await upload(), b = await upload();
  assert.equal((await f.call('DELETE', '/' + b.id)).status, 200);
  assert.equal((await f.call('GET', '/' + a.id + '/download')).status, 200);
  f.rejectDeletes();
  assert.equal((await f.call('DELETE', '/' + a.id)).ok, false);
  assert.equal((await f.call('GET', '/' + a.id + '/download')).status, 200);
});

test('a rejected personal upload stays charged until its failed remote cleanup is confirmed across restarts', async t => {
  const f = await setup(t);
  const first = Buffer.from('verified player progress A');
  const saved = (await (await f.call('POST', '', first)).json()).snapshot;
  const pending = Buffer.from('unadmitted B');
  const { objectStore, store } = f.service;
  const put = objectStore.putFile.bind(objectStore);
  let storage = 0;
  f.service.options.cloud = { ownerBytes: () => storage };
  const quota = store.getEntitlements('river').cloudSyncQuotaBytes;
  t.mock.method(objectStore, 'putFile', async (...args) => {
    await put(...args);
    storage = quota - first.length; // a group had already passed its own quota check
  });
  f.rejectDeletes();
  const result = await f.call('POST', '', pending);
  assert.equal(result.status, 413);
  storage = 0;
  const listing = async () => (await f.call('GET')).json();
  const checkDebt = async () => {
    const { snapshots, usedBytes } = await listing();
    assert.deepEqual(snapshots.map(s => s.id), [saved.id]);
    assert.equal(f.blobs.size, 2);
    assert.equal(usedBytes, first.length + pending.length, 'failed cleanup must not return unverified free space');
  };
  await checkDebt();
  assert.match((await result.json()).error, /quota.*(cleanup|still counts)/i);
  await f.service.close();
  await f.service.start();
  await f.service.retryUploadCleanup();
  await checkDebt();
  storage = quota - first.length - pending.length;
  assert.equal((await f.call('POST', '', Buffer.from('x'))).status, 413);
  storage = 0;
  f.rejectDeletes(false);
  await f.service.close();
  await f.service.start();
  await f.service.retryUploadCleanup();
  assert.equal((await listing()).usedBytes, first.length);
  assert.deepEqual([...f.blobs.values()], [first]);
  assert.deepEqual(Buffer.from(await (await f.call('GET', '/' + saved.id + '/download')).arrayBuffer()), first);
});

for (const mode of ['withdrawn plan', 'renamed', 'signed out', 'lost PUT']) {
  test(`Cloud upload remembers a refused object after ${mode}`, async t => {
    const f = await setup(t);
    const body = Buffer.from('disposable SEA-135');
    const { service } = f, { store, objectStore } = service;
    const put = objectStore.putFile.bind(objectStore);
    let during, attempted = false;
    t.mock.method(objectStore, 'putFile', async (...args) => {
      await put(...args);
      during = store.getCloudSyncUsageBytes('river');
      if (mode === 'lost PUT') throw Error('no confirmation');
      if (mode === 'renamed') store.moveAccount({ from: 'river', to: 'valley' });
      if (mode === 'signed out') store.db.exec('DELETE FROM sessions');
      if (mode === 'withdrawn plan') store.upsertUserSubscription({ username: 'river', status: 'canceled',
        selection: { agent: 'none', cloudSync: 'none' } });
    });
    t.mock.method(objectStore, 'deleteObject', async () => { attempted = true; }); // false positive
    const reply = await f.call('POST', '', body);
    assert.equal(reply.ok, false);
    assert.equal(during, body.length, 'quota must include the in-flight reservation');
    const account = mode === 'renamed' ? 'valley' : 'river';
    if (account !== 'river') assert.equal(store.getCloudSyncUsageBytes('river'), 0);
    assert.equal(store.getCloudSyncUsageBytes(account), body.length);
    assert.equal(store.listCloudSnapshots(account).length, 0);
    assert.equal(attempted, mode !== 'lost PUT');
    await service.close();
    t.mock.restoreAll();
    await service.start();
    await service.retryUploadCleanup();
    if (mode === 'lost PUT') {
      assert.deepEqual([...f.blobs.values()], [body], 'allow uncertain writes to finish');
      assert.equal(store.getCloudSyncUsageBytes(account), body.length);
      const later = Date.now() + 61 * 60_000;
      t.mock.method(Date, 'now', () => later);
      await service.retryUploadCleanup();
    }
    assert.equal(store.getCloudSyncUsageBytes(account), 0);
    assert.equal(f.blobs.size, 0);
  });
}

test('an in-flight PUT cannot be reclaimed by a sweep or by restoring its older records', async t => {
  const f = await setup(t);
  const { service, root } = f;
  const key = 'e'.repeat(64);
  const bucket = new LocalDiskObjectStore(join(root, 'backups'));
  const worker = new DataBackups({ root, paths: ['premium.sqlite'], store: bucket, key });
  const body = Buffer.from('latest progress survives an older catalog');
  const save = service.objectStore.putFile.bind(service.objectStore);
  const later = Date.now() + 61 * 60_000;
  let swept = false;
  t.mock.method(service.objectStore, 'putFile', async (...args) => {
    await save(...args);
    await worker.backupNow();
    t.mock.method(Date, 'now', () => later);
    await service.retryUploadCleanup();
    swept = true;
  });
  const admitted = await f.call('POST', '', body);
  assert.equal(swept, true);
  assert.equal(admitted.status, 201);
  assert.equal((await admitted.json()).usedBytes, body.length);
  await service.close();
  const target = join(root, 'empty');
  await restoreDataBackup({ root: target, store: bucket, key });
  const restored = new PremiumService({ ...service.options, root: target });
  try {
    await restored.start();
    await restored.retryUploadCleanup();
    assert.equal(restored.store.listCloudSnapshots('river').length, 0);
    assert.equal(restored.store.getCloudSyncUsageBytes('river'), body.length, 'stale ticket remains held for review');
    assert.deepEqual([...f.blobs.values()], [body]);
  } finally { await restored.close(); }
  const unsafe = join(root, 'not-empty');
  await mkdir(unsafe);
  await copyFile(join(root, 'cloud-upload-origin'), join(unsafe, 'cloud-upload-origin'));
  await assert.rejects(restoreDataBackup({ root: unsafe, store: bucket, key }), /empty folder/i);
});

test('a stalled provider cannot block service shutdown in a background cleanup', { timeout: 15_000 }, async t => {
  const f = await setup(t);
  const service = f.service;
  f.rejectDeletes();
  t.mock.method(service.store, 'insertCloudSnapshot', () => { throw new Error('refused'); });
  assert.equal((await f.call('POST', '', Buffer.from('unpublished'))).ok, false);
  await service.close();
  const started = Promise.withResolvers(), resume = Promise.withResolvers();
  f.blockRead(async () => { started.resolve(); await resume.promise; });
  let timer, closing;
  try {
    await service.start();
    await started.promise;
    closing = service.close();
    await Promise.race([closing, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('provider blocked service shutdown')), 3000);
    })]);
    assert.equal(f.blobs.size, 1);
  } finally {
    clearTimeout(timer);
    resume.resolve();
    await closing;
  }
});

for (const mode of ['lost DELETE reply', 'replacement bytes', 'new live reference', 'unknown lookup']) {
  test(`personal upload cleanup will not free uncertain storage: ${mode}`, async t => {
    const f = await setup(t);
    const { objectStore, store } = f.service;
    const body = Buffer.from('rejected upload');
    const other = Buffer.from('a different map');
    let details, deleted = false;
    t.mock.method(store, 'insertCloudSnapshot', input => {
      details = input;
      if (mode === 'replacement bytes') f.blobs.set([...f.blobs.keys()][0], other);
      throw new Error('could not admit snapshot');
    }, { times: 1 });
    if (mode === 'unknown lookup') t.mock.method(store, 'referencesObject', () => { throw new Error('database offline'); });
    const del = objectStore.deleteObject.bind(objectStore);
    t.mock.method(objectStore, 'deleteObject', async key => {
      deleted = true;
      await del(key);
      throw new Error('lost receipt');
    });
    if (mode === 'new live reference') {
      const open = objectStore.openStream.bind(objectStore);
      t.mock.method(objectStore, 'openStream', async (...args) => {
        const stream = await open(...args);
        store.insertCloudSnapshot(details);
        return stream;
      }, { times: 1 });
    }
    assert.equal((await f.call('POST', '', body)).ok, false);
    assert.ok(details);
    assert.equal(deleted, mode === 'lost DELETE reply');
    assert.equal(store.getCloudSyncUsageBytes('river'), deleted ? 0 : body.length);
    assert.equal(store.listCloudSnapshots('river').length, mode === 'new live reference' ? 1 : 0);
    t.mock.restoreAll();
    await f.service.close();
    await f.service.start();
    await f.service.retryUploadCleanup();
    assert.deepEqual([...f.blobs.values()], deleted ? [] : [mode === 'replacement bytes' ? other : body]);
  });
}
