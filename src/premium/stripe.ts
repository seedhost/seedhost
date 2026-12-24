import { createHmac, timingSafeEqual } from 'node:crypto';
import {
  EMPTY_SELECTION,
  PREMIUM_AGENT_PLANS,
  PREMIUM_CLOUD_SYNC_PLANS,
  quoteModularSelection,
  validateModularSelection,
  type AgentTierId,
  type CloudSyncTierId,
  type ModularSelection,
  type PremiumAddonId,
} from './plans.js';

export interface StripeConfig {
  secretKey: string;
  webhookSecret?: string;
  portalConfiguration?: string;
  apiBase?: string;
  /** Enable Stripe Automatic Tax on Checkout & subscription updates (defaults to true). */
  automaticTax?: boolean;
  /** Optional pre-created Stripe Price IDs per modular add-on; resolves via lookup_key or inline price_data when omitted. */
  priceIds?: Partial<Record<PremiumAddonId, string>>;
}

export interface StripeCheckoutResult {
  sessionId: string;
  url: string;
  customerId: string | null;
}

export interface StripeSubscriptionState {
  subscriptionId: string;
  customerId: string | null;
  status: 'active' | 'trialing' | 'past_due' | 'canceled';
  cancelAtPeriodEnd: boolean;
  currentPeriodEnd: number | null;
  selection: ModularSelection;
}

export const STRIPE_LOOKUP_KEYS: Record<PremiumAddonId, string> = {
  agent_starter: 'seedhost_agent_starter_monthly',
  agent_pro: 'seedhost_agent_pro_monthly',
  sync_15gb: 'seedhost_sync_15gb_monthly',
  sync_50gb: 'seedhost_sync_50gb_monthly',
};

const LOOKUP_KEY_TO_ADDON: Record<string, PremiumAddonId> = Object.fromEntries(
  Object.entries(STRIPE_LOOKUP_KEYS).map(([addon, key]) => [key, addon as PremiumAddonId]),
) as Record<string, PremiumAddonId>;

function stripeApiBase(config: StripeConfig): string {
  return (config.apiBase ?? 'https://api.stripe.com').replace(/\/$/, '');
}

/** Pinned so a Stripe account default upgrade can't change response shapes under a running release. Bump only with a
 * sandbox end-to-end run (Checkout, proration, cancel/resume, webhooks). */
export const STRIPE_API_VERSION = '2026-12-16.endive';

async function stripeRequest<T = Record<string, any>>(
  config: StripeConfig,
  method: 'GET' | 'POST' | 'DELETE',
  route: string,
  params?: URLSearchParams,
  idempotencyKey?: string,
): Promise<T> {
  const url = `${stripeApiBase(config)}${route}`;
  const headers: Record<string, string> = {
    authorization: `Bearer ${config.secretKey}`,
    'Stripe-Version': STRIPE_API_VERSION,
  };
  if (idempotencyKey) headers['Idempotency-Key'] = idempotencyKey;
  if (params && method === 'POST') {
    headers['content-type'] = 'application/x-www-form-urlencoded';
  }
  const res = await fetch(url, {
    method,
    redirect: 'error',
    signal: AbortSignal.timeout(30000),
    headers,
    body: params && method === 'POST' ? params.toString() : undefined,
  });
  const data = (await res.json().catch(() => ({}))) as Record<string, any>;
  if (!res.ok) {
    throw new Error(`Stripe API error (${res.status}): ${data?.error?.code ?? res.statusText}`);
  }
  return data as T;
}

/** Stripe Basil and newer put the paid-through timestamp on subscription items. */
export function stripePeriodEnd(sub: Record<string, any>): number | null {
  const ends: number[] = (sub.items?.data ?? [])
    .map((item: Record<string, any>) => item.current_period_end)
    .filter((end: unknown) => Number.isSafeInteger(end));
  const end = ends.length ? Math.min(...ends) : sub.current_period_end;
  return Number.isSafeInteger(end) && end > 0 ? end * 1000 : null;
}

export function normalizeStripeStatus(raw: unknown): 'active' | 'trialing' | 'past_due' | 'canceled' {
  const s = String(raw ?? 'canceled');
  if (s === 'active' || s === 'trialing' || s === 'past_due') return s;
  return 'canceled';
}

