import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, connect } from 'node:net';
import { once } from 'node:events';
import { CloudAddressRouter, addressLabelFromHost, validAddressLabel } from '../dist/src/cloud/address-router.js';

const varint = v => { const o = []; do { let b = v & 0x7f; v >>>= 7; if (v) b |= 0x80; o.push(b); } while (v); return Buffer.from(o); };
const str = s => { const d = Buffer.from(s, 'utf8'); return Buffer.concat([varint(d.length), d]); };
const packet = (id, body) => { const p = Buffer.concat([varint(id), body]); return Buffer.concat([varint(p.length), p]); };
const handshake = (host, state = 2, port = 25565) => packet(0, Buffer.concat([varint(767), str(host), Buffer.from([port >> 8, port & 255]), varint(state)]));

async function backend(t) {
  const seen = [];
  const server = createServer(sock => {
    let data = Buffer.alloc(0);
    sock.on('data', d => { data = Buffer.concat([data, d]); seen.push(data); sock.write(Buffer.concat([Buffer.from('ECHO:'), d])); });
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => { server.close(); });
  return { port: server.address().port, seen, last: () => seen.at(-1) ?? Buffer.alloc(0) };
}

async function router(t, routes, extra = {}) {
  const r = new CloudAddressRouter({ suffix: 'play.seedhost.org', resolve: async label => routes[label] ?? null, handshakeTimeoutMs: 400, ...extra });
  const ep = await r.listen({ host: '127.0.0.1', port: 0 });
  t.after(() => r.close());
  return { r, port: ep.port };
}

function client(port) {
  const sock = connect(port, '127.0.0.1');
  let got = Buffer.alloc(0);
  sock.on('data', d => { got = Buffer.concat([got, d]); });
  sock.on('error', () => {});
  const closed = once(sock, 'close');
  return { sock, got: () => got, closed, waitFor: async (pred, ms = 2000) => { const end = Date.now() + ms; while (!pred(got) && Date.now() < end) await new Promise(r => setTimeout(r, 10)); return got; } };
}

test('address labels: one DNS label under the suffix, lowercase, trailing dot and Forge markers ignored', () => {
  assert.equal(addressLabelFromHost('Moss-Island.Play.SeedHost.org.', 'play.seedhost.org'), 'moss-island');
  assert.equal(addressLabelFromHost('moss-island.play.seedhost.org\0FML3\0', 'play.seedhost.org'), 'moss-island');
  assert.equal(addressLabelFromHost('moss-island.play.seedhost.org\0FML\0', 'play.seedhost.org'), 'moss-island');
  assert.equal(addressLabelFromHost('a.b.play.seedhost.org', 'play.seedhost.org'), null);
  assert.equal(addressLabelFromHost('play.seedhost.org', 'play.seedhost.org'), null);
  assert.equal(addressLabelFromHost('45.79.22.36', 'play.seedhost.org'), null);
  assert.equal(addressLabelFromHost('moss.evil-play.seedhost.org', 'play.seedhost.org'), null);
  assert.equal(addressLabelFromHost('mossplay.seedhost.org', 'play.seedhost.org'), null);
  for (const ok of ['moss', 'moss-island', 'a1b', 'x'.repeat(32)]) assert.equal(validAddressLabel(ok), true, ok);
  for (const bad of ['ab', '-moss', 'moss-', 'mo--ss', 'Moss', 'x'.repeat(33), 'www', 'admin', 'premium', 'accounts', 'mo_ss', 'mo.ss']) assert.equal(validAddressLabel(bad), false, bad);
});

test('a player is routed by the name they typed, and every byte reaches that group only', async t => {
  const a = await backend(t), b = await backend(t);
  const { port } = await router(t, { 'moss-island': { host: '127.0.0.1', port: a.port }, 'cedar': { host: '127.0.0.1', port: b.port } }, { handshakeTimeoutMs: 5000 });
  const hs = handshake('Moss-Island.play.seedhost.org.');
  const c = client(port);
  // Byte by byte: a slow or fragmented handshake must still route.
  for (const byte of hs) { c.sock.write(Buffer.from([byte])); await new Promise(r => setTimeout(r, 2)); }
  c.sock.write(Buffer.from('LOGIN'));
  await c.waitFor(g => g.includes('LOGIN'));
  assert.ok(Buffer.concat([hs, Buffer.from('LOGIN')]).equals(a.last()), 'backend got the exact handshake and the following bytes');
  assert.equal(b.seen.length, 0);
  assert.ok(c.got().includes('ECHO:'));
  c.sock.destroy();
});

test('unknown names and backends that are down get a Minecraft answer, never a silent hang', async t => {
  const { port } = await router(t, { 'gone': { host: '127.0.0.1', port: 1 } });
  const ping = client(port);
  ping.sock.write(Buffer.concat([handshake('nope.play.seedhost.org', 1), packet(0, Buffer.alloc(0))]));
  const status = await ping.waitFor(g => g.includes('description'));
  assert.match(status.toString('utf8'), /No SeedHost world/);
  ping.sock.destroy();

  const login = client(port);
  login.sock.write(Buffer.concat([handshake('nope.play.seedhost.org', 2), packet(0, str('Steve'))]));
  await login.closed;
  assert.match(login.got().toString('utf8'), /No SeedHost world/);

  const down = client(port);
  down.sock.write(Buffer.concat([handshake('gone.play.seedhost.org', 2), packet(0, str('Steve'))]));
  await down.closed;
  assert.match(down.got().toString('utf8'), /can't be reached/);
});

test('anything that is not a Minecraft handshake, or never finishes one, is closed without touching a backend', async t => {
  const a = await backend(t);
  let resolves = 0;
  const { port } = await router(t, {}, { resolve: async () => { resolves++; return { host: '127.0.0.1', port: a.port }; } });
  const junk = client(port);
  junk.sock.write('GET / HTTP/1.1\r\nHost: moss.play.seedhost.org\r\n\r\n');
  await junk.closed;
  const huge = client(port);
  huge.sock.write(Buffer.concat([varint(5000), Buffer.alloc(3000, 1)]));
  await huge.closed;
  const silent = client(port);
  const started = Date.now();
  await silent.closed;
  assert.ok(Date.now() - started < 3000, 'slow handshake times out');
  assert.equal(resolves, 0);
  assert.equal(a.seen.length, 0);
});

test('connection cap refuses extra players instead of exhausting the server', async t => {
  const { port, r } = await router(t, {}, { maxConnections: 2, handshakeTimeoutMs: 2000 });
  const c1 = client(port), c2 = client(port);
  await new Promise(res => setTimeout(res, 100));
  const c3 = client(port);
  await c3.closed;
  assert.equal(r.connectionCount, 2);
  c1.sock.destroy(); c2.sock.destroy();
});
