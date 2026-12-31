// The Agentic Server Engineer tab: only with the paid add-on, under Home and Friends.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { mkdtemp } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { _electron as electron } from 'playwright';
import { getPremiumCatalog } from '../dist/src/premium/plans.js';

let app, page;
const errors = [];
before(async () => {
  const root = await mkdtemp(path.join(process.env.TMPDIR, 'seed-engineer-tab-'));
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  app = await electron.launch({ executablePath: createRequire(import.meta.url)('electron'), args: [path.resolve('tools/dashboard-fixture-main.cjs'), '--profile-root=' + root], env });
  page = await app.firstWindow(); page.setDefaultTimeout(5000);
  page.on('pageerror', e => errors.push(e.message));
  await page.waitForFunction(() => document.querySelector('#splash').hidden);
});
after(async () => { if (app) { app.process().kill(); await app.close().catch(() => {}); } assert.deepEqual(errors, []); });

const account = { signedIn: true, username: 'alex' };
const status = (agentTier, active = agentTier !== 'none') => ({ signedIn: true, account, catalog: getPremiumCatalog(), error: null, subscription: {
  username: 'alex', status: active ? 'active' : 'none', selection: { agent: agentTier, cloudSync: 'none' }, formattedMonthly: '$2.50/mo', monthlyCents: 250, hasActiveSubscription: active,
  entitlements: { active, agentTier, cloudSyncTier: 'none', cloudSyncQuotaBytes: 0 }, cloudSync: { usedBytes: 0, quotaBytes: 0, snapshotCount: 0 } } });
async function premium(value) {
  await page.evaluate(value => { const f = window.dashboardFixture.read(); window.dashboardFixture.set({ responses: { ...(f.responses ?? {}), premiumStatus: { value }, agentHelperState: { value: { autoApproveSafeFixes: false, quota: null, messages: [], pendingProposals: [] } } } }); window.seedPremium.refresh(); }, value);
  await page.waitForTimeout(250);
}
const tabs = () => page.locator('.nav-tabs > button').evaluateAll(nodes => nodes.filter(n => !n.hidden).map(n => n.id));

test('without the add-on there is no tab and no Optional label, and the helper offer opens as a drawer', async () => {
  await premium(status('none'));
  assert.deepEqual(await tabs(), ['home-tab', 'friends-tab']);
  assert.equal(await page.locator('#nav-premium-badge').isVisible(), false);
  assert.doesNotMatch(await page.locator('#premium-tab').textContent(), /optional/i);
  await page.evaluate(() => window.seedPremium.openAgent());
  await page.waitForFunction(() => document.querySelector('#agent-helper-drawer').open);
  assert.equal(await page.locator('#agent-paywall-card').isVisible(), true);
});

test('buying it adds the tab under Home and Friends, an outage keeps it, and losing it removes it', async () => {
  await premium(status('agent_starter'));
  assert.deepEqual(await tabs(), ['home-tab', 'friends-tab', 'engineer-tab']);
  assert.equal(await page.locator('#agent-helper-drawer').evaluate(d => d.open), false);
  await page.locator('#engineer-tab').click();
  assert.equal(await page.locator('#engineer-panel').isVisible(), true);
  assert.equal(await page.locator('#engineer-tab').getAttribute('aria-selected'), 'true');
  assert.equal(await page.locator('#agent-prompt-input').isVisible(), true);
  assert.equal(await page.locator('#agent-paywall-card').isVisible(), false);
  assert.equal(await page.locator('#engineer-tab .nav-text').evaluate(n => n.scrollWidth <= n.clientWidth), true, 'the name is not cut off');
  if (process.env.SHOT) await page.screenshot({ path: process.env.SHOT });
  await premium({ signedIn: false, account, catalog: getPremiumCatalog(), subscription: null, error: 'offline' });
  assert.equal(await page.locator('#engineer-panel').isVisible(), true, 'a connection problem changes nothing');
  assert.equal(await page.locator('#agent-prompt-input').isVisible(), true);
  await premium(status('none'));
  assert.deepEqual(await tabs(), ['home-tab', 'friends-tab']);
  assert.equal(await page.locator('#premium-panel').isVisible(), true, 'its page closes with it');
});

