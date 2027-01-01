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

for (const reason of ['waiting', 'paused', 'vanished']) {
  test(`Keep in Cloud does not guess the owner after an uncertain move: ${reason}`, async () => {
    const group = 'b'.repeat(64), device = 'd'.repeat(64);
    let approved = 0, reads = 0;
    const result = await keepGroupInCloud({
      group, worldName:'Ridge', pollMs:5, timeoutMs:100,
      premium:{cloudGroups:async () => {
        reads++;
        return {entitled:true, cloudDevice:device, groups:reason === 'vanished' && reads > 1 ? [] : [
          {group, state:'moving', problem:reason === 'paused' ? 'The cloud host could not start. Keep both copies.' : null}
        ]};
      }},
      approve:async () => { approved++; }, invite:async () => assert.fail('never issue a second invite')
    }).catch(error => error);
    assert.ok(result instanceof Error);
    assert.doesNotMatch(result.message, /still on|on your PC|nothing moved/i);
    if (reason === 'paused') {
      assert.match(result.message, /could not start/i);
      assert.equal(approved, 0);
    } else {
      assert.equal(approved, 1);
      assert.match(result.message, /check|confirm/i);
    }
  });
}

for (const at of ['status', 'address', 'invite', 'move', 'poll']) {
  test(`Cloud move stops after an account switch during ${at}`, async () => {
    const group = 'b'.repeat(64), device = 'd'.repeat(64);
    const steps = [];
    const step = name => { steps.push(name); if (name === at) premium.accountGeneration++; };
    const premium = {
      accountGeneration: 1,
      async cloudGroups() {
        const first = steps.length === 0;
        step(first ? 'status' : 'poll');
        return { entitled: true, cloudDevice: device, groups: first ? [] : [{ group, state: 'serving' }] };
      },
      async suggestCloudAddress() { step('address'); return { label: 'ridge' }; },
      async startCloudGroup() { step('move'); return { cloudDevice: device, group: { group } }; },
    };
    await assert.rejects(keepGroupInCloud({
      premium, group, worldName: 'Ridge', pollMs: 5, timeoutMs: 100,
      invite: async () => { step('invite'); return 'bound-to-this-device'; },
      approve: async () => { step('approve'); },
    }), /account changed/i);
    assert.equal(steps.at(-1), at, 'never continue another account’s Cloud move');
  });
}

for (const mismatch of ['device', 'group', 'status', 'lapse']) {
  test(`Cloud move does not continue after a mismatched ${mismatch} response`, async () => {
    const group = 'b'.repeat(64), device = 'd'.repeat(64), other = 'a'.repeat(64);
    let approvals = 0, reads = 0;
    const moving = { group, state: 'moving', label: 'ridge' };
    await assert.rejects(keepGroupInCloud({
      group, worldName: 'Ridge', pollMs: 1, timeoutMs: 100,
      premium: {
        accountGeneration: 1,
        cloudGroups: async () => {
          reads++;
          return { entitled: reads === 1 || mismatch !== 'lapse', cloudDevice: reads > 1 && mismatch === 'status' ? other : device,
            groups: reads === 1 ? [] : [reads === 2 ? moving : { ...moving, state: 'serving' }] };
        },
        suggestCloudAddress: async () => ({ label: 'ridge' }),
        startCloudGroup: async () => ({ cloudDevice: mismatch === 'device' ? other : device,
          group: { ...moving, group: mismatch === 'group' ? other : group } }),
      },
      invite: async () => 'bound-invitation',
      approve: async () => { if (++approvals === 1) throw new Error('Not asking to keep this group online yet'); },
    }), /confirm|changed|Cloud Sync/i);
    assert.equal(approvals, mismatch === 'status' || mismatch === 'lapse' ? 1 : 0);
  });
}

// The owner's status is read again around the approval. Cloud can start taking over between the two,
// and the relay refuses reads while a move is under way.
for (const refusal of [
  'Relay refused: This group is moving to SeedHost Cloud’s PC; try again in a minute.',
  'The account could not be confirmed after approval.',
]) {
  test(`a move that started despite a refused follow-up is not reported as failed: ${refusal.slice(0, 40)}`, async t => {
    const f = await fixture(t);
    const { service, cloud, setup } = await signedIn(t, f);
    service.store.upsertUserSubscription({ username: 'angel', status: 'active', selection: { agent: 'none', cloudSync: 'sync_15gb' } });
    let sent = false;
    const result = await setup({ approve: async device => {
      if (!sent) {
        await relayKeepOnlineApprove(f.owner.identity, f.peer, device, true);
        sent = true;
        // The second case surfaces only once the move has finished.
        if (!refusal.startsWith('Relay')) while ((await cloud.ownerGroups('angel'))[0]?.state !== 'serving') await new Promise(r => setTimeout(r, 25));
      }
      throw new Error(refusal);
    } });
    assert.equal(result.state, 'serving');
  });
}
