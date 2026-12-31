import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer, connect } from 'node:net';
import { createSocket } from 'node:dgram';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SeedHostApplication } from '../dist/src/core/application.js';
import { saveVoiceSettings, readVoiceSettings, voiceHostOf } from '../dist/src/core/voice-chat.js';
import { PerServerPublicAddresses } from '../dist/src/core/public-address.js';
import { GroupSharedAddress } from '../dist/src/core/group-address.js';

const loopback = '127.0.0.1';
const fields = row => row.origin.details.config_data.fields;
const move = (row, port) => { fields(row)[1].value = String(port); };
const host = row => row.connect_addresses[0].value.address;
const read = async file => JSON.parse(await fs.readFile(file, 'utf8'));
const bounded = { timeout: 10_000 };

// Capture an in-flight list before delivery, or pause a mutation before it lands.
function hold(f, event) {
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  f[event] = async () => { delete f[event]; entered.resolve(); await release.promise; };
  f.gates.push(release.resolve);
  return { entered: entered.promise, resume: release.resolve };
}

async function rig(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'r6a3-routes-'));
  const f = { rows: [], gates: [], creates: 0, updates: 0, lists: 0, agent: randomUUID() };
  const managers = [], groups = [], sockets = [];
  t.after(async () => {
    for (const unblock of f.gates) unblock();
    for (const group of groups) await group.stopHosting();
    for (const manager of managers) await manager.close();
    for (const socket of sockets) await new Promise(resolve => socket.close(resolve));
    await fs.rm(root, { recursive: true, force: true, maxRetries: 5 });
  });
  const tcp = [], udp = [];
  for (const marker of ['A', 'B']) {
    const server = createServer(client => client.end(marker)), echo = createSocket('udp4');
    echo.on('message', (_, from) => echo.send(marker, from.port, from.address));
    server.listen(0, loopback); await once(server, 'listening'); sockets.push(server);
    echo.bind(0, loopback); await once(echo, 'listening'); sockets.push(echo);
    tcp.push(server.address().port); udp.push(echo.address().port);
  }
  // Resolve the simulated provider's current mapping, not the requested port.
  f.reach = async address => {
    const row = f.rows.find(r => host(r) === address);
    assert.ok(row, 'advertised route exists');
    const port = Number(fields(row)[1].value), signal = AbortSignal.timeout(2000);
    if (row.port_type === 'tcp') {
      assert.ok(tcp.includes(port));
      const client = connect(port, loopback);
      try { return String((await once(client, 'data', { signal }))[0]); }
      finally { client.destroy(); }
    }
    assert.ok(udp.includes(port));
    const client = createSocket('udp4');
    try {
      client.bind(0, loopback); await once(client, 'listening', { signal });
      const reply = once(client, 'message', { signal });
      client.send('ping', port, loopback);
      return String((await reply)[0]);
    } finally { client.close(); }
  };
  const api = async (_key, route, body) => {
    if (route === '/v1/agents/rundata') { await f.lookup?.(); return { agent_id: f.agent }; }
    if (route === '/v1/tunnels/list') {
      f.lists++;
      if (f.down) throw new Error('provider disconnected');
      const tunnels = f.once ?? structuredClone(f.rows);
      delete f.once;
      await f.list?.();
      return { tunnels };
    }
    if (route === '/tunnels/create' || route === '/v1/tunnels/create') {
      const id = randomUUID(), type = body.tunnel_type ?? body.protocol.details;
      const data = body.origin.data, port = data.local_port ?? data.config.fields[1].value;
      const address = `pass-${++f.creates}.tun.ply.gg`;
      f.rows.push({ id, name: body.name, tunnel_type: type, user_enabled: true,
        port_type: type === 'minecraft-java' ? 'tcp' : 'udp',
        origin: { type: 'agent', details: { agent_id: f.agent, config_data: { fields: [
          { name: 'local_ip', value: loopback }, { name: 'local_port', value: String(port) },
        ] } } }, connect_addresses: [{ type: 'auto', value: { address, default_port: Number(port) } }] });
      await f.created?.();
      return { id };
    }
    if (route === '/tunnels/update') {
      await f.update?.();
      f.updates++;
      move(f.rows.find(row => row.id === body.tunnel_id), body.local_port);
      return {};
    }
    if (route === '/tunnels/delete') {
      f.rows = f.rows.filter(row => row.id !== body.tunnel_id);
      return {};
    }
    throw new Error(`Unexpected provider operation ${route}`);
  };
  const world = { id: 'alpine', playerPort: tcp[0], state: 'running' };
  const deps = { api, vault: { encrypt: v => Buffer.from(v), decrypt: b => b.toString() },
    pollMs: 1, createVisibleMs: 100, agentReadyMs: 1, addressReadyMs: 100, externalAgent: true,
    adoptKey: async () => 'a'.repeat(64), claim: async () => { throw new Error('unexpected claim'); },
    servers: async () => [world], probe: async ({ host }) => (await f.reach(host)) === 'A' };
  f.personal = async () => {
    const m = new PerServerPublicAddresses(root, deps);
    managers.push(m);
    await m.connectAgent(); await m.connected();
    return m;
  };
  f.group = pc => {
    const g = new GroupSharedAddress(path.join(root, pc), 'b'.repeat(64), deps);
    groups.push(g);
    t.mock.method(g, 'setupCredentialFor', () => g.setupCredential ??= {
      hasSaved: async () => true, approvedKey: async () => 'c'.repeat(64), close: async () => {},
    });
    t.mock.method(g, 'credentialFor', () => g.credential = {
      enable: async () => {}, settled: async () => f.launch?.(), close: async () => {}, status: () => { f.readStatus?.(); return f.failure ? { state: 'error', detail: 'agent stopped' } : { state: 'reserved' }; },
    });
    return g;
  };
  f.settle = async m => { await m.bindings.get(world.id)?.pending; return m.status(world); };
  return Object.assign(f, { world, tcp, udp, root });
}

