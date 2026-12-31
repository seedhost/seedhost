import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { createSocket } from 'node:dgram';
import { once } from 'node:events';
import { setTimeout as wait } from 'node:timers/promises';
import { PerServerPublicAddresses } from '../dist/src/core/public-address.js';

import { PlayitApiRefusal } from '../dist/src/core/playit-network.js';

async function listener(t, marker) {
  const udp = createSocket('udp4');
  udp.on('message', (msg, sender) => udp.send(`${marker}:${msg}`, sender.port, sender.address));
  udp.bind(0, '127.0.0.1'); await once(udp, 'listening');
  t.after(() => new Promise(done => udp.close(done)));
  return udp.address().port;
}

async function receive(tunnel) {
  const port = Number(tunnel.origin.details.config_data.fields[1].value);
  const client = createSocket('udp4');
  client.bind(0, '127.0.0.1'); await once(client, 'listening');
  try {
    client.send('test', port, '127.0.0.1');
    const [data] = await once(client, 'message', { signal: AbortSignal.timeout(2000) });
    return String(data);
  } finally { client.close(); }
}

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(process.env.TMPDIR, 'r4a4-udp-'));
  const first = await listener(t, 'old'), next = await listener(t, 'new');
  const world = { id: 'alpine', state: 'running', playerPort: first };
  const f = { root, first, next, world, agent: randomUUID(), items: [], creates: 0, deletes: 0, updates: 0 };
  f.key = 'd'.repeat(64);
  const api = async (_key, route, request) => {
    if (_key !== f.key) throw new PlayitApiRefusal('Agent deleted (InvalidAgentKey)', 'InvalidAgentKey');
    if (route === '/v1/agents/rundata') return { agent_id: f.agent };
    if (route === '/v1/tunnels/list') {
      const snapshot = structuredClone(f.items);
      if (f.beforeList) { const hold = f.beforeList; f.beforeList = null; await hold(); }
      return { tunnels: snapshot };
    }
    if (route === '/tunnels/create' || route === '/v1/tunnels/create') {
      const origin = request.origin.data, local = origin.local_port ?? Number(origin.config.fields[1].value);
      const tunnel = { id: randomUUID(), name: request.name, user_enabled: true,
        tunnel_type: request.tunnel_type ?? 'mc-simple-voice-chat', port_type: 'udp',
        origin: { type: 'agent', details: { agent_id: origin.agent_id, config_data: { fields: [
          { name: 'local_ip', value: '127.0.0.1' }, { name: 'local_port', value: String(local) },
        ] } } }, connect_addresses: [{ type: 'auto', value: { address: f.endpoint ?? 'alpine.tun.ply.gg', default_port: next } }] };
      if (f.beforeCreate) await f.beforeCreate();
      f.creates++; f.items.push(tunnel);
      return { id: tunnel.id };
    }
    if (route === '/tunnels/update') {
      f.updates++;
      f.items.find(v => v.id === request.tunnel_id).origin.details.config_data.fields[1].value = String(request.local_port);
      return {};
    }
    if (route === '/tunnels/delete') {
      if (f.failDelete) throw new Error('provider not responding');
      f.deletes++; f.items = f.items.filter(entry => entry.id !== request.tunnel_id);
      return {};
    }
    throw new Error('Unexpected local fixture route: ' + route);
  };
  const deps = { vault: { encrypt: v => Buffer.from(v), decrypt: b => b.toString() }, externalAgent: true,
    adoptKey: async () => f.key, api, claim: async () => { throw new Error('unexpected approval'); },
    servers: async () => [world], probe: async () => false, bedrockRetryMs: 1, pollMs: 2, createVisibleMs: 100 };
  const manager = new PerServerPublicAddresses(root, deps);
  t.after(async () => { await manager.close(); await fs.rm(root, { recursive: true, force: true, maxRetries: 4 }); });
  await manager.connectAgent(); await manager.connected();
  return Object.assign(f, { manager, api });
}

function block(f, name = 'beforeList') {
  const gate = Promise.withResolvers(), started = Promise.withResolvers();
  f[name] = async () => { started.resolve(); await gate.promise; };
  return { release: gate.resolve, started: started.promise };
}

for (const kind of ['Bedrock', 'Voice']) {
  test(`${kind}: a new local listener supersedes a delayed setup on the old port`, { timeout: 8000 }, async t => {
    const f = await fixture(t), { manager: m, world } = f;
    const start = port => kind === 'Voice' ? m.voiceEndpoint(world.id, port) : m.enableBedrock(world, port);
    const hold = block(f);
    const old = start(f.first).catch(error => error);
    await hold.started;
    const moved = start(f.next);
    await wait(25); hold.release();
    const [early, final] = await Promise.all([old, moved]);
    const heard = await Promise.all(f.items.map(receive));
    t.diagnostic(`early=${early?.state ?? early?.address ?? early?.message}, last=${final?.state ?? final?.address}, replies=${heard}`);
    assert.deepEqual(heard, ['new:test']);
    assert.equal(f.creates, 1);
    assert.ok(final.address);
    assert.ok(!early?.address, 'a superseded caller must not publish the old route');
    assert.equal((await start(f.next)).address, final.address);
    assert.equal(f.creates, 1);
  });

  for (const phase of ['beforeList', 'beforeCreate']) {
    test(`${kind}: turn off while paused ${phase}, no orphan or late ready, then re-enable`, { timeout: 8000 }, async t => {
      const f = await fixture(t), { manager: m, world } = f;
      const start = port => kind === 'Voice' ? m.voiceEndpoint(world.id, port) : m.enableBedrock(world, port);
      const hold = block(f, phase);
      const first = start(f.first).catch(error => error);
      await hold.started;
      const stop = kind === 'Voice' ? m.removeVoice(world.id) : m.disableBedrock(world.id);
      await wait(25); hold.release();
      const [late] = await Promise.all([first, stop]);
      t.diagnostic(`late=${late?.address ?? 'none'}, creates=${f.creates}, deletes=${f.deletes}, orphan=${f.items.length}`);
      assert.equal(f.items.length, 0);
      assert.ok(!late?.address);
      if (phase === 'beforeList') assert.equal(f.creates, 0);
      if (kind === 'Bedrock') assert.equal(m.bedrockStatus(world.id).state, 'off');
      assert.ok((await start(f.next))?.address);
      assert.equal(await receive(f.items[0]), 'new:test');
    });
  }
}

