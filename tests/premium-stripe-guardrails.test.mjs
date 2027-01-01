import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { PremiumService } from '../dist/src/premium/server.js';
import { buildStripeSignatureHeaderForTest } from '../dist/src/premium/stripe.js';

const plan = { agent: 'agent_starter', cloudSync: 'none' };
const metadata = { seedhost_username: 'river', selection: JSON.stringify(plan) };
const end = Math.floor(Date.now() / 1000) + 86400 * 23;
async function fixture(t) {
  let self;
  const root = await mkdtemp(path.join(process.env.TMPDIR || tmpdir(), 'premium-checkout-'));
  const webhookSecret = randomUUID();
  const sub = { id: 'sub_current', customer: 'cus_1', status: 'active', metadata,
    items: { data: [{ id: 'si_current', current_period_end: end, price: { id: 'price_starter' } }] } };
  const session = { id: 'cs_test_current', mode: 'subscription', customer: 'cus_1', metadata,
    subscription: sub, status: 'complete', payment_status: 'paid' };
  const calls = [];
  // Refunds and disputes (customer cus_1 paid charge ch_1). Webhook payloads are never trusted: the service re-reads these.
  const charge = { id: 'ch_1', customer: 'cus_1', amount: 750, amount_refunded: 0, refunded: false };
  const dispute = { id: 'dp_1', charge: 'ch_1', status: 'needs_response' };
  const api = createServer(async (req, res) => {
    let body = '';
    for await (const c of req) body += c;
    const form = Object.fromEntries(new URLSearchParams(body));
    const route = `${req.method} ${req.url.split('?')[0]}`;
    calls.push({ route, form, key: req.headers['idempotency-key'], version: req.headers['stripe-version'] });
    let reply;
    if (self?.fail) { res.statusCode = 503; res.end('{"error":{"message":"unavailable"}}'); return; }
    switch (route) {
      case 'POST /v1/checkout/sessions': reply = { id: session.id, url: 'https://checkout.stripe.com/c/pay/test' }; break;
      case 'GET /v1/checkout/sessions/cs_test_current': reply = session; break;
      case 'POST /v1/checkout/sessions/cs_test_current/expire': reply = { ...session, status: 'expired' }; break;
      case 'POST /v1/billing_portal/sessions': reply = { url: 'https://billing.stripe.com/p/session/test' }; break;
      case 'POST /v1/subscriptions/sub_current': sub.cancel_at_period_end = form.cancel_at_period_end === 'true'; reply = sub; break;
      case 'GET /v1/subscriptions/sub_current': reply = sub; break;
      case 'DELETE /v1/subscriptions/sub_current': sub.status = 'canceled'; reply = sub; break;
      case 'GET /v1/charges/ch_1': reply = charge; break;
      case 'GET /v1/disputes/dp_1': reply = dispute; break;
      default: res.statusCode = 404; reply = {};
    }
    const snapshot = JSON.stringify(reply);
    await self?.onReply?.(route);
    res.end(snapshot);
  });
  await new Promise(resolve => api.listen(0, '127.0.0.1', resolve));
  const service = new PremiumService({ root, stripe: { secretKey: randomUUID(), webhookSecret,
    apiBase: `http://127.0.0.1:${api.address().port}`, portalConfiguration: 'bpc_seedhost', priceIds: { agent_starter: 'price_starter' } } });
  t.after(async () => { await service.close(); api.closeAllConnections(); api.close(); await rm(root, { recursive: true, force: true }); });
  const { baseUrl } = await service.start();
  const store = service.store;
  const { token } = store.createSession('river');
  const post = (action, body = {}) => fetch(`${baseUrl}/v1/subscription/${action}`, {
    method: 'POST', headers: { authorization: 'Bearer ' + token }, body: JSON.stringify(body),
  });
  const event = async (type, object, id = randomUUID()) => {
    const body = JSON.stringify({ type, id, data: { object } });
    return fetch(baseUrl + '/v1/webhooks/stripe', { method: 'POST', body,
      headers: { 'stripe-signature': buildStripeSignatureHeaderForTest(body, webhookSecret) } });
  };
  const verify = () => post('verify-checkout', { sessionId: session.id }).then(r => r.json());
  return self = { sub, session, baseUrl, event, post, store, calls, verify, charge, dispute, token };
}

