import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:net';
import { createSocket } from 'node:dgram';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import { PlayitApiRefusal } from '../dist/src/core/playit-network.js';
import { GroupSharedAddress } from '../dist/src/core/group-address.js';

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(process.env.TMPDIR, 'r4a4-group-'));
  const listener = createServer(); listener.listen(0, '127.0.0.1'); await once(listener, 'listening');
  const port = listener.address().port;
  const f = { root, agent: randomUUID(), port, creations: 0, launches: 0, updates: 0, items: [], hide: 0 };
  const api = async (_key, route, body) => {
    if (route === '/v1/agents/rundata') return { agent_id: f.agent };
    if (route === '/v1/tunnels/list') {
      if (f.networkDown) throw new Error('provider timed out');
      if (f.hide-- > 0) return { tunnels: [] };
      if (f.list) { const step = f.list; f.list = undefined; step(); }
      const tunnels = structuredClone(f.items);
      f.observe?.(tunnels);
      return { tunnels };
    }
    if (route === '/tunnels/create') {
      if (f.refuse) throw new PlayitApiRefusal('agent offline', 'AgentVersionTooOld');
      const id = randomUUID();
      f.creations++;
      f.items.push({ id, name: body.name, tunnel_type: 'minecraft-java', user_enabled: true, port_type: 'tcp',
        origin: { type: 'agent', details: { agent_id: f.agent, config_data: { fields: [
          { name: 'local_ip', value: '127.0.0.1' }, { name: 'local_port', value: String(port) },
        ] } } }, connect_addresses: [{ type: 'auto', value: { address: `ridge-${f.creations}.tun.ply.gg` } }] });
      if (f.loseAck) throw new Error('response lost');
      return { id };
    }
    if (route === '/tunnels/update') {
      f.updates++;
      f.items[0].origin.details.config_data.fields = [
        { name: 'local_ip', value: '127.0.0.1' }, { name: 'local_port', value: String(body.local_port) },
      ];
      return {};
    }
    throw new Error('Unexpected route: ' + route);
  };
  const make = () => {
    const group = new GroupSharedAddress(root, 'b'.repeat(64), {
      vault: { encrypt: x => Buffer.from(x), decrypt: x => x.toString() }, api, pollMs: 1, agentReadyMs: 1, addressReadyMs: 50, createVisibleMs: 100,
    });
    t.mock.method(group, 'setupCredentialFor', () => group.setupCredential ??= {
      hasSaved: async () => true, approvedKey: async () => 'c'.repeat(64), close: async () => {},
    });
    t.mock.method(group, 'credentialFor', () => group.credential = {
      enable: async () => { f.launches++; }, settled: async () => {}, close: async () => {}, status: () => ({ state: 'reserved' }),
    });
    return group;
  };
  f.group = make();
  f.reopen = () => { f.group = make(); };
  t.after(async () => {
    await f.group.stopHosting(); await new Promise(done => listener.close(done));
    await fs.rm(root, { recursive: true, force: true, maxRetries: 3 });
  });
  return f;
}

for (const failure of ['slow list', 'same name but different ID']) {
  test(`Retry after acknowledged group creation: ${failure} cannot replace the pinned reservation`, async t => {
    const f = await fixture(t);
    f.networkDown = true;
    await assert.rejects(f.group.provision(f.port), /timed out/);
    assert.equal(f.creations, 1);
    const existing = f.items[0];
    f.reopen(); f.networkDown = false;
    if (failure === 'slow list') f.hide = 1;
    else f.items = [{...existing, id:randomUUID(), connect_addresses:[{value:{address:'wrong.tun.ply.gg'}}]}];
    const result = await f.group.provision(f.port).catch(error => error);
    t.diagnostic(`created=${f.creations}, old address=${existing.connect_addresses[0].value.address}, after retry=${result.record?.address ?? result.message}`);
    assert.equal(f.creations, 1, 'must not create a second tunnel');
    if (failure === 'slow list') assert.equal(result.record?.tunnelId, existing.id);
    else {
      assert.ok(result instanceof Error);
      assert.equal(await f.group.pending(), null);
      f.items = [existing];
      assert.equal((await f.group.provision(f.port)).record.tunnelId, existing.id);
    }
  });
}