test('Failed Bedrock removal clears the ready endpoint while deletion is retried', async t => {
  const f = await fixture(t), { manager: m, world } = f;
  assert.equal((await m.enableBedrock(world, f.first)).state, 'ready');
  f.failDelete = true;
  await assert.rejects(m.disableBedrock(world.id), /not responding/);
  assert.equal(m.bedrockStatus(world.id).address, null);
  f.failDelete = false;
  await m.releaseOrphans([world.id]);
  assert.equal(f.items.length, 0);
  assert.equal(m.bedrockStatus(world.id).state, 'off');
});
for (const edit of ['offline', 'invalid config', 'not UDP', 'disabled', 'rerouted', 'deleted', 'network outage']) {
  test(`Bedrock: recheck a previously ready address after ${edit}, never modify a changed route`, async t => {
    const f = await fixture(t), { manager: m, world } = f;
    const ready = await m.enableBedrock(world, f.first);
    assert.equal(ready.state, 'ready');
    const tunnel = f.items[0], original = structuredClone(tunnel);
    if (edit === 'offline') tunnel.offline_reasons = ['agent-offline'];
    if (edit === 'invalid config') tunnel.origin.details.config_invalid = true;
    if (edit === 'not UDP') tunnel.port_type = 'tcp';
    if (edit === 'disabled') tunnel.user_enabled = false;
    if (edit === 'rerouted') tunnel.origin.details.config_data.fields[1].value = String(f.next);
    if (edit === 'deleted') f.items.length = 0;
    if (edit === 'network outage') f.beforeList = async () => { throw new Error('no network'); };
    await m.retryBedrock(true);
    const after = m.bedrockStatus(world.id);
    t.diagnostic(`after provider change: state=${after.state}, address=${after.address}, updates=${f.updates}`);
    assert.equal(after.address, null);
    assert.notEqual(after.state, 'ready');
    assert.equal(f.creates, 1);
    assert.equal(f.updates, 0);
    assert.equal(f.deletes, 0);
    // The user restores the same provider binding, not an arbitrary tunnel under the same name.
    f.items = [original];
    await m.retryBedrock(true);
    assert.equal(m.bedrockStatus(world.id).state, 'ready');
    assert.equal(m.bedrockStatus(world.id).address, ready.address);
    assert.equal(await receive(f.items[0]), 'old:test');
    assert.equal(f.creates, 1);
  });
}

for (const edit of ['offline', 'invalid config', 'not UDP']) {
  test(`Bedrock: a setup result with ${edit} must not report ready`, async t => {
    const f = await fixture(t), { manager: m, world } = f;
    await m.enableBedrock(world, f.first);
    const tunnel = f.items[0];
    if (edit === 'offline') tunnel.offline_reasons = ['agent-offline'];
    if (edit === 'invalid config') tunnel.origin.details.config_invalid = true;
    if (edit === 'not UDP') tunnel.port_type = 'tcp';
    const status = await m.enableBedrock(world, f.first);
    assert.notEqual(status.state, 'ready');
    assert.equal(status.address, null);
    assert.equal(f.creates, 1);
    assert.equal(f.updates, 0);
  });
}
for (const kind of ['Bedrock', 'Voice']) {
  test(`${kind}: a delayed response from a deleted agent must not survive reapproval on the same port`, { timeout: 8000 }, async t => {
    const f = await fixture(t), { manager: m, world } = f;
    const start = () => kind === 'Voice' ? m.voiceEndpoint(world.id, f.first) : m.enableBedrock(world, f.first);
    const ready = await start();
    assert.ok(ready.address);
    const hold = block(f);
    const late = start();
    await hold.started;
    f.agent = randomUUID(); f.key = 'c'.repeat(64); f.items.length = 0;
    f.endpoint = 'replacement.tun.ply.gg';
    const forced = Promise.withResolvers(), retry = m.retryBedrock.bind(m);
    m.retryBedrock = force => { if (force) forced.resolve(); return retry(force); };
    let replacement;
    try {
      await m.reapprove(world, [world]);
      await forced.promise;
      // Ensure the new request reached the queue before the old reply arrives.
      await new Promise(resolve => setImmediate(resolve));
      if (kind === 'Bedrock') assert.equal(m.bedrockStatus(world.id).state, 'pending');
      else replacement = start();
    } finally { hold.release(); }
    const stale = await late;
    await m.connected();
    const active = kind === 'Bedrock' ? m.bedrockStatus(world.id) : await replacement;
    const tunnels = f.items.filter(entry => entry.tunnel_type === (kind === 'Bedrock' ? 'minecraft-bedrock' : 'mc-simple-voice-chat'));
    t.diagnostic(`late=${stale?.address ?? 'none'}, active=${active?.address ?? 'none'}, replacement tunnels=${tunnels.length}`);
    assert.ok(!stale?.address, 'the old agent’s cached reply is no longer valid');
    assert.equal(active.address, f.endpoint);
    assert.equal(tunnels.length, 1);
    assert.equal(tunnels[0].origin.details.agent_id, f.agent);
    assert.equal(await receive(tunnels[0]), 'old:test');
  });
}
