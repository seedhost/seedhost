import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';
import { _electron as electron } from 'playwright';

// Headed Electron + the REAL renderer with the TEST-ONLY fixture bridge: no backend, network, mods or playit.
let app, page;
const errors = [];
before(async () => {
  const root = await mkdtemp(path.join(process.env.TMPDIR, 'seed-extras-ui-'));
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  app = await electron.launch({ executablePath: createRequire(import.meta.url)('electron'), args: [path.resolve('tools/dashboard-fixture-main.cjs'), '--profile-root=' + root], env });
  page = await app.firstWindow(); page.setDefaultTimeout(7000);
  page.on('pageerror', (e) => errors.push(e.message));
});
after(async () => { if (app) { app.process().kill(); await app.close().catch(() => {}); } assert.deepEqual(errors, []); });

const voice = (more = {}) => ({ supported: true, reason: null, enabled: false, mods: ['Simple Voice Chat'], live: null, ...more });
const terrain = (more = {}) => ({ supported: true, reason: null, enabled: false, mods: ['Distant Horizons', 'Distant Horizons SeedGen'], ...more });
async function show(server, tab = 'settings') {
  await page.bringToFront(); await page.evaluate(() => window.dashboardFixture.reset()); await page.reload();
  await page.waitForFunction(() => document.querySelector('#splash').hidden);
  await page.evaluate((server) => {
    const f = window.dashboardFixture.read();
    Object.assign(f.state.server, server);
    if (server.state) f.state.servers[0].state = server.state;
    window.dashboardFixture.set({ state: f.state });
    document.dispatchEvent(new Event('visibilitychange'));
  }, server);
  for (const selector of ['#server-list [data-action="open"][data-id="alpha"]', ...(tab === 'settings' ? ['#world-settings-tab', '#server-settings-tab'] : ['#operate-tab'])]) await page.locator(selector).click();
}
const help = (kind) => page.locator(`#settings-${kind}-help`).textContent();

test('voice chat and far terrain are one switch each, and call the backend with what was chosen', async () => {
  await show({ voice: voice(), terrain: terrain() });
  for (const kind of ['voice', 'terrain']) {
    await page.waitForFunction((k) => !document.querySelector(`#settings-${k}-switch`).disabled, kind);
    assert.equal(await page.locator(`#settings-${kind}-switch`).isChecked(), false);
    await page.locator(`#settings-${kind}-switch`).click();
    await page.locator(`#settings-${kind}-confirm-yes`).click();
    await page.waitForFunction((k) => window.dashboardFixture.read().calls.some((c) => c.method === 'setServerExtra' && c.payload.extra === k), kind);
    await page.waitForFunction((k) => /^On\./.test(document.querySelector(`#settings-${k}-help`).textContent), kind);
  }
  const calls = await page.evaluate(() => window.dashboardFixture.read().calls.filter((c) => c.method === 'setServerExtra').map((c) => c.payload));
  assert.deepEqual(calls, [{ id: 'alpha', extra: 'voice', enabled: true }, { id: 'alpha', extra: 'terrain', enabled: true }]);
  assert.equal(await help('terrain'), 'On. Players need both mods too, and the same world generation mods as the server.');
  if (process.env.EXTRAS_SHOTS) { await page.locator('#server-voice-card').scrollIntoViewIfNeeded(); await page.screenshot({ path: path.join(process.env.EXTRAS_SHOTS, 'on.png') }); }
});

test('a running server says whether friends can really talk', async () => {
  const live = (state, detail = null) => ({ state: 'running', voice: voice({ enabled: true, live: { port: 24454, address: 'voice.at.ply.gg:41234', state, detail } }), terrain: terrain({ enabled: true }) });
  const cases = [['ready', null, /Friends can talk from anywhere/], ['checking', null, /Checking the public voice address/], ['own', null, /Using your voice address voice\.at\.ply\.gg:41234/], ['local', null, /for this network only/], ['problem', 'Voice chat needs a newer SeedHost on the PC that keeps the group online. Update it there.', /may not hear each other\. Voice chat needs a newer SeedHost/]];
  for (const [state, detail, expected] of cases) {
    await show(live(state, detail));
    await page.waitForFunction((source) => new RegExp(source).test(document.querySelector('#settings-voice-help').textContent), expected.source);
    assert.match(await help('voice'), /Stop the server to change this/);
    assert.equal(await page.locator('#settings-voice-switch').isDisabled(), true);
  }
  if (process.env.EXTRAS_SHOTS) { await page.locator('#server-terrain-card').scrollIntoViewIfNeeded(); await page.screenshot({ path: path.join(process.env.EXTRAS_SHOTS, 'problem.png') }); }
});

test('server types that cannot run them say why, and Rust servers show neither', async () => {
  await show({ voice: voice(), terrain: terrain({ supported: false, reason: 'Far terrain needs a Fabric, Forge or NeoForge server.' }) });
  await page.waitForFunction(() => /needs a Fabric, Forge or NeoForge/.test(document.querySelector('#settings-terrain-help').textContent));
  assert.equal(await page.locator('#settings-terrain-switch').isDisabled(), true);
  await show({ voice: null, terrain: null });
  await page.waitForFunction(() => document.querySelector('#server-voice-card').hidden && document.querySelector('#server-terrain-card').hidden);
});

