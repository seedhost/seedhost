import test from 'node:test';
import assert from 'node:assert/strict';
import { randomInt } from 'node:crypto';
import { RustWebRconClient } from '../dist/src/core/rust-rcon.js';

// Memory-only socket. A peer can close now while the transport delivers its close event later.
class Wire {
  readyState = 0;
  listeners = new Map();
  sent = [];
  addEventListener(kind, fn) {
    if (!this.listeners.has(kind)) this.listeners.set(kind, new Set());
    this.listeners.get(kind).add(fn);
  }
  removeEventListener(kind, fn) { this.listeners.get(kind)?.delete(fn); }
  fire(kind, data = {}) { for (const fn of [...(this.listeners.get(kind) ?? [])]) fn(data); }
  open() { this.readyState = 1; this.fire('open'); }
  close() { this.readyState = 3; }
  drop() { this.close(); this.fire('close'); }
  send(raw) {
    const command = JSON.parse(raw);
    this.sent.push(command);
    this.onSend?.(command);
  }
  packet(body) { this.fire('message', { data: JSON.stringify(body) }); }
  reply(message = 'ok', type = 'Generic') {
    this.packet({ Identifier: this.sent.at(-1).Identifier, Message: message, Type: type });
  }
}
function clientFixture(t, host = '127.0.0.1') {
  const sockets = [], events = [];
  const client = new RustWebRconClient({ host, port: randomInt(49152, 65536), password: 'synthetic',
    connectTimeoutMs: 700, commandTimeoutMs: 700,
    socketFactory: url => { const wire = new Wire(); wire.url = url; sockets.push(wire); return wire; } });
  for (const name of ['connected', 'disconnected', 'error', 'log']) client.on(name, () => events.push(name));
  t.after(() => client.close());
  const connect = async () => {
    const task = client.connect();
    const wire = sockets.at(-1); wire.open(); await task;
    return wire;
  };
  return { client, connect, sockets, events };
}

for (const signal of ['close', 'log', 'error', 'stale reply']) {
  test(`a delayed ${signal} on a previous WebRCON socket cannot affect the next command`, async t => {
    const { client, connect, events } = clientFixture(t);
    const old = await connect();
    const previous = client.command('status');
    old.close();
    const wire = await connect();
    await assert.rejects(previous, /closed/);
    const task = client.command('status');
    if (signal === 'close') old.fire('close');
    if (signal === 'log') old.packet({ Identifier: -1, Message: 'Saving complete' });
    if (signal === 'error') old.fire('error');
    if (signal === 'stale reply') old.packet({ Identifier: wire.sent[0].Identifier, Message: 'old reply' });
    wire.reply('current');
    assert.equal(await task, 'current');
    assert.ok(client.isConnected);
    assert.deepEqual(events, ['connected', 'connected']);
    const pending = client.command('status');
    wire.drop();
    await assert.rejects(pending, /closed/);
    assert.equal(events.at(-1), 'disconnected');
  });
}

test('late open cannot complete a canceled handshake', async t => {
  const { client, sockets, events, connect } = clientFixture(t);
  const first = client.connect();
  client.close();
  sockets[0].open();
  await assert.rejects(first, /closed|cancel/i);
  assert.deepEqual(events, []);
  await connect();
  assert.equal(client.isConnected, true);
});

test('irrelevant JSON and malformed packets cannot acknowledge a pending save or break its socket', async t => {
  const { client, connect } = clientFixture(t);
  const wire = await connect();
  wire.packet(null);
  const pending = client.save();
  wire.packet({ Identifier: wire.sent[0].Identifier });
  wire.reply('saved');
  assert.equal(await pending, 'saved');
});

test('a plugin reload exception is not a successful reload', async t => {
  const { client, connect } = clientFixture(t);
  const wire = await connect();
  const result = client.reloadOxidePlugin('Lights');
  wire.reply('Compilation failed', 'Error');
  await assert.rejects(result, /failed|error/i);
  const next = client.reloadOxidePlugin('Lights');
  wire.reply('reloaded');
  assert.equal(await next, 'reloaded');
});

for (const method of ['setOwner', 'removeOwner', 'setModerator', 'removeModerator']) {
  test(`${method} reports an unconfirmed role save if the control connection drops`, async t => {
    const { client, connect } = clientFixture(t);
    const wire = await connect();
    wire.onSend = command => command.Message === 'server.writecfg' ? wire.drop() : wire.reply('changed');
    await assert.rejects(client[method]('1'.repeat(17)), /save|persist|confirm/i);
    assert.equal(wire.sent.length, 2);
    const next = await connect();
    next.onSend = () => next.reply('ok');
    assert.equal(await client[method]('1'.repeat(17)), 'ok');
    assert.equal(next.sent.at(-1).Message, 'server.writecfg');
  });
}

for (const accepted of [true, false]) {
  test(`quit reports whether send actually succeeded (accepted: ${accepted})`, async t => {
    const { client, connect } = clientFixture(t);
    const wire = await connect();
    wire.onSend = command => {
      if (command.Message === 'server.save') wire.reply('saving');
      else if (accepted) wire.drop();
      else throw Error('Socket cannot send');
    };
    assert.equal(await client.quit(), accepted);
    assert.deepEqual(wire.sent.map(c => c.Message), ['server.save', 'quit']);
  });
}

test('numeric player IDs retain their original digits from playerlist through an admin action', async t => {
  const { client, connect } = clientFixture(t);
  const wire = await connect();
  const id = '1'.repeat(17);
  const task = client.playerList();
  wire.reply(`[{"SteamID":${id},"DisplayName":"Player"}]`);
  const [player] = await task;
  assert.equal(player.steamId, id);
  const sent = client.kick(player.steamId);
  wire.reply('ok');
  await sent;
  assert.ok(wire.sent.at(-1).Message.includes(id));
});

test('the allowed IPv6 loopback host produces a valid WebRCON URL', async t => {
  const { connect } = clientFixture(t, '::1');
  const wire = await connect();
  assert.equal(new URL(wire.url).hostname, '[::1]');
});
