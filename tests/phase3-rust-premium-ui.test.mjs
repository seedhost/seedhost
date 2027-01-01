import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { getPremiumCatalog } from '../dist/src/premium/plans.js';

let browser;
before(async () => {
  browser = await chromium.launch({
    executablePath: existsSync(chromium.executablePath()) ? chromium.executablePath() : '/usr/bin/chromium',
    headless: false,
  });
});
after(async () => {
  await browser?.close();
});

function makeBaseState(server = null) {
  return {
    version: 'test',
    deviceId: 'a'.repeat(64),
    server,
    servers: server ? [{ id: server.id, name: server.name, game: server.game ?? 'minecraft', active: true, state: server.state, configured: true, playerPort: server.playerPort ?? 25565 }] : [],
    peers: [],
    logs: [],
    settings: {},
    relay: null,
    onboarding: { version: 1, step: 'server', dismissed: true, completed: true, skipped: [], draft: { name: 'My server', loader: 'vanilla', gameVersion: '1.21.1', memoryMiB: 2048 }, error: null },
    gateway: { enabled: false, localPort: 25565, state: 'off', detail: '' },
  };
}

async function openUi(t, { state, rustInfo = null, rustPublic = null, premiumStatus = null, agentState = null }) {
  const page = await browser.newPage({ viewport: { width: 1200, height: 820 } });
  t.after(() => page.close());
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  t.after(() => assert.deepEqual(errors, [], 'no uncaught renderer page errors'));
  await page.route('https://**/*', (route) => route.abort());
  const catalog = getPremiumCatalog();

  await page.addInitScript(({ state, rustInfo, rustPublic, premiumStatus, agentState, catalog }) => {
    window.phase3Fixture = {
      state,
      calls: [],
      rustInfo,
      rustPublic,
      premiumStatus: premiumStatus ?? {
        signedIn: true,
        baseUrl: 'http://127.0.0.1:47650',
        autoSyncOnStop: false,
        catalog,
        subscription: {
          username: 'alex',
          status: 'none',
          selection: { agent: 'none', cloudSync: 'none' },
          monthlyCents: 0,
          formattedMonthly: '$0.00/mo',
          cancelAtPeriodEnd: false,
          currentPeriodEnd: null,
          hasStripeCustomer: false,
          hasActiveSubscription: false,
          devMock: true,
          entitlements: {
            active: false,
            agentTier: 'none',
            agentBudgetCents: 0,
            agentBudgetMicroUsd: 0,
            agentModel: 'deepseek-flash',
            cloudSyncTier: 'none',
            cloudSyncQuotaBytes: 0,
          },
          aiUsage: { periodYm: '2026-12', messagesUsed: 0, tokensUsed: 0, spendMicroUsd: 0, budgetMicroUsd: 0, budgetPercentUsed: 0 },
          cloudSync: { usedBytes: 0, quotaBytes: 0, snapshotCount: 0 },
        },
        error: null,
      },
      agentState: agentState ?? { autoApproveSafeFixes: false, quota: null, messages: [], pendingProposals: [] },
    };
    window.seedhost = {
      onEvent: () => () => {},
      call: async (method, payload) => {
        const f = window.phase3Fixture;
        f.calls.push({ method, payload });
        if (method === 'getState') return f.state;
        if (method === 'listServerVersions') return { latest: '1.21.1', versions: [{ id: '1.21.1' }] };
        if (method === 'discoverJava') return [];
        if (method === 'listSnapshots') return [];
        if (method === 'accountStatus') return { signedIn: false, online: false };
        if (method === 'accountRequests' || method === 'accountFriendRequests' || method === 'accountFriends') return [];
        if (method === 'getRustInfo') return f.rustInfo;
        if (method === 'rustPublicAddressStatus') return f.rustPublic;
        if (method === 'premiumStatus') return f.premiumStatus;
        if (method === 'agentHelperState') return f.agentState;
        if (method === 'cloudSyncList') return { entitled: true, usedBytes: 1024 * 1024 * 50, quotaBytes: 15 * 1024 ** 3, snapshots: [] };
        if (method === 'premiumCheckout') return { mode: 'instant', subscription: f.premiumStatus.subscription };
        return undefined;
      },
    };
  }, { state, rustInfo, rustPublic, premiumStatus, agentState, catalog });

  await page.goto('file://' + fileURLToPath(new URL('../apps/desktop/index.html', import.meta.url)));
  await page.waitForFunction(() => document.querySelector('#activity-message').textContent.startsWith('Ready'));
  return page;
}

