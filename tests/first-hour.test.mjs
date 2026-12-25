// What someone meets in their first hour: no internet, a folder with two server versions, the end of the setup guide,
// a plain Vanilla world's version, and a PC that lost power. Real app code, a local stand-in server, no live services.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { SeedHostApplication } from '../dist/src/core/application.js';
import { OwnershipLedger } from '../dist/src/core/ownership.js';
import { createIdentity } from '../dist/src/core/peer-transport.js';
import { detectServer } from '../dist/src/core/server-zip.js';
import { validateCall } from '../dist/src/core/ipc-policy.js';
import * as plain from '../dist/src/core/plain-errors.js';
import { renderer, appState, server } from '../tools/ui-renderer-fixture.mjs';
import { serverLayout, versionJar } from './zip-fixture.mjs';

async function scratch(t) {
  const dir = await mkdtemp(path.join(process.env.TMPDIR, 'sh-first-hour-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5 }));
  return dir;
}
async function folder(t, files) {
  const dir = await scratch(t);
  for (const [name, data] of Object.entries({ 'server.properties': '', ...files })) {
    await mkdir(path.dirname(path.join(dir, name)), { recursive: true }); await writeFile(path.join(dir, name), data);
  }
  return dir;
}

// ------------------------------------------------------------------------------------------------- no internet
const offline = (cause) => Object.assign(new TypeError('fetch failed'), { cause });

test('no internet is said in plain words, with the site that could not be reached', () => {
  const said = plain.inPlainWords(offline(Object.assign(new Error('getaddrinfo ENOTFOUND piston-meta.mojang.com'), { code: 'ENOTFOUND', hostname: 'piston-meta.mojang.com' }))).message;
  assert.match(said, /couldn’t reach piston-meta\.mojang\.com/); assert.match(said, /internet connection/); assert.doesNotMatch(said, /fetch failed/);
  assert.match(plain.inPlainWords(offline(undefined)).message, /couldn’t reach the internet/);
});

test('a refused certificate points at the clock and antivirus, not at the internet connection', () => {
  assert.match(plain.inPlainWords(offline(Object.assign(new Error('certificate is not yet valid'), { code: 'CERT_NOT_YET_VALID' }))).message, /date and time/);
});

test('other errors stay exactly as they are', () => {
  const error = new Error('Paper publishes no build for Minecraft 1.0.'); assert.equal(plain.inPlainWords(error), error);
  assert.equal(plain.inPlainWords('text'), 'text');
  assert.equal(plain.inPlainWords(new Error('Modrinth is unreachable (fetch failed). Check your internet connection.')).message, 'Modrinth is unreachable (no connection). Check your internet connection.');
});

test('every request the window makes gets the plain words', async () => {
  const source = await readFile(new URL('../dist/apps/desktop/main.js', import.meta.url), 'utf8');
  const start = source.indexOf("ipcMain.handle('seedhost:call',"), end = source.indexOf('tray = new Tray(', start);
  const url = 'file:///seedhost/index.html', mainFrame = { url }, window = { webContents: { id: 1, mainFrame } }; let handler;
  new Function('ipcMain', 'validateCall', 'backend', 'window', 'rendererUrl', 'inPlainWords', source.slice(start, end))({ handle(_c, fn) { handler = fn; } }, validateCall, new Proxy({}, { get: () => async () => { throw offline(undefined); } }), window, url, plain.inPlainWords);
  await assert.rejects(handler({ sender: { id: 1 }, senderFrame: mainFrame }, 'listCrashReports', { id: 'a'.repeat(32) }), /couldn’t reach the internet/);
});

// ------------------------------------------------------------------------------------- a folder with two versions
test('import runs the version the start script runs, not the oldest one', async t => {
  const jars = { 'paper-1.19.2-307.jar': versionJar('1.19.2'), 'paper-1.20.4-499.jar': versionJar('1.20.4'), 'paper-1.21.4-10.jar': versionJar('1.21.4') };
  for (const [name, text] of [
    ['start.bat', '@echo off\r\nREM java -jar paper-1.21.4-10.jar\r\njava -Xmx4G -jar "paper-1.20.4-499.jar" nogui\r\npause\r\n'],
    ['start.bat', 'set JAR=paper-1.20.4-499.jar\r\njava -Xmx4G -jar %JAR% nogui\r\n'],
    ['run.sh', '#!/bin/sh\n# old: java -jar paper-1.19.2-307.jar\nexec java -Xmx4G -jar ./paper-1.20.4-499.jar nogui\n'],
  ]) {
    const found = await detectServer(await folder(t, { ...jars, [name]: text }), 'folder');
    assert.equal(found.gameVersion, '1.20.4', text); assert.deepEqual(found.args, ['-jar', 'paper-1.20.4-499.jar', 'nogui']);
  }
});

test('without a start script, import runs the newest version in the folder', async t => {
  const found = await detectServer(await folder(t, { 'paper-1.19.2-307.jar': versionJar('1.19.2'), 'paper-1.20.4-496.jar': versionJar('1.20.4'), 'paper-1.20.4-499.jar': versionJar('1.20.4'), 'paper-1.9.4-775.jar': 'old' }), 'folder');
  assert.deepEqual([found.gameVersion, found.args[1]], ['1.20.4', 'paper-1.20.4-499.jar']);
});

test('a start script that names a jar with its own name is followed', async t => {
  const found = await detectServer(await folder(t, { 'server.jar': versionJar('1.19.2'), 'my world.jar': versionJar('1.21.1'), 'start.cmd': 'java -jar "my world.jar"\r\n' }), 'folder');
  assert.deepEqual(found, { loader: 'vanilla', gameVersion: '1.21.1', args: ['-jar', 'my world.jar', 'nogui'], mods: 0 });
});

test('a start script that names a missing jar or an installer changes nothing', async t => {
  const found = await detectServer(await folder(t, { 'server.jar': versionJar('1.21.1'), 'forge-1.21.1-52.0.1-installer.jar': 'x', 'start.bat': 'java -jar gone.jar\r\njava -jar forge-1.21.1-52.0.1-installer.jar --installServer\r\n' }), 'folder');
  assert.deepEqual(found.args, ['-jar', 'server.jar', 'nogui']);
});

test('a Fabric folder that was updated in place reports the newest Minecraft version', async t => {
  const found = await detectServer(await folder(t, { 'fabric-server-launch.jar': 'x', '.fabric/server/1.19.2-server.jar': 'x', '.fabric/server/1.21.1-server.jar': 'x' }), 'folder');
  assert.equal(found.gameVersion, '1.21.1');
});

// ------------------------------------------------------------------------------------------ the end of the guide
test('“Go to my server” opens the server, where Start is', async t => {
  const page = await renderer(t, { ...appState(server()), onboarding: { version: 1, step: 'ready', dismissed: false, completed: false, skipped: [], draft: { name: 'Weekend world', loader: 'vanilla', gameVersion: '1.21.1', memoryMiB: 2048 }, error: null } });
  if (!await page.locator('#setup-dialog').isVisible()) await page.locator('#nav-setup').click();
  await page.locator('#setup-next').click();
  await page.waitForFunction(() => !document.querySelector('#setup-dialog').open);
  await page.locator('#start-server').waitFor({ state: 'visible', timeout: 3000 });
});

// --------------------------------------------------------------------------------------------- Vanilla's version
async function world(t) {
  const root = await mkdtemp(path.join(process.env.TMPDIR, 'sh-first-hour-')), source = path.join(root, 'original');
  for (const { name, data } of serverLayout('vanilla')) { await mkdir(path.dirname(path.join(source, name)), { recursive: true }); await writeFile(path.join(source, name), data); }
  const app = new SeedHostApplication(path.join(root, 'profile'), await createIdentity(), { groupHandbackCheckMs: 0 });
  await app.open();
  t.after(async () => { await app.close().catch(() => undefined); await rm(root, { recursive: true, force: true, maxRetries: 5 }); });
  await app.importExisting(source, true);
  return app;
}

test('a Vanilla world shows its version on Overview and in its header', async t => {
  const app = await world(t), { server: s } = await app.getState();
  const overview = (await app.getServerDashboard(s.id)).overview;
  assert.deepEqual([overview.loader, overview.gameVersion], ['vanilla', '1.21.1']);
  assert.deepEqual(s.kind, { loader: 'vanilla', gameVersion: '1.21.1' });
  assert.equal(s.modTarget.loader, null, 'it still takes no mods');
  const page = await renderer(t, appState({ ...server(), modTarget: { loader: null, gameVersion: null, detected: true }, kind: s.kind }));
  assert.match(await page.locator('body').textContent(), /Java server · Vanilla 1\.21\.1/);
});

// ------------------------------------------------------------------------------------------------ a power cut
test('after a power cut, Start says how to unlock the world', async t => {
  const app = await world(t), id = (await app.getState()).server.id;
  await app.saveProfile({ executable: process.execPath, args: [path.resolve('tools/fake-java-server.mjs')], startTimeoutSeconds: 20, stopTimeoutSeconds: 20 });
  const saved = JSON.parse(await readFile(path.join(app.root, 'state.json'), 'utf8')).servers.find(s => s.id === id);
  const ledger = new OwnershipLedger(saved.ledgerFile, (await app.getState()).deviceId);
  await ledger.startHosting(); // The PC lost power here.
  await assert.rejects(app.startServer(true), error => { assert.match(error.message, /Confirm stopped & recover/); assert.doesNotMatch(error.message, /ownership/i); return true; });
});
