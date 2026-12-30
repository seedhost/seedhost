// A world's playit.gg address after something ordinary: a list that lags once, a changed server port, a tunnel turned
// off on playit.gg, an agent that is offline or keeps stopping, a Rust world. A loopback stand-in for playit only.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { PerServerPublicAddresses } from '../dist/src/core/public-address.js';

const KEY = 'c'.repeat(64), AGENT = '239a25b9-9377-4d34-be26-94f11ec1813e';
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function playit(t) {
  const root = await mkdtemp(path.join(process.env.TMPDIR, 'sh-address-')), f = { root, tunnels: [], calls: [], servers: [], hide: false, noAddress: false };
  const port = tunnel => tunnel.origin.details.config_data.fields.find(field => field.name === 'local_port');
  f.port = index => Number(port(f.tunnels[index]).value); f.setPort = (index, value) => { port(f.tunnels[index]).value = String(value); };
  f.count = route => f.calls.filter(call => call === route).length;
  const api = async (_key, route, body) => {
    f.calls.push(route);
    if (route === '/v1/agents/rundata') return { agent_id: AGENT };
    if (route === '/v1/tunnels/list') { if (f.hide) { f.hide = false; return { tunnels: [] }; } return { tunnels: structuredClone(f.tunnels).map(tunnel => f.noAddress ? { ...tunnel, connect_addresses: [] } : tunnel) }; }
    if (route === '/tunnels/create' && !body.tunnel_type) throw new Error('playit refused the request (TunnelTypeRequiresDescription)');
    if (route === '/v1/tunnels/create') {
      const { port_type, software_description } = body.protocol.details; assert.ok(software_description);
      body = { name: body.name, tunnel_type: null, port_type, origin: { data: Object.fromEntries(body.origin.data.config.fields.map(field => [field.name, field.value])) } }; route = '/tunnels/create';
    }
    if (route === '/tunnels/create') {
      const id = randomUUID(), host = `w${f.tunnels.length}.tun.ply.gg`;
      f.tunnels.push({ id, name: body.name, tunnel_type: body.tunnel_type, port_type: body.port_type, user_enabled: true, offline_reasons: null, connect_addresses: [{ type: 'domain', value: { address: body.port_type === 'udp' ? `${host}:40000` : host } }],
        origin: { type: 'agent', details: { agent_id: AGENT, config_data: { fields: [{ name: 'local_ip', value: body.origin.data.local_ip }, { name: 'local_port', value: String(body.origin.data.local_port) }] } } } });
      return { id };
    }
    if (route === '/tunnels/update') { const index = f.tunnels.findIndex(tunnel => tunnel.id === body.tunnel_id); f.setPort(index, body.local_port); return {}; }
    if (route === '/tunnels/delete') { f.tunnels = f.tunnels.filter(tunnel => tunnel.id !== body.tunnel_id); return null; }
    throw Error(route);
  };
  const deps = { vault: { encrypt: v => Buffer.from(v), decrypt: b => Buffer.from(b).toString() }, api, claim: async () => { throw Error('no approval expected'); }, probe: async () => true,
    externalAgent: true, adoptKey: async () => KEY, pollMs: 5, createVisibleMs: 200, bedrockRetryMs: 10, servers: async () => f.servers };
  f.open = () => (f.manager = new PerServerPublicAddresses(root, deps)); f.open();
  f.on = async (server, options = { heal: true }) => { f.servers = [server, ...f.servers.filter(other => other.id !== server.id)]; await f.manager.enable(server, f.servers, options); await f.manager.bindings.get(server.id)?.pending; return f.manager.status(server); };
  t.after(async () => { await f.manager.close(); await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); });
  return f;
}
const world = (id, playerPort, state = 'running', extra = {}) => ({ id, playerPort, state, ...extra });

test('a tunnel missing from one reply comes back by itself, and Try again asks playit', async t => {
  const f = await playit(t), a = world('a', 25565), address = (await f.on(a)).address;
  f.hide = true; assert.equal((await f.manager.refresh(a, true)).state, 'error');
  assert.equal((await f.manager.refresh(a, true)).address, address, 'the next look recovers');
  f.hide = true; await f.manager.refresh(a, true);
  const before = f.calls.length; assert.equal((await f.on(a)).address, address); assert.ok(f.calls.length > before);
  assert.equal(f.tunnels.length, 1);
});

test('after a port change, Try again moves this world’s own tunnel and frees the old port', async t => {
  const f = await playit(t), address = (await f.on(world('a', 25565))).address, moved = world('a', 25570);
  assert.match((await f.on(moved, {})).detail, /port changed.*Try again/i, 'never on its own'); assert.equal(f.port(0), 25565);
  const status = await f.on(moved); assert.deepEqual([status.state, status.address, f.port(0), f.tunnels.length], ['reachable', address, 25570, 1]);
  await f.manager.assertCanStart(world('b', 25565));
  await f.manager.close(); f.open(); assert.equal((await f.on(moved, {})).address, address, 'and it lasts');
});

