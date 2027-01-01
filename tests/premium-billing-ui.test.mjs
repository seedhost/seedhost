import test from 'node:test';
import assert from 'node:assert/strict';
import { openShop, plan, respond, tick, hold, release, calls, changeStatus, emit } from './premium-dashboard-fixture.mjs';

const free = () => plan('none', 'none');
const handoff = { mode: 'stripe', sessionId: 'cs_test_fixture_receipt', checkoutUrl: 'https://checkout.example.invalid/' };
const payment = '#premium-checkout-btn', alert = '#premium-billing-alert-btn', toggle = '#premium-account-toggle-btn';
const pending = '#premium-checkout-pending', check = '#premium-recheck-btn';
async function openCheckout(t) {
  const page = await openShop(t, free(), { values: { premiumCheckout: handoff, premiumVerifyCheckout: { synced: false } } });
  await page.click('[data-preset-agent="agent_starter"][data-preset-sync="sync_15gb"]');
  await page.click(payment);
  await page.locator(pending).waitFor({ state: 'visible' });
  return page;
}

test('Waiting on Checkout never opens a second session; manual check works even after automatic polling ends', async t => {
  const page = await openCheckout(t);
  assert.ok(await page.locator(payment).isDisabled());
  assert.ok(await page.locator(check).isVisible());
  await page.evaluate(() => { const now = Date.now(); Date.now = () => now + 4 * 60_000; window.dispatchEvent(new Event('focus')); });
  await tick(page);
  assert.ok(await page.locator(check).isVisible());
  assert.match(await page.innerText(pending), /paused|stopped/i);
  await respond(page, { premiumVerifyCheckout: { synced: true, subscription: plan().subscription }, premiumStatus: plan() });
  await page.click(check);
  await page.locator(pending).waitFor({ state: 'hidden' });
  assert.match(await page.innerText('#premium-account-pill'), /\$5\.00/);
  assert.deepEqual((await calls(page, 'premiumVerifyCheckout')).at(-1), { sessionId: handoff.sessionId });
  assert.equal((await calls(page, 'premiumCheckout')).length, 1);
});

test('A single verification runs across consecutive focus events, stays recoverable on a failed status read and ignores an earlier cancel', async t => {
  const page = await openCheckout(t);
  await hold(page, 'premiumVerifyCheckout');
  await page.evaluate(() => { for (let i = 0; i < 3; i++) window.dispatchEvent(new Event('focus')); });
  assert.equal((await calls(page, 'premiumVerifyCheckout')).length, 1);
  await emit(page, { type: 'premium-return', sessionId: 'cs_test_old', status: 'canceled' });
  await page.evaluate(() => { window.premiumTest.errors.premiumVerifyCheckout = 'temporarily unavailable'; });
  await release(page, 'premiumVerifyCheckout');
  await tick(page);
  assert.ok(await page.locator(check).isEnabled());
  assert.match(await page.innerText(pending), /check again|try again|not confirmed/i);
  await emit(page, { type: 'premium-return', sessionId: handoff.sessionId, status: 'canceled' });
  assert.equal(await page.locator(pending).isVisible(), false);
  assert.equal(await page.locator(payment).isDisabled(), false);
});

test('Billing details open from the keyboard, show a renewal, dismiss on Escape and keep portal distinct from checkout', async t => {
  const page = await openShop(t, plan(), { values: { premiumPortal: { portalUrl: 'https://billing.example.invalid/' } } });
  await page.locator(toggle).press('Enter');
  assert.equal(await page.getAttribute(toggle, 'aria-expanded'), 'true');
  assert.match(await page.innerText('#premium-signed-in-detail'), /renews/i);
  assert.match(await page.innerText('#premium-signed-in-detail'), /\$5\.00/);
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('#premium-account-panel').isVisible(), false);
  assert.ok(await page.locator(toggle).evaluate(btn => btn === document.activeElement));
  await page.click(toggle);
  await page.click('#premium-portal-btn');
  assert.match(await page.innerText(pending), /billing/i);
  assert.doesNotMatch(await page.innerText(pending), /checkout/i);
  assert.equal(await page.locator('#premium-account-panel').isVisible(), false);
  await page.click(check);
  assert.equal((await calls(page, 'premiumVerifyCheckout')).length, 0);
  assert.equal((await calls(page, 'premiumCheckout')).length, 0);
  await page.click('#premium-stop-checking');
  assert.ok(await page.locator(pending).isHidden());
});