test('Setup Guide offers Rust as a game type, with a simplified preset-based setup form', async (t) => {
  const page = await openUi(t, { state: makeBaseState(null) });
  await page.locator('#create-server-empty').click();
  await page.waitForFunction(() => document.querySelector('#setup-dialog').open);
  assert.equal(await page.locator('#setup-choose-rust').isVisible(), false, 'Rust is not a first-screen choice');
  await page.locator('#setup-choose-create').click();
  assert.equal(await page.locator('.option-tiles-loaders #setup-choose-rust').isVisible(), true, 'Rust is a game type');
  assert.equal(await page.locator('#setup-create-form [value="purpur"]').count(), 0, 'Purpur is no longer offered');
  await page.locator('[name="setup-loader-choice"][value="fabric"]').check({ force: true });

  await page.locator('#setup-choose-rust').click();
  assert.equal(await page.locator('#setup-rust-form').isVisible(), true);
  assert.equal(await page.locator('#setup-choices').isVisible(), false);
  assert.equal(await page.locator('#setup-rust-worldsize').inputValue(), '3500');

  // Verify 1-click island size preset & style tiles update live preview and underlying inputs
  await page.locator('input[name="setup-rust-preset"][value="small"]').check({ force: true });
  assert.equal(await page.locator('#setup-rust-worldsize').inputValue(), '2500');
  assert.equal(await page.locator('#setup-rust-maxplayers').inputValue(), '16');
  assert.match(await page.locator('#setup-rust-preview-meta').textContent(), /Small island.*16 players/);

  await page.locator('input[name="setup-rust-style"][value="oxide"]').check({ force: true });
  assert.equal(await page.locator('#setup-rust-framework').inputValue(), 'oxide');
  assert.match(await page.locator('#setup-rust-preview-meta').textContent(), /Modded \(Oxide\)/);

  for (const back of ['#setup-rust-back', '#setup-back']) {
    if (back === '#setup-back') await page.locator('#setup-choose-rust').click();
    await page.locator(back).click();
    assert.equal(await page.locator('#setup-create-form').isVisible(), true, back);
    assert.equal(await page.locator('[name="setup-loader-choice"][value="fabric"]').isChecked(), true, back);
  }
  assert.equal(await page.locator('#setup-rust-form').isVisible(), false);
});