for (const action of ['disable', 'close', 'replaced', 'group', 'port', 'disable while stopping']) {
  test(`Late missing verdict after ${action} cannot erase or replace the current Java address`, bounded, async t => {
    const f = await rig(t), m = await f.personal(), w = f.world;
    await m.enable(w, [w]); await f.settle(m);
    const original = f.rows.pop();
    const gate = hold(f, action === 'disable while stopping' ? 'stop' : 'list');
    if (action === 'disable while stopping') {
      const agent = m.bindings.get(w.id).public, close = agent.close.bind(agent);
      t.mock.method(agent, 'close', async () => { await close(); await f.stop?.(); });
    }
    const late = m.replaceDeleted({ ...w }, [w]);
    await gate.entered;
    if (action === 'disable' || action === 'disable while stopping') await m.disable(w);
    if (action === 'close') await m.close();
    if (action === 'port') w.playerPort = f.tcp[1];
    if (action === 'group') w.sharedGroupAddress = true;
    if (action === 'replaced') {
      await m.replaceDeleted(w, [w]); await f.settle(m);
      assert.equal(await f.reach(host(f.rows[0])), 'A');
    }
    const intended = action === 'replaced' ? f.rows[0] : original;
    const before = await read(m.recordFile(w.id));
    assert.equal(before.tunnelId, intended.id);
    gate.resume();
    const result = await late.catch(error => error); await f.settle(m);
    assert.ok(JSON.stringify(await read(m.recordFile(w.id))) === JSON.stringify(before), 'saved binding changed');
    assert.ok(result instanceof Error, 'late replacement must not report success');
    assert.equal(f.creates, action === 'replaced' ? 2 : 1);
    await m.close();
    const next = await f.personal();
    await next.restore([w]); await f.settle(next);
    assert.equal((await read(next.recordFile(w.id))).tunnelId, intended.id);
    assert.equal(f.creates, action === 'replaced' ? 2 : 1);
  });
}

test('Personal retry preserves the existing Java record across ambiguous replies and replaces one real loss once', bounded, async t => {
  const f = await rig(t), m = await f.personal(), w = f.world;
  await m.enable(w, [w]); await f.settle(m);
  const before = await read(m.recordFile(w.id));
  f.down = true;
  await assert.rejects(m.replaceDeleted(w, [w]), /disconnected/);
  f.down = false; f.once = [{}];
  await assert.rejects(m.replaceDeleted(w, [w]), /Unexpected/);
  await assert.rejects(m.replaceDeleted(w, [w]), /still has/);
  assert.ok(JSON.stringify(await read(m.recordFile(w.id))) === JSON.stringify(before), 'saved binding changed');
  f.rows = [];
  await m.replaceDeleted(w, [w]); await f.settle(m);
  assert.equal(f.creates, 2);
  assert.equal((await read(m.recordFile(w.id))).tunnelId, f.rows[0].id);
  assert.equal(await f.reach(host(f.rows[0])), 'A');
});

