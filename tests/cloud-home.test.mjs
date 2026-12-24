import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { readFile, writeFile } from 'node:fs/promises';
import { relayAlwaysOnStatus } from '../dist/src/core/keep-online.js';
import { fixture, echo, talk, eventually, handshake, packet } from './cloud-fixture.mjs';

test('SeedHost Cloud keeps the group online: owner PC off, a friend starts with the latest world, the address follows the host', async (t) => {
  const f = await fixture(t);
  const { cloud, routerPort } = await f.openCloud();
  const invite = (await f.owner.createInvite()).code;
  const taking = cloud.takeOver({ invite, label: 'moss-island', owner: 'angel' });
  await f.approveWhenAsked(cloud.fingerprint);
  const result = await taking;
  assert.deepEqual({ group: result.group, label: result.label, state: result.state }, { group: f.peer.fingerprint, label: 'moss-island', state: 'serving' });
  assert.equal(f.relay.movedAway, true, 'the owner\'s PC no longer runs the group');
  assert.ok(cloud.resolve('moss-island'), 'the address resolves to the group');
  assert.equal(cloud.resolve('cedar'), null);
  // Nobody hosts yet: the address answers instead of hanging.
  const idle = await talk(routerPort, Buffer.concat([handshake('Moss-Island.play.seedhost.org', 1), packet(0, Buffer.alloc(0))]), 'description');
  assert.match(idle, /Nobody is hosting/);
  // The owner's PC goes off. A friend can still start, with the owner's latest world.
  await f.owner.close();
  await f.friend.startGroup(f.peer.fingerprint, true);
  const dir = (await f.friend.getState()).server.serverDir;
  assert.equal(await readFile(path.join(dir, 'world.bin'), 'utf8'), 'the owner built a castle');
  const server = await echo(f.minecraftPort, 'pugsy'); f.closers.push(server);
  await eventually(async () => (await talk(routerPort, handshake('moss-island.play.seedhost.org', 2), 'pugsy:')).includes('pugsy:'), 'the group address reached the friend hosting');
  await writeFile(path.join(dir, 'world.bin'), 'pugsy added a moat');
  await f.friend.stopServer();
  const view = await relayAlwaysOnStatus(f.friend.identity, f.peer);
  assert.equal(view.alwaysOn.mode, 'address');
  assert.equal(view.alwaysOn.device, cloud.fingerprint);
  const groups = await cloud.groups();
  assert.equal(groups.length, 1);
  assert.equal(groups[0].custody, 'owned', 'the world rests in SeedHost Cloud between hosts');
  assert.ok(groups[0].storedBytes > 0);
});

test('a restarted cloud service serves the same groups and addresses again', async (t) => {
  const f = await fixture(t);
  let { cloud } = await f.openCloud();
  const taking = cloud.takeOver({ invite: (await f.owner.createInvite()).code, label: 'moss-island', owner: 'angel' });
  await f.approveWhenAsked(cloud.fingerprint);
  await taking;
  await cloud.renameOwner('angel', 'angel2'); // The owner changed their SeedHost username.
  for (const c of f.closers.splice(0)) await c.close();
  const again = await f.openCloud();
  assert.equal((await again.cloud.ownerGroups('angel2')).length, 1);
  assert.equal((await again.cloud.ownerGroups('angel')).length, 0);
  assert.ok(again.cloud.resolve('moss-island'));
  const idle = await talk(again.routerPort, Buffer.concat([handshake('moss-island.play.seedhost.org', 1), packet(0, Buffer.alloc(0))]), 'description');
  assert.match(idle, /Nobody is hosting/);
  await f.friend.startGroup(f.peer.fingerprint, true);
  assert.equal(await readFile(path.join((await f.friend.getState()).server.serverDir, 'world.bin'), 'utf8'), 'the owner built a castle');
});

test('bad or taken address names are refused before SeedHost Cloud touches the group', async (t) => {
  const f = await fixture(t);
  const { cloud } = await f.openCloud();
  await assert.rejects(cloud.takeOver({ invite: (await f.owner.createInvite()).code, label: 'Admin', owner: 'angel' }), /address name/i);
  const taking = cloud.takeOver({ invite: (await f.owner.createInvite()).code, label: 'moss-island', owner: 'angel' });
  await f.approveWhenAsked(cloud.fingerprint);
  await taking;
  await assert.rejects(cloud.takeOver({ invite: 'unused', label: 'moss-island', owner: 'someone' }), /already in use/i);
  assert.equal((await cloud.groups()).length, 1);
});

test('when the owner never approves, the group stays on the owner\'s PC and the cloud keeps nothing', async (t) => {
  const f = await fixture(t);
  const { cloud } = await f.openCloud();
  await assert.rejects(cloud.takeOver({ invite: (await f.owner.createInvite()).code, label: 'moss-island', owner: 'angel', approvalTimeoutMs: 1500 }), /approve/i);
  assert.equal(f.relay.movedAway, false);
  assert.equal(cloud.resolve('moss-island'), null);
  assert.equal((await cloud.groups()).length, 0);
  await f.friend.startGroup(f.peer.fingerprint, true);
  await f.friend.stopServer();
});
