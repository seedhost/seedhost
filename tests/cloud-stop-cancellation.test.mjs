import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { SeedHostApplication } from '../dist/src/core/application.js';
import { CloudTransfers } from '../dist/src/core/cloud-transfer.js';

const main = await readFile('dist/apps/desktop/main.js', 'utf8');
const clean = main.split('onCleanStop: ')[1].split(', beforeServerStart:')[0];
async function automatic(outcome) {
  const events = [], failures = [], logs = [];
  const cloudTransfers = new CloudTransfers(event => events.push(event));
  const getSessionInfo = async () => ({ signedIn: true, username: 'river', autoSyncOnStop: true });
  const premium = { getSessionInfo, cloudTransfers };
  const upload = async ({ transfer }) => {
    assert.equal(events[0].direction, 'automatic');
    if (outcome === 'cancel') assert.deepEqual(cloudTransfers.cancel(events[0].transferId), { cancelled: true });
    if (outcome === 'account') cloudTransfers.disconnect();
    if (outcome === 'error') throw new Error('Cloud Sync cancelled upstream.');
    transfer.signal.throwIfAborted();
  };
  const onCleanStop = new Function('premiumClient', 'uploadServerSnapshotToCloud', 'pushToRenderer', `return ${clean}`)(premium, upload, event => events.push(event));
  const app = Object.assign(Object.create(SeedHostApplication.prototype), {
    pendingUploads: new Map(), options: { onCleanStop }, log: msg => logs.push(msg), emitEvent: ev => failures.push(ev),
  });
  app.queueStoppedRevision({ id: 'server', name: 'Fixture', game: 'minecraft', snapshotId: 'saved', storeDir: 'store' });
  await Promise.allSettled([...app.pendingUploads.keys()]);
  assert.equal(app.pendingUploads.size, 0);
  assert.equal(cloudTransfers.progress, undefined);
  return { events, failures, logs };
}

test('User cancellation on stop is an acknowledged outcome, not a false backup failure', async () => {
  const { events, failures, logs } = await automatic('cancel');
  assert.equal(events.at(-1).finished, true);
  assert.equal(events.at(-1).cancelled, true);
  assert.equal(events.some(e => e.type === 'cloud-sync-updated'), false);
  assert.deepEqual(failures, []);
  assert.doesNotMatch(logs.join(' '), /failed/i);
});

for (const reason of ['account', 'error']) test(`Unexpected interruption still reports a failed upload once: ${reason}`, async () => {
  const { events, failures } = await automatic(reason);
  assert.equal(events.some(event => event.cancelled || event.type === 'cloud-sync-updated'), false);
  assert.deepEqual(failures.map(ev => [ev.serverId, ev.type]), [['server', 'backup-failed']]);
});

test('Automatic receipt reaches the window and cannot also be a cancellation', async () => {
  const { events, failures } = await automatic('ok');
  assert.deepEqual(failures, []);
  assert.equal(events.some(e => e.cancelled), false);
  assert.equal(events.some(e => e.type === 'cloud-sync-updated'), true);
});
