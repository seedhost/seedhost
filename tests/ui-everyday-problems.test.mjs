// The real window code in Chromium with stand-in data: the setup guide without internet, a blank name, Rust servers and
// the cloud backup list. Every call passes the app's own validation. Never a real server, account or payment.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { validateCall } from '../dist/src/core/ipc-policy.js';
import { getPremiumCatalog } from '../dist/src/premium/plans.js';

let browser;
before(async () => { browser = await chromium.launch({ executablePath: existsSync(chromium.executablePath()) ? chromium.executablePath() : '/usr/bin/chromium', headless: true }); });
after(() => browser?.close());

const ME = 'a'.repeat(64);
const server = (id, name, extra = {}) => ({ id: id.repeat(32), name, state: 'offline', game: 'minecraft', serverDir: 'C:/f/' + id, storeDir: 'C:/f/s', snapshotId: 'd'.repeat(64), playerPort: 25565, ownership: { state: 'owned', owner: ME },
  profile: { executable: 'C:/java/java.exe', args: ['-Xmx2048M', '-jar', 'server.jar', 'nogui'], startTimeoutSeconds: 120, stopTimeoutSeconds: 60 }, mods: { server: [], client: [] }, modTarget: { loader: 'vanilla', gameVersion: '1.21.1' }, ...extra });
const rustConfig = hostname => ({ identity: 'seedhost', hostname, level: 'Procedural Map', worldSize: 3000, seed: 1, maxPlayers: 50, port: 28015, saveInterval: 300, tickrate: 30, tags: '', description: '', pve: false, modFramework: 'vanilla' });
const rust = (id, name) => server(id, name, { game: 'rust', playerPort: 28015, modTarget: null, profile: { executable: `C:/f/${id}/RustDedicated.exe`, args: ['-batchmode'], startTimeoutSeconds: 120, stopTimeoutSeconds: 60 }, rust: { runtimeInstalled: true, config: rustConfig(name) } });
const stateOf = (selected, others = []) => ({ version: 't', deviceId: ME, system: { totalMemoryMiB: 16384 }, server: selected, servers: [...(selected ? [selected] : []), ...others].map(s => ({ id: s.id, name: s.name, game: s.game, active: s === selected, state: s.state, configured: true, playerPort: s.playerPort })),
  peers: [], logs: [], settings: {}, appPrefs: {}, relay: null, pendingGroups: [], onboarding: { version: 1, step: 'server', dismissed: true, completed: false, skipped: [], draft: { name: 'My Minecraft server', loader: 'vanilla', gameVersion: '', memoryMiB: 2048 }, error: null }, gateway: { enabled: false, localPort: 25565, state: 'off', detail: '' } });
const basic = { accountStatus: { configured: false, signedIn: false, online: false, username: null }, accountRequests: [], accountFriends: [], accountFriendRequests: [], listSnapshots: [], discoverJava: [], listHostingGroups: [], listServerVersions: { latest: '1.21.1', versions: [{ id: '1.21.1' }, { id: '1.20.1' }] },
  playitAgentStatus: { approved: false, state: 'off', detail: '', approveUrl: null }, notifySettings: { windows: true, sound: true }, updateStatus: { current: 't', packaged: false, platform: 'win32', busy: null }, getWindowState: { fullScreen: false, maximized: false }, alwaysOnStatus: { running: false }, rustPublicAddressStatus: { state: 'off', detail: '' } };

async function open(t, f, handlers = {}) {
  const page = await browser.newPage({ viewport: { width: 1200, height: 820 } }); t.after(() => page.close()); page.setDefaultTimeout(6000);
  const calls = [], errors = []; page.on('pageerror', error => errors.push(error.message)); t.after(() => assert.deepEqual(errors, []));
  await page.route('https://**/*', route => route.abort());
  await page.exposeFunction('__ipc', async (method, payload, has) => {
    calls.push({ method, payload });
    try {
      const p = validateCall(method, has ? payload : undefined, 'x', 'x', { senderId: 1, expectedSenderId: 1, isMainFrame: true });
      if (method === 'saveOnboarding' && !handlers.saveOnboarding) { const { serverId, ...input } = p; f.state.onboarding = f.state.newServerOnboarding = { ...input, version: 1, error: null }; return { ok: true }; }
      return { ok: true, value: method === 'getState' ? structuredClone(f.state) : handlers[method] ? await handlers[method](p) : basic[method] };
    } catch (error) { return { ok: false, message: `Error invoking remote method 'seedhost:call': Error: ${error.message}` }; }
  });
  await page.addInitScript(() => { window.seedhost = { onEvent: () => () => {}, pathForFile: () => '', call: async (method, payload) => { const r = await window.__ipc(method, payload, payload !== undefined); if (!r.ok) throw new Error(r.message); return r.value; } }; });
  await page.goto('file://' + (process.platform === 'win32' ? '/' : '') + fileURLToPath(new URL('../apps/desktop/index.html', import.meta.url)).replaceAll('\\', '/'));
  await page.waitForFunction(() => document.querySelector('#activity-message').textContent.startsWith('Ready'));
  return { page, calls, refresh: async () => { await page.evaluate(() => window.dispatchEvent(new CustomEvent('seedhost-request-refresh'))); await page.waitForTimeout(400); } };
}
const options = page => page.locator('#setup-version option').allTextContents();

