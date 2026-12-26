import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { quoteModularSelection, getPremiumCatalog } from '../src/premium/plans.js';
import {
  calculateDeepSeekCostMicroUsd,
  isDeepSeekPeakUtc,
  maxCompletionTokensForBudget,
} from '../src/premium/deepseek.js';
import { buildStripeSignatureHeaderForTest, verifyStripeWebhookSignature } from '../src/premium/stripe.js';
import { parsePremiumReturnDeepLink } from '../src/core/deep-link.js';
import { PremiumService } from '../src/premium/server.js';
import { S3CompatObjectStore } from '../src/premium/storage.js';

async function makeTempDir(prefix: string): Promise<string> {
  const base = process.env.TMPDIR || path.join(os.tmpdir(), 'seedhost-test-scratch');
  await mkdir(base, { recursive: true });
  return mkdtemp(path.join(base, prefix));
}

test('Modular SeedHost Premium pricing catalog calculates exact prices & API spend caps across all add-on combinations', () => {
  const catalog = getPremiumCatalog();
  assert.equal(catalog.agentPlans.length, 2);
  assert.equal(catalog.cloudSyncPlans.length, 2);

  // $2.50 Agent Standard only ($1.50 hard DeepSeek API cap)
  const q1 = quoteModularSelection({ agent: 'agent_starter', cloudSync: 'none' });
  assert.equal(q1.totalCents, 250);
  assert.equal(q1.formattedMonthly, '$2.50/mo');
  assert.equal(q1.entitlements.agentBudgetCents, 150);
  assert.equal(q1.entitlements.agentBudgetMicroUsd, 1_500_000);
  assert.equal(q1.entitlements.cloudSyncQuotaBytes, 0);

  // $2.50 Agent Standard + $2.50 Cloud Sync 15GB = $5.00/mo
  const q2 = quoteModularSelection({ agent: 'agent_starter', cloudSync: 'sync_15gb' });
  assert.equal(q2.totalCents, 500);
  assert.equal(q2.formattedMonthly, '$5.00/mo');
  assert.equal(q2.entitlements.cloudSyncQuotaBytes, 15 * 1024 ** 3);

  // Max stack: $5.00 Agent Pro ($3.00 hard DeepSeek API cap) + $5.00 Cloud Sync 50GB = $10.00/mo
  const q3 = quoteModularSelection({ agent: 'agent_pro', cloudSync: 'sync_50gb' });
  assert.equal(q3.totalCents, 1000);
  assert.equal(q3.formattedMonthly, '$10.00/mo');
  assert.equal(q3.entitlements.agentBudgetCents, 300);
  assert.equal(q3.entitlements.agentBudgetMicroUsd, 3_000_000);
  assert.equal(q3.entitlements.cloudSyncQuotaBytes, 50 * 1024 ** 3);
});

test('DeepSeek V4.1 Flash pricing calculates exact Peak vs Off-Peak + cache-hit micro-dollars and bounds max_tokens', () => {
  const peakTime = new Date('2026-12-21T07:30:00Z'); // Monday 07:30 UTC (Peak: 06:00–10:00 UTC)
  const offPeakWeekday = new Date('2026-12-21T18:00:00Z'); // Monday 18:00 UTC (Off-Peak)
  const weekend = new Date('2026-12-20T07:30:00Z'); // Sunday 07:30 UTC (Off-Peak)

  assert.equal(isDeepSeekPeakUtc(peakTime), true);
  assert.equal(isDeepSeekPeakUtc(offPeakWeekday), false);
  assert.equal(isDeepSeekPeakUtc(weekend), false);

  // 1,000,000 input miss ($0.30 Peak / $0.15 Off-Peak) + 1,000,000 output ($1.20 Peak / $0.60 Off-Peak)
  const peakCost = calculateDeepSeekCostMicroUsd(
    { promptTokens: 1_000_000, cachedPromptTokens: 0, completionTokens: 1_000_000 },
    peakTime,
  );
  assert.equal(peakCost.peak, true);
  assert.equal(peakCost.costMicroUsd, 1_500_000); // Exactly $1.50

  const offPeakCost = calculateDeepSeekCostMicroUsd(
    { promptTokens: 1_000_000, cachedPromptTokens: 0, completionTokens: 1_000_000 },
    offPeakWeekday,
  );
  assert.equal(offPeakCost.peak, false);
  assert.equal(offPeakCost.costMicroUsd, 750_000); // Exactly $0.75 (50% off)

  // Prompt cache hit drops input rate from $0.30/1M to $0.006/1M during Peak
  const cachedCost = calculateDeepSeekCostMicroUsd(
    { promptTokens: 1_000_000, cachedPromptTokens: 1_000_000, completionTokens: 0 },
    peakTime,
  );
  assert.equal(cachedCost.costMicroUsd, 6_000); // $0.006

  // Pre-call max_tokens clamp protects remaining budget from single-call overshoot
  assert.equal(maxCompletionTokensForBudget(600, 1536, peakTime), 500); // 600 micro-USD / 1.20 = 500 tokens max
  assert.equal(maxCompletionTokensForBudget(0, 1536, peakTime), 0);
});

