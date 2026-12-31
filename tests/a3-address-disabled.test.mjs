import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { connect, createServer } from 'node:net';
import path from 'node:path';
import test from 'node:test';
import { PerServerPublicAddresses, groupGatewayId } from '../dist/src/core/public-address.js';
import { AlwaysOnHost } from '../dist/src/core/always-on.js';
import { KeepOnlineService } from '../dist/src/core/keep-online-service.js';
import { relayAlwaysOnStatus } from '../dist/src/core/keep-online.js';
import { createIdentity } from '../dist/src/core/peer-transport.js';
import { queryLocalMinecraft } from '../dist/src/core/minecraft-status.js';

async function listener(t, marker) {
  const server = createServer(socket => socket.end(marker));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  return server.address().port;
}

// The provider, key store and agent are stand-ins. Only the selected local TCP listener is real.
async function fixture(t) {
  const root = await mkdtemp(path.join(process.env.TMPDIR, 'address-disabled-'));
  const agent = randomUUID(), updates = [], tunnels = [];
  const first = await listener(t, 'first'), next = await listener(t, 'next');
  const world = { id: 'ridge', playerPort: first, state: 'running' };
  const api = async (_key, route, body) => {
    if (route === '/v1/agents/rundata') return { agent_id: agent };
    if (route === '/v1/tunnels/list') return { tunnels: structuredClone(tunnels) };
    if (route === '/tunnels/create') {
      const id = randomUUID(), local = body.origin.data;
      tunnels.push({ id, name: body.name, tunnel_type: body.tunnel_type, port_type: body.port_type, user_enabled: true,
        origin: { type: 'agent', details: { agent_id: agent, config_data: { fields: [
          { name: 'local_ip', value: local.local_ip }, { name: 'local_port', value: String(local.local_port) },
        ] } } }, connect_addresses: [{ type: 'auto', value: { address: 'ridge.tun.ply.gg', default_port: first } }] });
      return { id };
    }
    if (route === '/tunnels/update') {
      updates.push(body);
      const tunnel = tunnels.find(item => item.id === body.tunnel_id);
      tunnel.origin.details.config_data.fields[1].value = String(body.local_port);
      tunnel.user_enabled = body.enabled;
      return {};
    }
    throw Error('Unexpected route: ' + route);
  };
  const read = async host => {
    const tunnel = tunnels.find(item => item.connect_addresses[0].value.address === host);
    assert.ok(tunnel.user_enabled && !tunnel.disabled_by_admin);
    const port = Number(tunnel.origin.details.config_data.fields[1].value);
    assert.ok(port === first || port === next);
    const socket = connect(port, '127.0.0.1');
    socket.setTimeout(5000, () => socket.destroy(Error('local listener timeout')));
    try { return String((await once(socket, 'data'))[0]); } finally { socket.destroy(); }
  };
  const manager = new PerServerPublicAddresses(root, {
    vault: { encrypt: value => Buffer.from(value), decrypt: bytes => bytes.toString() },
    externalAgent: true, adoptKey: async () => 'c'.repeat(64), api,
    claim: async () => { throw Error('Unexpected approval'); }, servers: async () => [world],
    probe: async ({ host }) => await read(host) === (world.playerPort === first ? 'first' : 'next'),
    pollMs: 2, createVisibleMs: 200,
  });
  t.after(async () => { await manager.close(); await rm(root, { recursive: true, force: true, maxRetries: 5 }); });
  const start = async () => {
    await manager.enable(world, [world]);
    await manager.bindings.get(world.id)?.pending;
    return manager.status(world);
  };
  return { manager, tunnels, updates, world, first, next, start, read };
}

test('an automatic port move does not switch a disabled public tunnel back on', async t => {
  const { manager, tunnels, updates, world, next, start, read } = await fixture(t);
  const original = await start();
  assert.equal(original.joinAddress, 'ridge.tun.ply.gg');
  assert.equal(await read(original.joinAddress), 'first');
  tunnels[0].user_enabled = false;
  world.playerPort = next;
  manager.allowPortMove(world.id, next);
  const blocked = await start();
  t.diagnostic(`disabled: updates=${updates.length}, enabled=${tunnels[0].user_enabled}, join=${blocked.joinAddress}`);
  assert.equal(updates.length, 0);
  assert.equal(tunnels[0].user_enabled, false);
  assert.equal(blocked.joinAddress, null);
  assert.equal(blocked.readiness, 'disabled');
  assert.match(blocked.detail, /playit/i);
  // After the user re-enables it at the provider, the same address follows the new listener.
  tunnels[0].user_enabled = true;
  const restored = await start();
  assert.equal(restored.joinAddress, original.joinAddress);
  assert.equal(updates.length, 1);
  assert.equal(updates[0].local_port, next);
  assert.equal(await read(restored.joinAddress), 'next');
});

