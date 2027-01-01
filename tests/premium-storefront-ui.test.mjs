import test from 'node:test';
import assert from 'node:assert/strict';
import { plan, openShop, tick, calls, changeStatus, gib } from './premium-dashboard-fixture.mjs';

const power = '[data-preset-agent="agent_pro"]';
const selected = '[role="radio"][aria-checked="true"]';
const text = (page, selector) => page.locator(selector).innerText({ timeout: 1500 });

test('Quick picks describe the actual tiers, take their prices from the catalog and only change the draft', async t => {
  const status = plan('none', 'none');
  status.catalog.agentPlans.find(p => p.id === 'agent_pro').priceCents = 501;
  const page = await openShop(t, status);
  const presets = page.locator('.premium-preset-pill');
  assert.equal(await presets.count(), 4);
  for (const [i, [description, price, agent, sync]] of [
    [/Standard only/i, '$2.50', 'agent_starter', 'none'], [/15 GB only/i, '$2.50', 'none', 'sync_15gb'],
    [/Standard \+ 15 GB/i, '$5.00', 'agent_starter', 'sync_15gb'], [/Pro \+ 50 GB/i, '$10.01', 'agent_pro', 'sync_50gb'],
  ].entries()) {
    const pick = presets.nth(i);
    assert.match(await pick.innerText(), description);
    assert.ok((await pick.innerText()).includes(price));
    await pick.press(i % 2 ? 'Enter' : 'Space');
    assert.equal(await pick.getAttribute('aria-pressed'), 'true');
    assert.equal(await page.locator('.premium-preset-pill[aria-pressed=true]').count(), 1);
    assert.deepEqual(await page.locator(selected).evaluateAll(rows => rows.map(r => r.dataset.tier)), [agent, sync]);
    assert.equal(await text(page, '#modular-total-price'), price + '/mo');
  }
  assert.equal((await calls(page, 'premiumCheckout')).length, 0);
  assert.equal(await page.locator('#premium-open-engineer').isVisible(), false);
  assert.equal(await page.locator('#premium-manage-cloud').isVisible(), false);
});

test('Tier radios support directional keys and do not lose the selected node or focus on state reads', async t => {
  const page = await openShop(t);
  const buttons = page.locator('#modular-agent-tiers [role=radio]');
  assert.deepEqual(await buttons.evaluateAll(rows => rows.map(b => b.tabIndex)), [-1, 0, -1]);
  await buttons.nth(1).focus();
  for (const [key, tier] of [['ArrowRight', 2], ['ArrowDown', 0], ['ArrowLeft', 2], ['Home', 0], ['End', 2], ['ArrowUp', 1]]) {
    await page.keyboard.press(key);
    assert.equal(await buttons.nth(tier).getAttribute('aria-checked'), 'true');
    assert.ok(await buttons.nth(tier).evaluate(btn => document.activeElement === btn));
  }
  assert.ok(await page.evaluate(async () => {
    const before = document.activeElement;
    window.dispatchEvent(new CustomEvent('seedhost-state-read', { detail: window.premiumTest.values.getState }));
    await window.seedPremium.refresh();
    return before.isConnected && document.activeElement === before;
  }));
});

test('A live receipt distinguishes selected allowances from used capacity and links directly to the two owned tools', async t => {
  const page = await openShop(t);
  const rows = page.locator('#modular-receipt-items > li');
  assert.equal(await rows.count(), 2);
  assert.match(await rows.nth(0).innerText(), /Standard[\s\S]*\$1\.50/);
  assert.match(await rows.nth(1).innerText(), /15 GB[\s\S]*Cloud Groups/i);
  assert.match(await text(page, '#premium-agent-usage'), /\$0\.30.*used.*\$0\.15.*pending/i);
  assert.match(await text(page, '#premium-cloud-usage'), /5(?:\.00)? GB.*used/i);
  assert.match(await text(page, '#premium-group-value'), /<name>\.play\.seedhost\.org/);
  assert.match(await text(page, '#premium-open-engineer'), /Open Server Engineer/);
  await page.click('#premium-open-engineer');
  await page.waitForSelector('#engineer-panel:not([hidden])');
  await page.click('#premium-tab');
  await page.click('#premium-manage-cloud');
  assert.ok(await page.locator('#cloud-backups-dialog').isVisible());
  assert.equal((await calls(page, 'premiumCheckout')).length, 0);
});