test('both switches are on Overview, work there, and stay in step with Server settings', async () => {
  await show({ voice: voice(), terrain: terrain() }, 'overview');
  for (const kind of ['voice', 'terrain']) {
    await page.waitForFunction((k) => !document.querySelector(`#overview-${k}-switch`).disabled, kind);
    assert.equal(await page.locator(`#overview-${kind}-switch`).isVisible(), true);
    await page.locator(`#overview-${kind}-switch`).click();
    await page.locator(`#overview-${kind}-confirm-yes`).click();
    await page.waitForFunction((k) => ['overview', 'settings'].every((place) => /^On\./.test(document.querySelector(`#${place}-${k}-help`).textContent) && document.querySelector(`#${place}-${k}-switch`).checked), kind);
  }
  assert.equal(await page.evaluate(() => window.dashboardFixture.read().calls.filter((c) => c.method === 'setServerExtra').length), 2);
  if (process.env.EXTRAS_SHOTS) await page.screenshot({ path: path.join(process.env.EXTRAS_SHOTS, 'overview-on.png') });

  await show({ state: 'running', voice: voice({ enabled: true, live: { port: 24454, address: null, state: 'problem', detail: 'Voice chat needs a newer SeedHost on the PC that keeps the group online. Update it there.' } }), terrain: terrain({ enabled: true }) }, 'overview');
  await page.waitForFunction(() => document.querySelector('#overview-voice-help').classList.contains('is-warning'));
  assert.match(await page.locator('#overview-voice-help').textContent(), /needs a newer SeedHost on the PC that keeps the group online/);
  assert.equal(await page.locator('#overview-voice-switch').isDisabled(), true);
  if (process.env.EXTRAS_SHOTS) await page.screenshot({ path: path.join(process.env.EXTRAS_SHOTS, 'overview-problem.png') });

  await show({ voice: null, terrain: null }, 'overview');
  await page.waitForFunction(() => document.querySelector('#overview-extras').hidden);
});

test('turning a switch on warns first which mods friends need; nothing changes before it is accepted', async () => {
  const calls = () => page.evaluate(() => window.dashboardFixture.read().calls.filter((c) => c.method === 'setServerExtra').map((c) => c.payload));
  await show({ voice: voice(), terrain: terrain() }, 'overview');
  const expected = { voice: /needs the Simple Voice Chat mod to talk and hear others\. Friends without it can still join\./, terrain: /server uses Distant Horizons and SeedGen\..*Voxy \+ Photon\. Joining players can keep the seed\. Friends without them can still join\./ };
  for (const kind of ['voice', 'terrain']) {
    const toggle = page.locator(`#overview-${kind}-switch`), confirm = page.locator(`#overview-${kind}-confirm`);
    await page.waitForFunction((k) => !document.querySelector(`#overview-${k}-switch`).disabled, kind);
    assert.equal(await confirm.isVisible(), false);
    await toggle.click();
    await confirm.waitFor();
    assert.match(await page.locator(`#overview-${kind}-confirm-text`).textContent(), expected[kind]);
    assert.equal(await toggle.isChecked(), false);
    if (process.env.EXTRAS_SHOTS) await page.screenshot({ path: path.join(process.env.EXTRAS_SHOTS, `confirm-${kind}.png`) });
    await page.locator(`#overview-${kind}-confirm-no`).click();
    assert.deepEqual([await confirm.isVisible(), await toggle.isChecked()], [false, false]);
    await toggle.click(); await confirm.waitFor(); await page.keyboard.press('Escape');
    assert.equal(await confirm.isVisible(), false);
  }
  assert.deepEqual(await calls(), []);
  await page.locator('#overview-voice-switch').click(); await page.locator('#overview-voice-confirm-yes').click();
  await page.waitForFunction(() => document.querySelector('#overview-voice-switch').checked && !document.querySelector('#overview-voice-switch').disabled);
  assert.equal(await page.locator('#overview-voice-confirm').isVisible(), false);
  await page.locator('#overview-voice-switch').click();
  await page.waitForFunction(() => window.dashboardFixture.read().calls.filter((c) => c.method === 'setServerExtra').length === 2);
  assert.deepEqual((await calls()).map((c) => c.enabled), [true, false], 'turning off needs no warning');
});

test('a client pack that lacks one of the mods gets it with one button', async () => {
  await show({ voice: voice({ enabled: true, playersMissing: ['Simple Voice Chat'] }), terrain: terrain({ enabled: true, playersMissing: [] }) }, 'overview');
  await page.waitForFunction(() => !document.querySelector('#overview-voice-missing').hidden);
  assert.equal(await page.locator('#overview-voice-missing').textContent(), 'Your client pack doesn’t have Simple Voice Chat yet.');
  assert.equal(await page.locator('#overview-terrain-pack').isVisible(), false);
  if (process.env.EXTRAS_SHOTS) await page.screenshot({ path: path.join(process.env.EXTRAS_SHOTS, 'overview-missing.png') });
  await page.locator('#overview-voice-pack').click();
  await page.waitForFunction(() => window.dashboardFixture.read().calls.some((c) => c.method === 'setServerExtra'));
  assert.deepEqual(await page.evaluate(() => window.dashboardFixture.read().calls.filter((c) => c.method === 'setServerExtra').map((c) => c.payload)), [{ id: 'alpha', extra: 'voice', enabled: true }]);
});

test('multiplayer SeedGen has no separate switch', async () => {
  await show({ terrain: terrain({ enabled: true, seedSharing: true }) });
  assert.equal(await page.locator('.share-world,.voxy-sharing').count(), 0);
});
