import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { PremiumService } from '../dist/src/premium/server.js';
import { PremiumClient } from '../dist/src/core/premium-client.js';
import { keepGroupInCloud } from '../dist/src/core/cloud-group-setup.js';
import { KeepOnlineService } from '../dist/src/core/keep-online-service.js';
import { fixture, vault } from './cloud-fixture.mjs';

function keeper(f) {
  return new KeepOnlineService({ app: f.owner, helpers: { list: () => [] }, vault, publicAddress: {}, statusRetryDelayMs: 1 });
}

test('A brief outage preserves the owner display, but cannot authorize moving a group to Cloud', async t => {
  const f = await fixture(t), service = keeper(f), fp = f.peer.fingerprint;
  const seen = await service.status(fp);
  assert.ok(seen.youOwn && seen.online);
  await f.relay.close();
  const cached = await service.status(fp);
  assert.equal(cached.lastSeenAt, seen.lastSeenAt);
  assert.ok(cached.online && cached.youOwn);
  await assert.rejects(service.status(fp, { fresh: true }));
});

test('The approval guard runs after peer lookup and before sending a decision', async t => {
  const f = await fixture(t), service = keeper(f);
  let read = false;
  const state = f.owner.getState.bind(f.owner);
  t.mock.method(f.owner, 'getState', async () => { const result = await state(); read = true; return result; });
  await assert.rejects(service.approve(f.peer.fingerprint, f.cloudIdentity.fingerprint, true, () => {
    assert.equal(read, true); throw new Error('Original account changed');
  }), /Original account changed/);
});

test('Desktop moves a parked library world through Premium, a device-only invite and real owner approval', { timeout: 90000 }, async t => {
  const f = await fixture(t), { cloud } = await f.openCloud();
  const server = new PremiumService({ root: path.join(f.root, 'accounts'), host: '127.0.0.1', port: 0, cloud, devMock: true });
  const { baseUrl } = await server.start(); f.closers.push(server);
  const client = new PremiumClient(path.join(f.root, 'member'), { baseUrl, vault, directoryUser: async () => 'birch' });
  await client.signIn('birch', randomUUID());
  await client.checkout({ agent: 'none', cloudSync: 'sync_15gb' });
  const world = (await f.owner.getState()).server;
  const block = (await readFile('dist/apps/desktop/main.js', 'utf8')).split("case 'cloudKeepGroup':")[1].split('case ')[0];
  const move = new (async () => {}).constructor('p', 'accounts', 'backend', 'keepOnline', 'premiumClient', 'linkPremium', 'keepGroupInCloud', block);
  const receipt = await move({ fingerprint: f.peer.fingerprint, serverId: world.id, name: 'Not the world name' },
    { status: async () => ({ signedIn: true, username: 'birch' }) }, f.owner, keeper(f), client, async () => null,
    options => keepGroupInCloud({ ...options, pollMs: 80, timeoutMs: 60000 }));
  assert.equal(receipt.state, 'serving');
  assert.equal(receipt.group, f.peer.fingerprint);
  assert.equal(receipt.address, `${receipt.label}.play.seedhost.org`);
  assert.equal((await cloud.ownerGroups('birch'))[0].group, f.peer.fingerprint);
  assert.equal(f.relay.movedAway, true);
});