for (const action of ['purge', 'replaced', 'hosting']) {
  test(`A pending group approval cannot publish a stale result after ${action}`, bounded, async t => {
    const f = await rig(t), owner = f.group('owner');
    const { record, key } = await owner.provision(f.tcp[0]);
    const gate = hold(f, 'list');
    const late = owner.provision(f.tcp[0]);
    await gate.entered;
    if (action === 'hosting') await owner.startHosting(record, key, f.tcp[0]);
    else await owner.purge();
    if (action === 'replaced') {
      f.rows = [];
      await owner.provision(f.tcp[0]);
    }
    gate.resume();
    await assert.rejects(late, /changed|cancel|no longer/i);
    assert.equal(owner.hosting, action === 'hosting');
    assert.equal((await owner.pending())?.record.tunnelId, action === 'replaced' ? f.rows[0].id : undefined);
  });
}

test('An aged group reservation survives an outage, one stale miss and reopening; two confirmed misses permit one replacement', bounded, async t => {
  const f = await rig(t), owner = f.group('owner');
  const { record } = await owner.provision(f.tcp[0]);
  const past = new Date(Date.now() - 600_000);
  await fs.utimes(owner.setupFile, past, past);
  const reopened = f.group('owner');
  f.down = true;
  await assert.rejects(reopened.provision(f.tcp[0]), /disconnected/);
  f.down = false; f.once = [];
  assert.deepEqual((await reopened.provision(f.tcp[0])).record, record);
  assert.equal(f.creates, 1);
  f.rows = [];
  const next = await reopened.provision(f.tcp[0]);
  assert.notEqual(next.record.tunnelId, record.tunnelId);
  assert.equal(f.creates, 2);
  assert.deepEqual((await reopened.provision(f.tcp[0])).record, next.record);
  const pc = f.group('other');
  await pc.startHosting(next.record, next.key, f.tcp[1], f.udp[1]);
  assert.equal(await f.reach(next.record.address), 'B');
  assert.equal(await f.reach(pc.bedrockEndpoint.address), 'B');
});

for (const stale of ['java', 'bedrock']) {
  test(`The next host checks ${stale} again if its route changed during startup`, bounded, async t => {
    const f = await rig(t), a = f.group('owner'), b = f.group('other');
    const { record, key } = await a.provision(f.tcp[0]);
    await a.startHosting(record, key, f.tcp[0], f.udp[0]);
    const bedrock = a.bedrockEndpoint.address;
    assert.equal(await f.reach(record.address), 'A');
    assert.equal(await f.reach(bedrock), 'A');
    await a.stopHosting();
    const gate = hold(f, 'launch');
    const start = b.startHosting(record, key, f.tcp[1], f.udp[1]);
    await gate.entered;
    assert.equal(await f.reach(record.address), 'B');
    assert.equal(await f.reach(bedrock), 'B');
    const row = f.rows.find(r => r.tunnel_type === 'minecraft-' + stale);
    move(row, stale === 'java' ? f.tcp[0] : f.udp[0]);
    assert.equal(await f.reach(host(row)), 'A');
    const moves = f.updates;
    gate.resume();
    if (stale === 'java') {
      await assert.rejects(start, /different port|changed/);
      assert.equal(b.hosting, false);
    } else {
      await start;
      assert.equal(b.hosting, true, 'Bedrock must not block Java');
      assert.equal(await f.reach(record.address), 'B');
    }
    assert.equal(b.bedrockEndpoint, null, 'never return an endpoint forwarding to A');
    assert.equal(f.updates, moves, 'final confirmation is read-only');
    await b.stopHosting();
    await b.startHosting(record, key, f.tcp[1], f.udp[1]);
    assert.equal(await f.reach(record.address), 'B');
    assert.equal(await f.reach(b.bedrockEndpoint.address), 'B');
    assert.equal(f.creates, 2);
  });
}

