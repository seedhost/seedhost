import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { PremiumService } from '../dist/src/premium/server.js';
import { relayKeepOnlineApprove } from '../dist/src/core/keep-online.js';
import { fixture, eventually } from './cloud-fixture.mjs';

// Premium API for "Keep in SeedHost Cloud" (docs/cloud-groups.md): entitlement, plan quota, ownership, progress.
async function premium(t, f) {
  const { cloud } = await f.openCloud();
  const service = new PremiumService({ root: path.join(f.root, 'premium'), cloud });
  const { baseUrl } = await service.start();
  f.closers.push(service); // closed before the fixture deletes its folder
  const as = (username) => {
    const { token } = service.store.createSession(username);
    const call = async (method, route, body) => {
      const res = await fetch(baseUrl + route, { method, headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
      return { status: res.status, json: await res.json().catch(() => ({})) };
    };
    return { call, subscribe: (cloudSync) => service.store.upsertUserSubscription({ username, status: 'active', selection: { agent: 'none', cloudSync } }) };
  };
  return { service, cloud, as, baseUrl };
}

test('a Cloud Sync subscriber turns one world on: SeedHost Cloud takes the group and shows its address', async (t) => {
  const f = await fixture(t);
  const { cloud, as } = await premium(t, f);
  const angel = as('angel');
  const denied = await angel.call('POST', '/v1/cloud/groups', { invite: (await f.owner.createInvite()).code, label: 'moss-island' });
  assert.equal(denied.status, 402);
  assert.match(denied.json.error, /Cloud Sync/);
  angel.subscribe('sync_15gb');
  const suggested = await angel.call('GET', '/v1/cloud/address?name=' + encodeURIComponent('Moss Island!'));
  assert.deepEqual(suggested.json, { label: 'moss-island', address: 'moss-island.play.seedhost.org' });
  const started = await angel.call('POST', '/v1/cloud/groups', { invite: (await f.owner.createInvite()).code, label: 'moss-island' });
  assert.equal(started.status, 202, JSON.stringify(started.json));
  assert.equal(started.json.cloudDevice, cloud.fingerprint);
  assert.equal(started.json.group.state, 'moving');
  // The owner's app approves SeedHost Cloud in the same click.
  await eventually(async () => { await relayKeepOnlineApprove(f.owner.identity, f.peer, started.json.cloudDevice, true); return true; }, 'approve');
  await eventually(async () => (await angel.call('GET', '/v1/cloud/groups')).json.groups?.[0]?.state === 'serving', 'serving');
  const { json } = await angel.call('GET', '/v1/cloud/groups');
  assert.equal(json.groups.length, 1);
  assert.equal(json.groups[0].address, 'moss-island.play.seedhost.org');
  assert.equal(json.groups[0].group, f.peer.fingerprint);
  assert.equal(json.quotaBytes, 15 * 1024 ** 3);
  assert.equal(typeof json.usedBytes, 'number');
  // Taken names are refused with a suggestion; nobody else sees or controls the group.
  const taken = await as('pugsy').call('GET', '/v1/cloud/address?name=moss-island');
  assert.equal(taken.json.label, 'moss-island-2');
  assert.deepEqual((await as('pugsy').call('GET', '/v1/cloud/groups')).json.groups, []);
});

test('bad requests never reach the group', async (t) => {
  const f = await fixture(t);
  const { as, cloud, baseUrl } = await premium(t, f);
  const angel = as('angel'); angel.subscribe('sync_50gb');
  assert.equal((await angel.call('POST', '/v1/cloud/groups', { invite: 'garbage', label: 'moss-island' })).status, 400);
  assert.equal((await angel.call('POST', '/v1/cloud/groups', { invite: (await f.owner.createInvite()).code, label: 'Admin' })).status, 400);
  assert.equal((await fetch(baseUrl + '/v1/cloud/groups')).status, 401, 'signed-out requests are refused');
  assert.equal((await cloud.groups()).length, 0);
  assert.equal(f.relay.movedAway, false);
});

test('when the owner does not approve in time the world stays put and the app is told why', async (t) => {
  const f = await fixture(t, { approvalTimeoutMs: 1200 });
  const { as } = await premium(t, f);
  const angel = as('angel'); angel.subscribe('sync_15gb');
  const started = await angel.call('POST', '/v1/cloud/groups', { invite: (await f.owner.createInvite()).code, label: 'moss-island' });
  assert.equal(started.status, 202);
  await eventually(async () => (await angel.call('GET', '/v1/cloud/groups')).json.groups?.[0]?.state === 'failed', 'failed');
  const [group] = (await angel.call('GET', '/v1/cloud/groups')).json.groups;
  assert.match(group.error, /didn’t approve/);
  assert.equal(f.relay.movedAway, false);
  // Trying again works once approved.
  const again = await angel.call('POST', '/v1/cloud/groups', { invite: (await f.owner.createInvite()).code, label: 'moss-island' });
  assert.equal(again.status, 202, JSON.stringify(again.json));
});

test('group worlds and solo backups share one plan: the cloud counts both, per owner', async (t) => {
  const f = await fixture(t);
  const { service, cloud } = await premium(t, f);
  service.store.upsertUserSubscription({ username: 'angel', status: 'active', selection: { agent: 'none', cloudSync: 'sync_15gb' } });
  assert.equal(cloud.quotaFor('angel'), 15 * 1024 ** 3);
  assert.equal(cloud.quotaFor('nobody'), 0, 'no plan, no room: parks are declined and the host keeps the world');
  service.store.upsertUserSubscription({ username: 'angel', status: 'canceled', selection: { agent: 'none', cloudSync: 'sync_15gb' } });
  assert.equal(cloud.quotaFor('angel'), 0);
});
