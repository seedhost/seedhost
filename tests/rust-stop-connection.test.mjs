// Stop for a Rust server whose control connection (WebRCON) is down. Windows has no gentle signal: anything sent to the
// process ends it at once, so a running server may only be stopped by telling it to save and quit.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { ServerProcess } from '../dist/src/core/launcher.js';

/** A stand-in that saves only when told to quit, like the real server, and a control connection that can be cut. */
async function rust(t, { ready = true, stopTimeoutMs = 10_000, end = "process.exit(process.platform === 'win32' ? -1 : 0)", saves = true } = {}) {
  assert.ok(process.env.TMPDIR, 'disposable scratch TMPDIR required');
  const dir = await mkdtemp(path.join(process.env.TMPDIR, 'rust-stop-'));
  await writeFile(path.join(dir, 'server.mjs'), `
    import { existsSync, writeFileSync } from 'node:fs';
    console.log('libraries ' + (process.env.LD_LIBRARY_PATH ?? ''));
    ${ready ? "console.log('Server startup complete');" : "console.log('Generating map');"}
    const timer = setInterval(() => {
      if (!existsSync('quit')) return;
      clearInterval(timer);
      writeFileSync('saved', 'yes');
      ${saves ? "console.log('Saving complete');" : ''} console.log('[Raknet] Server Shutting Down (quit)');
      setTimeout(() => ${end}, 50);
    }, 20);
  `);
  const link = { up: true, commands: [], onCommand: () => undefined, sockets: new Set() };
  const socketFactory = () => {
    const listeners = new Map(), fire = (event, value = {}) => { for (const fn of [...(listeners.get(event) ?? [])]) fn(value); };
    let readyState = 0;
    const socket = {
      get readyState() { return readyState; },
      send(raw) {
        const { Identifier, Message } = JSON.parse(raw);
        link.commands.push(Message);
        if (link.onCommand(Message) === false) return;
        if (Message === 'quit') void writeFile(path.join(dir, 'quit'), '');
        queueMicrotask(() => fire('message', { data: JSON.stringify({ Identifier, Message: 'ok', Type: 'Generic' }) }));
      },
      close() { if (readyState === 3) return; readyState = 3; link.sockets.delete(socket); fire('close'); },
      addEventListener(event, fn) { if (!listeners.has(event)) listeners.set(event, new Set()); listeners.get(event).add(fn); },
      removeEventListener(event, fn) { listeners.get(event)?.delete(fn); },
    };
    link.sockets.add(socket);
    setImmediate(() => { if (link.up) { readyState = 1; fire('open'); } else { readyState = 3; fire('error', { message: 'refused' }); } });
    return socket;
  };
  link.cut = () => { link.up = false; for (const socket of [...link.sockets]) socket.close(); };
  const server = new ServerProcess({
    executable: process.execPath, args: ['server.mjs'], cwd: dir, readyPatterns: ['Server startup complete'], startTimeoutMs: 20_000, stopTimeoutMs,
    rustRcon: { port: 28016, password: 'supersecretpass123', pollMs: 25, socketFactory },
  });
  const lines = [];
  server.on('line', line => lines.push(line));
  t.after(async () => { await server.forceStop().catch(() => undefined); await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });
  const until = async (what, check) => { for (let i = 0; i < 400; i++) { if (check()) return; await sleep(25); } assert.fail('never happened: ' + what); };
  return { server, link, lines, until, dir, saved: () => existsSync(path.join(dir, 'saved')) };
}

test('Stop with the control connection down waits for it, then saves', { timeout: 60_000 }, async t => {
  const { server, link, lines, until, saved } = await rust(t);
  await server.start();
  await until('connected', () => server.rcon?.isConnected);
  link.cut();
  const stopping = server.stop();
  stopping.catch(() => undefined);
  await sleep(300);
  assert.notEqual(server.pid, undefined, 'a running server is never killed unsaved');
  assert.ok(lines.some(line => /can’t be told to save yet/.test(line)), 'the console says what Stop is waiting for');
  link.up = true;
  await stopping;
  assert.equal(saved(), true);
  assert.equal(server.state, 'offline');
});