for (const stage of ['lookup', 'created', 'first listing', 'second absence', 'repeat check']) {
  test(`Leaving during ${stage} cannot restore an unfinished approval`, bounded, async t => {
    const f = await rig(t), owner = f.group('owner');
    const retry = ['second absence', 'repeat check'].includes(stage);
    if (retry) {
      await owner.provision(f.tcp[0]);
      const past = new Date(Date.now() - 600_000);
      await fs.utimes(owner.setupFile, past, past);
      f.once = [];
      if (stage === 'second absence') f.rows = [];
    }
    const gate = hold(f, ['lookup', 'created'].includes(stage) ? stage : 'list');
    if (retry) {
      const second = f.list;
      f.list = async () => { f.list = second; };
    }
    const approval = owner.provision(f.tcp[0]);
    await gate.entered;
    const prior = f.creates;
    await owner.purge();
    gate.resume();
    const result = await approval.catch(error => error);
    t.diagnostic(`created after leave: ${f.creates - prior}; pending after leave: ${Boolean(await owner.pending())}`);
    assert.match(result.message ?? '', /changed|cancel|no longer/i);
    assert.equal(f.creates, prior);
    assert.equal(await owner.pending(), null);
    assert.equal(await fs.stat(owner.dir).catch(e => e.code), 'ENOENT');
  });
}

test('Another PC already moved the route after an uncertain relay write: do not move it back to validate setup', bounded, async t => {
  const f = await rig(t), owner = f.group('owner'), member = f.group('member');
  const { record, key } = await owner.provision(f.tcp[0]);
  await member.startHosting(record, key, f.tcp[1]);
  const updates = f.updates;
  await assert.rejects(owner.provision(f.tcp[0]), /different port/);
  assert.equal(f.updates, updates);
  assert.equal(await f.reach(record.address), 'B');
  assert.equal(f.creates, 1);
});

for (const fault of ['agent stopped', 'provider disconnected', 'stale empty list']) {
  test(`Final group startup: ${fault} cannot become a ready address or a confirmed deletion`, bounded, async t => {
    const f = await rig(t), group = f.group('owner');
    const { record, key } = await group.provision(f.tcp[0]);
    const gate = hold(f, 'created'), checked = Promise.withResolvers();
    f.readStatus = checked.resolve;
    const start = group.startHosting(record, key, f.tcp[0], f.udp[0]);
    await gate.entered; await checked.promise;
    if (fault === 'agent stopped') f.failure = true;
    else {
      // Allow Bedrock's own create acknowledgement/list, then fail the final confirmation.
      f.list = async () => {
        delete f.list;
        if (fault === 'stale empty list') f.once = [];
        else f.down = true;
      };
    }
    gate.resume();
    await assert.rejects(start, /agent stopped|disconnected|confirm/i);
    assert.equal(group.hosting, false);
    assert.equal(group.bedrockEndpoint, null);
    f.down = false; f.failure = false;
    await group.startHosting(record, key, f.tcp[0], f.udp[0]);
    assert.equal(f.creates, 2);
    assert.equal(await f.reach(record.address), 'A');
    assert.equal(await f.reach(group.bedrockEndpoint.address), 'A');
  });
}

for (const kind of ['voice', 'bedrock']) {
  test(`No delayed ${kind} update can land after close and undo a reopened route`, bounded, async t => {
    const f = await rig(t), m = await f.personal();
    const enable = (manager, port) => kind === 'voice' ? manager.voiceEndpoint(f.world.id, port) : manager.enableBedrock(f.world, port);
    const first = await enable(m, f.udp[0]);
    assert.equal(await f.reach(first.address), 'A');
    const gate = hold(f, 'update');
    const moving = enable(m, f.udp[1]);
    await gate.entered;
    const reads = f.lists;
    const closing = m.close();
    const drained = await Promise.race([closing.then(() => false), new Promise(resolve => setTimeout(() => resolve(true), 50))]);
    // Old implementation returns before the write, allowing reopen to confirm an obsolete route.
    if (drained) gate.resume();
    await closing;
    const afterClose = f.lists;
    const next = await f.personal();
    const status = await enable(next, f.udp[0]);
    gate.resume();
    const old = await moving;
    assert.equal(old?.address ?? null, null);
    assert.equal(status.address, first.address);
    assert.equal(await f.reach(status.address), 'A');
    assert.equal(afterClose, reads, 'no more provider polls while closing');
    assert.equal(f.creates, 1);
  });
}