/**
 * Constant-time verification of Stripe's `Stripe-Signature` header (`t=<unix>,v1=<hex>`).
 */
export function verifyStripeWebhookSignature(
  rawBody: Buffer | string,
  signatureHeader: string | undefined,
  webhookSecret: string,
  options: { nowSeconds?: number; toleranceSeconds?: number } = {},
): boolean {
  if (!signatureHeader || !webhookSecret) return false;
  const parts = signatureHeader.split(',').map((s) => s.trim());
  let timestamp: string | null = null;
  const signatures: string[] = [];
  for (const part of parts) {
    const [k, v] = part.split('=');
    if (k === 't' && v) timestamp = v;
    if (k === 'v1' && v) signatures.push(v);
  }
  if (!timestamp || !signatures.length) return false;
  const ts = Number(timestamp);
  if (!Number.isInteger(ts)) return false;
  const now = options.nowSeconds ?? Math.floor(Date.now() / 1000);
  const tolerance = options.toleranceSeconds ?? 300;
  if (Math.abs(now - ts) > tolerance) return false;

  const payload = typeof rawBody === 'string' ? rawBody : rawBody.toString('utf8');
  const expected = createHmac('sha256', webhookSecret).update(`${timestamp}.${payload}`, 'utf8').digest('hex');
  const expectedBuf = Buffer.from(expected, 'hex');
  for (const sig of signatures) {
    if (!/^[a-f0-9]+$/i.test(sig) || sig.length !== expected.length) continue;
    const actualBuf = Buffer.from(sig, 'hex');
    if (actualBuf.length === expectedBuf.length && timingSafeEqual(actualBuf, expectedBuf)) {
      return true;
    }
  }
  return false;
}

export function buildStripeSignatureHeaderForTest(rawBody: string, webhookSecret: string, timestamp = Math.floor(Date.now() / 1000)): string {
  const sig = createHmac('sha256', webhookSecret).update(`${timestamp}.${rawBody}`, 'utf8').digest('hex');
  return `t=${timestamp},v1=${sig}`;
}

export function extractSelectionFromStripeMetadata(metadata: unknown): ModularSelection | null {
  if (!metadata || typeof metadata !== 'object') return null;
  const raw = (metadata as Record<string, unknown>).selection;
  if (typeof raw !== 'string') return null;
  try {
    return validateModularSelection(JSON.parse(raw));
  } catch {
    return null;
  }
}

/**
 * Reconstruct a ModularSelection from a Stripe Subscription object:
 * checks subscription items (by configured Price ID or lookup_key — authoritative even after Billing Portal edits)
 * and falls back to `metadata.selection` when inline `price_data` was used.
 */
export function extractSelectionFromStripeSubscription(
  sub: Record<string, any>,
  priceIds?: Partial<Record<PremiumAddonId, string>>,
): ModularSelection | null {
  const priceIdToAddon = new Map<string, PremiumAddonId>();
  if (priceIds) {
    for (const [addon, pid] of Object.entries(priceIds)) {
      if (pid) priceIdToAddon.set(pid, addon as PremiumAddonId);
    }
  }

  const items: Array<Record<string, any>> = Array.isArray(sub?.items?.data) ? sub.items.data : [];
  let agent: AgentTierId = 'none';
  let cloudSync: CloudSyncTierId = 'none';
  let matchedByPrice = false;

  for (const item of items) {
    const price = item?.price ?? {};
    const priceId = typeof price.id === 'string' ? price.id : '';
    const lookupKey = typeof price.lookup_key === 'string' ? price.lookup_key : '';
    const addon = priceIdToAddon.get(priceId) ?? LOOKUP_KEY_TO_ADDON[lookupKey];
    if (!addon) continue;
    matchedByPrice = true;
    if (addon === 'agent_starter' || addon === 'agent_pro') agent = addon;
    else if (addon === 'sync_15gb' || addon === 'sync_50gb') cloudSync = addon;
  }

  if (matchedByPrice) {
    return { agent, cloudSync };
  }
  return extractSelectionFromStripeMetadata(sub?.metadata);
}