test('versions that could not be loaded come back with Try again, or by themselves once online', async t => {
  let online = false; const f = { state: stateOf(null) };
  const { page } = await open(t, f, { listServerVersions: () => { if (!online) throw new Error('fetch failed'); return basic.listServerVersions; } });
  await page.locator('#nav-setup').click(); await page.locator('#setup-choose-create').click();
  await page.locator('#setup-versions-retry').waitFor(); online = true; await page.locator('#setup-versions-retry').click();
  await page.waitForFunction(() => document.querySelector('#setup-version').value === '1.21.1');
  assert.equal(await page.locator('#setup-versions-retry').isVisible(), false); await page.locator('#setup-error').waitFor({ state: 'hidden' }); // It fades out.
  online = false; const again = await open(t, { state: stateOf(null) }, { listServerVersions: () => { if (!online) throw new Error('fetch failed'); return basic.listServerVersions; } });
  await again.page.locator('#nav-setup').click(); await again.page.locator('#setup-choose-create').click(); await again.page.locator('#setup-versions-retry').waitFor();
  online = true; await again.page.evaluate(() => window.dispatchEvent(new Event('online')));
  await again.page.waitForFunction(() => document.querySelector('#setup-version').value === '1.21.1');
});

test('pressing Create while versions still load leaves no error behind once they are there', async t => {
  let release; const wait = new Promise(resolve => { release = resolve; });
  const { page, calls } = await open(t, { state: stateOf(null) }, { listServerVersions: async () => { await wait; return basic.listServerVersions; } });
  await page.locator('#nav-setup').click(); await page.locator('#setup-choose-create').click(); await page.locator('#setup-create').click();
  assert.match(await page.locator('#setup-error').textContent(), /still loading/i); assert.equal(calls.some(c => c.method === 'createServer'), false);
  release(); await page.waitForFunction(() => document.querySelector('#setup-version').value === '1.21.1'); await page.locator('#setup-error').waitFor({ state: 'hidden' });
});

test('a blank name never stops anyone from moving on in the guide', async t => {
  const f = { state: stateOf(null) }, { page } = await open(t, f);
  await page.locator('#nav-setup').click(); await page.locator('#setup-choose-create').click(); await page.locator('#setup-name').fill('  ');
  await page.locator('[data-setup-step="friends"]').click(); await page.locator('#setup-friends').waitFor();
  assert.equal(await page.locator('#setup-error').isVisible(), false); assert.equal(f.state.onboarding.draft.name, 'My Minecraft server');
});

test('Rust settings being typed are not overwritten, and never reach another server', async t => {
  const A = rust('a', 'Rust A'), B = rust('b', 'Rust B'), f = { state: stateOf(A, [B]) }, saved = []; let slowA = 0;
  const { page, refresh } = await open(t, f, { getRustInfo: async ({ id }) => { const who = [A, B].find(s => s.id === id); if (who === A && slowA) await new Promise(r => setTimeout(r, slowA)); return { runtimeInstalled: true, oxide: null, config: who.rust.config, plugins: [] }; },
    updateRustConfig: p => { saved.push(p); const who = [A, B].find(s => s.id === p.id); who.rust.config = { ...who.rust.config, ...p.patch }; } });
  const name = page.locator('#rust-cfg-hostname'), value = selector => page.locator(selector).inputValue();
  await page.evaluate(() => window.seedNav.select('operate'));
  await page.waitForFunction(() => document.querySelector('#rust-cfg-hostname').value === 'Rust A');
  await name.fill('New name'); await page.locator('#rust-cfg-maxplayers').fill('80'); await refresh();
  assert.deepEqual([await value('#rust-cfg-hostname'), await value('#rust-cfg-maxplayers')], ['New name', '80']);
  await page.locator('#rust-cfg-save').click(); await page.waitForTimeout(400); assert.deepEqual([saved[0].id, saved[0].patch.hostname, saved[0].patch.maxPlayers], [A.id, 'New name', 80]);
  A.rust.config = { ...A.rust.config, hostname: 'Changed elsewhere' }; await refresh(); assert.equal(await value('#rust-cfg-hostname'), 'Changed elsewhere', 'saved fields follow the server again');
  slowA = 700; void refresh(); await page.waitForTimeout(100); f.state = stateOf(B, [A]); await refresh(); await page.waitForTimeout(900);
  assert.equal(await value('#rust-cfg-hostname'), 'Rust B', 'a late answer about A is not shown for B');
  await page.locator('#rust-cfg-save').click(); await page.waitForTimeout(400); assert.deepEqual([saved[1].id, saved[1].patch.hostname], [B.id, 'Rust B']);
});

