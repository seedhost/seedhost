// Start on a port something else holds: the world moves to a free port by itself and says who had the old one.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import path from 'node:path';
import { SeedHostApplication } from '../dist/src/core/application.js';
import { createIdentity } from '../dist/src/core/peer-transport.js';

const FAKE = path.resolve('tools/fake-java-server.mjs');
async function listen(t) {
  const server = createServer();
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen({ port: 0, host: '127.0.0.1', exclusive: true }, resolve); });
  const close = () => server.listening ? new Promise(resolve => server.close(resolve)) : undefined;
  t.after(close);
  return { port: server.address().port, close };
}
async function freePort() {
  const server = createServer();
  await new Promise(resolve => server.listen({ port: 0, host: '127.0.0.1' }, resolve));
  const { port } = server.address();
  await new Promise(resolve => server.close(resolve));
  return port;
}
async function fixture(t, properties, ports = []) {
  const root = await mkdtemp(path.join(process.env.TMPDIR, 'seedhost-port-move-')), source = path.join(root, 'source');
  await mkdir(path.join(source, 'world'), { recursive: true });
  await writeFile(path.join(source, 'eula.txt'), 'eula=true\n');
  await writeFile(path.join(source, 'world', 'session.lock'), 'x');
  await writeFile(path.join(source, 'server.properties'), properties);
  const f = { events: [], asked: [], order: [] };
  f.app = new SeedHostApplication(path.join(root, 'profile'), await createIdentity(), {
    chooseServerPort: async (id, occupied) => { f.asked.push([...occupied]); return ports[f.asked.length - 1] ?? freePort(); },
    onServerPortMoved: info => f.order.push(['moved', info]),
    onServerSpawned: info => f.order.push(['spawned', info]),
  });
  t.after(async () => { await f.app.close(); await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  await f.app.open();
  await f.app.importExisting(source, true);
  await f.app.saveProfile({ executable: process.execPath, args: [FAKE, '--lifetime-ms=60000'] });
  f.app.onEvent(event => { if (event.type === 'port-moved') f.events.push(event); });
  f.server = (await f.app.getState()).server;
  f.properties = () => readFile(path.join(f.server.serverDir, 'server.properties'), 'utf8');
  return f;
}

test('a busy port: the server starts on a free one, keeps its other settings and says who had the port', async t => {
  const busy = await listen(t), alsoBusy = await listen(t), free = await freePort();
  const f = await fixture(t, `motd=My world\nserver-ip=127.0.0.1\nserver-port=${busy.port}\nmax-players=7\n`, [alsoBusy.port, free]);
  await f.app.startServer(true);
  const { server } = await f.app.getState();
  assert.equal(server.state, 'running');
  assert.equal(server.playerPort, free);
  assert.equal(await f.properties(), `motd=My world\nserver-ip=127.0.0.1\nserver-port=${free}\nmax-players=7\n`);
  assert.ok(f.asked[0].includes(busy.port), 'the busy port is never offered again');
  assert.ok(f.asked[1].includes(alsoBusy.port), 'nor is a candidate that turned out to be busy');
  const [event] = f.events;
  assert.equal(f.events.length, 1);
  assert.deepEqual({ ...event, holder: undefined }, { type: 'port-moved', serverId: server.id, from: busy.port, to: free, holder: undefined });
  if (['win32', 'linux'].includes(process.platform)) assert.ok(event.holder.length > 0);
  assert.deepEqual(f.order.map(([what]) => what), ['moved', 'spawned'], 'the public address hears of the new port before the launch');
  assert.deepEqual(f.order[0][1], { id: server.id, playerPort: free });
  assert.equal(f.order[1][1].playerPort, free);
  await f.app.stopServer();
  await f.app.startServer(true);
  assert.equal((await f.app.getState()).server.playerPort, free, 'the world keeps its new port');
  assert.equal(f.events.length, 1);
  await f.app.stopServer();
});

test('a free port is never changed', async t => {
  const port = await freePort(), f = await fixture(t, `server-ip=127.0.0.1\nserver-port=${port}\n`);
  await f.app.startServer(true);
  assert.deepEqual([(await f.app.getState()).server.playerPort, f.asked.length, f.events.length], [port, 0, 0]);
  await f.app.stopServer();
});

test('a port that frees up within a moment is kept', async t => {
  const busy = await listen(t), f = await fixture(t, `server-ip=127.0.0.1\nserver-port=${busy.port}\n`);
  const started = f.app.startServer(true);
  setTimeout(() => void busy.close(), 700);
  await started;
  assert.deepEqual([(await f.app.getState()).server.playerPort, f.events.length], [busy.port, 0]);
  await f.app.stopServer();
});

test('the same world already running outside the app is never started a second time on another port', { skip: !['win32', 'linux'].includes(process.platform) }, async t => {
  const port = await freePort(), f = await fixture(t, `server-ip=127.0.0.1\nserver-port=${port}\n`);
  // Minecraft's own evidence: Windows locks the world's session.lock, Linux shows the server's working folder.
  const helpers = [], run = async (command, args, options) => { const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'inherit'], ...options }); helpers.push(child); await once(child.stdout, 'data'); };
  try {
    await run(process.execPath, ['-e', `require('net').createServer().listen(${port},'127.0.0.1',()=>console.log('up'))`], { cwd: f.server.serverDir });
    if (process.platform === 'win32') {
      const file = path.join(f.server.serverDir, 'world', 'session.lock');
      await run('powershell', ['-NoProfile', '-Command', `$f=[IO.File]::Open('${file}','Open','ReadWrite','ReadWrite');$f.Lock(0,1);'locked';Start-Sleep 60`], {});
    }
    await assert.rejects(f.app.startServer(true), /already be running/i);
    const { server } = await f.app.getState();
    assert.deepEqual([server.state, server.ownership.state, server.playerPort, f.events.length], ['offline', 'owned', port, 0]);
  } finally {
    for (const child of helpers) if (child.exitCode === null) { const exited = once(child, 'exit'); child.kill(); await exited; }
  }
});