test('a port Start had to change takes the address along with an ordinary start, to that port only', async t => {
  const f = await playit(t), address = (await f.on(world('a', 25565))).address, moved = world('a', 25570);
  f.manager.allowPortMove('a', 25570);
  assert.match((await f.on(world('a', 25571), {})).detail, /port changed.*Try again/i, 'a port someone typed in later still waits for them'); assert.equal(f.port(0), 25565);
  const status = await f.on(moved, {});
  assert.deepEqual([status.state, status.address, f.port(0), f.tunnels.length, f.count('/tunnels/update')], ['reachable', address, 25570, 1, 1]);
  await f.manager.assertCanStart(world('b', 25565));
});

test('a port Start had to change never takes over a tunnel someone re-routed on playit.gg', async t => {
  const f = await playit(t); await f.on(world('a', 25565)); f.setPort(0, 30000); f.manager.allowPortMove('a', 25570);
  const status = await f.on(world('a', 25570), {});
  assert.deepEqual([status.state, status.address, f.port(0), f.count('/tunnels/update')], ['error', null, 30000, 0]);
});

test('a tunnel someone re-routed on playit.gg is still never moved', async t => {
  const f = await playit(t); await f.on(world('a', 25565)); f.setPort(0, 30000);
  const status = await f.on(world('a', 25570));
  assert.deepEqual([status.state, status.address, f.port(0), f.count('/tunnels/update')], ['error', null, 30000, 0]);
});

test('an address turned off on playit.gg says so', async t => {
  const f = await playit(t), a = world('a', 25565); await f.on(a); f.tunnels[0].user_enabled = false;
  const status = await f.manager.refresh(a, true); assert.equal(status.readiness, 'disabled'); assert.match(status.detail, /turned off on playit\.gg/i);
  f.tunnels[0].user_enabled = true; assert.equal((await f.manager.refresh(a, true)).state, 'reachable');
});

test('an offline agent is checked a few times, not every second forever, and recovers', { timeout: 60000 }, async t => {
  const f = await playit(t), a = world('a', 25565); await f.on(a); f.tunnels[0].offline_reasons = ['agent_offline'];
  const real = Date.now; let skew = 0; Date.now = () => real() + skew; t.after(() => { Date.now = real; });
  await f.manager.refresh(a, true); await sleep(2600); assert.ok(f.count('/v1/tunnels/list') >= 3, 'it does look again soon');
  skew = 60_000; await sleep(3200); const settled = f.count('/v1/tunnels/list'); await sleep(4000);
  assert.equal(f.count('/v1/tunnels/list'), settled, 'no more polling with nobody looking');
  const status = await f.manager.refresh(a, true); assert.equal(status.state, 'error'); assert.match(status.detail, /internet connection/i);
  f.tunnels[0].offline_reasons = null; assert.equal((await f.manager.refresh(a, true)).state, 'reachable');
});

test('when this PC’s agent gave up, Try again starts it again', async t => {
  const f = await playit(t), a = world('a', 25565); await f.on(a);
  const owner = f.manager.owner; let starts = 0; const enable = owner.enable.bind(owner); owner.enable = () => { starts++; return enable(); };
  await f.on(a); assert.equal(starts, 0, 'a working agent is left alone');
  owner.restarts = Array(5).fill(Date.now()); owner.fail(new Error('The public address keeps stopping. Turn it off and on again.'));
  f.tunnels[0].offline_reasons = ['agent_offline']; assert.match((await f.manager.refresh(a, true)).detail, /keeps stopping/);
  f.tunnels[0].offline_reasons = null; await f.on(a); assert.equal(starts, 1); assert.equal((await f.manager.refresh(a, true)).state, 'reachable'); assert.deepEqual(owner.restarts, []);
});

test('a Bedrock address playit assigns late appears without a restart', async t => {
  const f = await playit(t), a = world('a', 25565); await f.on(a);
  f.noAddress = true; assert.equal((await f.manager.enableBedrock(a, 19132)).state, 'pending'); f.noAddress = false;
  for (let i = 0; i < 40 && f.manager.bedrockStatus('a').state !== 'ready'; i++) { await sleep(20); await f.manager.refresh(a, true); }
  assert.equal(f.manager.bedrockStatus('a').state, 'ready');
});

test('a Rust world only ever gets its own kind of address, keeps it after a restart, and takes it along when deleted', async t => {
  const f = await playit(t), r = world('r', 28015, 'running', { game: 'rust' });
  assert.equal((await f.on(r)).state, 'off'); assert.equal(f.tunnels.length, 0);
  f.noAddress = true; assert.equal((await f.manager.enableRust(r, 28015)).state, 'pending'); f.noAddress = false;
  // playit names the address a moment later; a slow PC may need more than one look.
  let command = null; for (let i = 0; i < 100 && !command; i++) { await sleep(20); command = (await f.manager.refreshRust(r)).connectCommand; }
  assert.match(command, /^client\.connect w0\.tun\.ply\.gg:40000$/);
  await f.manager.close(); f.open(); await f.manager.restore([r]);
  for (let i = 0; i < 40 && f.manager.rustStatus('r').state !== 'ready'; i++) await sleep(20);
  assert.equal(f.manager.rustStatus('r').connectCommand, command); assert.equal(f.tunnels.length, 1); assert.equal(f.tunnels[0].port_type, 'udp');
  assert.equal((await f.manager.release('r')).released, true); assert.equal(f.tunnels.length, 0); assert.equal(existsSync(f.manager.rustFile('r')), false);
});