test('a Rust server shows no Minecraft settings, and its guide talks about Rust', async t => {
  const R = rust('b', 'Rust B'), M = server('c', 'Mine'), f = { state: stateOf(R, [M]) };
  const { page, refresh } = await open(t, f, { getRustInfo: () => ({ runtimeInstalled: true, oxide: null, config: R.rust.config, plugins: [] }) });
  await page.evaluate(() => window.seedNav.select('server-settings')); const minecraft = ['#optimize-card', '.properties-card', '#server-bedrock-card', '#server-memory-card', '#server-upgrade-card'];
  for (const card of minecraft) assert.equal(await page.locator(card).isVisible(), false, card);
  assert.equal(await page.locator('#hosting-prefs-card').isVisible(), true);
  await page.evaluate(() => window.seedNav.select('operate')); assert.equal(await page.locator('#reset-world-btn').isVisible(), true, 'Rust worlds can be reset too');
  assert.equal(await page.locator('#mods-tab').isVisible(), false);
  await page.locator('#nav-setup').click(); assert.deepEqual(await page.locator('[data-setup-step]:visible .step-name').allTextContents(), ['Your server', 'Multi-host group', 'Done']);
  await page.locator('[data-setup-step="ready"]').click(); const text = await page.locator('#setup-ready').innerText();
  assert.match(text, /client\.connect/); assert.doesNotMatch(text, /Minecraft|Java/); assert.match(await page.locator('#setup-position').textContent(), /3 of 3/);
  await page.locator('#setup-save-close').click(); f.state = { ...stateOf(M, [R]) }; await refresh(); await page.evaluate(() => window.seedNav.select('server-settings'));
  for (const card of minecraft) assert.equal(await page.locator(card).isVisible(), true, card);
});

test('cloud backups: the button names the world it uploads, comes back after an upload, and Delete asks first', async t => {
  const A = server('a', 'World A'), B = server('b', 'World B'), f = { state: stateOf(A, [B]) }; let signedIn = true, snapshots = [{ id: '1'.repeat(32), serverName: 'Old world', game: 'minecraft', sizeBytes: 5e6, createdAt: 1, note: null }];
  const subscription = { username: 'alex', status: 'active', selection: { agent: 'none', cloudSync: 'sync_15gb' }, monthlyCents: 250, formattedMonthly: '$2.50/mo', cancelAtPeriodEnd: false, currentPeriodEnd: null, hasStripeCustomer: true, hasActiveSubscription: true, devMock: false, entitlements: { active: true, agentTier: 'none', cloudSyncTier: 'sync_15gb', cloudSyncQuotaBytes: 15 * 1024 ** 3 }, aiUsage: { budgetMicroUsd: 0 }, cloudSync: { usedBytes: 1, quotaBytes: 15 * 1024 ** 3, snapshotCount: 1 } };
  const { page, calls, refresh } = await open(t, f, { premiumStatus: () => ({ signedIn, account: { signedIn, username: signedIn ? 'alex' : null }, baseUrl: 'x', autoSyncOnStop: false, catalog: getPremiumCatalog(), subscription: signedIn ? subscription : null, error: null }),
    cloudSyncList: () => ({ entitled: true, usedBytes: 5e6, quotaBytes: 15 * 1024 ** 3, snapshots }), cloudSyncUpload: () => ({ snapshot: snapshots[0] }), cloudSyncDelete: () => { snapshots = []; return { deleted: true }; } });
  await page.locator('#premium-tab').click(); assert.equal(await page.locator('.premium-subtabs').count(), 0); await page.locator('#premium-cloud-backups-btn').click(); const upload = page.locator('#cloud-sync-upload-btn'), remove = page.locator('#cloud-sync-list .button-stop');
  await page.waitForFunction(() => /World A/.test(document.querySelector('#cloud-sync-upload-btn').textContent)); f.state = stateOf(B, [A]); await refresh();
  assert.match(await upload.textContent(), /World B/); await upload.click(); await page.waitForTimeout(500);
  assert.equal(calls.find(c => c.method === 'cloudSyncUpload').payload.serverId, B.id); assert.equal(await upload.isEnabled(), true); assert.equal(await remove.isEnabled(), true);
  const deletes = () => calls.filter(c => c.method === 'cloudSyncDelete').length;
  await remove.click(); await refresh(); assert.equal(deletes(), 0); assert.match(await remove.textContent(), /for good/i); await remove.click(); await page.waitForTimeout(400); assert.equal(deletes(), 1);
  snapshots = [{ id: '1'.repeat(32), serverName: 'Alex secret world', game: 'minecraft', sizeBytes: 5e6, createdAt: 1, note: null }]; await page.evaluate(() => window.seedPremium.openTab('sync')); await page.evaluate(() => window.dispatchEvent(new CustomEvent('seedhost-account-changed'))); await page.getByText('Alex secret world').waitFor();
  signedIn = false; await page.evaluate(() => window.dispatchEvent(new CustomEvent('seedhost-account-changed'))); await page.waitForTimeout(500); assert.equal(await page.getByText('Alex secret world').count(), 0);
});