test('Rust server workspace displays status, Oxide toggle, join command, wipe controls, plugins, and online players', async (t) => {
  const rustSrv = {
    id: 'r'.repeat(32),
    name: 'Rust Squad',
    game: 'rust',
    state: 'running',
    playerPort: 28015,
    serverDir: '/fixture/rust',
    storeDir: '/fixture/store',
    snapshotId: 'a'.repeat(64),
    ownership: { state: 'owned', owner: 'a'.repeat(64) },
    profile: { executable: '/fixture/rust/RustDedicated.exe', args: ['-batchmode'] },
    mods: { server: [], client: [] },
    rust: { runtimeInstalled: true, pluginCount: 1, rconConnected: true, config: { modFramework: 'oxide' } },
  };
  const rustInfo = {
    serverId: rustSrv.id,
    runtimeInstalled: true,
    runtime: { appId: '258550', installedAt: Date.now(), platform: 'win32', executable: '/fixture/rust/RustDedicated.exe' },
    oxide: { version: '2.0.7000', installedAt: Date.now(), assetName: 'Oxide.Rust.zip' },
    rconConnected: true,
    liveStatus: { hostname: 'Rust Squad', version: '2540', map: 'Procedural Map', playersOnline: 1, maxPlayers: 60, fps: 30, entities: 95000, raw: '' },
    livePlayers: [{ steamId: '76561198000000099', displayName: 'Rusty', address: '1.2.3.4:1234', ping: 24, connectedSeconds: 300, violationLevel: 0, health: 100 }],
    plugins: [{ name: 'GatherRate', filename: 'GatherRate.cs', enabled: true, sizeBytes: 2048, modifiedAt: Date.now(), hasConfig: true, configPath: '/fixture/rust/oxide/config/GatherRate.json' }],
    config: { identity: 'seedhost', hostname: 'Rust Squad', description: 'Weekly wipe', headerImage: '', url: '', level: 'Procedural Map', worldSize: 3500, seed: 424242, maxPlayers: 60, port: 28015, queryPort: 28017, rconPort: 28016, saveInterval: 300, tickrate: 30, modFramework: 'oxide', pve: false, tags: 'weekly,modded', hasRconPassword: true },
  };
  const rustPublic = {
    state: 'ready',
    address: 'rust-squad.gl.at.ply.gg',
    port: 31234,
    connectCommand: 'client.connect rust-squad.gl.at.ply.gg:31234',
    detail: 'Players join via F1 console.',
  };

  const page = await openUi(t, { state: makeBaseState(rustSrv), rustInfo, rustPublic });
  await page.evaluate(() => window.seedNav.select('operate'));
  await page.waitForSelector('#rust-workspace:not([hidden])');

  assert.match(await page.locator('#server-heading').textContent(), /Rust server · Oxide/);
  assert.equal(await page.locator('#rust-connect-cmd').textContent(), 'client.connect rust-squad.gl.at.ply.gg:31234');
  assert.match(await page.locator('#rust-live-stats').textContent(), /30/);
  assert.match(await page.locator('#rust-player-list').textContent(), /Rusty/);
  assert.match(await page.locator('#rust-plugin-list').textContent(), /GatherRate/);
  assert.equal(await page.locator('#public-card').isVisible(), false, 'Minecraft Java playit card stays hidden on Rust server');
});