test('a control connection lost in the middle of Stop is picked up again', { timeout: 60_000 }, async t => {
  const { server, link, until, saved } = await rust(t);
  await server.start();
  await until('connected', () => server.rcon?.isConnected);
  link.onCommand = command => { if (command !== 'server.save') return true; link.onCommand = () => true; link.cut(); setTimeout(() => { link.up = true; }, 200); return false; };
  await server.stop();
  assert.equal(saved(), true);
  assert.equal(server.state, 'offline');
});

test('a quit lost together with the connection is sent again', { timeout: 60_000 }, async t => {
  const { server, link, until, saved } = await rust(t);
  await server.start();
  await until('connected', () => server.rcon?.isConnected);
  link.onCommand = command => { if (command !== 'quit') return true; link.onCommand = () => true; link.cut(); setTimeout(() => { link.up = true; }, 200); return false; };
  await server.stop();
  assert.equal(saved(), true);
  assert.equal(server.state, 'offline');
});

test('a server that can’t be reached keeps running, and still saves once it can', { timeout: 60_000 }, async t => {
  const { server, link, until, saved } = await rust(t, { stopTimeoutMs: 400 });
  await server.start();
  await until('connected', () => server.rcon?.isConnected);
  link.cut();
  await assert.rejects(server.stop(), /still running.*save.*Force stop/s);
  assert.notEqual(server.pid, undefined);
  assert.equal(saved(), false);
  link.up = true;
  await until('stopped by itself', () => server.state === 'offline');
  assert.equal(saved(), true);
});

test('Stop sends quit once, however long the server takes to close', { timeout: 60_000 }, async t => {
  const { server, link, until } = await rust(t);
  await server.start();
  await until('connected', () => server.rcon?.isConnected);
  await server.stop();
  assert.deepEqual(link.commands.filter(command => /save|quit/.test(command)), ['server.save', 'quit']);
});

test('a server that never finished starting has nothing to save and stops at once', { timeout: 60_000 }, async t => {
  const { server, link, until } = await rust(t, { ready: false });
  link.up = false;
  const starting = assert.rejects(server.start());
  await until('spawned', () => server.pid !== undefined);
  await server.stop().catch(() => undefined);
  await starting;
  assert.equal(server.pid, undefined);
});

// Linux: after a clean quit the real server ends itself with SIGKILL, and it needs Steam's library from its own folder.
const linux = { skip: process.platform !== 'linux' && 'Linux only', timeout: 60_000 };
test('Linux: a server that saved and then killed itself stopped cleanly', linux, async t => {
  const { server, until, saved } = await rust(t, { end: "process.kill(process.pid, 'SIGKILL')" });
  await server.start();
  await until('connected', () => server.rcon?.isConnected);
  await server.stop();
  assert.equal(saved(), true);
  assert.equal(server.state, 'offline');
});

test('Linux: a server killed without saying it saved did not stop cleanly', linux, async t => {
  const { server, until } = await rust(t, { end: "process.kill(process.pid, 'SIGKILL')", saves: false });
  await server.start();
  await until('connected', () => server.rcon?.isConnected);
  await assert.rejects(server.stop(), /unconfirmed/);
  assert.equal(server.state, 'failed');
});

test('Linux: Rust finds the Steam library it ships with, on a PC without Steam', linux, async t => {
  const { server, lines, until, dir } = await rust(t);
  await server.start();
  await until('said', () => lines.some(line => line.startsWith('libraries ')));
  const folders = lines.find(line => line.startsWith('libraries ')).slice(10).split(':');
  assert.ok(folders.includes(path.join(dir, 'RustDedicated_Data/Plugins/x86_64')));
  await until('connected', () => server.rcon?.isConnected);
  await server.stop();
});