for (const change of ['disabled', 'admin disabled', 'invalid config', 'not TCP', 'different local IP', 'duplicate port']) {
  const edit = tunnel => {
    if (change === 'disabled') tunnel.user_enabled = false;
    if (change === 'admin disabled') tunnel.disabled_by_admin = true;
    if (change === 'invalid config') tunnel.origin.details.config_invalid = true;
    if (change === 'not TCP') tunnel.port_type = 'udp';
    if (change === 'different local IP') tunnel.origin.details.config_data.fields[0].value = '127.0.0.2';
    if (change === 'duplicate port') tunnel.origin.details.config_data.fields.push({name:'local_port',value:'0'});
  };
  test(`Group setup cannot report ready after provider change: ${change}`, async t => {
    const f = await fixture(t);
    let original;
    f.list = () => { original = structuredClone(f.items[0]); edit(f.items[0]); };
    await assert.rejects(f.group.provision(f.port), /disabled|changed|invalid|configuration/i);
    assert.equal(f.creations, 1);
    assert.equal(await f.group.pending(), null);
    f.items = [original];
    assert.equal((await f.group.provision(f.port)).record.tunnelId, original.id);
    assert.equal(f.creations, 1);
  });
  test(`New group holder refuses an altered provider route without launching or rewriting it: ${change}`, async t => {
    const f = await fixture(t);
    const { record, key } = await f.group.provision(f.port);
    const original = structuredClone(f.items[0]);
    edit(f.items[0]);
    await assert.rejects(f.group.startHosting(record, key, f.port), /disabled|changed|invalid|configuration/i);
    assert.equal(f.updates, 0);
    assert.equal(f.launches, 0);
    assert.equal(f.group.hosting, false);
    f.items = [original];
    await f.group.startHosting(record, key, f.port);
    assert.equal(f.group.hosting, true);
    assert.equal(f.launches, 1);
  });
}

test('Lost group create response followed by a blank list: preserve the original reservation after restart', async t => {
  const f = await fixture(t);
  f.loseAck = true;
  await assert.rejects(f.group.provision(f.port), /response lost/);
  const original = f.items[0].id;
  f.reopen(); f.loseAck = false; f.hide = 1;
  const retry = await f.group.provision(f.port).catch(error => error);
  t.diagnostic(`created=${f.creations}, reused=${retry.record?.tunnelId === original}`);
  assert.equal(f.creations, 1);
  assert.equal(retry.record?.tunnelId, original);
});

for (const failure of ['busy', 'truncated', 'invalid']) {
  test(`An interrupted group setup record is not replaced if ${failure}`, async t => {
    const f = await fixture(t);
    f.networkDown = true;
    await assert.rejects(f.group.provision(f.port), /timed out/);
    const file = f.group.setupFile;
    const good = await fs.readFile(file);
    f.reopen(); f.networkDown = false;
    if (failure === 'truncated') await fs.writeFile(file, good.subarray(0, 10));
    if (failure === 'invalid') await fs.writeFile(file, JSON.stringify({ ...JSON.parse(good), tunnelId: 'bad' }));
    const before = await fs.readFile(file);
    const read = fs.readFile;
    if (failure === 'busy') {
      fs.readFile = (name, ...args) => name === file ? Promise.reject(Object.assign(new Error('busy'), { code: 'EBUSY' })) : read(name, ...args);
      syncBuiltinESMExports();
    }
    let attempt;
    try { attempt = await f.group.provision(f.port).catch(error => error); }
    finally { fs.readFile = read; syncBuiltinESMExports(); }
    t.diagnostic(`created=${f.creations}, same file=${before.equals(await fs.readFile(file))}, published=${!!attempt.record}`);
    assert.equal(f.creations, 1);
    assert.ok(attempt instanceof Error);
    assert.equal(await f.group.pending(), null);
    assert.deepEqual(await fs.readFile(file), before);
    if (failure !== 'busy') await fs.writeFile(file, good);
    assert.equal((await f.group.provision(f.port)).record.tunnelId, f.items[0].id);
    assert.equal(f.creations, 1);
  });
}

