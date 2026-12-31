import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { ServerProcess } from '../dist/src/core/launcher.js';

// Only a short-lived local Node child. All paths, messages and commands are synthetic.
async function child(t, options = {}, profile = {}) {
  const cwd = await mkdtemp(path.join(process.env.TMPDIR, 'r3a2-launch-'));
  const code = `
    const cfg = JSON.parse(process.argv[1]);
    const write = (text, stream = 'stdout') => process[stream].write(text + '\\n');
    const life = setTimeout(() => process.exit(7), 5500);
    let count = 0;
    require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
      if (line !== 'stop') return;
      write('stop #' + (++count));
      for (const message of cfg.stop || []) write(message, cfg.stream);
      if (cfg.drop && count === 1) return;
      if (count === 1 || cfg.drop) setTimeout(() => {
        clearTimeout(life);
        process.stdin.destroy();
        process.exitCode = cfg.code || 0;
      }, cfg.delay || 0);
    });
    for (const message of cfg.noise || []) write(message);
    if (cfg.bind) {
      write('**** FAILED TO BIND TO PORT!', 'stderr');
      clearTimeout(life); process.stdin.destroy();
    } else {
      setTimeout(() => {
        write(cfg.ready || 'Done (1.0s)!', cfg.readyStream);
        if (cfg.exitAfterReady) { clearTimeout(life); process.stdin.destroy(); }
      }, cfg.startDelay || 0);
    }
  `;
  const server = new ServerProcess({ executable: process.execPath, cwd, args: ['-e', code, JSON.stringify(options)],
    startTimeoutMs: 8000, stopTimeoutMs: 1800, ...profile });
  const lines = [], states = [];
  server.on('line', line => lines.push(line));
  server.on('state', state => states.push(state));
  t.after(async () => {
    if (server.state === 'running') await server.stop().catch(() => {});
    await server.whenClosed();
    await rm(cwd, { recursive: true, force: true, maxRetries: 5 });
  });
  return { server, lines, states };
}

for (const [kind, message] of [
  ['chat', '[12:34:00] [Server thread/INFO]: <Alex> Error: Exception stopping the server'],
  ['system chat', '[12:34:00] [Server thread/INFO]: System chat: Exception stopping the server'],
  ['player quoting a logger', '[12:34:00 INFO]: <A> [Server thread/ERROR]: Exception stopping the server'],
]) test(`${kind} is not proof of failed shutdown`, async t => {
  const { server, states } = await child(t, { stop: [message, '[12:34:01] [Server thread/INFO]: Saving worlds'] });
  await server.start();
  await server.stop();
  assert.deepEqual(states, ['starting', 'running', 'stopping', 'offline']);
});

for (const [kind, message] of [
  ['vanilla', '[Server thread/ERROR]: Exception stopping the server'],
  ['legacy', '2013-05-01 12:34:00 [SEVERE] Exception stopping the server'],
  ['colour', '\x1b[31m[12:34:00 ERROR]: Exception stopping the server\x1b[m'],
  ['Forge', '[12:34:00] [Server thread/ERROR] [minecraft/MinecraftServer]: Exception stopping the server'],
]) test(`${kind} shutdown failure defeats a zero exit without a false offline transition`, async t => {
  const { server, states, lines } = await child(t, { stream: 'stderr', stop: [message] });
  await server.start();
  await assert.rejects(server.stop(), /Exception stopping the server.*unconfirmed/i);
  assert.deepEqual(states, ['starting', 'running', 'stopping', 'failed']);
  assert.ok(lines.includes(message), 'displayed log is not rewritten');
});