test('a public tunnel disabled by the provider must not get an enable request when the port moves', async t => {
  const { manager, tunnels, updates, world, next, start } = await fixture(t);
  assert.equal((await start()).state, 'reachable');
  tunnels[0].disabled_by_admin = true;
  world.playerPort = next;
  manager.allowPortMove(world.id, next);
  const blocked = await start();
  assert.equal(updates.length, 0);
  assert.equal(blocked.joinAddress, null);
  assert.equal(blocked.readiness, 'disabled');
});

test('a disabled Bedrock tunnel is not advertised as ready or re-enabled for a new local port', async t => {
  const { manager, tunnels, updates, world, first, next } = await fixture(t);
  await manager.connectAgent(); await manager.connected();
  const initial = await manager.enableBedrock(world, first);
  assert.equal(initial.state, 'ready');
  tunnels[0].user_enabled = false;
  const same = await manager.enableBedrock(world, first);
  const moved = await manager.enableBedrock(world, next);
  t.diagnostic(`disabled Bedrock: same=${same.state}, moved=${moved.state}, updates=${updates.length}`);
  for (const status of [same, moved]) {
    assert.equal(status.state, 'error');
    assert.equal(status.address, null);
    assert.equal(status.port, null);
  }
  assert.match(manager.bedrockNotice(), /disabled|turned off/i);
  assert.equal(updates.length, 0);
  tunnels[0].user_enabled = true;
  assert.deepEqual(await manager.enableBedrock(world, next), initial);
  assert.equal(manager.bedrockNotice(), null);
  assert.equal(updates.length, 1);
});

for (const change of ['disabled', 'different agent']) {
  test(`Bedrock rechecks the tunnel after repointing: ${change}`, async t => {
    const { manager, tunnels, world, first, next } = await fixture(t);
    await manager.connectAgent(); await manager.connected();
    const initial = await manager.enableBedrock(world, first);
    assert.equal(initial.state, 'ready');
    const api = manager.deps.api;
    t.mock.method(manager.deps, 'api', async (...args) => {
      const result = await api(...args);
      if (args[1] === '/tunnels/update') {
        if (change === 'disabled') tunnels[0].disabled_by_admin = true;
        else tunnels[0].origin.details.agent_id = randomUUID();
      }
      return result;
    });
    const after = await manager.enableBedrock(world, next);
    assert.equal(after.state, 'error');
    assert.equal(after.address, null);
  });
}

test('Keep online follows its replacement loopback listener when the saved port is busy after restart', async t => {
  const { manager, tunnels, updates } = await fixture(t);
  const identity = await createIdentity(), owner = await createIdentity(), pin = identity.fingerprint;
  const group = () => new AlwaysOnHost(path.join(manager.root, 'helper'), identity, {
    host: '127.0.0.1', port: 0, gamePorts: [0], discoveryPort: 0, localDevice: () => owner.fingerprint,
  });
  let helper = group(), addresses = manager, other;
  const target = () => Number(tunnels[0].origin.details.config_data.fields[1].value);
  // Translate the fake provider listing back into the helper's real loopback gateway.
  manager.deps.probe = async () => {
    assert.equal(target(), helper.groupRelay.gameEndpoint.port);
    return (await queryLocalMinecraft(target())).error === null;
  };
  const open = async port => {
    await addresses.enableGroupGateway(pin, port);
    await addresses.bindings.get(groupGatewayId(pin)).pending;
    return addresses.groupGatewayStatus(pin);
  };
  try {
    await helper.startGroup('Ridge');
    await helper.groupRelay.trust('Owner', owner.fingerprint);
    await helper.groupRelay.setOwner(owner.fingerprint);
    await helper.groupRelay.setAlwaysOn(owner.fingerprint, 'address');
    const first = await helper.ensureKeepOnlineListener();
    const initial = await open(first);
    assert.equal(initial.joinAddress, 'ridge.tun.ply.gg', initial.detail);
    await addresses.close(); await helper.close();
    // This port came from the first ephemeral listener. It now belongs to an unrelated process.
    other = createServer(socket => socket.end('other'));
    other.listen(first, '127.0.0.1'); await once(other, 'listening');
    addresses = new PerServerPublicAddresses(manager.root, manager.deps);
    helper = group(); await helper.startGroup('Ridge');
    const next = await helper.ensureKeepOnlineListener();
    assert.notEqual(next, first);
    const moved = await open(next);
    t.diagnostic(`gateway old=${first}, replacement=${next}, provider=${target()}, state=${moved.state}`);
    assert.equal(moved.joinAddress, initial.joinAddress, moved.detail);
    assert.equal(target(), next);
    assert.equal(tunnels.length, 1);
    assert.equal(updates.length, 1);
    assert.equal(updates[0].tunnel_id, tunnels[0].id);
  } finally {
    await addresses.close(); await helper.close();
    if (other?.listening) await new Promise(resolve => other.close(resolve));
  }
});