/**
 * Resolve Stripe Price IDs for a set of add-ons using configured `priceIds`, Stripe `lookup_key`s,
 * or on-demand recurring Price creation (so in-place subscription updates work seamlessly in Test & Live modes).
 */
async function resolveStripePriceIds(
  config: StripeConfig,
  addonIds: PremiumAddonId[],
): Promise<Map<PremiumAddonId, string>> {
  const resolved = new Map<PremiumAddonId, string>();
  const missing: PremiumAddonId[] = [];
  for (const id of addonIds) {
    const configured = config.priceIds?.[id];
    if (configured) resolved.set(id, configured);
    else missing.push(id);
  }
  if (!missing.length) return resolved;

  // Query Stripe by lookup_key first
  const lookupQuery = missing
    .map((id) => `lookup_keys[]=${encodeURIComponent(STRIPE_LOOKUP_KEYS[id])}`)
    .join('&');
  try {
    const found = await stripeRequest<{ data?: Array<{ id: string; lookup_key?: string; active?: boolean }> }>(
      config,
      'GET',
      `/v1/prices?active=true&${lookupQuery}`,
    );
    for (const p of found.data ?? []) {
      const addon = p.lookup_key ? LOOKUP_KEY_TO_ADDON[p.lookup_key] : undefined;
      if (addon && p.id && !resolved.has(addon)) {
        resolved.set(addon, p.id);
      }
    }
  } catch {
    /* fall through to on-demand creation if lookup fails */
  }

  // Create any still-missing recurring monthly price automatically (with lookup_key + tax_behavior=exclusive)
  const allSpecs = [...PREMIUM_AGENT_PLANS, ...PREMIUM_CLOUD_SYNC_PLANS];
  for (const id of missing) {
    if (resolved.has(id)) continue;
    const spec = allSpecs.find((p) => p.id === id);
    if (!spec) throw new Error(`Unknown Premium add-on: ${id}`);
    const params = new URLSearchParams();
    params.set('currency', 'usd');
    params.set('unit_amount', String(spec.priceCents));
    params.set('recurring[interval]', 'month');
    params.set('tax_behavior', 'exclusive');
    params.set('lookup_key', STRIPE_LOOKUP_KEYS[id]);
    params.set('transfer_lookup_key', 'true');
    params.set('product_data[name]', `SeedHost Premium — ${spec.name}`);
    params.set('product_data[metadata][seedhost_addon]', id);
    const created = await stripeRequest<{ id: string }>(config, 'POST', '/v1/prices', params);
    resolved.set(id, String(created.id));
  }

  return resolved;
}

export async function createStripeModularCheckout(
  config: StripeConfig,
  input: {
    username: string;
    /** The directory's permanent account ID, so a payment finds its account after a username change. */
    accountId?: string | null;
    customerId?: string | null;
    selection: ModularSelection;
    successUrl: string;
    cancelUrl: string;
    idempotencyKey?: string;
  },
): Promise<StripeCheckoutResult> {
  const quote = quoteModularSelection(input.selection);
  if (!quote.items.length) {
    throw new Error('Select at least one SeedHost Premium add-on before starting checkout');
  }
  const automaticTax = config.automaticTax !== false;
  const successUrl = input.successUrl.includes('{CHECKOUT_SESSION_ID}')
    ? input.successUrl
    : `${input.successUrl}${input.successUrl.includes('?') ? '&' : '?'}session_id={CHECKOUT_SESSION_ID}`;

  const params = new URLSearchParams();
  params.set('mode', 'subscription');
  params.set('success_url', successUrl);
  params.set('cancel_url', input.cancelUrl);
  params.set('client_reference_id', input.username);
  params.set('allow_promotion_codes', 'true');
  params.set('billing_address_collection', 'auto');
  if (automaticTax) {
    params.set('automatic_tax[enabled]', 'true');
  }
  params.set('metadata[seedhost_username]', input.username);
  params.set('metadata[selection]', JSON.stringify(quote.selection));
  params.set('subscription_data[metadata][seedhost_username]', input.username);
  if (input.accountId) {
    params.set('metadata[seedhost_account]', input.accountId);
    params.set('subscription_data[metadata][seedhost_account]', input.accountId);
  }
  params.set('subscription_data[metadata][selection]', JSON.stringify(quote.selection));
  if (input.customerId) {
    params.set('customer', input.customerId);
    if (automaticTax) {
      params.set('customer_update[address]', 'auto');
    }
  }

  quote.items.forEach((item, idx) => {
    const configuredPriceId = config.priceIds?.[item.id];
    if (configuredPriceId) {
      params.set(`line_items[${idx}][price]`, configuredPriceId);
    } else {
      params.set(`line_items[${idx}][price_data][currency]`, 'usd');
      params.set(`line_items[${idx}][price_data][product_data][name]`, `SeedHost Premium — ${item.name}`);
      params.set(`line_items[${idx}][price_data][unit_amount]`, String(item.priceCents));
      params.set(`line_items[${idx}][price_data][recurring][interval]`, 'month');
      if (automaticTax) {
        params.set(`line_items[${idx}][price_data][tax_behavior]`, 'exclusive');
      }
    }
    params.set(`line_items[${idx}][quantity]`, '1');
  });

  const data = await stripeRequest(config, 'POST', '/v1/checkout/sessions', params, input.idempotencyKey);
  return {
    sessionId: String(data.id),
    url: String(data.url),
    customerId: typeof data.customer === 'string' ? data.customer : null,
  };
}