test('After the visibility window a consistently missing group reservation can be replaced', async t => {
  const f = await fixture(t);
  f.networkDown = true;
  await assert.rejects(f.group.provision(f.port), /timed out/);
  const old = f.items[0].id;
  f.reopen(); f.networkDown = false; f.items.length = 0;
  const oldTime = new Date(Date.now() - 600_000);
  await fs.utimes(f.group.setupFile, oldTime, oldTime);
  const retry = await f.group.provision(f.port);
  assert.notEqual(retry.record.tunnelId, old);
  assert.equal(retry.record.tunnelId, f.items[0].id);
  assert.equal(f.creations, 2);
});

for (const result of ['not yet visible', 'moved to another agent']) {
  test(`An uncertain group creation cannot be duplicated while ${result}`, async t => {
    const f = await fixture(t);
    f.loseAck = true;
    await assert.rejects(f.group.provision(f.port), /response lost/);
    const original = structuredClone(f.items[0]);
    f.reopen(); f.loseAck = false;
    if (result === 'not yet visible') f.items.length = 0;
    else f.items[0].origin.details.agent_id = randomUUID();
    const retry = await f.group.provision(f.port).catch(error => error);
    assert.equal(f.creations, 1);
    assert.ok(retry instanceof Error);
    assert.equal(await f.group.pending(), null);
    f.items = [original];
    assert.equal((await f.group.provision(f.port)).record.tunnelId, original.id);
    assert.equal(f.creations, 1);
  });
}

test('A definitive group create refusal can be retried at once with the same agent', async t => {
  const f = await fixture(t);
  f.refuse = true;
  await assert.rejects(f.group.provision(f.port), error => error.code === 'AgentVersionTooOld');
  assert.equal(f.creations, 0);
  f.reopen(); f.refuse = false;
  const next = await f.group.provision(f.port);
  assert.equal(next.record.agentId, f.agent);
  assert.equal(f.creations, 1);
});

for (const event of ['warming agent', 'allocating endpoint', 'stays offline', 'ID changes', 'edited IP', 'duplicate port']) {
  test(`Group Bedrock startup: ${event} while Java starts`, async t => {
    const f = await fixture(t);
    const { record, key } = await f.group.provision(f.port);
    const udp = createSocket('udp4'); udp.bind(0, '127.0.0.1'); await once(udp, 'listening');
    t.after(() => udp.close());
    const port = udp.address().port;
    const endpoint = { address: 'ridge-bedrock.tun.ply.gg', default_port: port };
    const tunnel = { ...structuredClone(f.items[0]), id: randomUUID(), name: 'Seed Hosting Bedrock group',
      port_type: 'udp', tunnel_type: 'minecraft-bedrock', connect_addresses: [{ type: 'auto', value: endpoint }] };
    tunnel.origin.details.config_data.fields[1].value = String(port);
    f.items.push(tunnel);
    let reads = 0;
    f.observe = entries => {
      if (++reads === 1) return; // Java verification
      const current = entries[1];
      if (event === 'warming agent' && reads === 2 || event === 'stays offline') current.offline_reasons = ['AgentOffline'];
      if ((event === 'allocating endpoint' || event === 'ID changes') && reads === 2) current.connect_addresses = [];
      if (event === 'ID changes' && reads >= 3) current.id = randomUUID();
      if (event === 'edited IP') current.origin.details.config_data.fields[0].value = '127.0.0.2';
      if (event === 'duplicate port') current.origin.details.config_data.fields.push({ name: 'local_port', value: '0' });
    };
    await f.group.startHosting(record, key, f.port, port);
    t.diagnostic(`reads=${reads}, bedrock=${f.group.bedrockEndpoint?.address ?? 'none'}, updates=${f.updates}, java=${f.group.hosting}`);
    assert.equal(f.group.hosting, true);
    assert.equal(f.creations, 1);
    assert.equal(f.updates, 0);
    if (event === 'warming agent' || event === 'allocating endpoint') {
      assert.deepEqual(f.group.bedrockEndpoint, { address: endpoint.address, port });
    } else assert.equal(f.group.bedrockEndpoint, null);
  });
}

