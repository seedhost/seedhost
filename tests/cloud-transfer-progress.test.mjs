import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { PremiumClient } from '../dist/src/core/premium-client.js';
import { PremiumService } from '../dist/src/premium/server.js';
import { createSnapshot } from '../dist/src/core/snapshots.js';
import { uploadServerSnapshotToCloud, downloadCloudSnapshotToFolder } from '../dist/src/core/cloud-sync.js';

const serverId = 'd'.repeat(32);
async function setup(t) {
  const root = await fs.mkdtemp(path.join(tmpdir(), 'sync-progress-'));
  const serviceDir = path.join(root, 'service'), storeDir = path.join(root, 'store');
  const source = path.join(root, 'source'), destinationDir = path.join(root, 'dest');
  const service = new PremiumService({ root: serviceDir, host: '127.0.0.1', port: 0, devMock: true });
  t.after(async () => { await service.close(); await fs.rm(root, { recursive: true, force: true, maxRetries: 5 }); });
  const { baseUrl } = await service.start();
  const client = new PremiumClient(path.join(root, 'profile'), { baseUrl });
  await client.signIn('river', randomUUID());
  await client.checkout({ agent: 'none', cloudSync: 'sync_15gb' });
  await fs.mkdir(source);
  const body = randomBytes(2 * 1024 ** 2);
  await fs.writeFile(path.join(source, 'region.bin'), body);
  await fs.writeFile(path.join(source, 'level.dat'), 'river');
  const { id: snapshotId } = await createSnapshot(source, storeDir);
  const options = { client, serverId, serverName: 'Fixture world', game: 'minecraft', snapshotId, storeDir };
  const upload = (transfer, extra = {}) => uploadServerSnapshotToCloud({ ...options, transfer, ...extra });
  const restore = (cloudSnapshotId, transfer, extra = {}) => downloadCloudSnapshotToFolder({ client, cloudSnapshotId, destinationDir, transfer, ...extra });
  return { client, service, body, serviceDir, destinationDir, upload, restore, root, options };
}

function monitor(cancelAt, afterBytes = 0) {
  const events = [], controller = new AbortController();
  const transfer = { signal: controller.signal, onProgress: event => {
    events.push(structuredClone(event));
    if (event.stage === cancelAt && event.doneBytes >= afterBytes && event.cancellable) controller.abort(new Error('Transfer cancelled by user.'));
  } };
  return { events, transfer, controller };
}

function measured(events, stage, total) {
  const values = events.filter(event => event.stage === stage);
  assert.ok(values.length >= 2, `need real start and finish for ${stage}`);
  assert.equal(values[0].doneBytes, 0);
  const end = values.at(-1);
  assert.equal(end.doneBytes, total ?? end.totalBytes);
  assert.equal(end.totalBytes, end.doneBytes);
  assert.equal(end.percent, 100);
  for (const [i, event] of values.entries()) {
    assert.ok(event.percent >= 0 && event.percent <= 100);
    assert.ok(event.doneBytes <= event.totalBytes);
    if (i) assert.ok(event.doneBytes >= values[i - 1].doneBytes);
    assert.doesNotMatch(JSON.stringify(event), /Fixture world|region.bin|passphrase|sync-progress-|serverName/i);
  }
}

test('Progress follows the bytes of a real encrypted upload and restore, including disk read-back', async t => {
  const f = await setup(t);
  const up = monitor();
  const { snapshot } = await f.upload(up.transfer);
  measured(up.events, 'packing', f.body.length + 5);
  measured(up.events, 'encrypting', snapshot.sizeBytes - 36);
  measured(up.events, 'uploading', snapshot.sizeBytes);
  assert.ok(up.events.some(e => e.stage === 'uploading' && e.doneBytes > 0 && e.doneBytes < snapshot.sizeBytes));
  assert.equal(up.events.at(-1).cancellable, false, 'it is no longer safe to claim cancellation after sending the last bytes');
  const down = monitor();
  const restored = await f.restore(snapshot.id, down.transfer);
  measured(down.events, 'downloading', snapshot.sizeBytes);
  measured(down.events, 'decrypting', snapshot.sizeBytes - 36);
  measured(down.events, 'verifying', f.body.length + 5);
  assert.equal(restored.fileCount, 2);
  assert.deepEqual(await fs.readFile(path.join(f.destinationDir, 'region.bin')), f.body);
  await restored.verifyUnchanged();
});

for (const stage of ['packing', 'checking-archive', 'encrypting', 'checking-encryption', 'uploading',
  'downloading', 'checking-download', 'decrypting', 'unpacking', 'verifying']) {
  test(`Cancellation while ${stage} publishes no partial backup, cleans up and allows retry`, async t => {
    const f = await setup(t);
    const original = await f.upload();
    const cancel = monitor(stage, 1);
    const sending = ['packing', 'checking-archive', 'encrypting', 'checking-encryption', 'uploading'].includes(stage);
    const run = transfer => sending ? f.upload(transfer) : f.restore(original.snapshot.id, transfer);
    const work = [], mkdtemp = fs.mkdtemp;
    fs.mkdtemp = async (prefix, ...args) => {
      const dir = await mkdtemp(prefix, ...args);
      if (path.basename(prefix) === 'seedhost-cloud-') work.push(dir);
      return dir;
    };
    syncBuiltinESMExports();
    try { await assert.rejects(run(cancel.transfer), /cancel/i); }
    finally { fs.mkdtemp = mkdtemp; syncBuiltinESMExports(); }
    assert.equal(work.length, 1);
    await assert.rejects(fs.stat(work[0]), { code: 'ENOENT' });
    assert.equal(cancel.controller.signal.aborted, true);
    for (let i = 0; i < 100 && f.service.uploads.size; i++) await pause(10);
    assert.equal((await fs.readdir(f.serviceDir)).some(name => name.startsWith('incoming-')), false);
    assert.equal(f.service.uploads.size, 0);
    assert.deepEqual((await f.client.listCloudSnapshots()).snapshots.map(s => s.id), [original.snapshot.id]);
    assert.deepEqual(await fs.readdir(f.destinationDir).catch(() => []), []);
    assert.equal((await run()).fileCount, 2);
  });
}

test('Pre-cancelled upload never creates a key or touches the provider', async t => {
  const f = await setup(t), stopped = monitor();
  const key = t.mock.method(f.client, 'getOrCreateSyncKey');
  stopped.controller.abort(new Error('Transfer cancelled by user.'));
  await assert.rejects(f.upload(stopped.transfer), /cancel/i);
  assert.equal(key.mock.callCount(), 0);
  assert.deepEqual((await f.client.listCloudSnapshots()).snapshots, []);
});

for (const field of ['note', 'serverName']) test(`The passphrase never leaves the PC as unencrypted ${field} metadata`, async t => {
  const f = await setup(t);
  const send = t.mock.method(f.client, 'uploadCloudSnapshot');
  const key = t.mock.method(f.client, 'getOrCreateSyncKey');
  const passphrase = randomUUID();
  await assert.rejects(f.upload(undefined, { passphrase: ` ${passphrase} `, [field]: `label ${passphrase}` }), error => {
    assert.match(error.message, /passphrase.*(?:name|label)/i);
    assert.ok(!error.message.includes(passphrase));
    return true;
  });
  assert.equal(send.mock.callCount(), 0);
  assert.equal(key.mock.callCount(), 0);
  assert.deepEqual((await f.client.listCloudSnapshots()).snapshots, []);
});
