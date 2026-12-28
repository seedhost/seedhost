import nodeTest from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import cp from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
let started = [], oneShots = 0;
const spawn = cp.spawn, execFile = cp.execFile;
cp.spawn = (...args) => { const child = spawn(...args); started.push(child); return child; };
cp.execFile = (...args) => { oneShots++; return execFile(...args); };
syncBuiltinESMExports();
const { writeManagedText, readManagedText } = await import('../dist/src/core/server-files.js');
const { warmWindowsServerWriter, closeWindowsServerWriter } = await import('../dist/src/core/windows-server-writer.js');

const test = process.platform === 'win32' ? nodeTest : (name) => nodeTest(name, { skip: 'Windows-only native file lease helper' }, () => {});
async function world(t) {
  const sandbox = await fs.mkdtemp(path.join(process.env.TMPDIR || os.tmpdir(), 'warm-writer-é-'));
  const server = path.join(sandbox, 'managed', 'servers', 'fixture'); await fs.mkdir(server, { recursive: true });
  await fs.writeFile(path.join(server, 'server.properties'), 'pvp=true\n');
  t.after(() => fs.rm(sandbox, { recursive: true, force: true }));
  const save = async (text, hash) => writeManagedText(sandbox, server, 'server.properties', text, hash ?? (await readManagedText(sandbox, server, 'server.properties')).hash);
  return { sandbox, server, file: path.join(server, 'server.properties'), save };
}
async function ready() { closeWindowsServerWriter(); started = []; warmWindowsServerWriter(); await new Promise(done => started[0].stdout.once('data', done)); await new Promise(done => setTimeout(done, 20)); oneShots = 0; }

test('a ready helper saves again and again without starting another program, and quickly', async t => {
  const f = await world(t); await ready();
  await f.save('motd=é one\n');
  const began = performance.now();
  for (let i = 0; i < 5; i++) await f.save(`motd=é ${i}\n`);
  const each = (performance.now() - began) / 5;
  assert.equal(await fs.readFile(f.file, 'utf8'), 'motd=é 4\n');
  assert.equal(started.length, 1); assert.equal(oneShots, 0);
  console.log(`Warm property writes: ${each.toFixed(1)} ms mean`);
  assert.ok(each < 400, `each save took ${Math.round(each)} ms`);
});
test('the ready helper refuses exactly what the one-shot helper refuses, then keeps working', async t => {
  const f = await world(t); await ready();
  await assert.rejects(f.save('pvp=false\n', 'a'.repeat(64)), /changed/i);
  const outside = path.join(f.sandbox, 'outside.txt'); await fs.link(f.file, outside);
  await assert.rejects(f.save('pvp=false\n'), /Hard-linked/i);
  assert.equal(await fs.readFile(outside, 'utf8'), 'pvp=true\n');
  await fs.rm(outside);
  await f.save('pvp=false\n');
  assert.equal(await fs.readFile(f.file, 'utf8'), 'pvp=false\n');
  assert.deepEqual((await fs.readdir(f.server)).filter(name => /edit|transaction/.test(name)), []);
});
test('it holds no folder between saves, and saves queue up in order', async t => {
  const f = await world(t); await ready();
  await f.save('a=1\n');
  await fs.rename(f.server, f.server + '-moved'); await fs.rename(f.server + '-moved', f.server);
  const second = await world(t);
  await Promise.all([f.save('a=2\n'), second.save('b=2\n')]);
  assert.equal(await fs.readFile(f.file, 'utf8'), 'a=2\n'); assert.equal(await fs.readFile(second.file, 'utf8'), 'b=2\n');
});
test('a helper that dies is reported or replaced, and the next save works', async t => {
  const f = await world(t); await ready();
  const gone = new Promise(done => started[0].once('exit', done)); started[0].kill(); await gone;
  await f.save('after=1\n');
  assert.equal(oneShots, 1, 'without a ready helper a save starts its own');
  assert.equal(await fs.readFile(f.file, 'utf8'), 'after=1\n');
});