for (const dispute of [false, true]) test(`${dispute ? 'Dispute' : 'Past due'} is not a free plan or a second purchase`, async t => {
  const page = await openShop(t, plan('agent_starter', 'sync_15gb', {
    hasActiveSubscription: dispute, status: dispute ? 'active' : 'past_due', paused: dispute ? 'dispute' : null,
    entitlements: free().subscription.entitlements, formattedMonthly: '$0.00/mo', monthlyCents: 0, cancelAtPeriodEnd: true,
  }));
  const match = dispute ? /paused/i : /payment needed/i;
  assert.match(await page.innerText('#premium-account-pill'), match);
  assert.equal(await page.innerText('#modular-total-price'), '$5.00/mo');
  await page.click(toggle);
  assert.match(await page.innerText('#premium-signed-in-detail'), match);
  assert.ok(await page.locator(payment).isDisabled());
  assert.equal(await page.locator(alert).isVisible(), !dispute);
  if (!dispute) assert.match(await page.innerText(alert), /Update payment method/);
  assert.equal((await calls(page, 'premiumResume')).length, 0);
});

test('Scheduled cancellation resumes the existing subscription once, without updating an unchanged selection', async t => {
  const page = await openShop(t, plan('agent_starter', 'sync_15gb', { cancelAtPeriodEnd: true }));
  assert.ok(await page.locator(payment).isDisabled());
  assert.match(await page.innerText('#premium-billing-alert-text'), /Scheduled to cancel/);
  await respond(page, { premiumResume: { mode: 'updated', subscription: plan().subscription }, premiumStatus: plan() });
  await page.click(alert);
  await page.locator('#premium-billing-alert').waitFor({ state: 'hidden' });
  assert.equal((await calls(page, 'premiumResume')).length, 1);
  assert.equal((await calls(page, 'premiumCheckout')).length, 0);
});

test('A mismatched receipt or failed identity lookup cannot leave the previous bill visible or block an explicit retry', async t => {
  const page = await openShop(t);
  await page.click(toggle);
  const wrong = plan();
  wrong.account.username = 'valley';
  await changeStatus(page, wrong);
  assert.doesNotMatch(await page.innerText('#premium-panel'), /@river/);
  assert.match(await page.innerText(toggle), /retry/i);
  await page.evaluate(() => { window.premiumTest.errors.premiumStatus = 'failed status'; window.dispatchEvent(new Event('seedhost-account-changed')); });
  await tick(page);
  assert.ok(await page.locator('#premium-auth-feedback').isVisible());
  assert.ok(await page.locator(toggle).isEnabled());
  await respond(page, { premiumStatus: plan('agent_pro', 'none', { username: 'valley' }) });
  await page.evaluate(() => { delete window.premiumTest.errors.premiumStatus; });
  await page.click(toggle);
  await tick(page);
  assert.match(await page.innerText('#premium-account-pill'), /@valley/);
  assert.equal((await calls(page, 'premiumCheckout')).length, 0);
});

test('Closing a pending banner is not a cancellation and cannot consume a late verification', async t => {
  const page = await openCheckout(t);
  assert.ok(await page.locator('#premium-stop-checking').isVisible());
  await hold(page, 'premiumVerifyCheckout');
  await page.click(check);
  await page.click('#premium-stop-checking');
  const count = (await calls(page, 'premiumStatus')).length;
  await respond(page, { premiumVerifyCheckout: { synced: true, subscription: plan().subscription } });
  await release(page, 'premiumVerifyCheckout');
  await tick(page);
  assert.equal((await calls(page, 'premiumStatus')).length, count);
  assert.equal((await calls(page, 'premiumCheckout')).length, 1);
  assert.match(await page.innerText('#premium-account-pill'), /Free plan/i);
  assert.equal(await page.locator(pending).isVisible(), false);
});

test('A verified browser return waits for an active current receipt, even if the first status read is behind', async t => {
  const page = await openCheckout(t);
  await respond(page, { premiumVerifyCheckout: { synced: true, subscription: plan().subscription } });
  await emit(page, { type: 'premium-return', sessionId: handoff.sessionId, status: 'success' });
  await tick(page);
  assert.ok(await page.locator(pending).isVisible());
  assert.match(await page.innerText('#premium-account-pill'), /Free plan/i);
  await respond(page, { premiumStatus: plan() });
  await page.click(check);
  await page.locator(pending).waitFor({ state: 'hidden' });
  assert.match(await page.innerText('#premium-account-pill'), /\$5\.00/);
});

