import test from 'node:test';
import assert from 'node:assert/strict';
import { once, EventEmitter } from 'node:events';
import net from 'node:net';
import os from 'node:os';
import { syncBuiltinESMExports } from 'node:module';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { MinecraftPortBusy, minecraftPortFree, preflightMinecraftPort } from '../dist/src/core/port-preflight.js';

async function setup(t, scope = '127.0.0.1') {
  const root = await mkdtemp(path.join(process.env.TMPDIR, 'r3a2-port-'));
  const file = path.join(root, 'server.properties');
  const listener = net.createServer();
  listener.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const { port } = listener.address();
  const original = `server-ip=${scope}\nserver-port=${port}\n`;
  await writeFile(file, original);
  t.after(async () => {
    if (listener.listening) await new Promise(r => listener.close(r));
    assert.equal(await readFile(file, 'utf8'), original);
    await rm(root, {recursive: true, force: true});
  });
  return { root, port, listener };
}

// Synthetic failures only. Never send an invalid host to DNS or bind a real non-loopback interface.
async function simulate(fn, exercise) {
  const create = net.createServer, interfaces = os.networkInterfaces;
  try {
    os.networkInterfaces = () => ({ fixture: [{ address: '127.0.0.1' }, { address: '127.0.0.2' }] });
    net.createServer = () => {
      const socket = new EventEmitter();
      socket.listen = ({host}, ready) => fn(host, ready, code => socket.emit('error', Object.assign(new Error('simulated ' + code), { code })));
      socket.close = done => done();
      return socket;
    };
    syncBuiltinESMExports();
    await exercise();
  } finally {
    net.createServer = create; os.networkInterfaces = interfaces; syncBuiltinESMExports();
  }
}

for (const code of ['ENOTFOUND', 'EAI_AGAIN', 'EMFILE', 'EADDRNOTAVAIL']) {
  test(`a ${code} bind failure is not a busy-port recovery opportunity`, async t => {
    const { root, port } = await setup(t);
    await simulate((_host, _ok, fail) => fail(code), async () => {
      await assert.rejects(minecraftPortFree(root, port), error => {
        assert.ok(!(error instanceof MinecraftPortBusy));
        assert.equal(error.cause?.code, code);
        assert.doesNotMatch(error.message, /another program|moves this world/i);
        return true;
      });
    });
  });
}

test('wait for every bind check; an actual interface failure outranks a transient collision', async t => {
  const { root } = await setup(t, '');
  let settled = false;
  await simulate((host, ready, fail) => {
    if (host === '0.0.0.0') ready();
    else if (host === '127.0.0.1') fail('EADDRINUSE');
    else setImmediate(() => { settled = true; fail('EMFILE'); });
  }, async () => {
    const err = await preflightMinecraftPort(root).catch(e => e);
    assert.equal(settled, true);
    assert.ok(!(err instanceof MinecraftPortBusy));
    assert.equal(err.cause.code, 'EMFILE');
  });
});

test('a genuine loopback listener is busy until released; an approval mismatch still refuses', async t => {
  const { root, listener, port } = await setup(t);
  await assert.rejects(preflightMinecraftPort(root), e => e instanceof MinecraftPortBusy && e.port === port);
  assert.equal(await minecraftPortFree(root, port), false);
  assert.equal(listener.listening, true);
  await new Promise(r => listener.close(r));
  assert.equal(await minecraftPortFree(root, port), true);
  await assert.rejects(preflightMinecraftPort(root, undefined, port === 65535 ? 65534 : port + 1), /changed during startup/i);
  await preflightMinecraftPort(root, undefined, port);
});
