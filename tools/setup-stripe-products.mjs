#!/usr/bin/env node
/**
 * Idempotent Stripe bootstrapper for SeedHost Premium (works identically in Test Mode and Live Mode).
 *
 * Usage:
 *   STRIPE_SECRET_KEY=sk_test_... node tools/setup-stripe-products.mjs
 *   STRIPE_SECRET_KEY=sk_live_... node tools/setup-stripe-products.mjs --live --write-env .premium.live.env --webhook-url https://premium.seedhost.org/v1/webhooks/stripe --configure-portal
 */
import { existsSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';

const { values } = parseArgs({
  options: {
    live: { type: 'boolean' },
    'webhook-url': { type: 'string' },
    'configure-portal': { type: 'boolean', default: true },
    'write-env': { type: 'string' },
    'api-base': { type: 'string' },
  },
});

const secretKey = process.env.STRIPE_SECRET_KEY?.trim();
// Restricted keys (rk_) are Stripe's recommended least-privilege option.
if (!secretKey || !/^(sk|rk)_(test|live)_/.test(secretKey)) {
  console.error('Error: Set STRIPE_SECRET_KEY to a test-mode secret or restricted key (sk_test_/rk_test_) first.');
  process.exit(1);
}

const apiBase = (values['api-base'] ?? 'https://api.stripe.com').replace(/\/$/, '');
const mode = /^(sk|rk)_live_/.test(secretKey) ? 'LIVE' : 'TEST';

if ((mode === 'LIVE') !== Boolean(values.live)) {
  throw new Error('Live Stripe keys require --live; omit --live for test keys.');
}
if (values['api-base'] && (mode === 'LIVE' || !/^http:\/\/127\.0\.0\.1:\d+$/.test(apiBase))) {
  throw new Error('Only loopback test fixtures may override the Stripe API.');
}
if (values['write-env'] && existsSync(values['write-env'])) {
  throw new Error('The env file already exists. Choose a new path to preserve your existing secrets.');
}
if (values['webhook-url'] && !values['write-env']) {
  throw new Error('Provide --write-env <new-file.env> to store the webhook signing secret.');
}

const ADDONS = [
  {
    id: 'agent_starter',
    envKey: 'STRIPE_PRICE_AGENT_STARTER',
    lookupKey: 'seedhost_agent_starter_monthly',
    name: 'SeedHost Premium — Agentic Server Engineer Standard',
    description: 'Personal AI server mechanic powered by DeepSeek V4.1 Flash for Minecraft & Rust.',
    unitAmount: 250,
  },
  {
    id: 'agent_pro',
    envKey: 'STRIPE_PRICE_AGENT_PRO',
    lookupKey: 'seedhost_agent_pro_monthly',
    name: 'SeedHost Premium — Agentic Server Engineer Pro',
    description: '2x monthly DeepSeek V4.1 Flash AI allowance for heavy modpacks and Rust servers.',
    unitAmount: 500,
  },
  {
    id: 'sync_15gb',
    envKey: 'STRIPE_PRICE_SYNC_15GB',
    lookupKey: 'seedhost_sync_15gb_monthly',
    name: 'SeedHost Premium — Cloud Sync 15 GB',
    description: '15 GB of encrypted cloud world backups, restore on any PC, and SeedHost Cloud group worlds.',
    unitAmount: 250,
  },
  {
    id: 'sync_50gb',
    envKey: 'STRIPE_PRICE_SYNC_50GB',
    lookupKey: 'seedhost_sync_50gb_monthly',
    name: 'SeedHost Premium — Cloud Sync 50 GB',
    description: '50 GB of encrypted cloud world backups for large modpacks, Rust wipe history and SeedHost Cloud group worlds.',
    unitAmount: 500,
  },
];

const WEBHOOK_EVENTS = [
  'checkout.session.completed',
  'checkout.session.async_payment_succeeded',
  'checkout.session.async_payment_failed',
  'checkout.session.expired',
  'customer.subscription.created',
  'customer.subscription.updated',
  'customer.subscription.deleted',
  'invoice.paid',
  'invoice.payment_failed',
  // Refunds end Premium; disputes pause it until settled (docs/premium-deploy.md).
  'charge.refunded',
  'charge.dispute.created',
  'charge.dispute.updated',
  'charge.dispute.closed',
];

// Keep equal to STRIPE_API_VERSION in src/premium/stripe.ts (tests/stripe-bootstrap.test.mjs checks both).
const STRIPE_API_VERSION = '2026-12-16.endive';

async function stripe(method, route, params) {
  const headers = { authorization: `Bearer ${secretKey}`, 'Stripe-Version': STRIPE_API_VERSION };
  if (params && method === 'POST') headers['content-type'] = 'application/x-www-form-urlencoded';
  const res = await fetch(`${apiBase}${route}`, {
    method,
    redirect: 'error',
    signal: AbortSignal.timeout(30000),
    headers,
    body: params && method === 'POST' ? params.toString() : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(`Stripe ${method} ${route} failed (${res.status}): ${data?.error?.code ?? res.statusText}`);
  }
  return data;
}

console.log(`\nBootstrapping SeedHost Premium in Stripe [${mode} MODE]...\n`);

const tax = await stripe('GET', '/v1/tax/settings');
if (tax.status !== 'active') throw new Error('Configure Stripe Tax for this account and mode before running setup.');

async function findResource(route, match) {
  let cursor = '';
  for (;;) {
    const page = await stripe('GET', `/v1/${route}?limit=100${cursor}`);
    const found = page.data.find(match);
    if (found || !page.has_more) return found;
    cursor = `&starting_after=${encodeURIComponent(page.data.at(-1).id)}`;
  }
}

const priceEnvLines = [];
for (const addon of ADDONS) {
  const existing = await stripe('GET', `/v1/prices?active=true&lookup_keys[]=${encodeURIComponent(addon.lookupKey)}`);
  let price = (existing.data ?? []).find((p) => p.unit_amount === addon.unitAmount && p.currency === 'usd'
    && p.recurring?.interval === 'month' && p.recurring.interval_count === 1 && p.tax_behavior === 'exclusive');
  if (price) {
    // Keep the customer-facing product text (Checkout, invoices, portal) in step with this script.
    const productId = typeof price.product === 'string' ? price.product : price.product?.id;
    if (!productId) throw new Error(`Price ${price.id} has no product.`);
    const syncParams = new URLSearchParams();
    syncParams.set('name', addon.name);
    syncParams.set('description', addon.description);
    syncParams.set('tax_code', 'txcd_10103001');
    await stripe('POST', `/v1/products/${encodeURIComponent(productId)}`, syncParams);
    console.log(`  [reused]  ${addon.name} -> ${price.id} ($${(addon.unitAmount / 100).toFixed(2)}/mo)`);
  } else {
    const prodParams = new URLSearchParams();
    prodParams.set('name', addon.name);
    prodParams.set('description', addon.description);
    prodParams.set('tax_code', 'txcd_10103001'); // SaaS — personal / consumer digital software service
    prodParams.set('metadata[seedhost_addon]', addon.id);
    const product = await stripe('POST', '/v1/products', prodParams);

    const priceParams = new URLSearchParams();
    priceParams.set('product', product.id);
    priceParams.set('currency', 'usd');
    priceParams.set('unit_amount', String(addon.unitAmount));
    priceParams.set('recurring[interval]', 'month');
    priceParams.set('tax_behavior', 'exclusive');
    priceParams.set('lookup_key', addon.lookupKey);
    priceParams.set('transfer_lookup_key', 'true');
    priceParams.set('metadata[seedhost_addon]', addon.id);
    price = await stripe('POST', '/v1/prices', priceParams);
    console.log(`  [created] ${addon.name} -> ${price.id} ($${(addon.unitAmount / 100).toFixed(2)}/mo)`);
  }
  priceEnvLines.push(`${addon.envKey}=${price.id}`);
}

if (values['configure-portal']) {
  const existingPortal = await findResource('billing_portal/configurations', p => p.active && p.metadata?.seedhost === 'premium');
  const portalParams = new URLSearchParams();
  portalParams.set('metadata[seedhost]', 'premium');
  portalParams.set('business_profile[headline]', 'Manage your SeedHost Premium plan & invoices');
  portalParams.set('features[customer_update][enabled]', 'true');
  portalParams.set('features[customer_update][allowed_updates][0]', 'email');
  portalParams.set('features[customer_update][allowed_updates][1]', 'address');
  portalParams.set('features[customer_update][allowed_updates][2]', 'tax_id');
  portalParams.set('features[invoice_history][enabled]', 'true');
  portalParams.set('features[payment_method_update][enabled]', 'true');
  portalParams.set('features[subscription_cancel][enabled]', 'true');
  portalParams.set('features[subscription_cancel][mode]', 'at_period_end');
  portalParams.set('features[subscription_cancel][proration_behavior]', 'none');
  const portalPath = '/v1/billing_portal/configurations';
  const portal = await stripe('POST', existingPortal ? `${portalPath}/${existingPortal.id}` : portalPath, portalParams);
  priceEnvLines.push(`STRIPE_PORTAL_CONFIGURATION=${portal.id}`);
  console.log(`\n  [portal]  Configured Stripe Billing Portal (${portal.id}) with cancel-at-period-end & card updates.`);
}

let webhookSecretLine = 'STRIPE_WEBHOOK_SECRET=';
if (values['webhook-url']) {
  const targetUrl = values['webhook-url'].trim();
  const existing = await findResource('webhook_endpoints', ep => ep.url === targetUrl && ep.status === 'enabled');
  if (existing) {
    const events = new Set(existing.enabled_events);
    if (!events.has('*') && WEBHOOK_EVENTS.some(evt => !events.has(evt))) {
      const params = new URLSearchParams();
      [...new Set([...events, ...WEBHOOK_EVENTS])].forEach((evt, idx) => params.set(`enabled_events[${idx}]`, evt));
      await stripe('POST', `/v1/webhook_endpoints/${existing.id}`, params);
    }
    console.log(`\n  [webhook] Existing Stripe webhook endpoint found for ${targetUrl} (${existing.id}).`);
    console.log('            Copy its signing secret from Stripe Dashboard -> Developers -> Webhooks.');
  } else {
    const whParams = new URLSearchParams();
    whParams.set('url', targetUrl);
    whParams.set('description', 'SeedHost Premium subscription lifecycle webhooks');
    // Events are rendered in this version, matching the pinned request version.
    whParams.set('api_version', STRIPE_API_VERSION);
    WEBHOOK_EVENTS.forEach((evt, idx) => whParams.set(`enabled_events[${idx}]`, evt));
    const created = await stripe('POST', '/v1/webhook_endpoints', whParams);
    console.log(`\n  [webhook] Created Stripe webhook endpoint ${created.id} -> ${targetUrl}`);
    if (created.secret) {
      webhookSecretLine = `STRIPE_WEBHOOK_SECRET=${created.secret}`;
    }
  }
}

const envBlock = [
  `# Generated by tools/setup-stripe-products.mjs (${mode} MODE)`,
  `STRIPE_SECRET_KEY=${secretKey}`,
  webhookSecretLine,
  'STRIPE_AUTOMATIC_TAX=true',
  ...priceEnvLines,
  '',
].join('\n');

// Credentials belong in a private service file, never in shell scrollback or CI logs.
if (!values['write-env']) {
  console.log('Use --write-env <new-file.env> to save credentials. No secrets were printed.');
  console.log(priceEnvLines.join('\n'));
}

if (values['write-env']) {
  await writeFile(values['write-env'], envBlock, { flag: 'wx', mode: 0o600 });
  console.log(`Wrote Stripe env variables to ${values['write-env']} (restrict file access to the service account).`);
}