for (const [kind, progress] of [
  ['vanilla', '[12:34:00] [Server thread/INFO]: Saving worlds'],
  ['Forge', '[12:34:00] [Server thread/INFO] [minecraft/MinecraftServer]: Saving players'],
  ['legacy', '2013-05-01 12:34:00 [INFO] Saving chunks for level \'春の湖\'/Overworld'],
  ['colour', '\x1b[32m[12:34:00 INFO]: \x1b[0mSaving chunks for level \'Łódź\'/Overworld'],
]) test(`${kind} save progress earns one bounded wait and no repeated stop`, async t => {
  const { server, lines } = await child(t, { stop: [progress], delay: 510 }, { stopTimeoutMs: 350 });
  await server.start();
  await Promise.all([server.stop(), server.stop()]);
  assert.deepEqual(lines.filter(l => l.startsWith('stop #')), ['stop #1']);
  assert.equal(server.pid, undefined);
  assert.equal(server.state, 'offline');
});

for (const [kind, ready] of [
  ['Forge', '[12:34:00] [Server thread/INFO] [minecraft/DedicatedServer]: Done (2,4s)! For help, type "help"'],
  ['terminal', '\x1b[32m[12:34:00 INFO]: Done (0.6s)!\x1b[m'],
  ['legacy', '2013-05-01 12:34:00 [INFO] Done (0.5s)!'],
]) test(`wait for ${kind} readiness instead of a quoted Done marker`, async t => {
  const noise = ['[12:30:00] [Server thread/INFO]: <Alex> Done (4s)!', '[12:30:01 INFO]: [Maps] Loading translations: Done (0.1s)'];
  const { server, lines } = await child(t, { noise, ready, readyStream: kind === 'legacy' ? 'stderr' : 'stdout', startDelay: 80 });
  await server.start();
  assert.ok(lines.includes(ready), `premature readiness: ${JSON.stringify(lines)}`);
  await server.stop();
});

test('a quoted Done before a bind refusal must not produce a successful Start', async t => {
  const { server, states } = await child(t, { bind: true, noise: ['[12:30:00] [Server thread/INFO]: Loading map: Done (0.02s)'] });
  await assert.rejects(server.start(), /port is unavailable/i);
  assert.deepEqual(states, ['starting', 'failed']);
});

test('caller-supplied readiness strings remain literal and are snapshotted', async t => {
  const readyPatterns = ['服务就绪'];
  const { server, lines } = await child(t, { noise: ['尚未就绪'], ready: '进度：服务就绪', startDelay: 90 }, { readyPatterns });
  readyPatterns[0] = '尚未就绪';
  await server.start();
  assert.ok(lines.includes('进度：服务就绪'));
  await server.stop();
});

test('an empty alternative cannot turn the first progress line into a ready server', () => {
  const base = { executable: process.execPath, args: [], cwd: process.env.TMPDIR };
  for (const readyPatterns of [['Done (', ''], [null], 'Ready']) {
    assert.throws(() => new ServerProcess({ ...base, readyPatterns }), /readyPatterns/);
  }
});

test('nonstandard launch wrappers retain literal readiness and shutdown diagnostics', async t => {
  const { server } = await child(t, { ready: 'Wrapper | [DedicatedServer]: Done (1,2s)!',
    stop: ['Wrapper | [DedicatedServer]: Exception stopping the server'] }, { startTimeoutMs: 8000 });
  await server.start();
  await assert.rejects(server.stop(), /Exception stopping the server/);
});

test('legacy stderr must not override a configured custom stdout marker', async t => {
  const { server } = await child(t, { ready: '2013-05-01 12:34:00 [INFO] Done (1.0s)!', readyStream: 'stderr', exitAfterReady: true }, { readyPattern: 'Custom ready' });
  await assert.rejects(server.start(), /before stdout readiness/i);
});