/**
 * Modify an active Stripe subscription in-place without creating a duplicate subscription:
 * - Upgrades/additions prorate and invoice immediately (`always_invoice`, `error_if_incomplete`) for instant unlock.
 * - Downgrades/removals create prorated credit toward the next billing cycle (`create_prorations`).
 * - Clears `cancel_at_period_end` if the user was scheduled to cancel.
 */
export async function updateStripeModularSubscription(
  config: StripeConfig,
  input: {
    username: string;
    subscriptionId: string;
    previousSelection: ModularSelection;
    nextSelection: ModularSelection;
  },
): Promise<StripeSubscriptionState> {
  const prevQuote = quoteModularSelection(input.previousSelection);
  const nextQuote = quoteModularSelection(input.nextSelection);
  if (!nextQuote.items.length) {
    return setStripeCancelAtPeriodEnd(config, {
      subscriptionId: input.subscriptionId,
      cancelAtPeriodEnd: true,
      fallbackSelection: input.previousSelection,
    });
  }

  const currentSub = await retrieveStripeSubscription(config, input.subscriptionId);
  const desiredPriceMap = await resolveStripePriceIds(
    config,
    nextQuote.items.map((item) => item.id),
  );
  const desiredPriceIds = new Set(desiredPriceMap.values());

  const existingItems: Array<{ id: string; price?: { id?: string } }> = Array.isArray(currentSub?.items?.data)
    ? currentSub.items.data
    : [];
  const keptPriceIds = new Set<string>();

  const params = new URLSearchParams();
  let itemIdx = 0;

  // Delete removed items, keep matching items intact
  for (const existing of existingItems) {
    const pid = existing?.price?.id;
    if (pid && desiredPriceIds.has(pid) && !keptPriceIds.has(pid)) {
      keptPriceIds.add(pid);
      continue;
    }
    if (existing?.id) {
      params.set(`items[${itemIdx}][id]`, existing.id);
      params.set(`items[${itemIdx}][deleted]`, 'true');
      itemIdx++;
    }
  }

  // Add newly chosen items
  for (const pid of desiredPriceIds) {
    if (keptPriceIds.has(pid)) continue;
    params.set(`items[${itemIdx}][price]`, pid);
    params.set(`items[${itemIdx}][quantity]`, '1');
    itemIdx++;
  }

  const isUpgrade = nextQuote.totalCents > prevQuote.totalCents;
  params.set('proration_behavior', isUpgrade ? 'always_invoice' : 'create_prorations');
  if (isUpgrade) {
    params.set('payment_behavior', 'error_if_incomplete');
  }
  params.set('cancel_at_period_end', 'false');
  if (config.automaticTax !== false) {
    params.set('automatic_tax[enabled]', 'true');
  }
  params.set('metadata[seedhost_username]', input.username);
  params.set('metadata[selection]', JSON.stringify(nextQuote.selection));

  const updated = await stripeRequest(
    config,
    'POST',
    `/v1/subscriptions/${encodeURIComponent(input.subscriptionId)}`,
    params,
  );

  return {
    subscriptionId: String(updated.id ?? input.subscriptionId),
    customerId: typeof updated.customer === 'string' ? updated.customer : null,
    status: normalizeStripeStatus(updated.status),
    cancelAtPeriodEnd: Boolean(updated.cancel_at_period_end),
    currentPeriodEnd: stripePeriodEnd(updated),
    selection: extractSelectionFromStripeSubscription(updated, config.priceIds) ?? nextQuote.selection,
  };
}

