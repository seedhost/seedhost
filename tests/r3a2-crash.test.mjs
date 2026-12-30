import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { mkdtemp, rm, writeFile, mkdir } from 'node:fs/promises';
import { diagnoseConsoleLines, diagnoseCrashText, listCrashReports } from '../dist/src/core/crash-reports.js';
import { ServerProcess } from '../dist/src/core/launcher.js';
import { SeedHostApplication } from '../dist/src/core/application.js';

const corrupt = '[12:01:30] [Server thread/ERROR]: Failed to load level.dat';
const busy = 'java.net.BindException: Address already in use: bind';
for (const line of [
  '[12:01:00] [Server thread/INFO]: <Mia> java.lang.OutOfMemoryError: Java heap space',
  '[12:01:00 INFO]: [Not Secure] <Mia> Address already in use',
  '[12:01:00] [Server thread/INFO] [minecraft/MinecraftServer]: [CHAT] <Mia> Metaspace',
  '\x1b[0m[Server thread/INFO]: <Mia> \x1b[31m[Server thread/ERROR]: BindException',
]) test(`chat must not obscure a real world error: ${line}`, () => {
  assert.equal(diagnoseConsoleLines([line, corrupt])?.category, 'world-corrupt');
  assert.equal(diagnoseConsoleLines([line]), null);
});

test('a long startup tail retains the actual failure rather than an older block of output', () => {
  const noise = Array.from({length:25}, () => 'at mod loading ' + 'x'.repeat(15000));
  assert.equal(diagnoseConsoleLines([...noise, corrupt])?.category, 'world-corrupt');
  assert.equal(diagnoseConsoleLines([...noise, busy])?.category, 'port-conflict');
});

test('ordinary VM flags and memory statistics in a crash report are not a memory failure', async t => {
  const root = await mkdtemp(path.join(process.env.TMPDIR, 'r3a2-report-'));
  t.after(() => rm(root, {recursive:true, force:true, maxRetries:4}));
  const folder = path.join(root, 'crash-reports');
  await mkdir(folder);
  for (const [name, error] of [['world', corrupt], ['port', busy]]) {
    await writeFile(path.join(folder, name+'.txt'), `${error}\nJVM Flags: -XX:MaxMetaspaceSize=512m\nMetaspace used 50000K\n`);
  }
  const reports = await listCrashReports(root);
  assert.equal(reports.find(r => r.filename === 'world.txt')?.category, 'world-corrupt');
  assert.equal(reports.find(r => r.filename === 'port.txt')?.category, 'port-conflict');
  assert.equal(diagnoseCrashText('java.lang.OutOfMemoryError: Metaspace').category, 'oom');
});

for (const reason of [busy, 'listen EADDRINUSE', 'java.net.BindException: Adresse bereits vergeben']) {
  test(`a startup bind error without latest.log reaches the app's recovery advice: ${reason}`, async t => {
    const cwd = await mkdtemp(path.join(process.env.TMPDIR, 'r3a2-start-'));
    t.after(() => rm(cwd, {recursive:true,force:true,maxRetries:4}));
    const proc = new ServerProcess({ cwd, executable: process.execPath, args: ['-e', `console.error(${JSON.stringify(reason)})`] });
    const app = Object.create(SeedHostApplication.prototype);
    const since = Date.now();
    const failure = await proc.start().then(() => null, error => error);
    assert.ok(failure);
    const result = await app.startFailureReason({ serverDir: cwd }, failure, since, true);
    assert.match(result, /port.*Start.*free port/i);
  });
}

test('chat following a genuine server error is not itself a second failure', () => {
  assert.equal(diagnoseConsoleLines(['[Server thread/ERROR]: Error: java.lang.OutOfMemoryError: Metaspace',
    '[Server thread/INFO]: <Mia> Failed to load level.dat'])?.category, 'oom');
  assert.equal(diagnoseConsoleLines(['[Server thread/ERROR]: Tick failed inside <init> at RegionFile'])?.category, 'world-corrupt');
  assert.equal(diagnoseConsoleLines(['[12:01:30] [Server thread/INFO]: System chat: <Mia> Corrupt chunk']), null);
});

test('player chat is not a startup port diagnosis', async t => {
  const cwd = await mkdtemp(path.join(process.env.TMPDIR, 'r3a2-start-'));
  t.after(() => rm(cwd, {recursive:true,force:true,maxRetries:4}));
  const proc = new ServerProcess({ cwd, executable: process.execPath, args: ['-e',
    `console.log('[Server thread/INFO]: <Mia> Address already in use');console.error('Bad configuration line 18')`] });
  const failure = await proc.start().then(() => null, e => e);
  assert.match(failure.message, /Bad configuration/);
  assert.doesNotMatch(failure.message, /Configured Minecraft port/);
});