test('a graceful Stop during startup must not be cut off by the stale readiness deadline', async t => {
  // No PID is exposed: this stand-in never runs the platform tree-termination helper.
  const cp = (await import('node:child_process')).default;
  const { syncBuiltinESMExports } = await import('node:module');
  const { PassThrough } = await import('node:stream');
  const { EventEmitter } = await import('node:events');
  const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(),
    stdin: new PassThrough(), exitCode: null, signalCode: null });
  const spawn = cp.spawn;
  try {
    cp.spawn = () => child;
    syncBuiltinESMExports();
    const server = new ServerProcess({ executable: 'fixture', args: [], cwd: process.env.TMPDIR,
      startTimeoutMs: 60, stopTimeoutMs: 1000 });
    const starting = server.start().then(() => 'ready', e => e.message);
    const stopping = server.stop();
    child.stdout.write('[Server thread/INFO]: Saving worlds\n');
    await new Promise(resolve => setTimeout(resolve, 110));
    const whileSaving = server.state;
    child.exitCode = 0;
    child.emit('exit', 0, null);
    child.emit('close', 0, null);
    await stopping;
    assert.equal(whileSaving, 'stopping');
    assert.match(await starting, /before stdout readiness|cancelled/i);
  } finally { cp.spawn = spawn; syncBuiltinESMExports(); }
});

for (const [kind, message] of [
  ['player', '[12:34:00] [Server thread/WARN]: Failed to save player data for Alex'],
  ['chunk', '[12:34:01] [IO-Worker-2/ERROR]: Failed to save chunk 42,-11'],
  ['dimension', '[12:34:00] [Server thread/ERROR] [minecraft/MinecraftServer]: Failed to save data for chunk [12, 31] in dimension minecraft:overworld'],
]) test(`an explicit ${kind} write error during Stop defeats a zero exit`, async t => {
  const { server, states } = await child(t, { stop: ['Saving worlds', message, 'All dimensions are saved'] });
  await server.start();
  await assert.rejects(server.stop(), /save.*unconfirmed/i);
  assert.deepEqual(states, ['starting', 'running', 'stopping', 'failed']);
});

test('a chat quote, plugin warning or unrelated player file message is not a world save failure', async t => {
  const { server } = await child(t, { stop: [
    '[12:34:00] [Server thread/INFO]: <Alex> Failed to save player data for Ada',
    '[12:34:00] [Server thread/WARN]: [ChatLogger] Failed to save chunk of chat history',
    '[12:34:00] [Server thread/WARN]: Failed to save plugin data',
    '[12:34:00] [Server thread/INFO]: Saving players',
  ] });
  await server.start();
  await server.stop();
  assert.equal(server.state, 'offline');
});

test('a nonstandard thread quoting an error in chat cannot spoil a clean Stop', async t => {
  const { server } = await child(t, { stop: ['[12:00:10] [Async Chat Thread - #1/INFO]: <Alex> Error: Exception stopping the server'] });
  await server.start();
  await server.stop();
  assert.equal(server.state, 'offline');
});

test('an asynchronous chat logger cannot prove the server is ready', async t => {
  const { server, states } = await child(t, { bind: true, noise: ['[12:00:10] [Async Chat Thread - #1/INFO]: <Alex> Done (0.1s)!'] });
  await assert.rejects(server.start(), /port is unavailable/i);
  assert.deepEqual(states, ['starting', 'failed']);
});

test('overlapping waits share a single grace message and a single deadline per launch', async t => {
  const { server, lines } = await child(t, { stop: ['Saving worlds'], delay: 780 }, { stopTimeoutMs: 550 });
  for (let cycle = 1; cycle <= 2; cycle++) {
    await server.start();
    await Promise.all(Array.from({ length: 10 }, () => server.stop()));
    assert.equal(lines.filter(line => line === 'stop #1').length, cycle);
    assert.equal(lines.filter(line => line.includes('still saving')).length, cycle);
    assert.equal(server.state, 'offline');
  }
});