test('Stripe webhook HMAC-SHA256 verification accepts valid signatures and rejects tampered or stale ones', () => {
  const secret = 'whsec_test_seedhost_12345';
  const payload = JSON.stringify({ id: 'evt_1', type: 'checkout.session.completed' });
  const now = 1_750_000_000;
  const goodSig = buildStripeSignatureHeaderForTest(payload, secret, now);
  assert.equal(verifyStripeWebhookSignature(payload, goodSig, secret, { nowSeconds: now }), true);
  assert.equal(verifyStripeWebhookSignature(payload + ' ', goodSig, secret, { nowSeconds: now }), false);
  assert.equal(verifyStripeWebhookSignature(payload, goodSig, secret, { nowSeconds: now + 600 }), false);
});

test('PremiumService enforces auth, Stripe webhooks, DeepSeek $1.50/$3.00 spend caps, and Cloud Sync quotas', async () => {
  const dir = await makeTempDir('premium-srv-');
  const webhookSecret = 'whsec_seedhost_test';

  // Fake DeepSeek OpenAI-compatible server to verify model='deepseek-flash', Bearer key, and spend accounting
  let capturedDeepSeekModel = '';
  let capturedDeepSeekAuth = '';
  let nextUsage = { prompt_tokens: 120, completion_tokens: 25, total_tokens: 145 };
  const fakeDeepSeek = createServer((req, res) => {
    capturedDeepSeekAuth = String(req.headers.authorization ?? '');
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      capturedDeepSeekModel = parsed.model;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        model: parsed.model,
        choices: [{
          finish_reason: 'stop',
          message: { role: 'assistant', content: 'Your Minecraft server looks healthy!' },
        }],
        usage: nextUsage,
      }));
    });
  });
  await new Promise<void>((r) => fakeDeepSeek.listen(0, '127.0.0.1', r));
  const deepSeekBase = `http://127.0.0.1:${(fakeDeepSeek.address() as { port: number }).port}/v1`;

  const service = new PremiumService({
    root: dir,
    devMock: true,
    verifyAccountCredentials: async (u, p) => u === 'alex' && p === 'correcthorse123',
    stripe: { secretKey: '', webhookSecret },
    deepseek: { apiKey: 'sk-deepseek-server-only', baseUrl: deepSeekBase, model: 'deepseek-flash' },
  });

  try {
    const { baseUrl } = await service.start();

    // 1. Auth rejects wrong password, issues session token for valid user
    const badAuth = await fetch(`${baseUrl}/v1/auth/session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'alex', password: 'wrong' }),
    });
    assert.equal(badAuth.status, 401);

    const goodAuth = await fetch(`${baseUrl}/v1/auth/session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'alex', password: 'correcthorse123' }),
    });
    assert.equal(goodAuth.status, 200);
    const { token } = (await goodAuth.json()) as { token: string };
    const authHeaders = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };

    // 2. Unsubscribed user gets 402 Payment Required on Agent & Cloud Sync
    const paywallAgent = await fetch(`${baseUrl}/v1/agent/chat`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ messages: [{ role: 'user', content: 'help' }] }),
    });
    assert.equal(paywallAgent.status, 402);

    // 3. Verified Stripe checkout.session.completed webhook unlocks Standard AI ($2.50, $1.50 API cap) + 15 GB Sync
    const sendWebhook = async (event: Record<string, unknown>) => {
      const body = JSON.stringify(event);
      const res = await fetch(`${baseUrl}/v1/webhooks/stripe`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'stripe-signature': buildStripeSignatureHeaderForTest(body, webhookSecret),
        },
        body,
      });
      assert.equal(res.status, 200);
    };

    await sendWebhook({
      type: 'checkout.session.completed',
      data: {
        object: {
          customer: 'cus_alex_1',
          status: 'complete',
          payment_status: 'paid',
          subscription: { id: 'sub_alex_1', status: 'active' },
          metadata: {
            seedhost_username: 'alex',
            selection: JSON.stringify({ agent: 'agent_starter', cloudSync: 'sync_15gb' }),
          },
        },
      },
    });

    // 4. DeepSeek V4.1 Flash proxy works and tracks exact micro-dollar spend against $1.50 Standard ceiling
    const aiRes = await fetch(`${baseUrl}/v1/agent/chat`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ messages: [{ role: 'user', content: 'Check my server' }] }),
    });
    assert.equal(aiRes.status, 200);
    const aiJson = (await aiRes.json()) as any;
    assert.equal(capturedDeepSeekModel, 'deepseek-flash');
    assert.equal(capturedDeepSeekAuth, 'Bearer sk-deepseek-server-only');
    assert.equal(aiJson.content, 'Your Minecraft server looks healthy!');
    assert.equal(aiJson.quota.messagesUsed, 1);
    assert.equal(aiJson.quota.budgetMicroUsd, 1_500_000);
    assert.ok(aiJson.quota.spendMicroUsd > 0);

    // 5. Simulate heavy usage exhausting the $1.50 Standard API cap -> next call returns 429!
    // Peak hours cost twice as much: half the tokens keep this at $1.80 (over Starter, under Pro) at any time of day.
    const share = isDeepSeekPeakUtc() ? 2 : 1;
    nextUsage = { prompt_tokens: 4_000_000 / share, completion_tokens: 2_000_000 / share, total_tokens: 6_000_000 / share };
    const heavyRes = await fetch(`${baseUrl}/v1/agent/chat`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ messages: [{ role: 'user', content: 'Analyze giant crash dump' }] }),
    });
    assert.equal(heavyRes.status, 200);
    const heavyJson = (await heavyRes.json()) as any;
    assert.ok(heavyJson.quota.spendMicroUsd >= 1_500_000);

    nextUsage = { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 };
    const blockedStandard = await fetch(`${baseUrl}/v1/agent/chat`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ messages: [{ role: 'user', content: 'One more message?' }] }),
    });
    assert.equal(blockedStandard.status, 429);

    // Upgrading to Agentic Server Engineer Pro ($5.00/mo -> $3.00 API cap) immediately unlocks the extra $1.50 headroom!
    await sendWebhook({
      type: 'checkout.session.completed',
      data: {
        object: {
          customer: 'cus_alex_1',
          status: 'complete',
          payment_status: 'paid',
          subscription: { id: 'sub_alex_1', status: 'active' },
          metadata: {
            seedhost_username: 'alex',
            selection: JSON.stringify({ agent: 'agent_pro', cloudSync: 'sync_15gb' }),
          },
        },
      },
    });
    const proRes = await fetch(`${baseUrl}/v1/agent/chat`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ messages: [{ role: 'user', content: 'Now I upgraded to Pro!' }] }),
    });
    assert.equal(proRes.status, 200);
    const proJson = (await proRes.json()) as any;
    assert.equal(proJson.quota.budgetMicroUsd, 3_000_000);

    // 6. Cloud Sync upload, download, and delete
    const snapPayload = Buffer.from('ENCRYPTED-WORLD-BYTES-1234567890');
    const upRes = await fetch(`${baseUrl}/v1/cloud-sync/snapshots`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'x-seedhost-server-id': 'a'.repeat(32),
        'x-seedhost-server-name': encodeURIComponent('My SMP'),
        'x-seedhost-game': 'minecraft',
        'x-seedhost-snapshot-id': 'b'.repeat(64),
        'x-seedhost-encrypted': '1',
      },
      body: snapPayload,
    });
    assert.equal(upRes.status, 201);
    const upJson = (await upRes.json()) as any;
    assert.equal(upJson.snapshot.sizeBytes, snapPayload.length);

    const dlRes = await fetch(`${baseUrl}/v1/cloud-sync/snapshots/${upJson.snapshot.id}/download`, {
      headers: { authorization: `Bearer ${token}` },
    });
    assert.equal(dlRes.status, 200);
    assert.deepEqual(Buffer.from(await dlRes.arrayBuffer()), snapPayload);

    const delRes = await fetch(`${baseUrl}/v1/cloud-sync/snapshots/${upJson.snapshot.id}`, {
      method: 'DELETE',
      headers: { authorization: `Bearer ${token}` },
    });
    assert.equal(delRes.status, 200);

    // 7. Cancelling subscription via Stripe webhook revokes entitlements cleanly
    await sendWebhook({
      type: 'customer.subscription.deleted',
      data: { object: { id: 'sub_alex_1', customer: 'cus_alex_1', status: 'canceled' } },
    });

    const afterCancel = await fetch(`${baseUrl}/v1/agent/chat`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ messages: [{ role: 'user', content: 'still allowed?' }] }),
    });
    assert.equal(afterCancel.status, 402);
  } finally {
    await service.close();
    fakeDeepSeek.closeAllConnections();
    fakeDeepSeek.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => undefined);
  }
});

