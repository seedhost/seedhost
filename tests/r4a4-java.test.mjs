import { randomUUID } from 'node:crypto';
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs/promises';
import { createServer, connect } from 'node:net';
import { once } from 'node:events';
import { setTimeout as wait } from 'node:timers/promises';
import { PerServerPublicAddresses } from '../dist/src/core/public-address.js';
import { AddressHealthMonitor } from '../dist/src/core/address-health.js';

async function listen(t, marker) {
  const socket = createServer(client => client.end(marker));
  socket.listen(0, '127.0.0.1'); await once(socket, 'listening');
  t.after(() => new Promise(resolve => socket.close(resolve)));
  return socket.address().port;
}

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(process.env.TMPDIR, 'r4a4-java-'));
  const first = await listen(t, 'first'), next = await listen(t, 'next');
  const world = { id: 'alpine', playerPort: first, state: 'running' };
  const state = { root, first, next, world, agent: randomUUID(), items: [], creates: 0, updates: 0, probes: [] };
  const api = async (_key, route, data) => {
    if (route === '/v1/agents/rundata') return { agent_id: state.agent };
    if (route === '/v1/tunnels/list') {
      if (state.down) throw new Error('temporary network outage');
      const rows = structuredClone(state.items);
      if (state.list) { const f = state.list; state.list = null; await f(); }
      return { tunnels: rows };
    }
    if (route === '/tunnels/create') {
      const id = randomUUID(), n = ++state.creates;
      state.items.push({ id, name: data.name, tunnel_type: 'minecraft-java', user_enabled: true, port_type: 'tcp',
        origin: { type: 'agent', details: { agent_id: state.agent, config_data: { fields: [
          { name: 'local_ip', value: '127.0.0.1' }, { name: 'local_port', value: String(data.origin.data.local_port) },
        ] } } }, connect_addresses: [{ type: 'auto', value: { address: `ridge-${n}.tun.ply.gg` } }] });
      return { id };
    }
    if (route === '/tunnels/update') {
      state.updates++;
      state.items.find(row => row.id === data.tunnel_id).origin.details.config_data.fields[1].value = String(data.local_port);
      return {};
    }
    throw new Error('unexpected provider call: ' + route);
  };
  const deps = { vault: { encrypt: v => Buffer.from(v), decrypt: b => b.toString() }, externalAgent: true,
    adoptKey: async () => 'a'.repeat(64), claim: async () => { throw new Error('no browser'); }, api,
    pollMs: 2, createVisibleMs: 100, servers: async () => [world],
    probe: async ({ host }) => {
      const selected = state.items.find(row => row.connect_addresses[0].value.address === host);
      if (!selected) return false;
      const port = Number(selected.origin.details.config_data.fields[1].value);
      assert.ok(port === first || port === next);
      const client = connect(port, '127.0.0.1');
      try { state.probes.push(String((await once(client, 'data'))[0])); }
      finally { client.destroy(); }
      return true;
    },
  };
  const manager = new PerServerPublicAddresses(root, deps);
  t.after(async () => { await manager.close(); await fs.rm(root, { recursive: true, force: true, maxRetries: 4 }); });
  await manager.connectAgent(); await manager.connected();
  const settle = async () => { await manager.bindings.get(world.id)?.pending; return manager.status(world); };
  const enable = async () => { await manager.enable({ ...world }, [world]); return settle(); };
  return Object.assign(state, { manager, settle, enable });
}

function hold(f) {
  const gate = Promise.withResolvers(), started = Promise.withResolvers();
  f.list = async () => { started.resolve(); await gate.promise; };
  return { release: gate.resolve, entered: started.promise };
}