test('a later Stop must not restart the wait and report a clean save after the original deadline', async t => {
  const { server, lines } = await child(t, { delay: 640 }, { stopTimeoutMs: 430 });
  await server.start();
  const first = server.stop().then(() => 'success', e => e.message);
  await new Promise(resolve => setTimeout(resolve, 330));
  const second = server.stop().then(() => 'success', e => e.message);
  const results = await Promise.all([first, second]);
  await server.whenClosed();
  assert.match(results[0], /timed out/);
  assert.match(results[1], /timed out/);
  assert.deepEqual(lines.filter(l => l.startsWith('stop #')), ['stop #1']);
});

test('a quoted save cannot suppress the sole retry of a dropped Stop', async t => {
  const { server, lines } = await child(t, {
    stop: ['[12:34:00] [Server thread/INFO]: <Alex> Stopping server', '[12:34:00 INFO]: <Alex> Saving worlds'], drop: true,
  }, { stopTimeoutMs: 15000 });
  await server.start();
  // Change just this launch's retry interval. The actual child must read both commands.
  const timer = globalThis.setTimeout;
  const clock = t.mock.method(globalThis, 'setTimeout', (fn, ms, ...args) => timer(fn, ms === 10000 ? 200 : ms, ...args));
  try { await Promise.all([server.stop(), server.stop(), server.stop()]); } finally { clock.mock.restore(); }
  assert.deepEqual(lines.filter(l => l.startsWith('stop #')), ['stop #1', 'stop #2']);
});

test('Forge acknowledges Stop once even if saving takes longer than the retry interval', async t => {
  const { server, lines } = await child(t, { delay: 480,
    stop: ['[12:34:00] [Server thread/INFO] [minecraft/MinecraftServer]: Stopping server'],
  }, { stopTimeoutMs: 15000 });
  await server.start();
  const timer = globalThis.setTimeout;
  const clock = t.mock.method(globalThis, 'setTimeout', (fn, ms, ...args) => timer(fn, ms === 10000 ? 180 : ms, ...args));
  try { await Promise.all([server.stop(), server.stop()]); } finally { clock.mock.restore(); }
  assert.deepEqual(lines.filter(l => l.startsWith('stop #')), ['stop #1']);
});

for (const mode of ['mixed', 'split emoji', 'legacy bytes']) {
  test(`non-English logs respect the emitted UTF-8 budget without corrupting the next record: ${mode}`, async t => {
    const cwd = await mkdtemp(path.join(process.env.TMPDIR, 'r3a2-utf8-'));
    t.after(() => rm(cwd, {recursive: true, force: true, maxRetries: 4}));
    const code = `
      const out = process.stdout;
      const mode = process.argv[1];
      if (mode === 'mixed') out.write('x'.repeat(32767) + '雪');
      if (mode === 'split emoji') out.write('x'.repeat(32765) + '🌐');
      if (mode === 'legacy bytes') out.write(Buffer.alloc(24000, 0xff));
      out.write('\\r');
      const tail = Buffer.from('\\n[12:30:00 INFO]: Łódź 雪🌐\\rDone (0,4s)!\\r\\n');
      const cut = tail.indexOf(Buffer.from('雪')) + 1;
      out.write(tail.subarray(0, cut));
      setTimeout(() => out.write(tail.subarray(cut)), 35);
      const deadline = setTimeout(() => process.exit(2), 4000);
      process.stdin.on('data', b => {if (b.toString().includes('stop')) {clearTimeout(deadline);process.stdin.destroy()}});
    `;
    const server = new ServerProcess({ cwd, executable: process.execPath, args: ['-e',code,mode] });
    const lines = [];
    server.on('line', line => lines.push(line));
    await server.start(); await server.stop();
    assert.deepEqual(lines.slice(1), ['[12:30:00 INFO]: Łódź 雪🌐', 'Done (0,4s)!']);
    const bytes = Buffer.byteLength(lines[0]);
    assert.ok(bytes <= 32768, `emitted ${bytes} bytes`);
    if (mode !== 'legacy bytes') assert.equal(lines[0].includes('\ufffd'), false);
  });
}
