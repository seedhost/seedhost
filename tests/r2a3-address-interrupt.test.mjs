import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createSocket } from 'node:dgram';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import path from 'node:path';
import test from 'node:test';
import { setImmediate as turn } from 'node:timers/promises';
import { GroupSharedAddress, GROUP_BEDROCK_TUNNEL } from '../dist/src/core/group-address.js';

async function port(t, tcp = false) {
  const socket = tcp ? createServer() : createSocket('udp4');
  if (tcp) socket.listen(0, '127.0.0.1'); else socket.bind(0, '127.0.0.1');
  await once(socket, 'listening');
  t.after(() => new Promise(resolve => socket.close(resolve)));
  return socket.address().port;
}

// Real shared-address flow and credential file; provider list/update and agent process are local stand-ins.
async function fixture(t) {
  const root = await mkdtemp(path.join(process.env.TMPDIR, 'shared-'));
  const java = await port(t, true), old = await port(t), next = await port(t);
  const record = { version: 1, agentId: randomUUID(), tunnelId: randomUUID(), tunnelName: 'Test', address: 'ridge.tun.ply.gg', port: java };
  const origin = local => ({ type: 'agent', details: { agent_id: record.agentId, config_data: { fields: [
    { name: 'local_ip', value: '127.0.0.1' }, { name: 'local_port', value: String(local) },
  ] } } });
  const game = { id: record.tunnelId, name: record.tunnelName, tunnel_type: 'minecraft-java', origin: origin(java),
    connect_addresses: [{ type: 'auto', value: { address: record.address } }] };
  const bedrock = { id: randomUUID(), name: GROUP_BEDROCK_TUNNEL, tunnel_type: 'minecraft-bedrock', origin: origin(old),
    connect_addresses: [{ type: 'auto', value: { address: 'bedrock.tun.ply.gg', default_port: old } }] };
  const blocked = Promise.withResolvers(), release = Promise.withResolvers(), failed = Promise.withResolvers();
  const f = { java, old, next, record, game, bedrock, updates: [], launches: 0, closes: 0, failAgent: false,
    blockList: 0, blocked: blocked.promise, release: release.resolve, failed: failed.promise };
  let lists = 0;
  const api = async (_key, route, body) => {
    if (route === '/v1/agents/rundata') return { agent_id: record.agentId };
    if (route === '/v1/tunnels/list') {
      const result = { tunnels: structuredClone([game, bedrock]) };
      if (++lists === f.blockList) { blocked.resolve(); await release.promise; }
      return result;
    }
    if (route === '/tunnels/update') {
      if (f.blockUpdate) { blocked.resolve(); await release.promise; }
      f.updates.push(body.local_port);
      const target = [game, bedrock].find(tunnel => tunnel.id === body.tunnel_id);
      target.origin = origin(body.local_port);
      return {};
    }
    throw Error('Unexpected route ' + route);
  };
  const address = new GroupSharedAddress(root, 'b'.repeat(64), {
    api, vault: { encrypt: text => Buffer.from(text).reverse(), decrypt: bytes => bytes.reverse().toString() }, pollMs: 1,
  });
  t.mock.method(address, 'credentialFor', () => address.credential = {
    async enable() { f.launches++; }, async settled() {}, async close() { f.closes++; },
    status() {
      if (f.failAgent) { failed.resolve(); return { state: 'error', detail: 'fixture agent unavailable' }; }
      return { state: 'reserved' };
    },
  });
  t.after(async () => { release.resolve(); await address.stopHosting(); await rm(root, { recursive: true, force: true, maxRetries: 5 }); });
  return Object.assign(f, { address, start: () => address.startHosting(record, 'c'.repeat(64), java, next) });
}

test('Stop during verification prevents a delayed Java update and agent launch', async t => {
  const f = await fixture(t);
  f.game.origin.details.config_data.fields[1].value = String(await port(t, true));
  f.blockList = 1;
  const start = f.start().catch(error => error);
  await f.blocked;
  const stopped = f.address.stopHosting();
  f.release();
  await stopped;
  const result = await start;
  t.diagnostic(`updates=${f.updates.length} agent starts=${f.launches} hosting=${f.address.hosting}`);
  assert.equal(f.launches, 0);
  assert.equal(f.updates.length, 0);
  assert.ok(result instanceof Error);
  assert.equal(f.address.hosting, false);
  assert.equal(await f.address.read(), null);
  await f.start();
  assert.equal(f.address.hosting, true);
  assert.deepEqual(f.updates, [f.java, f.next]);
});

test('a failed shared agent cannot leave a Bedrock repoint running after failure', async t => {
  const f = await fixture(t);
  f.blockList = 2; f.failAgent = true;
  const start = f.start().catch(error => error);
  await Promise.all([f.blocked, f.failed]);
  await turn(); f.release();
  const result = await start;
  await turn();
  assert.match(result.message, /fixture agent unavailable/);
  t.diagnostic(`agent failed: old Bedrock=${f.old}, requested=${f.next}, updates=${f.updates.length}`);
  assert.equal(f.updates.length, 0);
  assert.equal(f.address.hosting, false);
  assert.equal(f.address.bedrockEndpoint, null);
  assert.equal(await f.address.read(), null);
  f.failAgent = false;
  await f.start();
  assert.deepEqual(f.updates, [f.next]);
  assert.equal(f.address.bedrockEndpoint.port, f.old, 'same public port after successful repoint');
});

test('an isolated Bedrock failure leaves the verified Java agent usable', async t => {
  const f = await fixture(t);
  f.bedrock.user_enabled = false;
  await f.start();
  assert.equal(f.address.hosting, true);
  assert.equal(f.address.bedrockEndpoint, null);
  assert.match(f.address.bedrockError, /disabled/);
  assert.equal(f.updates.length, 0);
  await f.address.stopHosting();
  assert.equal(f.closes, 1);
  assert.equal(await f.address.read(), null);
});

for (const action of ['stopHosting', 'purge']) {
  test(`${action} drains an issued Bedrock update and rejects the superseded start`, async t => {
    const f = await fixture(t);
    f.blockUpdate = true;
    const start = f.start().catch(error => error);
    await f.blocked;
    let finishedEarly = false;
    const closing = f.address[action]().then(() => { finishedEarly = !f.released; });
    await turn();
    const closedBeforeRelease = f.closes;
    f.released = true;
    f.release();
    await closing;
    const result = await start;
    assert.equal(closedBeforeRelease, 1, 'close the started local agent without waiting for the remote update');
    assert.equal(finishedEarly, false);
    assert.ok(result instanceof Error);
    assert.equal(f.address.hosting, false);
    assert.equal(f.address.bedrockEndpoint, null);
    assert.equal(await f.address.read(), null);
    assert.equal(f.closes, 1);
  });
}

test('a failed close keeps the group credential and blocks a replacement host until retry', async t => {
  const f = await fixture(t);
  await f.start();
  const close = f.address.credential.close;
  f.address.credential.close = async () => { throw Error('fixture still active'); };
  await assert.rejects(f.address.stopHosting(), /still active/);
  await assert.rejects(f.start(), /still active/);
  assert.equal(f.launches, 1);
  assert.equal((await f.address.read()).hosting, true);
  f.address.credential.close = close;
  await f.address.stopHosting();
  assert.equal(await f.address.read(), null);
});