for (const blocked of [false, true]) {
  test(`Reopening retries both outstanding UDP removals; Bedrock still offline: ${blocked}`, bounded, async t => {
    const f = await rig(t), m = await f.personal(), id = f.world.id;
    const voice = await m.voiceEndpoint(id, f.udp[0]);
    const bedrock = await m.enableBedrock(f.world, f.udp[1]);
    assert.equal(await f.reach(voice.address), 'A');
    assert.equal(await f.reach(bedrock.address), 'B');
    f.down = true;
    await assert.rejects(m.disableBedrock(id));
    await assert.rejects(m.removeVoice(id));
    await m.close();
    f.down = false;
    const next = await f.personal();
    if (blocked) f.list = async () => { delete f.list; throw new Error('one route offline'); };
    await next.releaseOrphans([id]);
    assert.deepEqual(f.rows.map(host), blocked ? [bedrock.address] : []);
    assert.equal(await fs.stat(next.voiceFile(id)).catch(e => e.code), 'ENOENT');
    if (blocked) await next.releaseOrphans([id]);
    assert.equal(f.rows.length, 0);
    assert.equal(await fs.stat(next.bedrockFile(id)).catch(e => e.code), 'ENOENT');
  });
}

for (const kind of ['voice', 'bedrock']) {
  test(`A pending ${kind} cleanup from yesterday cannot cancel today's deliberate start`, bounded, async t => {
    const f = await rig(t), m = await f.personal(), w = f.world;
    const enable = (manager, port) => kind === 'voice' ? manager.voiceEndpoint(w.id, port) : manager.enableBedrock(w, port);
    const previous = await enable(m, f.udp[0]);
    f.down = true;
    await assert.rejects(kind === 'voice' ? m.removeVoice(w.id) : m.disableBedrock(w.id));
    f.down = false; await m.close();
    const next = await f.personal(), gate = hold(f, 'starting');
    const identity = next.agentIdentity.bind(next);
    t.mock.method(next, 'agentIdentity', async id => { await f.starting?.(); return identity(id); });
    const start = enable(next, f.udp[1]);
    await gate.entered;
    // Synchronize to the cleanup decision without assuming a disk speed.
    const method = kind === 'voice' ? 'removeVoice' : 'disableBedrock';
    const remove = next[method].bind(next), called = Promise.withResolvers();
    t.mock.method(next, method, async id => { called.resolve(); return remove(id); });
    const cleanup = next.releaseOrphans([w.id]);
    await Promise.race([cleanup, called.promise]);
    gate.resume();
    await cleanup;
    const current = await start;
    assert.equal(current?.address, previous.address);
    assert.equal(await f.reach(current.address), 'B');
    assert.deepEqual(await next.releaseOrphans([w.id]), []);
    assert.equal(f.creates, 1);
  });

  test(`Interrupted ${kind} removal preserves its unreadable reservation instead of claiming success`, bounded, async t => {
    const f = await rig(t), m = await f.personal(), w = f.world;
    const remove = manager => kind === 'voice' ? manager.removeVoice(w.id) : manager.disableBedrock(w.id);
    if (kind === 'voice') await m.voiceEndpoint(w.id, f.udp[0]);
    else await m.enableBedrock(w, f.udp[0]);
    const file = kind === 'voice' ? m.voiceFile(w.id) : m.bedrockFile(w.id);
    const valid = await fs.readFile(file);
    for (const broken of ['{', '{}']) {
      await fs.writeFile(file, broken);
      await assert.rejects(remove(m));
      assert.equal(await fs.readFile(file, 'utf8'), broken);
      assert.equal(f.rows.length, 1);
    }
    await m.close();
    await fs.writeFile(file, valid);
    const next = await f.personal();
    await remove(next); await remove(next);
    assert.equal(f.rows.length, 0);
    assert.equal(await fs.stat(file).catch(e => e.code), 'ENOENT');
  });
}