test('S3CompatObjectStore signs AWS4-HMAC-SHA256 requests cleanly for Cloudflare R2 / S3', async () => {
  const seen: Array<{ method: string; url: string; auth: string }> = [];
  const objects = new Map<string, Buffer>();
  const mockS3 = createServer((req, res) => {
    seen.push({ method: req.method ?? '', url: req.url ?? '', auth: String(req.headers.authorization ?? '') });
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const key = req.url ?? '';
      if (req.method === 'PUT') {
        objects.set(key, Buffer.concat(chunks));
        res.writeHead(200);
        res.end();
      } else if (req.method === 'GET') {
        const hit = objects.get(key);
        if (!hit) { res.writeHead(404); res.end(); return; }
        res.writeHead(200);
        res.end(hit);
      } else if (req.method === 'DELETE') {
        objects.delete(key);
        res.writeHead(204);
        res.end();
      }
    });
  });
  await new Promise<void>((r) => mockS3.listen(0, '127.0.0.1', r));
  const endpoint = `http://127.0.0.1:${(mockS3.address() as { port: number }).port}`;
  try {
    const store = new S3CompatObjectStore({
      endpoint,
      bucket: 'seedhost-sync',
      region: 'auto',
      accessKeyId: 'AKIA_TEST',
      secretAccessKey: 'SECRET_TEST',
    });
    await store.putObject('users/alex/test.shsync', Buffer.from('HELLO-R2'));
    const got = await store.getObject('users/alex/test.shsync');
    assert.equal(got?.toString('utf8'), 'HELLO-R2');
    await store.deleteObject('users/alex/test.shsync');
    assert.equal(await store.getObject('users/alex/test.shsync'), null);
    assert.ok(seen[0]!.auth.startsWith('AWS4-HMAC-SHA256 Credential=AKIA_TEST/'));
  } finally {
    mockS3.closeAllConnections();
    mockS3.close();
  }
});