test('Redesigned SeedHost Premium storefront calculates live modular totals ($2.50 to $10.00/mo), updates receipt, and renders Agentic Server Engineer drawer', async (t) => {
  const catalog = getPremiumCatalog();
  const activePremium = {
    signedIn: true,
    baseUrl: 'http://127.0.0.1:47650',
    autoSyncOnStop: true,
    catalog,
    subscription: {
      username: 'alex',
      status: 'active',
      selection: { agent: 'agent_starter', cloudSync: 'sync_15gb' },
      monthlyCents: 500,
      formattedMonthly: '$5.00/mo',
      cancelAtPeriodEnd: false,
      currentPeriodEnd: Date.now() + 86400000,
      hasStripeCustomer: true,
      hasActiveSubscription: true,
      devMock: true,
      entitlements: {
        active: true,
        agentTier: 'agent_starter',
        agentBudgetCents: 150,
        agentBudgetMicroUsd: 1_500_000,
        agentModel: 'deepseek-flash',
        cloudSyncTier: 'sync_15gb',
        cloudSyncQuotaBytes: 15 * 1024 ** 3,
      },
      aiUsage: { periodYm: '2026-12', messagesUsed: 4, tokensUsed: 12000, spendMicroUsd: 45_000, budgetMicroUsd: 1_500_000, budgetPercentUsed: 3.0 },
      cloudSync: { usedBytes: 0, quotaBytes: 15 * 1024 ** 3, snapshotCount: 0 },
    },
    error: null,
  };
  const agentState = {
    autoApproveSafeFixes: false,
    quota: { periodYm: '2026-12', messagesUsed: 4, tokensUsed: 12000, spendMicroUsd: 45_000, budgetMicroUsd: 1_500_000, budgetPercentUsed: 3.0 },
    messages: [
      { id: 'u1', role: 'user', content: 'My server is lagging', timestamp: Date.now() - 5000 },
      {
        id: 'a1',
        role: 'assistant',
        model: 'deepseek-flash',
        content: 'Lowering view-distance to 8 will smooth out TPS.',
        toolTrace: [{ tool: 'read_server_summary', summary: 'Inspected server summary', ok: true }],
        proposals: [{
          id: '11111111-2222-3333-4444-555555555555',
          serverId: 'a'.repeat(32),
          tool: 'edit_server_property',
          title: 'Update server.properties: view-distance',
          summary: 'Change view-distance from 12 to 8',
          reason: 'Reduce chunk load',
          risk: 'safe',
          diffPreview: '- view-distance=12\n+ view-distance=8',
          args: { key: 'view-distance', value: '8' },
          status: 'pending',
          resultMessage: null,
          createdAt: Date.now(),
        }],
        timestamp: Date.now(),
      },
    ],
    pendingProposals: [],
  };

  const page = await openUi(t, { state: makeBaseState(null), premiumStatus: activePremium, agentState });

  // Open Premium page from sidebar footer
  await page.locator('#premium-tab').click();
  await page.waitForSelector('#premium-panel:not([hidden])');
  assert.equal(await page.locator('#modular-total-price').textContent(), '$5.00/mo');
  assert.match(await page.locator('.premium-receipt-fine').textContent(), /tax added at checkout/i);
  assert.match(await page.locator('#modular-receipt-items').textContent(), /Agentic Server Engineer/);
  assert.match(await page.locator('#modular-receipt-items').textContent(), /Cloud Sync & Storage/);

  // Click Power Host preset -> $10.00/mo (Pro AI + 50 GB Sync)
  await page.locator('.premium-preset-pill', { hasText: 'Power Host' }).click();
  assert.equal(await page.locator('#modular-total-price').textContent(), '$10.00/mo');

  // Exclude Cloud Sync, pick $2.50 Agent Standard only -> $2.50/mo
  await page.locator('[data-category="agent"][data-tier="agent_starter"]').click();
  await page.locator('[data-category="cloudSync"][data-tier="none"]').click();
  assert.equal(await page.locator('#modular-total-price').textContent(), '$2.50/mo');

  // Open DeepSeek V4.1 Flash Agentic Server Engineer drawer and verify monthly allowance + diagnostic trace + diff proposal card!
  assert.equal(await page.locator('#open-agent-helper-btn').count(), 0, 'no helper pill in the top bar');
  await page.evaluate(() => window.seedPremium.openAgent());
  await page.waitForSelector('#engineer-panel:not([hidden])');
  assert.equal(await page.locator('#agent-helper-drawer').evaluate(d => d.open), false, 'subscribers get the page, not the drawer');
  assert.match(await page.locator('#agent-quota-text').textContent(), /Monthly allowance: 3\.0% used \(4 turns\)/);
  assert.match(await page.locator('#agent-messages').textContent(), /Inspected server summary/);
  assert.match(await page.locator('#agent-messages').textContent(), /view-distance=8/);
  assert.equal(await page.locator('#agent-messages .agent-proposal button', { hasText: 'Approve & Apply' }).isVisible(), true);
});