test('Premium is one screen at every window size, and Cloud backups shows only with Cloud Sync', async () => {
  const both = status('agent_starter'); both.subscription.selection.cloudSync = 'sync_15gb'; both.subscription.entitlements.cloudSyncTier = 'sync_15gb';
  Object.assign(both.subscription, { monthlyCents: 500, formattedMonthly: '$5.00/mo' });
  const canceling = structuredClone(both); Object.assign(canceling.subscription, { cancelAtPeriodEnd: true, currentPeriodEnd: Date.now() + 864e5 });
  for (const [name, value] of [['free', status('none')], ['both', both], ['canceling', canceling]]) {
    await premium(value); await page.locator('#premium-tab').click();
    assert.equal(await page.locator('#premium-cloud-backups-btn').isVisible(), name !== 'free', name);
    for (const [w, h] of [[1280, 820], [960, 660], [1600, 900]]) {
      await app.evaluate(({ BrowserWindow }, s) => BrowserWindow.getAllWindows()[0].setSize(...s), [w, h]); await page.waitForTimeout(400);
      const box = await page.evaluate(() => { const p = document.querySelector('#premium-panel'); return { cls: p.className, need: p.scrollHeight, have: p.clientHeight, wide: p.scrollWidth - p.clientWidth, cut: [...p.querySelectorAll('.modular-tier *, .premium-receipt *, .premium-header *')].filter(n => n.scrollWidth > n.clientWidth + 1 && getComputedStyle(n).display !== 'inline').map(n => n.className || n.id) }; });
      if (process.env.SHOTS) { console.log(name, w, h, JSON.stringify(box)); await page.screenshot({ path: path.join(process.env.SHOTS, `premium-${name}-${w}.png`) }); }
      else { assert.ok(box.need <= box.have + 1, `${name} ${w}x${h}: ${box.need} > ${box.have}`); assert.deepEqual([box.wide, box.cut], [0, []], `${name} ${w}x${h}`); }
    }
  }
  // Zoomed in, nothing is cut off at the side: the plan goes under the add-ons.
  await app.evaluate(({ BrowserWindow }) => { const w = BrowserWindow.getAllWindows()[0]; w.setSize(960, 660); w.webContents.setZoomFactor(1.5); }); await page.waitForTimeout(500);
  const zoomed = await page.evaluate(() => { const p = document.querySelector('#premium-panel'), box = p.getBoundingClientRect(), pay = document.querySelector('#premium-checkout-btn').getBoundingClientRect(); return { wide: p.scrollWidth - p.clientWidth, inside: pay.left >= box.left && pay.right <= box.right + 1, scrolls: getComputedStyle(p).overflowY !== 'hidden' }; });
  if (process.env.SHOTS) await page.screenshot({ path: path.join(process.env.SHOTS, 'premium-zoomed.png') });
  assert.deepEqual(zoomed, { wide: 0, inside: true, scrolls: true });
  await app.evaluate(({ BrowserWindow }) => { const w = BrowserWindow.getAllWindows()[0]; w.webContents.setZoomFactor(1); w.setSize(1280, 820); }); await page.waitForTimeout(300);
  await page.locator('#premium-cloud-backups-btn').click();
  assert.equal(await page.locator('#cloud-sync-upload-btn').isVisible(), true);
  if (process.env.SHOTS) await page.screenshot({ path: path.join(process.env.SHOTS, 'premium-cloud-backups.png') });
  await page.locator('#cloud-backups-close').click();
});

// The toolbar is a horizontal row, not the original full-width sidebar. A paid
// label must stay inside its own click target, clear of the neighboring bell.
test('a paid Premium price stays inside the toolbar button at every width', async () => {
  const plan = status('agent_starter');
  await premium(plan);
  for (const width of [960, 1080, 1280, 1600]) {
    await app.evaluate(({ BrowserWindow }, w) => BrowserWindow.getAllWindows()[0].setSize(w, 660), width);
    await page.waitForFunction(w => Math.abs(innerWidth - w) < 20, width);
    const geometry = await page.evaluate(() => {
      const tab = document.getElementById('premium-tab');
      const pill = document.getElementById('nav-premium-badge');
      const bounds = el => el.getBoundingClientRect();
      const box = bounds(tab), price = bounds(pill), icon = bounds(tab.querySelector('.nav-icon'));
      const right = bounds(document.getElementById('notifications-open'));
      const left = bounds(document.getElementById('settings-tab'));
      const owns = rect => tab.contains(document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2));
      return { inside: icon.left >= box.left - 1 && price.right <= box.right + 1,
        neighbors: left.right <= icon.left + 1 && price.right <= right.left + 1,
        noClip: pill.clientWidth > 0 && pill.scrollWidth <= pill.clientWidth + 1,
        target: owns(price) && owns(icon), text: pill.textContent,
        width: box.width, left: Math.round(icon.left - box.left), right: Math.round(box.right - price.right) };
    });
    console.log('Price geometry', width, JSON.stringify(geometry));
    assert.equal(geometry.text, plan.subscription.formattedMonthly);
    assert.ok(geometry.inside && geometry.neighbors && geometry.noClip && geometry.target, `${width}: ${JSON.stringify(geometry)}`);
  }
});

// A price that fits its button must not push another action under the Worlds menu
// or the native-style window controls at increased text scale.
test('a paid toolbar keeps every action reachable at 150% zoom', async () => {
  await premium(status('agent_starter'));
  await page.locator('#premium-tab').click();
  try {
    await app.evaluate(({ BrowserWindow }) => {
      const w = BrowserWindow.getAllWindows()[0]; w.setSize(960, 660); w.webContents.setZoomFactor(1.5);
    });
    await page.waitForFunction(() => innerWidth < 670);
    await page.evaluate(() => document.fonts.ready.then(() => undefined));
    const targets = await page.evaluate(() => {
      const ids = ['home-tab', 'friends-tab', 'engineer-tab', 'worlds-toggle', 'rail-add-server',
        'command-open', 'nav-setup', 'settings-tab', 'premium-tab', 'notifications-open',
        'quit-app', 'profile-open', 'window-minimize', 'window-maximize', 'window-close'];
      const boxes = ids.map(id => {
        const button = document.getElementById(id), box = button.getBoundingClientRect();
        const x = box.left + box.width / 2, y = box.top + box.height / 2;
        return { id, x: Math.round(box.left), y: Math.round(box.top), right: Math.round(box.right),
          bottom: Math.round(box.bottom), hit: button.contains(document.elementFromPoint(x, y)) };
      });
      return { width: innerWidth, height: innerHeight, boxes };
    });
    console.log('Zoom actions', JSON.stringify(targets));
    for (const [i, b] of targets.boxes.entries()) {
      assert.ok(b.hit && b.x >= 0 && b.right <= targets.width && b.y >= 0 && b.bottom <= targets.height, b.id);
      for (const a of targets.boxes.slice(0, i)) {
        assert.ok(a.right <= b.x + 1 || b.right <= a.x + 1 || a.bottom <= b.y + 1 || b.bottom <= a.y + 1, `${a.id} overlaps ${b.id}`);
      }
    }
  } finally {
    await app.evaluate(({ BrowserWindow }) => { const w = BrowserWindow.getAllWindows()[0]; w.webContents.setZoomFactor(1); w.setSize(1280, 820); });
  }
});