/**
 * Schedule cancellation at period end (keeping paid access until the cycle ends) or resume a scheduled cancellation.
 */
export async function setStripeCancelAtPeriodEnd(
  config: StripeConfig,
  input: {
    subscriptionId: string;
    cancelAtPeriodEnd: boolean;
    fallbackSelection?: ModularSelection;
  },
): Promise<StripeSubscriptionState> {
  const params = new URLSearchParams();
  params.set('cancel_at_period_end', input.cancelAtPeriodEnd ? 'true' : 'false');
  const updated = await stripeRequest(
    config,
    'POST',
    `/v1/subscriptions/${encodeURIComponent(input.subscriptionId)}`,
    params,
  );
  return {
    subscriptionId: String(updated.id ?? input.subscriptionId),
    customerId: typeof updated.customer === 'string' ? updated.customer : null,
    status: normalizeStripeStatus(updated.status),
    cancelAtPeriodEnd: Boolean(updated.cancel_at_period_end),
    currentPeriodEnd: stripePeriodEnd(updated),
    selection: extractSelectionFromStripeSubscription(updated, config.priceIds)
      ?? input.fallbackSelection
      ?? { ...EMPTY_SELECTION },
  };
}

export async function expireStripeCheckout(config: StripeConfig, sessionId: string): Promise<void> {
  const result = await stripeRequest(config, 'POST', `/v1/checkout/sessions/${encodeURIComponent(sessionId)}/expire`, new URLSearchParams());
  if (result.status !== 'expired') throw new Error('Could not close the previous Stripe Checkout.');
}

export async function retrieveStripeCheckoutSession(
  config: StripeConfig,
  sessionId: string,
): Promise<Record<string, any>> {
  return stripeRequest(
    config,
    'GET',
    `/v1/checkout/sessions/${encodeURIComponent(sessionId)}?expand[]=subscription`,
  );
}

export async function retrieveStripeSubscription(
  config: StripeConfig,
  subscriptionId: string,
): Promise<Record<string, any>> {
  return stripeRequest(
    config,
    'GET',
    `/v1/subscriptions/${encodeURIComponent(subscriptionId)}?expand[]=items.data.price`,
  );
}

export async function retrieveStripeCharge(config: StripeConfig, chargeId: string): Promise<Record<string, any>> {
  return stripeRequest(config, 'GET', `/v1/charges/${encodeURIComponent(chargeId)}`);
}

export async function retrieveStripeDispute(config: StripeConfig, disputeId: string): Promise<Record<string, any>> {
  return stripeRequest(config, 'GET', `/v1/disputes/${encodeURIComponent(disputeId)}`);
}

/** Cancel now (not at period end). Used when a payment is refunded in full or a dispute is lost. */
export async function cancelStripeSubscriptionNow(config: StripeConfig, subscriptionId: string): Promise<Record<string, any>> {
  return stripeRequest(config, 'DELETE', `/v1/subscriptions/${encodeURIComponent(subscriptionId)}`, undefined, `cancel-now-${subscriptionId}`);
}

/** Dispute states that are settled (Stripe docs: won, lost, warning_closed; prevented for early-fraud-prevented ones). */
export const SETTLED_DISPUTE_STATUSES = new Set(['won', 'lost', 'warning_closed', 'prevented']);

export async function createStripePortalSession(
  config: StripeConfig,
  input: { customerId: string; returnUrl: string },
): Promise<{ url: string }> {
  const params = new URLSearchParams();
  params.set('customer', input.customerId);
  if (config.portalConfiguration) params.set('configuration', config.portalConfiguration);
  params.set('return_url', input.returnUrl);
  const data = await stripeRequest(config, 'POST', '/v1/billing_portal/sessions', params);
  return { url: String(data.url) };
}