test('completed but unpaid Checkout cannot unlock Premium or claim success in the browser', async t => {
  const f = await fixture(t);
  f.session.payment_status = 'unpaid';
  assert.equal((await f.verify()).synced, false);
  const html = await (await fetch(f.baseUrl + '/premium/success?session_id=' + f.session.id)).text();
  assert.doesNotMatch(html, /plan is active|status=success/i);
  assert.equal(f.store.getEntitlements('river').active, false);
});

test('unpaid webhook waits for asynchronous payment and repeated delivery preserves the paid period', async t => {
  const f = await fixture(t);
  const pending = { ...f.session, subscription: f.sub.id, payment_status: 'unpaid' };
  f.session.payment_status = 'unpaid';
  await f.event('checkout.session.completed', pending);
  await f.event('customer.subscription.created', f.sub);
  assert.equal(f.store.getEntitlements('river').active, false);
  f.session.payment_status = 'paid';
  const paid = { ...pending, payment_status: 'paid' };
  assert.equal((await f.event('checkout.session.async_payment_succeeded', paid)).status, 200);
  assert.equal(f.store.getEntitlements('river').active, true);
  assert.equal(f.store.getUser('river').currentPeriodEnd, end * 1000);
});

test('current Stripe item periods survive verify, cancellation, resume and webhook sync', async t => {
  const f = await fixture(t);
  assert.equal((await f.verify()).subscription.currentPeriodEnd, end * 1000);
  f.sub.items.data[0].current_period_end += 60;
  const canceled = await (await f.post('checkout', { selection: { agent: 'none', cloudSync: 'none' } })).json();
  assert.equal(canceled.subscription.currentPeriodEnd, (end + 60) * 1000);
  f.sub.items.data[0].current_period_end += 60;
  assert.equal((await (await f.post('resume')).json()).subscription.currentPeriodEnd, (end + 120) * 1000);
  f.sub.items.data[0].current_period_end += 60;
  await f.event('customer.subscription.updated', f.sub);
  assert.equal(f.store.getUser('river').currentPeriodEnd, (end + 180) * 1000);
});

test('past-due subscribers must repair payment, not start duplicate Checkout; portal uses bootstrap config', async t => {
  const f = await fixture(t);
  await f.verify();
  f.sub.status = 'past_due';
  await f.event('invoice.payment_failed', { customer: 'cus_1', parent: { subscription_details: { subscription: f.sub.id } } });
  assert.equal(f.store.getUser('river').status, 'past_due');
  assert.equal((await f.post('checkout', { selection: plan })).status, 409);
  assert.equal(f.calls.some(c => c.route === 'POST /v1/checkout/sessions'), false);
  assert.equal((await f.post('portal')).status, 200);
  assert.equal(f.calls.at(-1).form.configuration, 'bpc_seedhost');
});

test('late invoices, deletions and old checkout returns cannot replace the current subscription', async t => {
  const f = await fixture(t);
  await f.verify();
  await f.event('invoice.payment_failed', { customer: 'cus_1', parent: { subscription_details: { subscription: 'sub_old' } } });
  await f.event('customer.subscription.deleted', { ...f.sub, id: 'sub_old' });
  f.session.subscription = { ...f.sub, id: 'sub_old', status: 'canceled' };
  assert.equal((await f.verify()).synced, false);
  assert.equal(f.store.getUser('river').stripeSubscriptionId, f.sub.id);
  assert.equal(f.store.getUser('river').status, 'active');
});

test('an older failed invoice cannot mark a current paid subscription past due', async t => {
  const f = await fixture(t);
  await f.verify();
  await f.event('invoice.payment_failed', { customer: 'cus_1', parent: { subscription_details: { subscription: f.sub.id } } });
  assert.equal(f.store.getUser('river').status, 'active');
  f.sub.status = 'past_due';
  await f.event('invoice.payment_failed', { customer: 'cus_1', parent: { subscription_details: { subscription: f.sub.id } } });
  assert.equal(f.store.getUser('river').status, 'past_due');
});