test('Live Stripe Premium UI displays prorated Update Plan CTA, cancel-at-period-end banner, and Resume button', async (t) => {
  const catalog = getPremiumCatalog();
  const liveCanceling = {
    signedIn: true,
    baseUrl: 'https://premium.seedhost.org',
    autoSyncOnStop: false,
    catalog,
    subscription: {
      username: 'jordan',
      status: 'active',
      selection: { agent: 'agent_starter', cloudSync: 'none' },
      monthlyCents: 250,
      formattedMonthly: '$2.50/mo',
      cancelAtPeriodEnd: true,
      currentPeriodEnd: Date.now() + 15 * 86400000,
      hasStripeCustomer: true,
      hasActiveSubscription: true,
      devMock: false,
      entitlements: {
        active: true,
        agentTier: 'agent_starter',
        agentBudgetCents: 150,
        agentBudgetMicroUsd: 1_500_000,
        agentModel: 'deepseek-flash',
        cloudSyncTier: 'none',
        cloudSyncQuotaBytes: 0,
      },
      aiUsage: { periodYm: '2026-12', messagesUsed: 2, tokensUsed: 5000, spendMicroUsd: 15_000, budgetMicroUsd: 1_500_000, budgetPercentUsed: 1.0 },
      cloudSync: { usedBytes: 0, quotaBytes: 0, snapshotCount: 0 },
    },
    error: null,
  };
  const page = await openUi(t, { state: makeBaseState(null), premiumStatus: liveCanceling });
  await page.locator('#premium-tab').click();
  await page.waitForSelector('#premium-panel:not([hidden])');
  assert.equal(await page.locator('#premium-billing-alert').isVisible(), true);
  assert.match(await page.locator('#premium-billing-alert-text').textContent(), /Scheduled to cancel/);
  assert.equal(await page.locator('#premium-billing-alert-btn').textContent(), 'Resume subscription');

  // Upgrade to Pro + 15 GB -> shows in-place prorated CTA
  await page.locator('[data-category="agent"][data-tier="agent_pro"]').click();
  await page.locator('[data-category="cloudSync"][data-tier="sync_15gb"]').click();
  assert.equal(await page.locator('#premium-checkout-btn').textContent(), 'Update Plan ($7.50/mo · Prorated)');
});

test('past-due Premium shows card repair without offering a duplicate subscription', async t => {
  const premiumStatus = {
    signedIn: true, baseUrl: 'https://premium.seedhost.org', autoSyncOnStop: false, catalog: getPremiumCatalog(),
    subscription: { username: 'river', status: 'past_due', selection: { agent: 'agent_starter', cloudSync: 'none' },
      hasActiveSubscription: false, hasStripeCustomer: true, entitlements: { active: false },
      aiUsage: { budgetMicroUsd: 0, spendMicroUsd: 0 }, cloudSync: { quotaBytes: 0, usedBytes: 0, snapshotCount: 0 } },
  };
  const page = await openUi(t, { state: makeBaseState(null), premiumStatus });
  await page.locator('#premium-tab').click();
  const pro = page.locator('[data-category="agent"][data-tier="agent_pro"]');
  assert.ok(await pro.isDisabled());
  // Native clicks can't reach disabled radios. A queued event must not edit the repairable plan either.
  await pro.dispatchEvent('click');
  assert.equal(await pro.getAttribute('aria-checked'), 'false');
  assert.equal(await page.evaluate(() => window.phase3Fixture.calls.filter(c => c.method === 'premiumCheckout').length), 0);
  assert.match(await page.locator('#premium-billing-alert-btn').innerText(), /Update payment method/);
  assert.equal(await page.locator('#premium-checkout-btn').isDisabled(), true);
  assert.doesNotMatch(await page.locator('#premium-checkout-btn').innerText(), /Subscribe with Stripe/);
});

test('a dispute pause explains itself, keeps worlds visible, and offers no plan changes', async t => {
  const premiumStatus = {
    signedIn: true, baseUrl: 'https://premium.seedhost.org', autoSyncOnStop: false, catalog: getPremiumCatalog(),
    subscription: { username: 'river', status: 'active', selection: { agent: 'none', cloudSync: 'sync_15gb' },
      paused: 'dispute', pausedReason: 'Premium is paused while a payment dispute with your bank is open. Your worlds and backups are kept.',
      hasActiveSubscription: true, hasStripeCustomer: true, entitlements: { active: false },
      aiUsage: { budgetMicroUsd: 0, spendMicroUsd: 0 }, cloudSync: { quotaBytes: 0, usedBytes: 0, snapshotCount: 2 } },
  };
  const page = await openUi(t, { state: makeBaseState(null), premiumStatus });
  await page.locator('#premium-tab').click();
  await page.waitForSelector('#premium-panel:not([hidden])');
  assert.equal(await page.locator('#premium-plan-badge').textContent(), 'Paused');
  assert.equal(await page.locator('#premium-billing-alert').isVisible(), true);
  assert.match(await page.locator('#premium-billing-alert-text').textContent(), /dispute.*worlds and backups are kept/i);
  assert.equal(await page.locator('#premium-billing-alert-btn').isVisible(), false, 'nothing to click: the bank decides');
  const pro = page.locator('[data-category="agent"][data-tier="agent_pro"]');
  assert.ok(await pro.isDisabled());
  // Native clicks can't reach disabled radios. A queued event must not edit the repairable plan either.
  await pro.dispatchEvent('click');
  assert.equal(await pro.getAttribute('aria-checked'), 'false');
  assert.equal(await page.evaluate(() => window.phase3Fixture.calls.filter(c => c.method === 'premiumCheckout').length), 0);
  assert.equal(await page.locator('#premium-checkout-btn').isDisabled(), true);
});

