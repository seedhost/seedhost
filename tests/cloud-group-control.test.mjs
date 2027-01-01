import test from 'node:test';
import assert from 'node:assert/strict';
import { relayAlwaysOnStatus, relayKeepOnlineDisable } from '../dist/src/core/keep-online.js';
import { KeepOnlineService } from '../dist/src/core/keep-online-service.js';
import { cloudWithWorld } from './cloud-return-fixture.mjs';
import { fixture, vault } from './cloud-fixture.mjs';

function endpoint(f) { return { fingerprint: f.group, ...f.cloud.endpointOf(f.group) }; }

test('An owner cannot turn off a Cloud home in place and strand a parked world on restart', { timeout: 60000 }, async t => {
  const f = await cloudWithWorld(t);
  const peer = endpoint(f);
  const beforeSnapshot = (await f.cloud.served.get(f.group).host.groupRelay.custody()).snapshotId;
  assert.match(beforeSnapshot, /^[a-f0-9]{64}$/);
  const before = await relayAlwaysOnStatus(f.owner.identity, peer);
  assert.equal(before.alwaysOn.device, f.cloud.fingerprint);
  const decision = await relayKeepOnlineDisable(f.owner.identity, peer).then(() => 'disabled', e => e.message);
  await f.reopen();
  const serving = (await f.cloud.ownerGroups('angel'))[0];
  assert.equal(serving?.state, 'serving', JSON.stringify({ decision, state: serving?.state, problem: serving?.problem }));
  assert.match(decision, /move.*back|return.*PC/i);
  assert.equal(serving.cloudBytes, f.first.cloudBytes);
  const { home } = await f.local(await f.moveBack());
  assert.equal((await home.custody()).snapshotId, beforeSnapshot);
});

test('Cloud members receive the routed group address from the keeper, including after a restart and before return', { timeout: 60000 }, async t => {
  const f = await cloudWithWorld(t, { deviceName: 'Group home' });
  for (const app of [f.owner, f.friend]) {
    const peer = endpoint(f);
    const info = await relayAlwaysOnStatus(app.identity, peer);
    assert.equal(info.alwaysOn.address, 'moss-island.play.seedhost.org');
    assert.equal(info.alwaysOn.addressPhase, 'online');
    const deps = { app: { identity: app.identity, getState: async () => ({ peers: [peer] }) }, helpers: { list: () => [] }, vault };
    const status = await new KeepOnlineService(deps).status(f.group);
    assert.equal(status.address, (await f.cloud.ownerGroups('angel'))[0].address);
    assert.equal(status.addressSource, 'cloud');
    assert.equal(status.youOwn, app === f.owner);
    if (app === f.owner) await f.reopen();
  }
  const { peer } = await f.local(await f.moveBack());
  const after = await relayAlwaysOnStatus(f.owner.identity, peer);
  assert.equal(after.alwaysOn.device, f.owner.identity.fingerprint);
  assert.ok(!after.alwaysOn.address, 'a released address is not transferred to a PC');
  await relayKeepOnlineDisable(f.owner.identity, peer);
  assert.equal((await relayAlwaysOnStatus(f.owner.identity, peer)).alwaysOn, null, 'PC mode remains optional');
});

test('A group home without an object tier is also protected, independently of the device name', { timeout: 60000 }, async t => {
  const f = await fixture(t, { deviceName: 'Group home' });
  const { cloud } = await f.openCloud();
  const { group } = await f.takeOver(cloud);
  const peer = { fingerprint: group, ...cloud.endpointOf(group) };
  await assert.rejects(relayKeepOnlineDisable(f.owner.identity, peer), /move.*back|return.*PC/i);
  assert.equal((await relayAlwaysOnStatus(f.owner.identity, peer)).alwaysOn.device, cloud.fingerprint);
});

test('A normal PC still announces its own Playit address, not the Cloud route', async t => {
  const f = await fixture(t);
  await f.relay.setAlwaysOn(f.owner.identity.fingerprint, 'address');
  const read = async () => (await relayAlwaysOnStatus(f.friend.identity, f.peer)).alwaysOn;
  f.relay.setKeepOnlineAddress({ address: 'moss-island.play.seedhost.org', phase: 'online', detail: null });
  assert.equal((await read()).address, undefined);
  f.relay.setKeepOnlineAddress({ address: 'moss.tun.ply.gg', phase: 'online', detail: null });
  assert.equal((await read()).address, 'moss.tun.ply.gg');
  assert.ok(!(await read()).cloudHome);
});

test('Only the product Cloud domain is approved for a member’s automatic join bubble', { timeout: 60000 }, async t => {
  const f = await fixture(t, { suffix: 'custom.example' });
  const { cloud } = await f.openCloud();
  const { group } = await f.takeOver(cloud);
  const info = await relayAlwaysOnStatus(f.friend.identity, { fingerprint: group, ...cloud.endpointOf(group) });
  assert.equal(info.alwaysOn.address, undefined);
  assert.equal(info.alwaysOn.cloudHome, true);
});