test('An unsuccessful identity check can recover after the first status request throws', async t => {
  const page = await openShop(t);
  await page.evaluate(() => { window.premiumTest.errors.premiumStatus = 'status offline'; window.dispatchEvent(new Event('seedhost-account-changed')); });
  await tick(page);
  assert.doesNotMatch(await page.innerText('#premium-panel'), /@river/);
  assert.match(await page.innerText(toggle), /retry/i);
  await page.evaluate(() => { delete window.premiumTest.errors.premiumStatus; });
  await page.click(toggle);
  await tick(page);
  assert.match(await page.innerText('#premium-account-pill'), /@river/);
  assert.equal((await calls(page, 'premiumCheckout')).length, 0);
});

test('A waiting Stripe checkout keeps its quoted receipt until dismissed; plan changes cannot race the handoff', async t => {
  const page = await openShop(t, free(), { values: { premiumCheckout: handoff } });
  await page.click('[data-preset-agent="agent_starter"][data-preset-sync="sync_15gb"]');
  await hold(page, 'premiumCheckout');
  await page.click(payment);
  const inspect = async () => {
    const lock = await page.evaluate(() => [...document.querySelectorAll('.premium-preset-pill, .modular-tier')].every(n => n.disabled));
    assert.ok(lock);
    assert.equal(await page.innerText('#modular-total-price'), '$5.00/mo');
  };
  await inspect();
  await release(page, 'premiumCheckout');
  await page.locator(pending).waitFor({ state: 'visible' });
  await inspect();
  await page.click('#premium-stop-checking');
  await page.click('[data-preset-agent="agent_pro"]');
  assert.equal(await page.innerText('#modular-total-price'), '$10.00/mo');
  assert.equal((await calls(page, 'premiumCheckout')).length, 1);
});

test('An unresolved connection shows an unverified receipt, not Free, while Retry preserves the draft', async t => {
  const page = await openShop(t, free());
  const offline = { ...free(), signedIn: false, subscription: null, error: 'offline' };
  await changeStatus(page, offline);
  assert.match(await page.innerText('#premium-plan-badge'), /not confirmed|unverified/i);
  await page.click('[data-preset-agent="agent_pro"]');
  await respond(page, { premiumStatus: free() });
  await page.click(payment);
  await tick(page);
  assert.equal((await calls(page, 'premiumCheckout')).length, 0);
  assert.equal(await page.innerText('#modular-total-price'), '$10.00/mo');
});

test('A paused, due or overdue account keeps its current repairable plan rather than editing a fictitious invoice', async t => {
  const page = await openShop(t);
  await page.click('[data-preset-agent="agent_pro"]');
  await changeStatus(page, plan('agent_starter', 'sync_15gb', { status: 'past_due', hasActiveSubscription: false,
    entitlements: free().subscription.entitlements, formattedMonthly: '$0.00/mo', monthlyCents: 0 }));
  assert.equal(await page.innerText('#modular-total-price'), '$5.00/mo');
  assert.equal(await page.locator('[data-tier=agent_pro]').isDisabled(), true);
  assert.equal(await page.locator(alert).isEnabled(), true);
  assert.equal((await calls(page, 'premiumCheckout')).length, 0);
});

test('Waiting for account repair also rejects queued preset and payment actions', async t => {
  const page = await openShop(t, plan('agent_starter', 'sync_15gb', { cancelAtPeriodEnd: true }));
  await changeStatus(page, plan('agent_starter', 'sync_15gb', { paused: 'dispute', entitlements: free().subscription.entitlements }));
  await page.dispatchEvent('[data-preset-agent="agent_pro"]', 'click');
  await page.dispatchEvent(payment, 'click'); await tick(page);
  await page.dispatchEvent(alert, 'click'); await tick(page);
  for (const action of ['premiumCheckout', 'premiumResume', 'premiumPortal']) assert.equal((await calls(page, action)).length, 0, action);
  assert.equal(await page.innerText('#modular-total-price'), '$5.00/mo');
});