test('a stale subscription update cannot overwrite the plan Stripe currently holds', async t => {
  const f = await fixture(t);
  await f.verify();
  await f.event('customer.subscription.updated', { ...f.sub, status: 'past_due', cancel_at_period_end: true });
  const user = f.store.getUser('river');
  assert.equal(user.status, 'active');
  assert.equal(user.cancelAtPeriodEnd, false);
});

test('webhook write failure rolls back the event marker so Stripe can retry', async t => {
  const f = await fixture(t);
  await f.verify();
  const save = f.store.upsertUserSubscription;
  f.store.upsertUserSubscription = () => { throw new Error('temporary write failure'); };
  f.sub.cancel_at_period_end = true;
  const fire = () => f.event('customer.subscription.updated', { ...f.sub, cancel_at_period_end: true }, 'evt_retry');
  assert.equal((await fire()).status, 500);
  f.store.upsertUserSubscription = save;
  assert.equal((await fire()).status, 200);
  assert.equal(f.store.getUser('river').cancelAtPeriodEnd, true);
  assert.equal((await (await fire()).json()).duplicate, true);
});

test('two devices and retries cannot open separate payable Checkouts for one account', async t => {
  const f = await fixture(t);
  Object.assign(f.session, { status: 'open', payment_status: 'unpaid', url: 'https://checkout.stripe.com/c/pay/test' });
  const checkout = () => f.post('checkout', { selection: plan, successUrl: 'https://example.org/ignore' });
  const responses = await Promise.all([checkout(), checkout()]);
  assert.ok(responses.some(r => r.ok));
  assert.ok(responses.every(r => r.ok || r.status === 409));
  const retried = await (await checkout()).json();
  assert.equal(retried.sessionId, f.session.id);
  const creates = () => f.calls.filter(c => c.route === 'POST /v1/checkout/sessions');
  assert.equal(creates().length, 1);
  assert.ok(creates()[0].key);
  assert.ok(creates()[0].form.success_url.startsWith(f.baseUrl + '/premium/success?'));
  f.session.status = 'complete';
  assert.equal((await checkout()).status, 409, 'wait for asynchronous settlement');
  f.session.payment_status = 'paid';
  assert.equal((await (await checkout()).json()).subscription.status, 'active');
  assert.equal(creates().length, 1);
});

test('a failed asynchronous payment allows a fresh Checkout with a different idempotency key', async t => {
  const f = await fixture(t);
  f.session.payment_status = 'unpaid';
  const checkout = () => f.post('checkout', { selection: plan });
  assert.ok((await checkout()).ok);
  await f.event('checkout.session.async_payment_failed', f.session);
  assert.ok((await checkout()).ok);
  assert.notEqual(f.calls[0].key, f.calls.at(-1).key);
});

test('scheduled cancellation stops paid access at period end even if the deletion webhook is late', async t => {
  const f = await fixture(t);
  const user = { username: 'river', stripeSubscriptionId: f.sub.id, status: 'active', selection: plan, cancelAtPeriodEnd: true };
  f.store.upsertUserSubscription({ ...user, currentPeriodEnd: Date.now() + 60000 });
  assert.equal(f.store.getEntitlements('river').active, true);
  f.store.upsertUserSubscription({ ...user, currentPeriodEnd: Date.now() - 1000 });
  assert.equal(f.store.getEntitlements('river').active, false);
});

test('changing the selection expires the old open Checkout before issuing a replacement', async t => {
  const f = await fixture(t);
  f.session.status = 'open';
  assert.ok((await f.post('checkout', { selection: plan })).ok);
  assert.ok((await f.post('checkout', { selection: { agent: 'agent_pro', cloudSync: 'none' } })).ok);
  assert.deepEqual(f.calls.filter(c => c.route.startsWith('POST ')).map(c => c.route), [
    'POST /v1/checkout/sessions', 'POST /v1/checkout/sessions/cs_test_current/expire', 'POST /v1/checkout/sessions',
  ]);
});

test('every Stripe request pins the API version the integration was tested against', async t => {
  const { STRIPE_API_VERSION } = await import('../dist/src/premium/stripe.js');
  assert.equal(STRIPE_API_VERSION, '2026-12-16.endive');
  const f = await fixture(t);
  await f.verify();
  await f.event('customer.subscription.updated', { ...f.sub });
  assert.ok(f.calls.length >= 2);
  for (const call of f.calls) assert.equal(call.version, STRIPE_API_VERSION, call.route);
});

