import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PremiumClient } from '../dist/src/core/premium-client.js';
import { PremiumService } from '../dist/src/premium/server.js';
import { createSnapshot } from '../dist/src/core/snapshots.js';
import { validateCall } from '../dist/src/core/ipc-policy.js';
import { uploadServerSnapshotToCloud, downloadCloudSnapshotToFolder } from '../dist/src/core/cloud-sync.js';

const main = await readFile('dist/apps/desktop/main.js', 'utf8');
const transferId = 'b'.repeat(32), otherId = 'd'.repeat(32), serverId = 'c'.repeat(32);
const safe = (method, data) => validateCall(method, data, 'file:///desktop', 'file:///desktop', {
  senderId: 1, expectedSenderId: 1, isMainFrame: true,
});

for (const [method, extra] of [['cloudSyncUpload', { serverId }], ['cloudSyncRestore', { cloudSnapshotId: serverId }], ['cloudSyncCancel', {}]]) {
  test(`${method} accepts only the caller's opaque transfer id`, () => {
    assert.deepEqual(safe(method, { ...extra, transferId }), { ...extra, transferId });
    for (const id of [null, 'world', 'help/../other', {}, 'A'.repeat(32)]) assert.throws(() => safe(method, { ...extra, transferId: id }));
    assert.throws(() => safe(method, { ...extra, transferId, destinationDir: 'unexpected' }));
    if (method === 'cloudSyncCancel') assert.throws(() => safe(method, {}));
  });
}

async function setup(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'sync-events-'));
  const storeDir = path.join(root, 'store'), source = path.join(root, 'world');
  const service = new PremiumService({ root: path.join(root, 'service'), host: '127.0.0.1', port: 0, devMock: true });
  t.after(async () => { await service.close(); await rm(root, { recursive: true, force: true, maxRetries: 6 }); });
  const { baseUrl } = await service.start();
  const events = [], checked = [];
  const state = { onEvent: null };
  const premiumClient = new PremiumClient(path.join(root, 'pc'), { baseUrl, onCloudProgress: event => {
    events.push(event);
    state.onEvent?.(event);
  } });
  await premiumClient.signIn('ridge', randomUUID());
  await premiumClient.checkout({ agent: 'none', cloudSync: 'sync_15gb' });
  await mkdir(source);
  const body = randomBytes(1024 ** 2);
  await writeFile(path.join(source, 'level.dat'), body);
  const { id: snapshotId } = await createSnapshot(source, storeDir);
  const server = { id: serverId, name: 'Sample', game: 'minecraft', state: 'offline', storeDir, snapshotId };
  const backend = {
    getState: async () => ({ server }),
    uploadCurrentSnapshot: async (id, work) => { assert.equal(id, serverId); return work(server); },
    restoreCloudBackup: async (staging, name, accountCheck, guard) => {
      await accountCheck(); await guard();
      assert.deepEqual(await readFile(path.join(staging, 'level.dat')), body);
      checked.push(name);
      return { serverId };
    },
  };
  const accounts = { status: () => Promise.resolve({ signedIn: true, username: 'ridge' }) };
  const invoke = (method, payload) => {
    const source = main.split(`case '${method}':`)[1]?.split('case ')[0];
    assert.ok(source, `missing main handler: ${method}`);
    const inputs = { premiumClient, backend, accounts, p: payload, mkdtemp, rm, os, path,
      uploadServerSnapshotToCloud, downloadCloudSnapshotToFolder };
    return new (async () => {}).constructor(...Object.keys(inputs), source)(...Object.values(inputs));
  };
  const upload = (id = transferId) => invoke('cloudSyncUpload', { serverId, transferId: id, note: 'Fixture note', passphrase: 'in-memory only' });
  const restore = (id) => invoke('cloudSyncRestore', { cloudSnapshotId: id, transferId: otherId, passphrase: 'in-memory only' });
  const cancel = id => invoke('cloudSyncCancel', { transferId: id });
  return { state, premiumClient, invoke, upload, restore, cancel, events, checked };
}

test('The compiled upload and restore handlers send scoped, bounded byte progress and close the cancel window before publication', async t => {
  const f = await setup(t);
  const late = [];
  f.state.onEvent = ev => {
    if (['confirming', 'restoring'].includes(ev.stage) && !ev.finished) late.push(f.cancel(ev.transferId));
  };
  const { snapshot } = await f.upload();
  await f.restore(snapshot.id);
  assert.deepEqual(f.checked, ['Sample']);
  assert.equal(late.length, 2);
  assert.deepEqual(await Promise.all(late), [{ cancelled: false }, { cancelled: false }]);
  for (const [id, direction, stages] of [[transferId, 'upload', ['packing', 'encrypting', 'uploading', 'confirming']],
    [otherId, 'restore', ['downloading', 'decrypting', 'verifying', 'restoring']]]) {
    const events = f.events.filter(ev => ev.transferId === id);
    assert.ok(events.length && events.length < 150);
    assert.ok(events.every(ev => ev.direction === direction && ev.type === 'cloud-sync-progress'));
    for (const stage of stages) assert.ok(events.some(ev => ev.stage === stage), stage);
    assert.equal(events.at(-1).finished, true);
  }
  assert.doesNotMatch(JSON.stringify(f.events), /in-memory|Fixture note|Sample|ridge|level.dat|sync-events-/);
  assert.deepEqual(await f.cancel(otherId), { cancelled: false });
});

test('Only the initiating transfer can cancel; cancellation during verification does not publish a new world', async t => {
  const f = await setup(t);
  const { snapshot } = await f.upload();
  const results = [];
  f.state.onEvent = ev => {
    if (ev.stage === 'verifying' && !ev.finished && !results.length) {
      results.push(f.cancel(transferId), f.cancel(otherId));
    }
  };
  await assert.rejects(f.restore(snapshot.id), /cancel/i);
  assert.deepEqual(await Promise.all(results), [{ cancelled: false }, { cancelled: true }]);
  assert.deepEqual(f.checked, []);
  assert.equal(f.events.at(-1).finished, true);
  await f.restore(snapshot.id);
  assert.deepEqual(f.checked, ['Sample']);
});

test('Old transfer cleanup cannot clear a new account operation; disconnects stop old progress', async t => {
  const f = await setup(t);
  const queue = f.premiumClient.cloudTransfers;
  const old = queue.begin('upload', transferId);
  assert.throws(() => queue.begin('restore', otherId), /already|finish/i);
  await f.premiumClient.signOut();
  assert.equal(old.signal.aborted, true);
  const current = queue.begin('restore', otherId);
  const count = f.events.length;
  old.finish();
  assert.equal(f.events.length, count);
  assert.deepEqual(await f.cancel(otherId), { cancelled: true });
  assert.equal(current.signal.aborted, true);
  current.finish();
});

test('Saving a per-world cleanup policy uses the signed-in account and refuses a stale view', async t => {
  const f = await setup(t);
  const policy = { serverId, game: 'minecraft', keepAutomatic: 3 };
  const save = username => f.invoke('cloudSyncSetRetention', safe('cloudSyncSetRetention', { username, ...policy }));
  await assert.rejects(save('alder'), /account/i);
  assert.deepEqual((await f.invoke('cloudSyncList', {})).retention, []);
  assert.deepEqual(await save('ridge'), policy);
  assert.deepEqual((await f.invoke('cloudSyncList', {})).retention, [policy]);
});
