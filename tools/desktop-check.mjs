// Real UI, preload and IPC, disposable world and a process stand-in. Not Minecraft verification.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile, readFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { once } from 'node:events';
import path from 'node:path';
import { _electron as electron } from 'playwright';
import { dismissInitialSetup, reveal, openSelectedServer } from './desktop-test-setup.mjs';
import { desktopArtifactLaunch } from './desktop-artifact-launch.mjs';
import { javaProbeFixture } from '../tests/java-probe-fixture.mjs';
import { serverLayout } from '../tests/zip-fixture.mjs';
import { OwnershipLedger } from '../dist/src/core/ownership.js';

const project = process.cwd();
const expected = JSON.parse(await readFile(path.join(project, 'package.json'), 'utf8')).version;
assert.ok(process.env.TMPDIR?.includes('hermes') && path.isAbsolute(process.env.TMPDIR), 'Desktop checks require isolated Hermes scratch');
const root = await mkdtemp(path.join(process.env.TMPDIR, 'seedhost-desktop-qa-'));
const profile = path.join(root, 'profile');
const source = path.join(root, 'Process fixture');
const probe = createServer().listen(0, '127.0.0.1');
await once(probe, 'listening');
const { port } = probe.address();
await new Promise(resolve => probe.close(resolve));
for (const { name, data } of serverLayout('vanilla')) {
  const file = path.join(source, name);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, name === 'server.properties' ? `server-port=${port}\nserver-ip=127.0.0.1\n` : data);
}
const marker = Buffer.from([0, 1, 2, 254, 255]);
await writeFile(path.join(source, 'fixture.bin'), marker);
const java = await javaProbeFixture(root);
const env = { ...process.env, SEEDHOST_TEST_LOOPBACK: '1', JAVA_HOME: path.dirname(path.dirname(java)) };
delete env.ELECTRON_RUN_AS_NODE;
delete env.SEEDHOST_ACCOUNT_SERVICE;
console.log('ARTIFACT_DIR=' + root);
console.log('1. Check the running version, isolated identity and direct-hosting defaults.');
const launch = desktopArtifactLaunch(project, profile);
const app = await electron.launch({ ...launch, args: [...launch.args, `--user-data-dir=${profile}`], env });
let page;
try {
  page = await app.firstWindow();
  page.setDefaultTimeout(15_000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', msg => { if (msg.type() === 'error') errors.push(msg.text()); });
  const state = () => page.evaluate(() => window.seedhost.call('getState'));
  const idle = () => page.waitForFunction(async () => !(await window.seedhost.call('getState')).busy &&
    document.querySelector('#activity-message').textContent.startsWith('Ready'));
  const shot = name => page.screenshot({ path: path.join(root, name + '.png') });
  await page.waitForFunction(v => document.querySelector('#app-version')?.textContent === `v${v}`, expected);
  assert.equal(path.resolve(await app.evaluate(({ app }) => app.getPath('userData'))), path.resolve(profile));
  const initial = await state();
  assert.equal(initial.version, expected);
  assert.equal(initial.settings.persistentAddress, false);
  assert.match(initial.deviceId, /^[a-f0-9]{64}$/);
  assert.equal((await readFile(path.join(profile, 'identity.json'), 'utf8')).includes('PRIVATE KEY'), false);
  await dismissInitialSetup(page);
  await idle();
  await shot('desktop-empty');

  console.log('2. Pick a server file, name the import and verify its owned copy.');
  await app.evaluate(({ dialog }, file) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [file] }); }, path.join(source, 'server.properties'));
  await page.bringToFront();
  await page.keyboard.press('Control+Shift+O');
  const name = 'QA world - NOT Minecraft';
  await page.locator('#zip-import-name').fill(name);
  await page.locator('#zip-import-go').click();
  await page.waitForFunction(() => !document.querySelector('#zip-import-dialog').open || !document.querySelector('#zip-import-error').hidden);
  assert.ok(await page.locator('#zip-import-dialog').isHidden(), await page.locator('#zip-import-error').textContent());
  await page.waitForFunction(name => document.querySelector('#server-name')?.textContent === name, name);
  await idle();
  const imported = (await state()).server;
  assert.equal(imported.ownership.state, 'owned');
  assert.notEqual(imported.serverDir, source);
  assert.equal(imported.playerPort, port);
  assert.deepEqual(await readFile(path.join(imported.serverDir, 'fixture.bin')), marker);

  console.log('3. Save and read back a structured Node launch profile through the UI.');
  await openSelectedServer(page);
  await reveal(page, '#java-executable');
  const details = page.locator('#profile-details');
  if (!await details.evaluate(el => el.open)) await details.locator('summary').click();
  const args = [path.join(project, 'tools/fake-java-server.mjs'), '--lifetime-ms=60000'];
  await page.locator('#java-executable').fill(process.execPath);
  await page.locator('#java-args').fill(JSON.stringify(args));
  await page.locator('#save-profile').click();
  await idle();
  assert.deepEqual((await state()).server.profile.args, args);

  console.log('4. Start the fixture, observe stdout, stop and verify a new revision.');
  await page.locator('#operate-tab').click();
  await page.locator('#start-server').click();
  await page.waitForFunction(() => document.querySelector('#server-status')?.textContent === 'Hosting');
  assert.ok((await state()).logs.some(l => l.includes('Done (')));
  await shot('desktop-hosting-fixture');
  await writeFile(path.join(imported.serverDir, 'fixture.bin'), Buffer.from('saved while hosting'));
  await page.locator('#stop-server').click();
  await page.waitForFunction(() => document.querySelector('#server-status')?.textContent === 'Stopped');
  await idle();
  const stopped = (await state()).server;
  assert.equal(stopped.ownership.state, 'owned');
  assert.match(stopped.snapshotId, /^[a-f0-9]{64}$/);
  assert.notEqual(stopped.snapshotId, imported.snapshotId);
  assert.deepEqual(await readFile(path.join(source, 'fixture.bin')), marker);

  console.log('5. Saving the legacy preference via IPC cannot connect a gateway.');
  // Network settings no longer expose this preference; upgraded profiles still carry it.
  const setPreference = enabled => page.evaluate(enabled => window.seedhost.call('saveSettings', {
    persistentAddress: enabled, gatewayAddress: enabled ? 'fixture.example:25565' : '', startAtLogin: false,
  }), enabled);
  await setPreference(true);
  const saved = await state();
  assert.equal(saved.settings.persistentAddress, true);
  assert.equal(saved.settings.gatewayAddress, 'fixture.example:25565');
  assert.equal(saved.gateway.state, 'off');
  assert.ok(saved.logs.some(line => /gateway is unconnected/i.test(line)));
  await setPreference(false);
  assert.equal((await state()).settings.persistentAddress, false);

  console.log('6. Close to tray, then show the same window.');
  // Native close asks the renderer which preference to apply; it is not a synchronous hide.
  await app.evaluate(({ BrowserWindow }) => new Promise((resolve, reject) => {
    const window = BrowserWindow.getAllWindows()[0];
    const timer = setTimeout(() => reject(new Error('Close did not hide the window')), 4000);
    window.once('hide', () => { clearTimeout(timer); resolve(); });
    window.close();
  }));
  assert.equal(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].isVisible()), false);
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].show());
  await page.bringToFront();

  console.log('7. Require explicit recovery for uncertain ownership on this disposable world.');
  assert.equal(path.dirname(stopped.ledgerFile), profile);
  await new OwnershipLedger(stopped.ledgerFile, initial.deviceId).markUncertain();
  await page.waitForFunction(() => !document.querySelector('#recover-ownership').hidden);
  assert.equal(await page.locator('#start-server').isDisabled(), true);
  await reveal(page, '#recover-ownership');
  await page.locator('#recover-ownership').click();
  await page.waitForFunction(async () => (await window.seedhost.call('getState')).server?.ownership?.state === 'owned');
  await idle();
  await shot('desktop-verified');
  assert.deepEqual(errors, []);
  console.log('PASS: Electron version, isolated identity, named import, direct hosting, revision, legacy settings, tray and explicit recovery.');
} catch (error) {
  await page?.screenshot({ path: path.join(root, 'desktop-failure.png') }).catch(() => {});
  throw error;
} finally {
  await app.close();
}