// Exercise the app's real managed-host fallback using only the two preflight
// methods, not an open desktop, process, account, or real game installation.
for (const condition of ['invalid config', 'duplicate local port', 'duplicate route', 'different UDP type', 'invalid after move', 'network outage', 'raw UDP']) {
  test(`Voice preflight on PC B with ${condition}: preserve only usable settings`, bounded, async t => {
    const f = await rig(t), m = await f.personal(), serverDir = path.join(f.root, 'server');
    const server = { id: f.world.id, serverDir };
    await fs.mkdir(path.join(serverDir, 'mods'), { recursive: true });
    await fs.writeFile(path.join(serverDir, 'mods', 'voicechat-fabric-test.jar'), 'marker');
    const previous = await m.voiceEndpoint(server.id, f.udp[0]);
    assert.equal(await f.reach(previous.address), 'A');
    await saveVoiceSettings(serverDir, 'fabric', f.udp[1], previous);
    const app = Object.assign(Object.create(SeedHostApplication.prototype), {
      options: { voicePortFree: async port => port === f.udp[1], voiceAddress: (id, port) => m.voiceEndpoint(id, port) },
      log() {},
    });
    const row = f.rows[0], valid = structuredClone(row);
    if (condition === 'invalid config') row.origin.details.config_invalid = true;
    if (condition === 'duplicate local port') fields(row).push({ name: 'local_port', value: String(f.udp[1]) });
    if (condition === 'duplicate route') f.rows.push({ ...structuredClone(row), id: randomUUID() });
    if (condition === 'different UDP type') row.tunnel_type = 'minecraft-bedrock';
    if (condition === 'invalid after move') f.update = async () => { row.origin.details.config_invalid = true; };
    if (condition === 'network outage') f.down = true;
    if (condition === 'raw UDP') row.tunnel_type = null;
    const state = await app.prepareVoice(server);
    const disk = await readVoiceSettings(serverDir, 'fabric');
    t.diagnostic(`PC B: state=${state.state}, managed=${Boolean(disk.host)}, moves=${f.updates}, creates=${f.creates}`);
    assert.equal(disk.port, f.udp[1]);
    if (condition === 'network outage' || condition === 'raw UDP') {
      assert.equal(disk.host, voiceHostOf(previous));
      assert.equal(await f.reach(previous.address), condition === 'raw UDP' ? 'B' : 'A');
    } else {
      assert.equal(disk.host, '', 'confirmed conflicting route must clear the old managed host');
      assert.equal(state.address, null);
      assert.equal(state.state, 'problem');
    }
    assert.equal(f.updates, ['invalid after move', 'raw UDP'].includes(condition) ? 1 : 0);
    f.down = false; delete f.update; f.rows = [valid];
    await m.close();
    const reopened = await f.personal(), healthy = await reopened.voiceEndpoint(server.id, f.udp[1]);
    assert.equal(await f.reach(healthy.address), 'B');
    assert.equal(f.creates, 1);
  });
}
for (const kind of ['voice', 'bedrock']) {
  for (const stage of ['create', 'move']) {
    test(`${kind} confirms a unique route even when another matching row appears after ${stage}`, bounded, async t => {
      const f = await rig(t), m = await f.personal();
      const enable = port => kind === 'voice' ? m.voiceEndpoint(f.world.id, port) : m.enableBedrock(f.world, port);
      if (stage === 'move') await enable(f.udp[0]);
      const duplicate = async () => {
        const other = structuredClone(f.rows[0]);
        other.id = randomUUID(); move(other, f.udp[0]);
        f.rows.push(other);
      };
      if (stage === 'create') f.created = duplicate;
      else f.update = duplicate;
      const result = await enable(f.udp[1]).catch(error => error);
      assert.equal(f.rows.length, 2);
      if (kind === 'voice') assert.equal(result.code, 'UDP_TUNNEL_UNAVAILABLE');
      else assert.equal(result.state, 'error');
      assert.ok(!result.address);
      f.rows.pop();
      const ready = await enable(f.udp[1]);
      assert.equal(await f.reach(ready.address), 'B');
      assert.equal(f.creates, 1);
    });
  }
}

test('Removing voice cannot delete a same-named Bedrock route', bounded, async t => {
  const f = await rig(t), m = await f.personal();
  await m.voiceEndpoint(f.world.id, f.udp[0]);
  const bedrock = await m.enableBedrock(f.world, f.udp[1]);
  f.rows[1].name = f.rows[0].name;
  await m.removeVoice(f.world.id);
  assert.deepEqual(f.rows.map(host), [bedrock.address]);
  assert.equal(await f.reach(bedrock.address), 'B');
});