for (const changed of ['disabled', 'rerouted']) {
  test(`Keep online never takes back a tunnel ${changed} outside the app`, async t => {
    const { manager, tunnels, updates, first, next } = await fixture(t);
    const pin = 'b'.repeat(64);
    const open = async port => {
      await manager.enableGroupGateway(pin, port);
      await manager.bindings.get(groupGatewayId(pin)).pending;
      return manager.groupGatewayStatus(pin);
    };
    assert.equal((await open(first)).state, 'reachable');
    if (changed === 'disabled') tunnels[0].user_enabled = false;
    else tunnels[0].origin.details.config_data.fields[1].value = String(await listener(t, 'third'));
    const status = await open(next);
    assert.equal(status.state, 'error');
    assert.equal(status.joinAddress, null);
    assert.equal(updates.length, 0);
    assert.equal(tunnels.length, 1);
  });
}

test('Keep online stops telling a friend a deleted tunnel is online after verification expires', async t => {
  const { manager, tunnels, updates } = await fixture(t);
  const identity = await createIdentity(), owner = await createIdentity(), friend = await createIdentity();
  const pin = identity.fingerprint;
  const host = new AlwaysOnHost(path.join(manager.root, 'helper'), identity, {
    host: '127.0.0.1', port: 0, gamePorts: [0], discoveryPort: 0, localDevice: () => owner.fingerprint,
  });
  const service = new KeepOnlineService({
    app: { identity: owner }, helpers: { groupsDir: path.join(manager.root, 'groups'), list: () => [{ host }] },
    publicAddress: manager, fallbackHosts: () => [],
  });
  manager.deps.probe = async () => (await queryLocalMinecraft(host.groupRelay.gameEndpoint.port)).error === null;
  try {
    await host.startGroup('Ridge');
    const relay = host.groupRelay;
    await relay.trust('Owner', owner.fingerprint); await relay.trust('Friend', friend.fingerprint);
    await relay.setOwner(owner.fingerprint); await relay.setAlwaysOn(owner.fingerprint, 'address');
    const remote = async () => (await relayAlwaysOnStatus(friend, { fingerprint: pin, ...relay.endpoint })).alwaysOn;
    await manager.connectAgent(); await manager.connected();
    await service.restore(); await manager.bindings.get(groupGatewayId(pin)).pending;
    await service.tick();
    assert.equal((await remote()).addressPhase, 'online');
    assert.equal(manager.groupGatewayStatus(pin).state, 'reachable');
    tunnels.length = 0;
    const now = Date.now();
    t.mock.method(Date, 'now', () => now + 60_000);
    assert.equal(manager.groupGatewayStatus(pin).state, 'reserved');
    await service.tick();
    const seen = await remote();
    t.diagnostic(`tunnels=${tunnels.length}, remote=${seen.addressPhase}, address=${seen.address}`);
    assert.equal(seen.addressPhase, 'error');
    assert.equal(seen.address, null);
    assert.equal((await service.status(pin)).addressAction, 'retry');
    assert.equal(tunnels.length, 0, 'a health check must not replace the tunnel');
    assert.equal(updates.length, 0);
    await service.setUpAddress(pin);
    await manager.bindings.get(groupGatewayId(pin)).pending;
    await service.tick();
    assert.equal(tunnels.length, 1, 'an explicit retry can replace the missing tunnel');
    assert.equal((await remote()).addressPhase, 'online');
  } finally { await service.close(); await host.close(); }
});