test('Active upgrades, equal-price swaps, storage reductions and cancellations have different effects before checkout', async t => {
  const page = await openShop(t);
  const preview = () => text(page, '#premium-plan-change');
  await page.click(power);
  assert.match(await preview(), /\$5\.00.*→.*\$10\.00.*prorated/i);
  assert.match(await preview(), /charge|invoice/i);
  assert.match(await text(page, '#modular-receipt-items'), /Standard\s*→\s*Pro[\s\S]*\$3\.00[\s\S]*15 GB\s*→\s*50 GB/);
  await page.click('#premium-revert-btn');
  assert.equal(await text(page, '#modular-total-price'), '$5.00/mo');
  assert.equal(await page.locator('#premium-plan-change').isVisible(), false);
  await page.click('[data-category=cloudSync][data-tier=none]');
  await page.click('[data-tier=agent_pro]');
  assert.match(await preview(), /\$5\.00.*→.*\$5\.00.*prorated/i);
  assert.match(await text(page, '#modular-receipt-items'), /15 GB\s*→\s*(none|not included)/i);
  await page.click('[data-category=agent][data-tier=none]');
  assert.match(await preview(), /end of|paid period|period end/i);
  assert.doesNotMatch(await preview(), /prorated/i);
  assert.match(await text(page, '#premium-checkout-btn'), /Cancel at End of Period/);
  await changeStatus(page, plan('agent_pro', 'sync_50gb', { cloudSync: { usedBytes: 21 * gib, quotaBytes: 50 * gib } }));
  await page.click('[data-tier=sync_15gb]');
  assert.match(await preview(), /21(?:\.00)? GB.*15 GB/i);
  assert.match(await preview(), /uploads|space/i);
  assert.equal((await calls(page, 'premiumCheckout')).length, 0);
});

test('No claim that Cloud Groups are live on a service without a group home', async t => {
  const page = await openShop(t, plan('none', 'sync_15gb', { cloudSync: { groupsAvailable: false, usedBytes: 0, quotaBytes: 15 * gib } }));
  assert.match(await text(page, '#premium-group-value'), /not enabled|unavailable/i);
  assert.doesNotMatch(await text(page, '#modular-receipt-items'), /includes Cloud Groups/i);
  assert.match(await text(page, '.premium-free-box'), /Always free in SeedHost/);
});

test('Both themes fit normal and compact layouts with a readable lead, plan state and group address', async t => {
  const page = await openShop(t);
  for (const [width, height] of [[960, 660], [1280, 820], [1440, 900]]) {
    await page.setViewportSize({ width, height });
    for (const theme of ['light', 'dark']) {
      await page.evaluate(theme => { document.documentElement.dataset.theme = theme; }, theme);
      for (const status of [plan(), plan('none', 'none'), plan('agent_pro', 'sync_50gb', { cancelAtPeriodEnd: true })]) {
        await changeStatus(page, status);
        await tick(page);
        const result = await page.evaluate(() => {
          const p = document.getElementById('premium-panel');
          const lead = getComputedStyle(p.querySelector('.page-lead')).color;
          const title = getComputedStyle(p.querySelector('h1')).color;
          const cuts = [...p.querySelectorAll('button, .modular-tier *, .premium-receipt *, .premium-header *')]
            .filter(n => n.clientWidth && n.scrollWidth > n.clientWidth + 1 && getComputedStyle(n).display !== 'inline')
            .map(n => n.id || n.className);
          return { cuts, readable: lead === title, wide: p.scrollWidth - p.clientWidth, tall: p.scrollHeight - p.clientHeight };
        });
        assert.deepEqual(result, { cuts: [], readable: true, wide: 0, tall: 0 }, `${width} ${theme} ${JSON.stringify(result)}`);
        assert.ok(await page.locator('#premium-group-value').isVisible());
      }
    }
  }
});

test('An upgrade uses the subscribed price as its reference and rounds half cents in usage from integer microdollars', async t => {
  const status = plan();
  status.subscription.monthlyCents = 450;
  status.subscription.formattedMonthly = '$4.50/mo';
  status.subscription.aiUsage.spendMicroUsd = 435000;
  const page = await openShop(t, status);
  assert.match(await text(page, '#premium-agent-usage'), /\$0\.44 used/);
  assert.equal(await text(page, '#modular-total-price'), '$4.50/mo');
  assert.match(await text(page, '#premium-rate-note'), /current rate|list prices|price difference/i);
  await page.click(power);
  assert.match(await text(page, '#premium-plan-change'), /\$4\.50.*→.*\$10\.00/i);
});

test('A disabled group service and a legacy service never promise a group home or automatic retention in the receipt', async t => {
  const status = plan();
  status.subscription.cloudSync = { groupsAvailable: false, usedBytes: 123, quotaBytes: 15 * gib };
  const page = await openShop(t, status);
  await page.setViewportSize({ width: 1480, height: 940 });
  await tick(page);
  assert.doesNotMatch(await text(page, '.premium-modules'), /always-on|how many automatic/i);
  delete status.subscription.cloudSync.groupsAvailable;
  await changeStatus(page, status);
  assert.match(await text(page, '#premium-cloud-detail'), /where available/i);
  assert.doesNotMatch(await text(page, '.premium-modules'), /how many automatic/i);
  status.subscription.cloudSync.groupsAvailable = true;
  status.subscription.cloudSync.maxUploadBytes = gib;
  await changeStatus(page, status);
  assert.match(await text(page, '.premium-modules'), /always-on/i);
  assert.match(await text(page, '.premium-modules'), /how many automatic/i);
});