for (const state of ['unchanged', 'disabled', 'deleted', 'new hostname', 'outage', 'different port']) {
  test(`Retry after a failure between local approval and relay save: ${state}`, async t => {
    const f = await fixture(t);
    const { record } = await f.group.provision(f.port);
    // Simulate a failure after provision(), before relaySetSharedAddress succeeded.
    // In this case the caller does not forget the local pending approval.
    f.reopen();
    const original = structuredClone(f.items);
    if (state === 'disabled') f.items[0].user_enabled = false;
    if (state === 'deleted') f.items = [];
    if (state === 'new hostname') f.items[0].connect_addresses[0].value.address = 'moved.tun.ply.gg';
    if (state === 'different port') f.items[0].origin.details.config_data.fields[1].value = String(f.port+1);
    if (state === 'outage') f.networkDown = true;
    const result = await f.group.provision(f.port).catch(error => error);
    t.diagnostic(`would publish=${result.record?.address ?? 'none'}, created=${f.creations}`);
    if (state === 'unchanged') assert.deepEqual(result.record, record);
    else assert.ok(result instanceof Error, 'do not publish a cached route that cannot be confirmed');
    assert.equal(f.creations, 1);
    assert.equal(f.updates, 0);
    assert.deepEqual((await f.group.pending()).record, record);
    f.items = original; f.networkDown = false;
    assert.deepEqual((await f.group.provision(f.port)).record, record);
  });
}


for (const retry of ['deleted', 'delayed list','deleted twice then timeout','changed agent','malformed list']) {
  test(`Completed local setup, failed relay publication, later retry: ${retry}`, async t => {
    const f = await fixture(t);
    const first = (await f.group.provision(f.port)).record;
    const oldTime = new Date(Date.now() - 600_000);
    await fs.utimes(f.group.setupFile, oldTime, oldTime);
    f.reopen();
    const original = structuredClone(f.items);
    let checks = 0;
    f.observe = tunnels => {
      checks++;
      if (retry === 'deleted twice then timeout' && checks >= 2) f.networkDown = true;
      if (retry === 'delayed list' && checks === 1) tunnels.length = 0;
    };
    if (retry.startsWith('deleted')) f.items.length = 0;
    if (retry === 'malformed list') f.items = [null];
    if (retry === 'changed agent') f.items[0].origin.details.agent_id = randomUUID();
    const response = await f.group.provision(f.port).catch(error => error);
    if (retry === 'deleted') {
      assert.notEqual(response.record?.tunnelId, first.tunnelId);
      assert.equal(f.creations, 2);
      assert.equal(response.record?.tunnelId, f.items[0].id);
      assert.equal((await f.group.pending()).record.tunnelId, response.record?.tunnelId);
      assert.ok(checks >= 3);
    } else {
      if (retry === 'delayed list') assert.deepEqual(response.record, first);
      else assert.ok(response instanceof Error);
      assert.equal(f.creations, 1);
      assert.equal(f.updates, 0);
      f.networkDown = false; f.items = original; f.observe = undefined; f.reopen();
      assert.deepEqual((await f.group.provision(f.port)).record, first);
      assert.equal(f.creations, 1);
    }
  });
}
