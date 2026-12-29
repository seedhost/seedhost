import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';
import { _electron as electron } from 'playwright';
import { validateCall } from '../dist/src/core/ipc-policy.js';

// "Keep playing with friends" in Minecraft opens the app's import dialog for that world. REAL renderer, fixture bridge.
const TOKEN = '0123abcd-0123-4abc-8def-0123456789ab';
const WORLD = { token: TOKEN, name: 'Our_first-World', gameVersion: '26.4', mods: 3 };
let app, page;
const errors = [];
before(async () => {
  const root = await mkdtemp(path.join(process.env.TMPDIR, 'seed-world-handoff-'));
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  app = await electron.launch({ executablePath: createRequire(import.meta.url)('electron'), args: [path.resolve('tools/dashboard-fixture-main.cjs'), '--profile-root=' + root], env });
  page = await app.firstWindow(); page.setDefaultTimeout(7000);
  page.on('pageerror', e => errors.push(e.message));
  await page.waitForSelector('#splash', { state: 'attached', timeout: 20000 });
});
after(async () => { if (app) { app.process().kill(); await app.close().catch(() => {}); } });
async function arrive(responses) {
  await page.bringToFront(); await page.evaluate(() => window.dashboardFixture.reset()); await page.reload();
  await page.waitForFunction(() => document.querySelector('#splash')?.hidden);
  await page.evaluate(r => { const f = window.dashboardFixture.read(); f.responses = r; window.dashboardFixture.set(f); }, responses);
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
}
const calls = method => page.evaluate(m => window.dashboardFixture.read().calls.filter(c => c.method === m).map(c => c.payload), method);

test('a handed-over world opens the import dialog under its own name, and imports by request id only', async () => {
  await arrive({ pendingWorldHandoff: { value: WORLD }, importSingleplayerWorld: { value: { serverId: 'alpha' } } });
  await page.waitForSelector('#zip-import-dialog[open]');
  assert.equal(await page.locator('#zip-import-title').textContent(), 'Bring your world over');
  assert.equal(await page.locator('#zip-import-name').inputValue(), 'Our_first-World', 'a world’s name is kept as it is');
  assert.equal(await page.locator('#zip-import-file').textContent(), 'Minecraft 26.4 singleplayer world');
  if (process.env.HANDOFF_SHOT) await page.screenshot({ path: process.env.HANDOFF_SHOT });
  await page.evaluate(() => { const f = window.dashboardFixture.read(); f.responses.pendingWorldHandoff = { value: null }; window.dashboardFixture.set(f); });
  await page.locator('#zip-import-go').click();
  await page.waitForFunction(() => !document.querySelector('#zip-import-dialog').open);
  assert.deepEqual(await calls('importSingleplayerWorld'), [{ token: TOKEN, name: 'Our_first-World', eulaAccepted: true }]);
  assert.deepEqual(await calls('dismissWorldHandoff'), []);
});

test('Cancel forgets the request; the normal Import dialog keeps its own title afterwards', async () => {
  await arrive({ pendingWorldHandoff: { value: WORLD }, chooseServerImport: { value: { token: TOKEN, filename: 'old', kind: 'folder' } } });
  await page.waitForSelector('#zip-import-dialog[open]');
  await page.evaluate(() => { const f = window.dashboardFixture.read(); f.responses.pendingWorldHandoff = { value: null }; window.dashboardFixture.set(f); });
  await page.locator('#zip-import-cancel').click();
  assert.deepEqual(await calls('dismissWorldHandoff'), [{ token: TOKEN }]);
  await page.keyboard.press('Control+Shift+O');
  await page.waitForSelector('#zip-import-dialog[open]');
  assert.equal(await page.locator('#zip-import-title').textContent(), 'Import a server');
  await page.locator('#zip-import-cancel').click();
});

test('a request that can’t be used says why instead of opening an empty dialog', async () => {
  await arrive({ pendingWorldHandoff: { value: { token: TOKEN, error: 'That world’s folder isn’t there any more.' } } });
  await page.waitForFunction(() => /isn’t there any more/.test(document.body.innerText));
  assert.equal(await page.locator('#zip-import-dialog[open]').count(), 0);
  assert.deepEqual(errors, []);
});

test('missing mods are named, and a world that arrives during another import is offered next', async () => {
  await arrive({ pendingWorldHandoff: { value: WORLD }, importSingleplayerWorld: { value: { serverId: 'alpha', missingMods: ['lithium.jar'] } } });
  await page.waitForSelector('#zip-import-dialog[open]');
  await page.evaluate(world => { const f = window.dashboardFixture.read(); f.responses.pendingWorldHandoff = { value: world }; window.dashboardFixture.set(f); window.dispatchEvent(new Event('focus')); }, { ...WORLD, token: TOKEN.replace('0123abcd', '4567abcd'), name: 'Second' });
  await page.locator('#zip-import-go').click();
  await page.waitForFunction(() => document.querySelector('#zip-import-dialog').open && document.querySelector('#zip-import-name').value === 'Second');
  assert.match(await page.evaluate(() => document.body.innerText), /imported without lithium\.jar/);
  await page.locator('#zip-import-cancel').click();
});

test('the new calls take a request id, never a path, and are wired everywhere', async () => {
  const url = 'file:///app/index.html', call = (m, p) => validateCall(m, p, url, url, { senderId: 1, expectedSenderId: 1, isMainFrame: true });
  assert.deepEqual(call('pendingWorldHandoff', undefined), {});
  assert.deepEqual(call('dismissWorldHandoff', { token: TOKEN }), { token: TOKEN });
  assert.deepEqual(call('importSingleplayerWorld', { token: TOKEN, name: 'A', eulaAccepted: true }), { token: TOKEN, name: 'A', eulaAccepted: true });
  assert.throws(() => call('pendingWorldHandoff', { path: 'C:/x' }));
  assert.throws(() => call('dismissWorldHandoff', { token: '../x' }), /Invalid/);
  assert.throws(() => call('importSingleplayerWorld', { token: TOKEN, name: 'A', eulaAccepted: true, worldDir: 'C:/x' }), /Invalid/);
  const [preload, main] = await Promise.all(['apps/desktop/preload.cts', 'apps/desktop/main.ts'].map(f => readFile(f, 'utf8')));
  for (const method of ['pendingWorldHandoff', 'dismissWorldHandoff', 'importSingleplayerWorld']) { assert.match(preload, new RegExp(`'${method}'`)); assert.match(main, new RegExp(`case '${method}'`)); }
});