// ---- Refunds and disputes (owner's policy, 2026-12-20): a refund ends Premium right away; a bank dispute pauses
// Premium until it is settled (won: back on; lost: ended). Worlds and backups are always kept.
const cancels = f => f.calls.filter(c => c.route === 'DELETE /v1/subscriptions/sub_current');
const snapshot = async f => (await fetch(f.baseUrl + '/v1/subscription', { headers: { authorization: 'Bearer ' + f.token } })).json();

test('a full refund ends Premium right away, even if the event snapshot is stale', async t => {
  const f = await fixture(t);
  await f.verify();
  assert.equal(f.store.getEntitlements('river').active, true);
  Object.assign(f.charge, { amount_refunded: 750, refunded: true });
  assert.equal((await f.event('charge.refunded', { id: 'ch_1', customer: 'cus_1', refunded: false })).status, 200);
  assert.equal(cancels(f).length, 1, 'the subscription is canceled in Stripe now, not at period end');
  const user = f.store.getUser('river');
  assert.equal(user.status, 'canceled');
  assert.equal(user.stripeSubscriptionId, null);
  assert.equal(f.store.getEntitlements('river').active, false);
  await f.event('customer.subscription.deleted', { ...f.sub });
  assert.equal(f.store.getEntitlements('river').active, false);
});

test('a partial refund is a goodwill credit: Premium continues', async t => {
  const f = await fixture(t);
  await f.verify();
  Object.assign(f.charge, { amount_refunded: 250, refunded: false });
  await f.event('charge.refunded', { id: 'ch_1', customer: 'cus_1', refunded: true });
  assert.equal(cancels(f).length, 0);
  assert.equal(f.store.getEntitlements('river').active, true);
});

test('a refund for someone else\'s charge changes nothing here', async t => {
  const f = await fixture(t);
  await f.verify();
  Object.assign(f.charge, { customer: 'cus_other', amount_refunded: 750, refunded: true });
  await f.event('charge.refunded', { id: 'ch_1', customer: 'cus_1' });
  assert.equal(cancels(f).length, 0);
  assert.equal(f.store.getEntitlements('river').active, true);
});

test('a dispute pauses Premium without touching saved worlds, and winning it turns Premium back on', async t => {
  const f = await fixture(t);
  await f.verify();
  const saved = f.store.insertCloudSnapshot({ username: 'river', serverId: 'world-1', serverName: 'World', game: 'minecraft', snapshotId: 's1', objectKey: 'k/1', sizeBytes: 10, sha256: 'a'.repeat(64), encrypted: true, note: 'before dispute' });
  await f.event('charge.dispute.created', { id: 'dp_1', charge: 'ch_1' });
  assert.equal(f.store.getEntitlements('river').active, false);
  const paused = await snapshot(f);
  assert.equal(paused.paused, 'dispute');
  assert.match(paused.pausedReason, /dispute/i);
  assert.equal(cancels(f).length, 0, 'a dispute alone does not cancel');
  assert.ok(f.store.getCloudSnapshot('river', saved.id), 'worlds are always kept');
  assert.equal((await f.post('checkout', { selection: plan })).status, 409, 'no plan changes while a dispute is open');
  f.dispute.status = 'won';
  await f.event('charge.dispute.closed', { id: 'dp_1', charge: 'ch_1', status: 'lost' });
  assert.equal(f.store.getEntitlements('river').active, true, 'Stripe says won, whatever the payload claims');
  assert.equal((await snapshot(f)).paused, null);
});

test('losing a dispute ends Premium; worlds are still kept', async t => {
  const f = await fixture(t);
  await f.verify();
  const saved = f.store.insertCloudSnapshot({ username: 'river', serverId: 'world-1', serverName: 'World', game: 'minecraft', snapshotId: 's1', objectKey: 'k/1', sizeBytes: 10, sha256: 'a'.repeat(64), encrypted: true, note: 'kept' });
  await f.event('charge.dispute.created', { id: 'dp_1', charge: 'ch_1' });
  f.dispute.status = 'lost';
  await f.event('charge.dispute.closed', { id: 'dp_1', charge: 'ch_1' });
  assert.equal(cancels(f).length, 1);
  assert.equal(f.store.getUser('river').status, 'canceled');
  assert.equal(f.store.getEntitlements('river').active, false);
  assert.equal((await snapshot(f)).paused, null);
  assert.ok(f.store.getCloudSnapshot('river', saved.id));
});