for (const when of ['before retry', 'during retry']) {
  test(`A transient provider outage must not reactivate a personal Java address switched off ${when}`, async t => {
    const f = await fixture(t), { manager: m, world } = f;
    f.down = true;
    assert.equal((await f.enable()).state, 'error');
    f.down = false;
    const now = Date.now(); t.mock.method(Date, 'now', () => now + 65_000);
    if (when === 'before retry') {
      await m.disable(world);
      await m.refresh(world);
    } else {
      const entered = Promise.withResolvers(), release = Promise.withResolvers();
      const check = m.owner.hasSaved.bind(m.owner);
      const hook = t.mock.method(m.owner, 'hasSaved', async () => { entered.resolve(); await release.promise; return check(); });
      const refresh = m.refresh(world);
      await entered.promise;
      await m.disable(world);
      release.resolve(); await refresh; hook.mock.restore();
    }
    const status = await f.settle();
    t.diagnostic(`after Off and refresh: ${status.state}, creates=${f.creates}, probes=${f.probes}`);
    assert.equal(status.state, 'off');
    assert.equal(f.creates, 0);
    assert.equal((await f.enable()).state, 'reachable');
    assert.deepEqual(f.probes, ['first']);
    assert.equal(f.creates, 1);
  });
}

for (const phase of ['a new shared address', 'a port move']) {
  test(`A delayed Java setup must respect ${phase} before sending a provider mutation`, async t => {
    const f = await fixture(t), { world, manager: m } = f;
    const h = hold(f);
    const creating = f.enable();
    await h.entered;
    if (phase === 'a new shared address') world.sharedGroupAddress = true;
    else { world.playerPort = f.next; m.allowPortMove(world.id, f.next); }
    const intervening = phase === 'a port move' ? m.enable({ ...world }, [world]) : null;
    await wait(15); h.release(); await creating; await intervening;
    const status = await f.settle();
    t.diagnostic(`status=${status.state}, detail=${status.detail}, creates=${f.creates}, probes=${f.probes}`);
    if (phase === 'a new shared address') {
      assert.equal(f.creates, 0);
      assert.equal(status.state, 'off');
    } else {
      assert.equal(status.state, 'reachable');
      assert.equal(f.creates, 1);
      assert.deepEqual(f.probes, ['next']);
    }
  });
}

for (const race of ['one miss on each of two reservations', 'second miss arrives late']) {
  test(`A fresh own tunnel does not inherit a deletion: ${race}`, async t => {
    const f = await fixture(t), { manager: m, world } = f;
    assert.equal((await f.enable()).state, 'reachable');
    const monitor = new AddressHealthMonitor({ timers: false, targets: () => m.healthTargets([world]) });
    f.items.length = 0;
    await monitor.tick(); monitor.wake();
    const h = race.startsWith('second') ? hold(f) : null;
    const check = h ? monitor.tick() : null;
    if (h) await h.entered;
    await m.replaceDeleted(world, [world]);
    assert.equal((await f.settle()).state, 'reachable');
    if (h) { h.release(); await check; }
    else { f.items.length = 0; await monitor.tick(); }
    assert.deepEqual(monitor.deleted(), []);
    if (!h) {
      monitor.wake(); await monitor.tick();
      assert.equal(monitor.deletedPart('own:' + world.id), 'tunnel');
    }
  });
}

test('Turn off while a first Java start is checking the selected port: no reservation appears later', async t => {
  const f = await fixture(t), { manager: m, world } = f;
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const check = m.assertCanStart.bind(m);
  const hook = t.mock.method(m, 'assertCanStart', async s => { await check(s); entered.resolve(); await release.promise; });
  const establishing = f.enable(); await entered.promise;
  await m.disable(world); release.resolve(); await establishing; hook.mock.restore();
  assert.equal((await f.settle()).state, 'off');
  assert.equal(f.creates, 0);
  assert.equal((await f.enable()).state, 'reachable');
});

test('An authorized port move cannot hijack a later listener after the provider list stalls', async t => {
  const f = await fixture(t), { world, manager: m } = f;
  assert.equal((await f.enable()).state, 'reachable');
  const old = f.items[0].id;
  world.playerPort = f.next; m.allowPortMove(world.id, f.next);
  const h = hold(f);
  const moving = f.enable(); await h.entered;
  world.playerPort = f.first;
  h.release(); await moving;
  assert.equal(f.updates, 0);
  assert.equal(f.items[0].id, old);
  assert.equal(f.items[0].origin.details.config_data.fields[1].value, String(f.first));
  world.playerPort = f.next;
  assert.equal((await f.enable()).state, 'reachable');
  assert.equal(f.updates, 1);
  assert.equal(f.items[0].id, old);
  assert.deepEqual(f.probes, ['first', 'next']);
});
