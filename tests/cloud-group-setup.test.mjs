import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { PremiumService } from '../dist/src/premium/server.js';
import { PremiumClient } from '../dist/src/core/premium-client.js';
import { relayKeepOnlineApprove } from '../dist/src/core/keep-online.js';
import { keepGroupInCloud } from '../dist/src/core/cloud-group-setup.js';
import { fixture } from './cloud-fixture.mjs';

// The owner's one click (docs/cloud-groups.md): sign-in is the only setup; the app picks the address name from the
// world name, invites SeedHost Cloud, approves it, and waits until it serves the group.
async function signedIn(t, f) {
  const { cloud } = await f.openCloud();
  const service = new PremiumService({ root: path.join(f.root, 'premium'), cloud, verifyAccountCredentials: async (u, p) => u === 'angel' && p === 'correct horse' });
  const { baseUrl } = await service.start();
  f.closers.push(service);
  const client = new PremiumClient(path.join(f.root, 'owner-premium'), { baseUrl });
  await client.signIn('angel', 'correct horse');
  const steps = [];
  const setup = (extra = {}) => keepGroupInCloud({
    premium: client,
    group: f.peer.fingerprint,
    worldName: 'Moss Island',
    invite: device => f.owner.createInviteForGroup(f.peer.fingerprint, device),
    approve: device => relayKeepOnlineApprove(f.owner.identity, f.peer, device, true),
    onProgress: step => steps.push(step),
    pollMs: 100,
    ...extra,
  });
  return { service, cloud, client, setup, steps };
}

test('one click: without Cloud Sync the app says what to add; with it the group is in SeedHost Cloud with its address', async (t) => {
  const f = await fixture(t);
  const { service, cloud, setup, steps, client } = await signedIn(t, f);
  await assert.rejects(setup(), error => error.requiredAddon === 'cloudSync' && /Cloud Sync/.test(error.message));
  assert.equal((await cloud.groups()).length, 0);
  service.store.upsertUserSubscription({ username: 'angel', status: 'active', selection: { agent: 'none', cloudSync: 'sync_15gb' } });
  steps.length = 0;
  const result = await setup();
  assert.equal(result.state, 'serving');
  assert.equal(result.address, 'moss-island.play.seedhost.org');
  assert.equal(result.group, f.peer.fingerprint);
  assert.deepEqual(steps, ['checking', 'inviting', 'moving', 'serving']);
  assert.equal(f.relay.movedAway, true);
  // Clicking again changes nothing.
  const again = await setup();
  assert.equal(again.address, result.address);
  assert.equal((await cloud.groups()).length, 1);
  assert.equal((await client.cloudGroups()).groups.length, 1);
});

test('a failed takeover is reported in plain words and can be retried', async (t) => {
  const f = await fixture(t, { approvalTimeoutMs: 800 });
  const { service, setup } = await signedIn(t, f);
  service.store.upsertUserSubscription({ username: 'angel', status: 'active', selection: { agent: 'none', cloudSync: 'sync_50gb' } });
  await assert.rejects(setup({ approve: async () => { throw new Error('This PC was not allowed'); } }), /not allowed/);
  const ok = await setup();
  assert.equal(ok.state, 'serving');
});