test('a late "dispute created" event after the dispute was already won does not pause Premium', async t => {
  const f = await fixture(t);
  await f.verify();
  f.dispute.status = 'won';
  await f.event('charge.dispute.created', { id: 'dp_1', charge: 'ch_1', status: 'needs_response' });
  assert.equal(f.store.getEntitlements('river').active, true);
});

test('a dispute that arrives before the checkout webhook (real Stripe ordering) still pauses Premium', async t => {
  const f = await fixture(t);
  await f.event('charge.dispute.created', { id: 'dp_1', charge: 'ch_1' });
  await f.verify();
  assert.equal(f.store.getEntitlements('river').active, false);
  assert.equal((await snapshot(f)).paused, 'dispute');
});

test('a Checkout that Stripe never opened blocks neither another plan nor a later try', async t => {
  const f = await fixture(t);
  const pro = { agent: 'agent_pro', cloudSync: 'none' };
  f.session.status = 'open'; f.session.payment_status = 'unpaid';
  f.fail = true;
  assert.equal((await f.post('checkout', { selection: plan })).status >= 500, true);
  f.fail = false;
  assert.equal((await f.post('checkout', { selection: pro })).status, 200, 'another plan right after the outage');
  f.store.db.exec('DELETE FROM checkout_attempts');
  f.fail = true; await f.post('checkout', { selection: plan }); f.fail = false;
  f.store.db.exec('UPDATE checkout_attempts SET created_at = created_at - 90000000');
  assert.equal((await f.post('checkout', { selection: plan })).status, 200, 'the same plan a day later');
  const keys = f.calls.filter(c => c.route === 'POST /v1/checkout/sessions').map(c => c.key);
  assert.equal(new Set(keys).size, keys.length, 'a new try never reuses an old key');
});

test('Resume respects a bank dispute and leaves the scheduled end intact until it is settled', async t => {
  const f = await fixture(t);
  await f.verify();
  const off = { agent: 'none', cloudSync: 'none' };
  assert.equal((await f.post('checkout', { selection: off })).status, 200);
  assert.equal(f.sub.cancel_at_period_end, true);
  await f.event('charge.dispute.created', { id: f.dispute.id });
  const before = f.calls.length;
  const paused = await f.post('resume');
  assert.equal(paused.status, 409);
  assert.match((await paused.json()).error, /dispute/i);
  assert.equal(f.calls.length, before, 'no remote billing mutation');
  assert.equal(f.store.getUser('river').cancelAtPeriodEnd, true);
  f.dispute.status = 'won';
  await f.event('charge.dispute.closed', { id: f.dispute.id });
  assert.equal((await f.post('resume')).status, 200);
  assert.equal(f.sub.cancel_at_period_end, false);
});

for (const action of ['resume', 'cancel', 'webhook']) {
  for (const change of ['rename', 'replacement']) {
    test(`${action} replies stay with the original subscription during ${change}`, async t => {
      const f = await fixture(t);
      f.sub.cancel_at_period_end = action === 'resume';
      await f.verify();
      f.store.linkAccount('a'.repeat(32), 'river');
      let moved = false;
      f.onReply = route => {
        if (moved || route !== (action === 'webhook' ? 'GET' : 'POST') + ' /v1/subscriptions/sub_current') return;
        moved = true;
        if (change === 'rename') f.store.moveAccount({ from: 'river', to: 'forest', account: 'a'.repeat(32) });
        else f.store.upsertUserSubscription({ username: 'river', stripeSubscriptionId: 'sub_replacement',
          status: 'active', selection: { ...plan, agent: 'agent_pro' } });
      };
      if (action === 'webhook') f.sub.cancel_at_period_end = true;
      const response = action === 'webhook' ? await f.event('customer.subscription.updated', f.sub)
        : action === 'resume' ? await f.post('resume') : await f.post('checkout', { selection: { agent: 'none', cloudSync: 'none' } });
      assert.ok(moved, 'the change landed during the request');
      if (change === 'rename') {
        assert.equal(f.store.getUser('river').stripeSubscriptionId, null, 'do not restore the old name');
        assert.equal(f.store.getUser('forest').cancelAtPeriodEnd, action !== 'resume');
      } else {
        assert.equal(f.store.getUser('river').stripeSubscriptionId, 'sub_replacement');
        assert.equal(f.store.getUser('river').selection.agent, 'agent_pro');
      }
      assert.equal(response.status, action === 'webhook' ? 200 : 409, 'no stale client confirmation');
    });
  }
}