for (const kind of ['voice', 'bedrock']) {
  test(`${kind} does not treat a partial list as proof of removal`, bounded, async t => {
    const f = await rig(t), m = await f.personal(), w = f.world;
    if (kind === 'voice') await m.voiceEndpoint(w.id, f.udp[0]);
    else await m.enableBedrock(w, f.udp[0]);
    f.once = [{}];
    await assert.rejects(kind === 'voice' ? m.removeVoice(w.id) : m.disableBedrock(w.id), /unexpected/i);
    assert.equal(f.rows.length, 1);
    await m.close();
    const reopened = await f.personal();
    await reopened.releaseOrphans([w.id]);
    assert.equal(f.rows.length, 0);
  });
}

// Delayed reads, unlike an already-sent write, need not hold Quit or Stop.
const finishedBeforeReply = async (closing, gate) => {
  let timer;
  try {
    return await Promise.race([closing.then(() => true), new Promise(resolve => { timer = setTimeout(() => resolve(false), 1000); })]);
  } finally { clearTimeout(timer); gate.resume(); }
};

for (const kind of ['voice', 'bedrock']) {
  for (const action of ['enable', 'remove']) {
    test(`Close during ${kind} ${action}: do not wait for an old list or let it issue a later mutation`, bounded, async t => {
      const f = await rig(t), m = await f.personal(), w = f.world;
      const enable = port => kind === 'voice' ? m.voiceEndpoint(w.id, port) : m.enableBedrock(w, port);
      const initial = await enable(f.udp[0]);
      const gate = hold(f, 'list');
      const request = action === 'enable' ? enable(f.udp[1]) : kind === 'voice' ? m.removeVoice(w.id) : m.disableBedrock(w.id);
      const done = request.catch(error => error);
      await gate.entered;
      const closed = m.close();
      const early = await finishedBeforeReply(closed, gate);
      await closed;
      const stale = await done;
      assert.ok(early, 'read-only provider work blocked Quit');
      assert.ok(!stale?.address);
      assert.equal(f.updates, 0);
      assert.equal(await f.reach(initial.address), 'A');
      const next = await f.personal();
      await next.releaseOrphans([w.id]);
      assert.equal(f.rows.length, action === 'enable' ? 1 : 0, 'honour an interrupted removal on reopen');
    });
  }
}

for (const stage of ['list', 'launch', 'final list']) {
  test(`Group Stop cancels a pending ${stage} without waiting for the provider`, bounded, async t => {
    const f = await rig(t), g = f.group('owner');
    const { record, key } = await g.provision(f.tcp[0]);
    const gate = hold(f, stage === 'launch' ? 'launch' : 'list');
    if (stage === 'final list') {
      const last = f.list;
      delete f.list;
      f.launch = async () => { delete f.launch; f.list = last; };
    }
    // The final confirmation applies after a handoff, not the unchanged Java-only fast path.
    const port = stage === 'final list' ? f.tcp[1] : f.tcp[0];
    const starting = g.startHosting(record, key, port).catch(error => error);
    await Promise.race([gate.entered, starting.then(() => assert.fail('startup skipped the pending check'))]);
    const stopping = g.stopHosting();
    const early = await finishedBeforeReply(stopping, gate);
    await stopping;
    assert.ok(early, 'Stop waited for an obsolete validation or launch');
    assert.ok(await starting instanceof Error);
    assert.equal(g.hosting, false);
    assert.equal(await g.read(), null);
    await g.startHosting(record, key, f.tcp[1]);
    assert.equal(await f.reach(record.address), 'B');
    assert.equal(f.creates, 1);
  });
}

for (const kind of ['voice', 'bedrock']) {
  test(`A late ${kind} Off on a closed instance cannot mark the reopened route for deletion`, bounded, async t => {
    const f = await rig(t), m = await f.personal(), w = f.world;
    await m.close();
    const current = await f.personal();
    const active = kind === 'voice' ? await current.voiceEndpoint(w.id, f.udp[1]) : await current.enableBedrock(w, f.udp[1]);
    await assert.rejects(kind === 'voice' ? m.removeVoice(w.id) : m.disableBedrock(w.id), /closed/);
    assert.deepEqual(await current.releaseOrphans([w.id]), []);
    assert.equal(await f.reach(active.address), 'B');
  });
}

test('Unchanged Java-only group start keeps the one-list fast path', bounded, async t => {
  const f = await rig(t), g = f.group('owner');
  const { record, key } = await g.provision(f.tcp[0]);
  const before = f.lists;
  await g.startHosting(record, key, f.tcp[0]);
  assert.equal(f.lists - before, 1);
  assert.equal(await f.reach(record.address), 'A');
});