test('End-to-end Stripe lifecycle: Automatic Tax checkout, instant verify, in-place proration upgrade/downgrade, cancel-at-period-end, resume, and idempotent webhooks', async () => {
  const dir = await makeTempDir('premium-stripe-e2e-');
  const webhookSecret = 'whsec_e2e_lifecycle';
  const priceIds = {
    agent_starter: 'price_agent_starter',
    agent_pro: 'price_agent_pro',
    sync_15gb: 'price_sync_15gb',
    sync_50gb: 'price_sync_50gb',
  } as const;

  const stripeCalls: Array<{ method: string; url: string; form: Record<string, string> }> = [];
  let subItems: Array<{ id: string; price: { id: string } }> = [{ id: 'si_starter_1', price: { id: priceIds.agent_starter } }];
  let subCancelAtPeriodEnd = false;
  let subStatus = 'active';
  let subMetadata: Record<string, string> = {
    seedhost_username: 'jordan',
    selection: JSON.stringify({ agent: 'agent_starter', cloudSync: 'none' }),
  };

  const mockStripe = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const form = Object.fromEntries(new URLSearchParams(raw).entries());
      const reqUrl = req.url ?? '';
      stripeCalls.push({ method: req.method ?? '', url: reqUrl, form });

      if (req.method === 'POST' && reqUrl === '/v1/checkout/sessions') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          id: 'cs_test_e2e_123456',
          url: 'https://checkout.stripe.com/c/pay/cs_test_e2e_123456',
          customer: 'cus_jordan_1',
        }));
        return;
      }
      if (req.method === 'GET' && reqUrl.startsWith('/v1/checkout/sessions/cs_test_e2e_123456')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          id: 'cs_test_e2e_123456',
          status: 'complete',
          payment_status: 'paid',
          client_reference_id: 'jordan',
          customer: 'cus_jordan_1',
          metadata: subMetadata,
          subscription: {
            id: 'sub_jordan_1',
            customer: 'cus_jordan_1',
            status: 'active',
            cancel_at_period_end: subCancelAtPeriodEnd,
            current_period_end: Math.floor(Date.now() / 1000) + 30 * 86400,
            metadata: subMetadata,
            items: { data: subItems },
          },
        }));
        return;
      }
      if (req.method === 'GET' && reqUrl.startsWith('/v1/subscriptions/sub_jordan_1')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          id: 'sub_jordan_1',
          customer: 'cus_jordan_1',
          status: subStatus,
          cancel_at_period_end: subCancelAtPeriodEnd,
          current_period_end: Math.floor(Date.now() / 1000) + 30 * 86400,
          metadata: subMetadata,
          items: { data: subItems },
        }));
        return;
      }
      if (req.method === 'POST' && reqUrl === '/v1/subscriptions/sub_jordan_1') {
        if ('cancel_at_period_end' in form) {
          subCancelAtPeriodEnd = form.cancel_at_period_end === 'true';
        }
        // Apply item deletions & additions
        const deletedIds = new Set<string>();
        const addedPrices: string[] = [];
        for (let i = 0; i < 10; i++) {
          if (form[`items[${i}][deleted]`] === 'true' && form[`items[${i}][id]`]) {
            deletedIds.add(form[`items[${i}][id]`]!);
          }
          if (form[`items[${i}][price]`]) {
            addedPrices.push(form[`items[${i}][price]`]!);
          }
        }
        if (deletedIds.size || addedPrices.length) {
          subItems = [
            ...subItems.filter((item) => !deletedIds.has(item.id)),
            ...addedPrices.map((pid, idx) => ({ id: `si_new_${idx}_${pid}`, price: { id: pid } })),
          ];
        }
        if (form['metadata[selection]']) {
          subMetadata = {
            seedhost_username: form['metadata[seedhost_username]'] ?? 'jordan',
            selection: form['metadata[selection]'],
          };
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          id: 'sub_jordan_1',
          customer: 'cus_jordan_1',
          status: subStatus,
          cancel_at_period_end: subCancelAtPeriodEnd,
          current_period_end: Math.floor(Date.now() / 1000) + 30 * 86400,
          metadata: subMetadata,
          items: { data: subItems },
        }));
        return;
      }
      if (req.method === 'POST' && reqUrl === '/v1/billing_portal/sessions') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ url: 'https://billing.stripe.com/p/session/test_portal' }));
        return;
      }
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: `Unhandled mock Stripe route: ${req.method} ${reqUrl}` } }));
    });
  });
  await new Promise<void>((r) => mockStripe.listen(0, '127.0.0.1', r));
  const stripeApiBase = `http://127.0.0.1:${(mockStripe.address() as { port: number }).port}`;

  const service = new PremiumService({
    root: dir,
    verifyAccountCredentials: async (u, p) => u === 'jordan' && p === 'strongpass1234',
    stripe: {
      secretKey: 'sk_test_mock_key',
      webhookSecret,
      apiBase: stripeApiBase,
      automaticTax: true,
      priceIds,
    },
  });

  try {
    const { baseUrl } = await service.start();

    const authRes = await fetch(`${baseUrl}/v1/auth/session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'jordan', password: 'strongpass1234' }),
    });
    const { token } = (await authRes.json()) as { token: string };
    const authHeaders = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };

    // 1. Initial Checkout creates Stripe session with Automatic Tax & configured Price ID
    const coRes = await fetch(`${baseUrl}/v1/subscription/checkout`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ selection: { agent: 'agent_starter', cloudSync: 'none' } }),
    });
    assert.equal(coRes.status, 200);
    const coJson = (await coRes.json()) as any;
    assert.equal(coJson.mode, 'stripe');
    assert.equal(coJson.sessionId, 'cs_test_e2e_123456');
    const createCall = stripeCalls.find((c) => c.url === '/v1/checkout/sessions')!;
    assert.equal(createCall.form['automatic_tax[enabled]'], 'true');
    assert.equal(createCall.form['billing_address_collection'], 'auto');
    assert.equal(createCall.form['line_items[0][price]'], 'price_agent_starter');
    assert.match(createCall.form['success_url']!, /session_id=\{CHECKOUT_SESSION_ID\}/);

    // 2. Browser /premium/success return page syncs session immediately and emits seedhost:// deep link
    const retRes = await fetch(`${baseUrl}/premium/success?session_id=cs_test_e2e_123456`);
    assert.equal(retRes.status, 200);
    const retHtml = await retRes.text();
    assert.match(retHtml, /seedhost:\/\/premium\/return\?status=success&amp;session_id=cs_test_e2e_123456/);
    assert.deepEqual(
      parsePremiumReturnDeepLink('seedhost://premium/return?status=success&session_id=cs_test_e2e_123456'),
      { status: 'success', sessionId: 'cs_test_e2e_123456' },
    );

    const subAfterReturn = await (await fetch(`${baseUrl}/v1/subscription`, { headers: authHeaders })).json() as any;
    assert.equal(subAfterReturn.status, 'active');
    assert.equal(subAfterReturn.hasActiveSubscription, true);
    assert.equal(subAfterReturn.entitlements.agentBudgetMicroUsd, 1_500_000);

    // 3. Active subscriber upgrades to Pro ($5) + Cloud Sync 15GB ($2.50) -> IN-PLACE PRORATED UPDATE (no 2nd Checkout!)
    const upRes = await fetch(`${baseUrl}/v1/subscription/checkout`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ selection: { agent: 'agent_pro', cloudSync: 'sync_15gb' } }),
    });
    assert.equal(upRes.status, 200);
    const upJson = (await upRes.json()) as any;
    assert.equal(upJson.mode, 'updated');
    assert.equal(upJson.subscription.monthlyCents, 750);
    assert.equal(upJson.subscription.entitlements.agentBudgetMicroUsd, 3_000_000);
    assert.equal(upJson.subscription.entitlements.cloudSyncQuotaBytes, 15 * 1024 ** 3);
    const upStripeCall = [...stripeCalls].reverse().find((c) => c.method === 'POST' && c.url === '/v1/subscriptions/sub_jordan_1')!;
    assert.equal(upStripeCall.form.proration_behavior, 'always_invoice');
    assert.equal(upStripeCall.form.payment_behavior, 'error_if_incomplete');
    assert.equal(upStripeCall.form['automatic_tax[enabled]'], 'true');

    // 4. Downgrade back to Standard only -> credited proration (`create_prorations`)
    const downRes = await fetch(`${baseUrl}/v1/subscription/checkout`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ selection: { agent: 'agent_starter', cloudSync: 'none' } }),
    });
    assert.equal(downRes.status, 200);
    const downStripeCall = [...stripeCalls].reverse().find((c) => c.method === 'POST' && c.url === '/v1/subscriptions/sub_jordan_1')!;
    assert.equal(downStripeCall.form.proration_behavior, 'create_prorations');

    // 5. Empty selection schedules cancel_at_period_end=true (keeping access!) and /resume clears it
    const cancelRes = await fetch(`${baseUrl}/v1/subscription/checkout`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ selection: { agent: 'none', cloudSync: 'none' } }),
    });
    assert.equal(cancelRes.status, 200);
    const cancelJson = (await cancelRes.json()) as any;
    assert.equal(cancelJson.canceledAtPeriodEnd, true);
    assert.equal(cancelJson.subscription.cancelAtPeriodEnd, true);
    assert.equal(cancelJson.subscription.entitlements.active, true, 'Access stays active until end of paid period!');

    const resumeRes = await fetch(`${baseUrl}/v1/subscription/resume`, { method: 'POST', headers: authHeaders });
    assert.equal(resumeRes.status, 200);
    const resumeJson = (await resumeRes.json()) as any;
    assert.equal(resumeJson.subscription.cancelAtPeriodEnd, false);

    // 6. Webhook idempotency + Portal item price sync + invoice.payment_failed / invoice.paid
    const postWh = async (event: Record<string, unknown>) => {
      const body = JSON.stringify(event);
      const r = await fetch(`${baseUrl}/v1/webhooks/stripe`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'stripe-signature': buildStripeSignatureHeaderForTest(body, webhookSecret),
        },
        body,
      });
      assert.equal(r.status, 200);
      return r.json() as Promise<any>;
    };

    // Portal update without metadata.selection -> reconciled strictly by Stripe Price IDs!
    // The service re-reads the subscription, so the mock must hold what the Portal changed.
    subItems = [{ id: 'si_sync_50gb', price: { id: priceIds.sync_50gb } }];
    const wh1 = await postWh({
      id: 'evt_portal_sync_1',
      type: 'customer.subscription.updated',
      data: {
        object: {
          id: 'sub_jordan_1',
          customer: 'cus_jordan_1',
          status: 'active',
          cancel_at_period_end: false,
          current_period_end: Math.floor(Date.now() / 1000) + 30 * 86400,
          metadata: {},
          items: { data: [{ price: { id: priceIds.sync_50gb } }] },
        },
      },
    });
    assert.equal(wh1.duplicate, undefined);
    const whDup = await postWh({
      id: 'evt_portal_sync_1',
      type: 'customer.subscription.updated',
      data: { object: { id: 'sub_jordan_1', customer: 'cus_jordan_1', status: 'canceled' } },
    });
    assert.equal(whDup.duplicate, true, 'Duplicate Stripe event ID must be ignored idempotently');

    const subAfterPortal = await (await fetch(`${baseUrl}/v1/subscription`, { headers: authHeaders })).json() as any;
    assert.deepEqual(subAfterPortal.selection, { agent: 'none', cloudSync: 'sync_50gb' });

    subStatus = 'past_due';
    await postWh({
      id: 'evt_inv_fail_1',
      type: 'invoice.payment_failed',
      data: { object: { customer: 'cus_jordan_1', subscription: 'sub_jordan_1' } },
    });
    const subPastDue = await (await fetch(`${baseUrl}/v1/subscription`, { headers: authHeaders })).json() as any;
    assert.equal(subPastDue.status, 'past_due');
    assert.equal(subPastDue.entitlements.active, false);

    subStatus = 'active';
    await postWh({
      id: 'evt_inv_paid_1',
      type: 'invoice.paid',
      data: { object: { customer: 'cus_jordan_1', subscription: 'sub_jordan_1', lines: { data: [{ period: { end: Math.floor(Date.now() / 1000) + 60 * 86400 } }] } } },
    });
    const subRestored = await (await fetch(`${baseUrl}/v1/subscription`, { headers: authHeaders })).json() as any;
    assert.equal(subRestored.status, 'active');
    assert.equal(subRestored.entitlements.active, true);
  } finally {
    await service.close();
    mockStripe.closeAllConnections();
    mockStripe.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => undefined);
  }
});