for (const kind of ['charge.refunded', 'charge.dispute.closed']) {
  test(`Redelivered ${kind} never acts on a later subscription`, async t => {
    const f = await fixture(t);
    await f.verify();
    f.charge.refunded = true;
    f.dispute.status = 'lost';
    const event = () => f.event(kind, { id: kind === 'charge.refunded' ? f.charge.id : f.dispute.id }, 'evt_reversal');
    const both = await Promise.all([event(), event()]);
    assert.ok(both.every(r => r.ok));
    assert.equal(cancels(f).length, 1);
    assert.equal(f.store.getUser('river').status, 'canceled');
    f.store.upsertUserSubscription({ username: 'river', stripeSubscriptionId: 'sub_new', status: 'active', selection: plan });
    const count = f.calls.length;
    assert.equal((await event()).status, 200);
    assert.equal(f.calls.length, count, 'no calls for an already processed event');
    assert.equal(f.store.getUser('river').stripeSubscriptionId, 'sub_new');
  });
}

for (const change of ['rename', 'replacement']) {
  test(`Full refund follows the original subscription through ${change} at cancellation`, async t => {
    const f = await fixture(t);
    await f.verify();
    f.charge.refunded = true;
    f.onReply = route => {
      if (route !== 'DELETE /v1/subscriptions/sub_current') return;
      if (change === 'rename') f.store.moveAccount({ from: 'river', to: 'forest' });
      else f.store.upsertUserSubscription({ username: 'river', stripeSubscriptionId: 'sub_new', status: 'active', selection: plan });
    };
    assert.equal((await f.event('charge.refunded', { id: 'ch_1' })).status, 200);
    assert.equal(cancels(f).length, 1);
    assert.equal(f.store.getUser('river').status, change === 'rename' ? 'none' : 'active');
    if (change === 'rename') assert.equal(f.store.getUser('forest').status, 'canceled');
    else assert.equal(f.store.getUser('river').stripeSubscriptionId, 'sub_new');
  });
}

// Make the provider commit a response and delay delivery, rather than racing the clock.
function pauseReply(f, route) {
  const started = Promise.withResolvers(), finished = Promise.withResolvers();
  f.onReply = path => {
    if (path !== route) return;
    f.onReply = null;
    started.resolve();
    return finished.promise;
  };
  return { started: started.promise, release: finished.resolve };
}
const originalAccount = 'd'.repeat(32);
function moveBilling(f) {
  f.store.moveAccount({ account: originalAccount, from: 'river', to: 'forest' });
}
for (const action of ['checkout', 'portal', 'verify-checkout']) {
  test(`A rename during ${action} form delivery cannot act on the previous name`, { timeout: 15000 }, async t => {
    const f = await fixture(t);
    if (action === 'portal') await f.verify();
    f.store.linkAccount(originalAccount, 'river');
    const before = f.calls.length;
    const accepted = Promise.withResolvers();
    const session = f.store.resolveSession.bind(f.store);
    t.mock.method(f.store, 'resolveSession', (...args) => { accepted.resolve(); return session(...args); });
    let stream;
    const body = new ReadableStream({ start(c) { stream = c; stream.enqueue(Buffer.from('{')); } });
    const pending = fetch(`${f.baseUrl}/v1/subscription/${action}`, { method: 'POST',
      body, duplex: 'half', headers: { authorization: 'Bearer ' + f.token } });
    await accepted.promise;
    moveBilling(f);
    stream.enqueue(Buffer.from(JSON.stringify({ selection: plan, sessionId: f.session.id }).slice(1)));
    stream.close();
    const result = await pending;
    assert.equal(f.calls.length, before, 'the form was no longer current when it was complete');
    assert.equal(result.status, 409);
    assert.equal(f.store.getUser('river').stripeSubscriptionId, null);
    assert.equal(f.store.checkoutUsername(f.session.id), null);
  });
}