test('Premium connection failures offer retry, not another login, and keep the chosen add-on', async t => {
  const page = await openUi(t, { state: makeBaseState() });
  await page.locator('#premium-tab').click();
  await page.evaluate(() => {
    const fixture = window.phase3Fixture;
    fixture.connected = fixture.premiumStatus;
    fixture.premiumStatus = { signedIn: false, account: { signedIn: true, username: 'alex' },
      catalog: fixture.connected.catalog, subscription: null, error: 'fetch failed' };
    window.dispatchEvent(new Event('seedhost-premium-account'));
  });
  await page.waitForFunction(() => !document.querySelector('#premium-account-pill').classList.contains('is-ok') &&
    document.querySelector('#premium-account-toggle-btn').textContent !== 'Account & Billing');
  await page.locator('[data-preset-sync="sync_15gb"][data-preset-agent="none"]').click();
  const checkout = page.locator('#premium-checkout-btn');
  assert.match(await checkout.textContent(), /retry/i);
  assert.match(await page.locator('#premium-account-pill').textContent(), /@alex/);
  assert.equal(await page.locator('#premium-auth-feedback').isVisible(), true);
  await page.evaluate(() => { window.phase3Fixture.premiumStatus = window.phase3Fixture.connected; });
  await checkout.click();
  await page.waitForFunction(() => document.querySelector('#premium-checkout-btn').textContent.includes('Subscribe with Stripe'), null, {timeout:3000});
  assert.equal(await page.evaluate(() => window.phase3Fixture.calls.filter(c => c.method === 'premiumCheckout').length), 0);
  await checkout.click();
  assert.deepEqual(await page.evaluate(() => window.phase3Fixture.calls.filter(c => c.method === 'premiumCheckout').map(c => c.payload)),
    [{selection: {agent: 'none', cloudSync: 'sync_15gb'}}]);
});

test('Rust server telemetry is text, even when a display label includes angle brackets', async t => {
  const rustSrv = { id: '7'.repeat(32), name: 'Harbor', game: 'rust', state: 'running', playerPort: 28015,
    serverDir: '/fixture/rust', storeDir: '/fixture/store', snapshotId: 'a'.repeat(64),
    ownership: { state: 'owned', owner: 'a'.repeat(64) }, profile: { executable: '/fixture/RustDedicated', args: [] },
    mods: { server: [], client: [] }, rust: { runtimeInstalled: true, pluginCount: 0, rconConnected: true, config: { modFramework: 'vanilla' } } };
  const rustInfo = { serverId: rustSrv.id, runtimeInstalled: true, oxide: null, rconConnected: true,
    liveStatus: { playersOnline: 10, maxPlayers: 60, fps: '<em>unstable</em>', entities: 9000 },
    livePlayers: [], plugins: [], config: { identity: 'seedhost', modFramework: 'vanilla', port: 28015, maxPlayers: 60 } };
  const page = await openUi(t, { state: makeBaseState(rustSrv), rustInfo });
  await page.evaluate(() => window.seedNav.select('operate'));
  await page.waitForSelector('#rust-live-stats strong', { timeout: 5000 });
  assert.match(await page.locator('#rust-live-stats').textContent(), /10\/60.*<em>unstable<\/em>/);
  assert.equal(await page.locator('#rust-live-stats em').count(), 0);
});