test('a world without a server.properties of its own gets one with the free port', async t => {
  const free = await freePort(), f = await fixture(t, 'server-port=25565\n', [free]);
  await rm(path.join(f.server.serverDir, 'server.properties'));
  // Stand in for a busy default port without touching the real one.
  f.app.busyPort = async () => ({ port: 25565, holder: null });
  await f.app.moveOffBusyPort((await f.app.getState()).server);
  assert.equal(await f.properties(), `server-port=${free}\n`);
});

test('an address this PC does not have is still refused, not moved', async t => {
  const f = await fixture(t, `server-ip=192.0.2.77\nserver-port=${await freePort()}\n`);
  await assert.rejects(f.app.startServer(true), /doesn’t have the address 192\.0\.2\.77/);
  assert.deepEqual([f.asked.length, f.events.length], [0, 0]);
});

test('cancelling launch approval leaves a busy port unchanged', async t => {
  const busy = await listen(t), f = await fixture(t, `server-ip=127.0.0.1\nserver-port=${busy.port}\n`);
  await f.app.startServerWithApproval(async () => false);
  assert.equal((await f.app.getState()).server.playerPort, busy.port);
  assert.equal(f.events.length, 0);
});

for (const occupied of [true, false]) test(
  `duplicate and escaped level-name: a held map cannot start on a ${occupied ? 'busy' : 'free'} port`,
  { skip: !['win32', 'linux'].includes(process.platform) },
  async (t) => {
    const port = occupied ? (await listen(t)).port : await freePort();
    const props = `server-ip=127.0.0.1\nserver-port=${port}\nlevel-name=old\nlevel\\u002dname: Main\\ World\n`;
    const f = await fixture(t, props);
    const folder = path.join(f.server.serverDir, 'Main World'),
      file = path.join(folder, 'session.lock');
    await mkdir(folder);
    await writeFile(file, 'lock');
    const hold =
      process.platform === 'linux'
        ? spawn('flock', ['-x', file, 'sh', '-c', 'echo locked; read end'], { stdio: ['pipe', 'pipe', 'inherit'] })
        : spawn(
            'powershell',
            [
              '-NoProfile',
              '-Command',
              `$ErrorActionPreference='Stop';$f=[IO.File]::Open('${file.replaceAll("'", "''")}','Open','ReadWrite','ReadWrite');$f.Lock(0,1);'locked';[Console]::ReadLine();$f.Close()`,
            ],
            { stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true },
          );
    try {
      const [ready] = await once(hold.stdout, 'data');
      assert.match(ready.toString(), /locked/);
      await assert.rejects(f.app.startServer(true), /already be running/);
      assert.equal(await f.properties(), props);
      assert.deepEqual(f.events, []);
    } finally {
      if (hold.exitCode === null) {
        const exit = once(hold, 'exit');
        hold.stdin.end('\r\n');
        await exit;
      }
    }
  },
);

test('port edited during final Start checks cannot launch under the previous routing approval', async t => {
  const held = await listen(t);
  const first = await freePort();
  const second = held.port;
  await held.close();
  const f = await fixture(t, `server-ip=127.0.0.1\nserver-port=${first}\n`);
  const checks = [];
  f.app.options.beforeServerStart = async ({ playerPort }) => {
    checks.push(playerPort);
    if (checks.length === 2) {
      await writeFile(path.join(f.server.serverDir, 'server.properties'), `server-ip=127.0.0.1\nserver-port=${second}\n`);
    }
  };
  try {
    await assert.rejects(f.app.startServer(true), /port.*changed/i);
    assert.deepEqual(checks, [first, first]);
    assert.deepEqual(f.order, []);
    const stopped = (await f.app.getState()).server;
    assert.equal(stopped.processAlive, false);
    assert.equal(stopped.ownership.state, 'owned');
    assert.equal(stopped.playerPort, second);
    await f.app.startServer(true);
    assert.equal(f.order.at(-1)[0], 'spawned');
    assert.equal(f.order.at(-1)[1].playerPort, second);
    assert.deepEqual(checks.slice(-2), [second, second]);
  } finally { if ((await f.app.getState()).server.processAlive) await f.app.stopServer(); }
});