test('Renaming while Checkout opens does not create a second payment page, and the original can be resumed', { timeout: 15000 }, async t => {
  const f = await fixture(t);
  f.store.linkAccount(originalAccount, 'river');
  Object.assign(f.session, { status: 'open', payment_status: 'unpaid', url: 'https://checkout.stripe.com/c/pay/test' });
  const creates = () => f.calls.filter(c => c.route === 'POST /v1/checkout/sessions');
  const held = pauseReply(f, 'POST /v1/checkout/sessions');
  const first = f.post('checkout', { selection: plan });
  await held.started;
  let second;
  try {
    moveBilling(f);
    second = await f.post('checkout', { selection: plan });
  } finally { held.release(); }
  const old = await first;
  assert.equal(creates().length, 1, 'one idempotency key and one payment page across the rename');
  assert.equal(old.status, 409);
  assert.ok(!(await old.json()).checkoutUrl);
  assert.equal(second.status, 409);
  assert.equal(f.store.checkoutUsername(f.session.id), 'forest');
  const current = await f.post('checkout', { selection: plan });
  assert.equal((await current.json()).sessionId, f.session.id);
  assert.equal(creates().length, 1);
});

test('A late billing portal response is not returned to a stale account view', async t => {
  const f = await fixture(t);
  await f.verify();
  f.store.linkAccount(originalAccount, 'river');
  f.onReply = route => { if (route === 'POST /v1/billing_portal/sessions') moveBilling(f); };
  const result = await f.post('portal');
  assert.equal(result.status, 409);
  assert.ok(!(await result.json()).portalUrl);
  assert.equal(f.store.getUser('forest').stripeCustomerId, f.session.customer);
});

test('One paid change at a time, including while its confirmation is delayed', { timeout: 15000 }, async t => {
  const f = await fixture(t);
  await f.verify();
  const held = pauseReply(f, 'POST /v1/subscriptions/sub_current');
  const cancel = () => f.post('checkout', { selection: { agent: 'none', cloudSync: 'none' } });
  const first = cancel();
  await held.started;
  let second;
  try { second = await cancel(); } finally { held.release(); }
  assert.equal((await first).status, 200);
  assert.equal(second.status, 409, 'retry once the first write has finished');
  assert.equal(f.calls.filter(x => x.route === 'POST /v1/subscriptions/sub_current').length, 1);
  assert.equal((await f.post('resume')).status, 200, 'the write guard must be released');
  assert.equal(f.store.getUser('river').cancelAtPeriodEnd, false);
});

test('An in-flight webhook read cannot erase a newer payment failure for the same subscription', { timeout: 15000 }, async t => {
  const f = await fixture(t);
  await f.verify();
  const held = pauseReply(f, 'GET /v1/subscriptions/sub_current');
  const earlier = f.event('customer.subscription.updated', f.sub);
  await held.started;
  try {
    f.sub.status = 'past_due';
    const later = await f.event('invoice.payment_failed', { subscription: f.sub.id, customer: f.sub.customer });
    assert.ok(later.ok);
    assert.equal(f.store.getUser('river').status, 'past_due');
  } finally { held.release(); }
  assert.ok((await earlier).ok);
  assert.equal(f.store.getUser('river').status, 'past_due');
  assert.equal(f.store.getEntitlements('river').active, false);
});

test('A paused renewal reported by Stripe before a plan edit cannot be prorated against a stale local subscription', async t => {
  const f = await fixture(t);
  await f.verify();
  f.sub.status = 'past_due';
  const result = await f.post('checkout', { selection: { agent: 'agent_pro', cloudSync: 'none' } });
  assert.equal(f.calls.filter(c => c.route.startsWith('POST ')).length, 0, 'no billing changes until the card is repaired');
  assert.equal(result.status, 409);
  assert.match((await result.json()).error, /payment|card/i);
  assert.equal(f.store.getEntitlements('river').active, false);
});
