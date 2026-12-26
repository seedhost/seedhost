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
