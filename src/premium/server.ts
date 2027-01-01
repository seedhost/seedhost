import { createHash, randomUUID } from 'node:crypto';
import { open, rm, statfs } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import { createServer as createHttpServer, type IncomingMessage, type Server as HttpServer, type ServerResponse } from 'node:http';
import { createServer as createHttpsServer, type Server as HttpsServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { AccountClient, type AccountEndpoint } from '../core/accounts.js';
import { createIdentity, type PeerIdentity } from '../core/peer-transport.js';
import {
  EMPTY_SELECTION,
  getPremiumCatalog,
  quoteModularSelection,
  validateModularSelection,
} from './plans.js';
import { currentPeriodYm, PremiumStore, type AiUsageRecord, type CloudSnapshotRecord, type PremiumUserRecord } from './store.js';
import { LocalDiskObjectStore, S3CompatObjectStore, type CloudObjectStore, type S3CompatConfig } from './storage.js';
import { UploadCleanup } from './upload-cleanup.js';
import type { CloudHome } from '../cloud/cloud-home.js';
import { removeStoredBackup, rotateAutomaticBackups, validCloudRetention } from './cloud-retention.js';
import {
  createStripeModularCheckout,
  createStripePortalSession,
  expireStripeCheckout,
  extractSelectionFromStripeMetadata,
  extractSelectionFromStripeSubscription,
  normalizeStripeStatus,
  stripePeriodEnd,
  cancelStripeSubscriptionNow,
  retrieveStripeCharge,
  retrieveStripeDispute,
  retrieveStripeCheckoutSession,
  retrieveStripeSubscription,
  setStripeCancelAtPeriodEnd,
  updateStripeModularSubscription,
  verifyStripeWebhookSignature,
  type StripeConfig,
  type StripeSubscriptionState,
} from './stripe.js';
import {
  completeDeepSeekChat,
  reserveDeepSeekRequest,
  validAgentExchange,
  DeepSeekRejected,
  DeepSeekInvalidReply,
  type AgentChatMessage,
  type AgentToolSpec,
  type DeepSeekProxyConfig,
} from './deepseek.js';

export interface PremiumServiceOptions {
  root: string;
  host?: string;
  port?: number;
  publicBaseUrl?: string;
  autoOpenDesktop?: boolean;
  tls?: { cert: string; key: string };
  devMock?: boolean;
  /** Optional SeedHost account directory endpoint to authenticate real SeedHost usernames/passwords. */
  accountEndpoint?: AccountEndpoint;
  /** Optional custom credential verifier (for unit tests or custom identity providers). */
  verifyAccountCredentials?: (username: string, password: string) => Promise<boolean>;
  stripe?: StripeConfig;
  s3?: S3CompatConfig;
  deepseek?: DeepSeekProxyConfig;
  /** Max single cloud snapshot upload size in bytes (default 2 GiB). */
  maxSnapshotBytes?: number;
  /** SeedHost Cloud group homes (docs/cloud-groups.md). Absent: the feature is off on this server. */
  cloud?: CloudHome;
}

class HttpError extends Error {
  constructor(readonly statusCode: number, message: string, readonly extra?: Record<string, unknown>) {
    super(message);
  }
}

async function readBodyBuffer(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      throw new HttpError(413, `Request payload exceeds limit (${maxBytes} bytes)`);
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

async function readJsonBody(req: IncomingMessage, maxBytes = 1024 * 1024): Promise<Record<string, any>> {
  const buf = await readBodyBuffer(req, maxBytes);
  if (!buf.length) return {};
  try {
    const parsed = JSON.parse(buf.toString('utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Expected JSON object');
    }
    return parsed as Record<string, any>;
  } catch {
    throw new HttpError(400, 'Invalid JSON body');
  }
}

function sendJson(res: ServerResponse, statusCode: number, body: unknown): void {
  const payload = Buffer.from(JSON.stringify(body), 'utf8');
  res.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': payload.length,
    'cache-control': 'no-store',
  });
  res.end(payload);
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]!));
}

function sendHtml(res: ServerResponse, statusCode: number, title: string, heading: string, detail: string, deepLinkUrl: string, autoOpen = true): void {
  const safeDeepLink = escapeHtml(deepLinkUrl);
  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeHtml(title)} — SeedHost Premium</title>
  <style>
    :root { color-scheme: dark; }
    body { margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 24px; background: #0b0d0c; color: #f4f7f6; font-family: "Segoe UI", Inter, system-ui, sans-serif; }
    .card { max-width: 460px; width: 100%; padding: 28px; border-radius: 16px; background: #171c1f; border: 1px solid rgba(220, 255, 240, 0.14); box-shadow: 0 20px 60px rgba(0,0,0,0.6); }
    .eyebrow { margin: 0 0 8px; font-size: 12px; font-weight: 700; letter-spacing: 0.08em; text-transform: uppercase; color: #67e8ac; }
    h1 { margin: 0 0 10px; font-size: 24px; line-height: 1.25; }
    p { margin: 0 0 20px; font-size: 14.5px; line-height: 1.55; color: #bac5c7; }
    .btn { display: inline-flex; align-items: center; justify-content: center; padding: 11px 18px; border-radius: 10px; background: #67e8ac; color: #031e0e; font-weight: 700; font-size: 14px; text-decoration: none; }
    .btn:hover { filter: brightness(1.06); }
    .fine { margin: 16px 0 0; font-size: 12.5px; color: #8c9a9f; }
  </style>
</head>
<body>
  <main class="card">
    <p class="eyebrow">SeedHost Premium</p>
    <h1>${escapeHtml(heading)}</h1>
    <p>${escapeHtml(detail)}</p>
    ${autoOpen ? `<a class="btn" href="${safeDeepLink}">Return to SeedHost</a>` : '<p>Return to your isolated SeedHost test window.</p>'}
    <p class="fine">You can safely close this tab — the SeedHost desktop app updates your plan automatically.</p>
  </main>
  ${autoOpen ? `<script>setTimeout(function(){ window.location.href = ${JSON.stringify(deepLinkUrl)}; }, 400);</script>` : ''}
</body>
</html>`;
  const payload = Buffer.from(html, 'utf8');
  res.writeHead(statusCode, {
    'content-type': 'text/html; charset=utf-8',
    'content-length': payload.length,
    'cache-control': 'no-store',
  });
  res.end(payload);
}

function formatAiQuota(periodYm: string, usage: AiUsageRecord, budgetMicroUsd: number) {
  const budgetPercentUsed = budgetMicroUsd > 0
    ? Math.min(100, Math.round((usage.spendMicroUsd / budgetMicroUsd) * 1000) / 10)
    : 0;
  return {
    periodYm,
    messagesUsed: usage.messageCount,
    tokensUsed: usage.inputTokens + usage.outputTokens,
    spendMicroUsd: usage.spendMicroUsd,
    reservedMicroUsd: usage.reservedMicroUsd,
    availableMicroUsd: Math.max(0, budgetMicroUsd - usage.spendMicroUsd - usage.reservedMicroUsd),
    budgetMicroUsd,
    budgetPercentUsed,
  };
}

/** Who the directory says is signing in. An older directory sends no permanent ID or earlier names. */
function snapshotView(record: CloudSnapshotRecord) {
  const { objectKey, autoSeries, ...view } = record;
  return { ...view, automatic: autoSeries !== null };
}

interface AccountIdentity { username: string; account?: string; previous?: string[] }

const MAX_UPLOADS = 8;
const USERNAME = /^[a-z0-9_]{3,24}$/;
function accountIdentity(reply: Record<string, any> | null | undefined): AccountIdentity | null {
  const username = String(reply?.username ?? '');
  if (!USERNAME.test(username)) return null;
  if (!/^[a-f0-9]{32}$/.test(String(reply?.account ?? ''))) return { username };
  const previous = Array.isArray(reply!.previous) ? reply!.previous.filter((name: unknown): name is string => typeof name === 'string' && USERNAME.test(name)).slice(0, 20) : [];
  return { username, account: reply!.account, previous };
}

/**
 * Companion SeedHost Premium HTTP(S) service:
 * - Authenticates SeedHost accounts and issues bearer tokens
 * - Modular Stripe Checkout (with Automatic Tax), in-place subscription proration updates, cancel-at-period-end, resume, Customer Portal, and idempotent webhooks
 * - DeepSeek V4.1 Flash server-side AI proxy with strict $1.50 (Standard) / $3.00 (Pro) monthly API spend ceilings
 * - Encrypted Cloud Sync snapshot API backed by Cloudflare R2 / S3 or local disk
 */
export class PremiumService {
  readonly store: PremiumStore;
  readonly objectStore: CloudObjectStore;
  private server: HttpServer | HttpsServer | null = null;
  private listeningAddress: { host: string; port: number; baseUrl: string } | null = null;
  private authIdentity: PeerIdentity | null = null;
  private readonly maxSnapshotBytes: number;
  private readonly uploads = new Map<string, number>();
  private readonly deletions = new Set<string>();
  private readonly requests = new Set<Promise<void>>();
  private closing?: Promise<void>;
  private readonly cleanup: UploadCleanup;
  private cleanupTimer?: NodeJS.Timeout;

  constructor(private readonly options: PremiumServiceOptions) {
    this.store = new PremiumStore(options.root);
    this.objectStore = options.s3
      ? new S3CompatObjectStore(options.s3)
      : new LocalDiskObjectStore(path.join(options.root, 'objects'));
    this.cleanup = new UploadCleanup(this.store, this.objectStore);
    this.maxSnapshotBytes = options.maxSnapshotBytes ?? 2 * 1024 ** 3;
    // Group worlds and solo backups share one Cloud Sync plan.
    options.cloud?.useQuota(owner => {
      const entitlements = this.store.getEntitlements(owner);
      if (!entitlements.active || entitlements.cloudSyncTier === 'none') return 0;
      return Math.max(0, entitlements.cloudSyncQuotaBytes - this.store.getCloudSyncUsageBytes(owner));
    });
  }

  /** Solo backups plus group worlds kept in SeedHost Cloud. */
  private cloudUsage(username: string, quotaBytes = this.store.getEntitlements(username).cloudSyncQuotaBytes) {
    const { soloBytes, snapshotCount, pendingSoloBytes } = this.store.cloudTotals(username);
    const groupBytes = this.options.cloud?.ownerBytes(username) ?? 0;
    const reservedBytes = this.options.cloud?.reservedBytes?.(username) ?? 0;
    const usedBytes = soloBytes + groupBytes;
    return { usedBytes, quotaBytes, snapshotCount, soloBytes, groupBytes, reservedBytes,
      ...(pendingSoloBytes ? { pendingSoloBytes } : {}), maxUploadBytes: this.maxSnapshotBytes,
      availableBytes: Math.max(0, quotaBytes - usedBytes - reservedBytes), groupsAvailable: Boolean(this.options.cloud) };
  }

  get address(): { host: string; port: number; baseUrl: string } | null {
    return this.listeningAddress;
  }

  get baseUrl(): string | null {
    return this.listeningAddress?.baseUrl ?? null;
  }

  async start(): Promise<{ host: string; port: number; baseUrl: string }> {
    if (this.closing) { await this.closing; this.closing = undefined; }
    if (this.server && this.listeningAddress) return this.listeningAddress;
    await this.store.open();
    await this.cleanup.open(this.options.root, this.options.s3);
    if (this.options.accountEndpoint) {
      this.authIdentity = await createIdentity();
    }

    const handler = (req: IncomingMessage, res: ServerResponse) => {
      const task = this.handleRequest(req, res).catch((err: unknown) => {
        if (res.headersSent || res.destroyed) { res.destroy(); return; }
        if (err instanceof HttpError) {
          sendJson(res, err.statusCode, { error: err.message, ...(err.extra ?? {}) });
        } else {
          sendJson(res, 500, { error: (err as Error)?.message || 'Internal Premium service error' });
        }
      }).catch(() => { res.destroy(); });
      this.requests.add(task);
      void task.then(() => this.requests.delete(task));
    };

    this.server = this.options.tls
      ? createHttpsServer({ cert: this.options.tls.cert, key: this.options.tls.key }, handler)
      : createHttpServer(handler);

    // A 2 GB backup over a slow home connection takes hours; Node would cut the request off after five minutes.
    this.server.requestTimeout = 12 * 60 * 60 * 1000;

    const host = this.options.host ?? '127.0.0.1';
    const port = this.options.port ?? 0;
    await new Promise<void>((resolve, reject) => {
      this.server!.once('error', reject);
      this.server!.listen(port, host, () => resolve());
    });
    const info = this.server.address() as AddressInfo;
    const proto = this.options.tls ? 'https' : 'http';
    const resolvedHost = host === '0.0.0.0' ? '127.0.0.1' : host;
    const baseUrl = (this.options.publicBaseUrl ?? `${proto}://${resolvedHost}:${info.port}`).replace(/\/$/, '');
    this.listeningAddress = { host: resolvedHost, port: info.port, baseUrl };
    const retry = () => { void this.cleanup.retry(true).catch(() => console.warn('Cloud Sync upload cleanup could not run. Check the service database.')); };
    this.cleanupTimer = setInterval(retry, 60_000);
    this.cleanupTimer.unref();
    retry();
    return this.listeningAddress;
  }

  retryUploadCleanup(): Promise<void> { return this.cleanup.retry(); }

  close(): Promise<void> {
    return this.closing ??= this.drainAndClose();
  }

  private async drainAndClose(): Promise<void> {
    clearInterval(this.cleanupTimer);
    if (this.server) {
      const srv = this.server;
      this.server = null;
      await new Promise<void>((resolve) => {
        srv.close(() => resolve());
        srv.closeAllConnections?.();
      });
    }
    // Closing sockets does not finish an object PUT, a billing reply, or rollback of a staged file.
    // Keep SQLite alive until those handlers have accounted for the work and cleaned up.
    await Promise.allSettled(this.requests);
    await this.cleanup.stop();
    this.store.close();
    this.listeningAddress = null;
  }

  private async verifyCredentials(username: string, password: string): Promise<AccountIdentity | null> {
    const cleanUser = username.trim().toLowerCase();
    if (!/^[a-z0-9_]{3,24}$/.test(cleanUser) || password.length < 4 || password.length > 128) {
      return null;
    }
    if (this.options.verifyAccountCredentials) {
      return await this.options.verifyAccountCredentials(cleanUser, password) ? { username: cleanUser } : null;
    }
    if (this.options.accountEndpoint && this.authIdentity) {
      const client = new AccountClient(this.authIdentity, this.options.accountEndpoint);
      try {
        const login = await client.call('login', { username: cleanUser, password });
        // The same ticket the app sends, so a password sign-in is tied to the account and not only to its name.
        const identity = await client.call('service-ticket', { token: login.token, audience: 'premium' })
          .then(reply => client.call('redeem-service-ticket', { ticket: reply.ticket, audience: 'premium' })).then(accountIdentity).catch(() => null);
        // Premium only needs the credential check. Do not leave a directory device slot
        // occupied for 30 days each time the service restarts with a new peer identity.
        await client.call('logout', { token: login.token });
        if (login.username !== cleanUser) return null;
        return identity?.username === cleanUser ? identity : { username: cleanUser };
      } catch {
        return null;
      } finally {
        client.close();
      }
    }
    if (this.options.devMock) {
      return { username: cleanUser };
    }
    throw new HttpError(503, 'Account authentication directory is not configured on this Premium server');
  }

  /** Asks the account directory which account a single-use ticket belongs to. Null for a bad, used or expired ticket. */
  private async redeemAccountTicket(ticket: string): Promise<AccountIdentity | null> {
    if (!/^[a-f0-9]{64}$/.test(ticket)) return null;
    if (!this.options.accountEndpoint || !this.authIdentity) {
      throw new HttpError(503, 'Account authentication directory is not configured on this Premium server');
    }
    const client = new AccountClient(this.authIdentity, this.options.accountEndpoint);
    try {
      const reply = await client.call('redeem-service-ticket', { ticket, audience: 'premium' });
      return accountIdentity(reply);
    } catch {
      return null;
    } finally {
      client.close();
    }
  }

  private linking: Promise<void> = Promise.resolve();

  /** A changed username: the plan, usage, backups, open sessions and cloud groups move to the new name first. */
  private linkIdentity(identity: AccountIdentity): Promise<void> {
    const { account, username, previous = [] } = identity;
    if (!account) return Promise.resolve();
    const run = this.linking.then(async () => {
      for (const move of this.store.accountMoves({ account, username, previous })) {
        // Each step can be repeated, so an interruption here is finished by the next sign-in.
        await this.options.cloud?.renameOwner(move.from, move.to);
        this.store.moveAccount(move);
      }
      this.store.linkAccount(account, username);
    });
    this.linking = run.catch(() => undefined);
    return run;
  }

  private requireAuth(req: IncomingMessage): string {
    const auth = req.headers.authorization;
    if (!auth || !auth.startsWith('Bearer ')) {
      throw new HttpError(401, 'Sign in to SeedHost Premium first');
    }
    const token = auth.slice('Bearer '.length).trim();
    const username = this.store.resolveSession(token);
    if (!username) {
      throw new HttpError(401, 'SeedHost Premium session expired — please sign in again');
    }
    return username;
  }

  private subscriptionSnapshot(username: string) {
    const user = this.store.getUser(username);
    const entitlements = this.store.getEntitlements(username);
    const period = currentPeriodYm();
    const usage = this.store.getAiUsage(username, period);
    const quote = quoteModularSelection(user.selection);
    return {
      username: user.username,
      status: user.status,
      selection: user.selection,
      monthlyCents: entitlements.active ? quote.totalCents : 0,
      formattedMonthly: entitlements.active ? quote.formattedMonthly : '$0.00/mo',
      cancelAtPeriodEnd: user.cancelAtPeriodEnd,
      currentPeriodEnd: user.currentPeriodEnd,
      ...this.pauseInfo(username),
      hasStripeCustomer: Boolean(user.stripeCustomerId),
      hasActiveSubscription: Boolean(user.stripeSubscriptionId && (user.status === 'active' || user.status === 'trialing')),
      devMock: Boolean(this.options.devMock && !this.options.stripe?.secretKey),
      entitlements,
      aiUsage: formatAiQuota(period, usage, entitlements.agentBudgetMicroUsd),
      cloudSync: { ...this.cloudUsage(username, entitlements.cloudSyncQuotaBytes),
        groupCount: this.options.cloud?.ownerStorage?.(username).entries.length },
    };
  }

  // Stripe can finish after a rename, cancellation or replacement on another PC. Resolve the
  // owner again by the subscription that was actually changed; never recreate the old name.
  private applyPlanChange(before: PremiumUserRecord, update: StripeSubscriptionState): void {
    this.subscriptionChanged(update.subscriptionId);
    const owner = this.store.findUsernameByStripeSubscription(update.subscriptionId);
    const changed = new HttpError(409, 'Your subscription changed. Check your current plan before continuing.');
    if (!owner || update.subscriptionId !== before.stripeSubscriptionId) throw changed;
    const current = this.store.getUser(owner);
    if (current.stripeCustomerId !== before.stripeCustomerId || (update.customerId && update.customerId !== current.stripeCustomerId)) throw changed;
    this.store.upsertUserSubscription({
      username: owner,
      status: update.status,
      selection: update.selection,
      cancelAtPeriodEnd: update.cancelAtPeriodEnd,
      currentPeriodEnd: update.currentPeriodEnd ?? current.currentPeriodEnd,
    });
    if (owner !== before.username) throw changed;
  }

  // A form or a Stripe reply can outlive the name it was started under.
  private sameAccount(req: IncomingMessage, username: string): void {
    if (this.requireAuth(req) !== username) throw new HttpError(409, 'Your account changed. Check your plan before continuing.');
  }

  private readonly changingPlan = new Set<string>();

  /** One billing write per account at a time. Keyed by account, so a rename cannot open a second one. */
  private async changePlan(username: string, change: () => Promise<void>): Promise<void> {
    const key = this.store.accountIdOf(username) ?? username;
    if (this.changingPlan.has(key)) throw new HttpError(409, 'Another plan change is still finishing. Please wait.');
    this.changingPlan.add(key);
    try { await change(); } finally { this.changingPlan.delete(key); }
  }

  private readonly subscriptionVersions = new Map<string, number>();

  private subscriptionChanged(id: string): number {
    const version = (this.subscriptionVersions.get(id) ?? 0) + 1;
    this.subscriptionVersions.set(id, version);
    return version;
  }

  /** Proration must start from what Stripe holds: a renewal can fail before its webhook arrives. */
  private async confirmPaidUp(before: PremiumUserRecord, stripe: StripeConfig): Promise<void> {
    const id = before.stripeSubscriptionId!;
    const sub = await retrieveStripeSubscription(stripe, id);
    const status = normalizeStripeStatus(sub.status);
    if (status === 'active' || status === 'trialing') return;
    const owner = this.store.findUsernameByStripeSubscription(id);
    if (owner && sub.id === id && sub.customer === before.stripeCustomerId) {
      this.subscriptionChanged(id);
      this.store.upsertUserSubscription({
        username: owner,
        status,
        selection: status === 'canceled' ? EMPTY_SELECTION : this.store.getUser(owner).selection,
        ...(status === 'canceled' ? { stripeSubscriptionId: null, cancelAtPeriodEnd: false } : {}),
      });
    }
    throw new HttpError(409, status === 'past_due'
      ? 'Update your payment method in Stripe to restore this subscription.'
      : 'Your subscription is no longer active. Check your plan before continuing.');
  }

  private planChangeOwner(username: string) {
    if (this.store.openDispute(username)) throw new HttpError(409, 'Plan changes are paused while a payment dispute is open.');
    return this.store.getUser(username);
  }

  private pauseInfo(username: string): { paused: 'dispute' | null; pausedReason: string | null } {
    return this.store.openDispute(username)
      ? { paused: 'dispute', pausedReason: 'Premium is paused while a payment dispute with your bank is open. Your worlds and backups are kept. It turns back on if the dispute is settled in SeedHost\'s favour.' }
      : { paused: null, pausedReason: null };
  }

  // Do remote work before the event transaction. Bind both sides to the same subscription;
  // Stripe may already have canceled it on a previous attempt that lost its local commit.
  private async prepareCancellation(customer: string, stripe: StripeConfig): Promise<() => void> {
    const owner = this.store.findUsernameByStripeCustomer(customer);
    const id = owner && this.store.getUser(owner).stripeSubscriptionId;
    if (!id) return () => {};
    const sub = await retrieveStripeSubscription(stripe, id);
    if (sub.id !== id || sub.customer !== customer) throw new HttpError(502, 'Could not confirm the subscription owner.');
    if (sub.status !== 'canceled') await cancelStripeSubscriptionNow(stripe, id);
    return () => {
      const username = this.store.findUsernameByStripeSubscription(id);
      if (!username || this.store.getUser(username).stripeCustomerId !== customer) return;
      this.store.upsertUserSubscription({ username, stripeSubscriptionId: null, status: 'canceled', selection: EMPTY_SELECTION, cancelAtPeriodEnd: false });
    };
  }

  private readonly reversals = new Map<string, Promise<void>>();

  private async processReversal(id: string, type: string, object: Record<string, unknown>, stripe: StripeConfig): Promise<void> {
    if (!id) throw new HttpError(400, 'Missing Stripe event ID');
    if (this.store.hasStripeEvent(id)) return;
    const pending = this.reversals.get(id);
    if (pending) return pending;
    const work = this.handlePaymentReversal(id, type, object, stripe);
    this.reversals.set(id, work);
    try { await work; } finally { this.reversals.delete(id); }
  }

  /** Refunds and disputes: re-read the charge/dispute from Stripe, never trust the event snapshot. */
  private async handlePaymentReversal(eventId: string, eventType: string, obj: Record<string, any>, stripe: StripeConfig): Promise<void> {
    const chargeOf = async (chargeId: unknown) => {
      if (typeof chargeId !== 'string' || !/^(ch|py)_[A-Za-z0-9]+$/.test(chargeId)) return null;
      const charge = await retrieveStripeCharge(stripe, chargeId);
      return typeof charge.customer === 'string' ? { charge, customer: charge.customer as string } : null;
    };
    if (eventType === 'charge.refunded') {
      const found = await chargeOf(obj.id);
      const username = found ? this.store.findUsernameByStripeCustomer(found.customer) : null;
      // Partial refunds are goodwill credits; only a full refund ends Premium.
      if (!found || !username || found.charge.refunded !== true) return;
      const cancel = await this.prepareCancellation(found.customer, stripe);
      this.store.applyStripeEvent(eventId, eventType, cancel);
      return;
    }
    if (typeof obj.id !== 'string' || !/^(dp|du)_[A-Za-z0-9]+$/.test(obj.id)) return;
    const dispute = await retrieveStripeDispute(stripe, obj.id);
    const found = await chargeOf(typeof dispute.charge === 'string' ? dispute.charge : dispute.charge?.id);
    if (!found) return;
    const status = String(dispute.status ?? 'needs_response');
    // Recorded by customer, so it applies even if this arrives before the checkout webhook links the account.
    const cancel = status === 'lost' ? await this.prepareCancellation(found.customer, stripe) : null;
    this.store.applyStripeEvent(eventId, eventType, () => {
      this.store.setDispute(String(dispute.id ?? obj.id), found.customer, status);
      cancel?.();
    });
  }

  /** Verify a Stripe Checkout Session by ID and immediately sync entitlements into SQLite. */
  private async syncFromCheckoutSessionId(sessionId: string, expectedUsername?: string): Promise<string | null> {
    if (!this.options.stripe?.secretKey || !/^cs_[a-zA-Z0-9_]+$/.test(sessionId)) return null;
    const session = await retrieveStripeCheckoutSession(this.options.stripe, sessionId);
    return this.applyCheckout(session, expectedUsername);
  }

  private applyCheckout(session: Record<string, any>, expectedUsername?: string): string | null {
    const named = String(session.metadata?.seedhost_username ?? '').trim().toLowerCase();
    if (!named || (session.mode && session.mode !== 'subscription')) return null;
    // The name on the Checkout is the one the account had when it opened.
    const username = (session.subscription?.id && this.store.findUsernameByStripeSubscription(session.subscription.id))
      || (session.id && this.store.checkoutUsername(session.id))
      || (session.metadata?.seedhost_account && this.store.usernameOfAccount(String(session.metadata.seedhost_account))) || named;
    if (expectedUsername && username !== expectedUsername.toLowerCase()) {
      throw new HttpError(403, 'Checkout session belongs to another account');
    }
    // A completed form is not proof of payment for asynchronous methods.
    if (session.status !== 'complete' || !['paid', 'no_payment_required'].includes(session.payment_status)) return null;
    const sub = session.subscription;
    if (!sub?.id || !['active', 'trialing'].includes(sub.status)) return null;
    const current = this.store.getUser(username);
    if (current.stripeSubscriptionId && current.stripeSubscriptionId !== sub.id) return null;
    if (current.stripeCustomerId && current.stripeCustomerId !== session.customer) return null;
    if (sub.customer && sub.customer !== session.customer) return null;
    const selection = extractSelectionFromStripeSubscription(sub, this.options.stripe?.priceIds)
      ?? extractSelectionFromStripeMetadata(session.metadata);
    if (!selection) return null;
    this.store.upsertUserSubscription({
      username,
      stripeCustomerId: session.customer,
      stripeSubscriptionId: sub.id,
      status: normalizeStripeStatus(sub.status),
      selection,
      cancelAtPeriodEnd: Boolean(sub.cancel_at_period_end),
      currentPeriodEnd: stripePeriodEnd(sub) ?? current.currentPeriodEnd,
    });
    if (session.id) this.store.finishCheckout(session.id);
    return username;
  }

  private async startCheckout(username: string, selection: ReturnType<typeof validateModularSelection>, stripe: StripeConfig) {
    this.store.dropUnopenedCheckout(username);
    let attempt = this.store.checkoutAttempt(username, selection);
    if (attempt.session_id) {
      const previous = await retrieveStripeCheckoutSession(stripe, attempt.session_id);
      if (previous.status === 'complete') {
        if (this.applyCheckout(previous, username)) return null;
        throw new HttpError(409, 'Waiting for Stripe to confirm the previous payment.');
      }
      if (previous.status === 'open') {
        if (attempt.selection_json === JSON.stringify(selection) && previous.url) {
          return { sessionId: attempt.session_id, url: String(previous.url) };
        }
        // Expiration fails if the other device has already paid. Never create a second subscription then.
        await expireStripeCheckout(stripe, attempt.session_id);
      } else if (previous.status !== 'expired') {
        throw new HttpError(409, 'Could not confirm the state of your last Checkout.');
      }
      this.store.finishCheckout(attempt.session_id);
      attempt = this.store.checkoutAttempt(username, selection);
    }
    const user = this.store.getUser(username);
    if (user.stripeSubscriptionId) throw new HttpError(409, 'Refresh your existing subscription before continuing.');
    const base = this.address!.baseUrl;
    const checkout = await createStripeModularCheckout(stripe, {
      username, accountId: this.store.accountIdOf(username), customerId: user.stripeCustomerId, selection, idempotencyKey: attempt.attempt_id,
      successUrl: `${base}/premium/success`, cancelUrl: `${base}/premium/cancel`,
    });
    this.store.linkCheckout(attempt.attempt_id, checkout.sessionId);
    return checkout;
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = req.method ?? 'GET';
    const url = new URL(req.url ?? '/', `http://${req.headers.host || '127.0.0.1'}`);
    const pathname = url.pathname;

    // Public endpoints & Stripe browser return pages
    if (method === 'GET' && pathname === '/v1/health') {
      sendJson(res, 200, {
        ok: true,
        service: 'seedhost-premium',
        devMock: Boolean(this.options.devMock),
        stripeConfigured: Boolean(this.options.stripe?.secretKey),
      });
      return;
    }
    if (method === 'GET' && pathname === '/v1/plans') {
      sendJson(res, 200, getPremiumCatalog());
      return;
    }
    if (method === 'GET' && pathname === '/premium/success') {
      const sessionId = url.searchParams.get('session_id') ?? '';
      const synced = await this.syncFromCheckoutSessionId(sessionId).catch(() => null);
      sendHtml(
        res,
        200,
        synced ? 'Subscription Active' : 'Payment not confirmed',
        synced ? 'Your SeedHost Premium plan is active!' : 'Payment not confirmed yet',
        synced ? 'Your selected add-ons are ready in the desktop app.' : 'Check your plan in SeedHost before trying again.',
        synced ? `seedhost://premium/return?status=success&session_id=${encodeURIComponent(sessionId)}`
          : 'seedhost://premium/return?status=portal',
        this.options.autoOpenDesktop,
      );
      return;
    }
    if (method === 'GET' && pathname === '/premium/cancel') {
      sendHtml(
        res,
        200,
        'Checkout Canceled',
        'Checkout canceled',
        'No payment was made and nothing changed on your account. You can customize your plan anytime in SeedHost.',
        'seedhost://premium/return?status=canceled',
        this.options.autoOpenDesktop,
      );
      return;
    }
    if (method === 'GET' && (pathname === '/premium/billing-return' || pathname === '/premium')) {
      sendHtml(
        res,
        200,
        'Billing Updated',
        'Billing settings saved',
        'Your Stripe billing changes are synced back to SeedHost.',
        'seedhost://premium/return?status=portal',
        this.options.autoOpenDesktop,
      );
      return;
    }
    if (method === 'POST' && pathname === '/v1/auth/session') {
      const body = await readJsonBody(req);
      let identity: AccountIdentity;
      if (typeof body.ticket === 'string') {
        // The app is already signed in to its SeedHost account: it sends a one-time ticket instead of the password.
        const redeemed = await this.redeemAccountTicket(body.ticket);
        if (!redeemed) {
          sendJson(res, 401, { error: 'Your SeedHost sign-in could not be confirmed. Sign in to SeedHost again.' });
          return;
        }
        identity = redeemed;
      } else {
        const password = String(body.password ?? '');
        const ok = await this.verifyCredentials(String(body.username ?? ''), password);
        if (!ok) {
          sendJson(res, 401, { error: 'Invalid SeedHost username or password' });
          return;
        }
        identity = ok;
      }
      await this.linkIdentity(identity);
      const { username } = identity;
      const session = this.store.createSession(username);
      sendJson(res, 200, {
        token: session.token,
        expiresAt: session.expiresAt,
        subscription: this.subscriptionSnapshot(username),
        previousUsernames: identity.previous ?? [],
      });
      return;
    }
    if (method === 'POST' && pathname === '/v1/webhooks/stripe') {
      await this.handleStripeWebhook(req, res);
      return;
    }

    // Authenticated user routes
    const username = this.requireAuth(req);

    if (method === 'GET' && pathname === '/v1/subscription') {
      // For per-world local history only. Return neither the directory ID nor the spelling it replaced.
      const owner = this.store.accountIdOf(username);
      const engineerOwner = owner ? createHash('sha256').update(`seedhost:engineer-owner:v1:${owner}`).digest('hex') : undefined;
      sendJson(res, 200, { ...this.subscriptionSnapshot(username), engineerOwner });
      return;
    }
    if (method === 'POST' && pathname === '/v1/subscription/quote') {
      const body = await readJsonBody(req);
      sendJson(res, 200, quoteModularSelection(body.selection ?? body));
      return;
    }
    if (method === 'POST' && pathname === '/v1/subscription/verify-checkout') {
      const body = await readJsonBody(req);
      this.sameAccount(req, username);
      const sessionId = String(body.sessionId ?? '').trim();
      if (!sessionId) {
        sendJson(res, 400, { error: 'Missing sessionId' });
        return;
      }
      const syncedUser = await this.syncFromCheckoutSessionId(sessionId, username);
      sendJson(res, 200, {
        synced: Boolean(syncedUser),
        subscription: this.subscriptionSnapshot(username),
      });
      return;
    }
    if (method === 'POST' && pathname === '/v1/subscription/resume') {
      await this.changePlan(username, async () => {
        const user = this.planChangeOwner(username);
        if (!user.cancelAtPeriodEnd || (user.status !== 'active' && user.status !== 'trialing')) {
          sendJson(res, 400, { error: 'No cancellation is scheduled on this subscription.' });
          return;
        }
        if (this.options.stripe?.secretKey && user.stripeSubscriptionId) {
          const updated = await setStripeCancelAtPeriodEnd(this.options.stripe, {
            subscriptionId: user.stripeSubscriptionId,
            cancelAtPeriodEnd: false,
            fallbackSelection: user.selection,
        });
        this.applyPlanChange(user, updated);
        sendJson(res, 200, { mode: 'updated', subscription: this.subscriptionSnapshot(username) });
        return;
      }
      if (this.options.devMock) {
        this.store.upsertUserSubscription({
          username,
          status: user.status,
          selection: user.selection,
          cancelAtPeriodEnd: false,
        });
        sendJson(res, 200, { mode: 'instant', subscription: this.subscriptionSnapshot(username) });
        return;
      }
      sendJson(res, 503, { error: 'Stripe billing is not configured on this Premium server' });
      return;
      });
      return;
    }
    if (method === 'POST' && pathname === '/v1/subscription/checkout') {
      const body = await readJsonBody(req);
      const selection = validateModularSelection(body.selection ?? body);
      const quote = quoteModularSelection(selection);
      this.sameAccount(req, username);
      await this.changePlan(username, async () => {
        const user = this.planChangeOwner(username);
        const hasLiveSub = Boolean(user.stripeSubscriptionId && (user.status === 'active' || user.status === 'trialing'));

        // 1. Real Stripe path
        if (this.options.stripe?.secretKey) {
          if (user.status === 'past_due') {
            throw new HttpError(409, 'Update your payment method in Stripe to restore this subscription.');
          }
          // Active subscriber changing add-ons or scheduling cancel at period end -> update in-place with proration!
          if (hasLiveSub) {
            if (quote.items.length) await this.confirmPaidUp(user, this.options.stripe);
            const updated = await updateStripeModularSubscription(this.options.stripe, {
              username,
              subscriptionId: user.stripeSubscriptionId!,
              previousSelection: user.selection,
              nextSelection: selection,
          });
          this.applyPlanChange(user, updated);
          sendJson(res, 200, {
            mode: 'updated',
            canceledAtPeriodEnd: updated.cancelAtPeriodEnd,
            quote,
            subscription: this.subscriptionSnapshot(username),
          });
          return;
        }

        if (!quote.items.length) {
          sendJson(res, 400, { error: 'Choose at least one SeedHost Premium add-on before starting checkout.' });
          return;
        }

        const checkout = await this.startCheckout(username, selection, this.options.stripe);
        this.sameAccount(req, username);
        if (!checkout) {
          sendJson(res, 200, { mode: 'updated', subscription: this.subscriptionSnapshot(username) });
          return;
        }
        sendJson(res, 200, { mode: 'stripe', sessionId: checkout.sessionId, checkoutUrl: checkout.url, quote });
        return;
      }

      // 2. Local Demo Mode path
      if (this.options.devMock) {
        if (!quote.items.length) {
          this.store.upsertUserSubscription({
            username,
            status: 'canceled',
            selection: EMPTY_SELECTION,
            cancelAtPeriodEnd: false,
            stripeSubscriptionId: null,
          });
          sendJson(res, 200, { mode: 'instant', subscription: this.subscriptionSnapshot(username) });
          return;
        }
        this.store.upsertUserSubscription({
          username,
          stripeCustomerId: user.stripeCustomerId ?? `cus_mock_${username}`,
          stripeSubscriptionId: user.stripeSubscriptionId ?? `sub_mock_${username}`,
          status: 'active',
          selection,
          cancelAtPeriodEnd: false,
          currentPeriodEnd: Date.now() + 30 * 24 * 60 * 60 * 1000,
        });
        sendJson(res, 200, { mode: 'instant', quote, subscription: this.subscriptionSnapshot(username) });
        return;
      }

      sendJson(res, 503, { error: 'Stripe billing is not configured on this Premium server' });
      return;
      });
      return;
    }
    if (method === 'POST' && pathname === '/v1/subscription/portal') {
      const user = this.store.getUser(username);
      if (this.options.stripe?.secretKey && user.stripeCustomerId) {
        await readJsonBody(req);
        this.sameAccount(req, username);
        const portal = await createStripePortalSession(this.options.stripe, {
          customerId: user.stripeCustomerId,
          returnUrl: `${this.address!.baseUrl}/premium/billing-return`,
        });
        this.sameAccount(req, username);
        sendJson(res, 200, { portalUrl: portal.url });
        return;
      }
      if (this.options.devMock) {
        sendJson(res, 200, { portalUrl: null, detail: 'Running in Demo Mode: customize or switch plans directly on this page.' });
        return;
      }
      sendJson(res, 400, { error: 'No active Stripe billing profile found for this account' });
      return;
    }

    // ---- DeepSeek V4.1 Flash Agentic Server Engineer Proxy ($1.50 Standard / $3.00 Pro hard spend cap) ----
    if (method === 'POST' && pathname === '/v1/agent/chat') {
      const body = await readJsonBody(req);
      if (this.requireAuth(req) !== username) throw new HttpError(409, 'Your account changed. Check your plan before continuing.');
      const entitlements = this.store.getEntitlements(username);
      if (!entitlements.active || entitlements.agentTier === 'none') {
        sendJson(res, 402, {
          error: 'Agentic Server Engineer is not included in your current SeedHost Premium plan. Add Standard ($2.50/mo) or Pro ($5.00/mo) to unlock it.',
          requiredAddon: 'agent',
        });
        return;
      }
      const period = currentPeriodYm();
      const usage = this.store.getAiUsage(username, period);
      const remainingMicroUsd = entitlements.agentBudgetMicroUsd - usage.spendMicroUsd - usage.reservedMicroUsd;
      if (remainingMicroUsd <= 0) {
        sendJson(res, 429, {
          error: usage.reservedMicroUsd > 0 && usage.spendMicroUsd < entitlements.agentBudgetMicroUsd
            ? 'Some allowance is reserved for pending requests. Check your allowance before trying again.'
            : entitlements.agentTier === 'agent_starter'
            ? 'You reached 100% of your monthly Agentic Server Engineer Standard allowance. Upgrade to Pro ($5.00/mo) for 2× monthly allowance, or wait until next month (UTC).'
            : 'You reached 100% of your monthly Agentic Server Engineer Pro allowance. Your allowance resets at the start of next month (UTC).',
          quota: formatAiQuota(period, usage, entitlements.agentBudgetMicroUsd),
        });
        return;
      }
      const messages = Array.isArray(body.messages) ? (body.messages as AgentChatMessage[]) : [];
      if (!messages.length || messages.length > 60) {
        sendJson(res, 400, { error: 'messages must contain 1–60 entries' });
        return;
      }
      const tools = Array.isArray(body.tools) ? (body.tools as AgentToolSpec[]) : undefined;
      const countTurn = body.countTurn !== false;
      const requestedMaxTokens = typeof body.maxTokens === 'number' ? body.maxTokens : 1536;
      if ((body.tools != null && !tools) || !validAgentExchange(messages, tools)) {
        throw new HttpError(400, 'Agentic Server Engineer accepts only text and function tools');
      }
      const { maxTokens: boundedMaxTokens, amount } = reserveDeepSeekRequest(remainingMicroUsd, requestedMaxTokens, messages, tools);
      const hold = boundedMaxTokens < 64 ? null : this.store.reserveAiBudget(username, period, amount, entitlements.agentBudgetMicroUsd);
      if (!hold) {
        sendJson(res, 429, {
          error: 'Not enough AI allowance for this request. Try a shorter message or wait for pending requests to finish.',
          quota: formatAiQuota(period, usage, entitlements.agentBudgetMicroUsd),
        });
        return;
      }

      const completion = await completeDeepSeekChat(
        {
          ...this.options.deepseek,
          devMock: this.options.deepseek?.devMock ?? this.options.devMock,
        },
        {
          messages,
          tools,
          maxTokens: boundedMaxTokens,
          temperature: typeof body.temperature === 'number' ? body.temperature : 0.2,
        },
      ).catch((error: unknown) => {
        // Timeouts or a lost response may still be billable. Keep that hold until reconciled.
        if (error instanceof DeepSeekInvalidReply) {
          this.store.settleAiBudget(hold, {
            inputTokens: error.usage.promptTokens, outputTokens: error.usage.completionTokens,
            spendMicroUsd: error.usage.costMicroUsd,
          });
          throw new HttpError(502, error.message);
        }
        if (error instanceof DeepSeekRejected) {
          this.store.settleAiBudget(hold, {});
          throw new HttpError(502, 'Server Engineer could not start this request. No allowance was used.');
        }
        throw new HttpError(502, 'Server Engineer could not confirm this reply. Usage is pending reconciliation, not counted as spent.');
      });
      const updatedUsage = this.store.settleAiBudget(hold, {
        messages: countTurn ? 1 : 0,
        inputTokens: completion.usage.promptTokens,
        outputTokens: completion.usage.completionTokens,
        spendMicroUsd: completion.usage.costMicroUsd,
      });
      if (updatedUsage.username !== username || this.requireAuth(req) !== username) {
        throw new HttpError(409, 'The account changed while Server Engineer was working. Check your allowance before continuing.');
      }

      sendJson(res, 200, {
        ...completion,
        quota: formatAiQuota(period, updatedUsage, entitlements.agentBudgetMicroUsd),
      });
      return;
    }

    // ---- SeedHost Cloud keeps groups online (docs/cloud-groups.md) ----
    const cloud = this.options.cloud;
    if (pathname === '/v1/cloud/groups' || pathname === '/v1/cloud/address') {
      if (!cloud) throw new HttpError(503, 'SeedHost Cloud is not available on this server yet.');
      if (method === 'GET' && pathname === '/v1/cloud/address') {
        const label = cloud.suggestLabel(url.searchParams.get('name') ?? '');
        sendJson(res, 200, { label, address: `${label}.${cloud.suffix}` });
        return;
      }
      if (method === 'GET') {
        const groups = await cloud.ownerGroups(username);
        if (this.requireAuth(req) !== username) throw new HttpError(409, 'Cloud account changed. Try again.');
        const entitlements = this.store.getEntitlements(username);
        sendJson(res, 200, {
          entitled: entitlements.active && entitlements.cloudSyncTier !== 'none',
          cloudDevice: cloud.fingerprint, releaseGraceMs: cloud.releaseGraceMs,
          ...this.cloudUsage(username, entitlements.cloudSyncQuotaBytes),
          groups,
        });
        return;
      }
      if (method === 'POST') {
        const body = await readJsonBody(req, 64 * 1024);
        if (this.requireAuth(req) !== username) throw new HttpError(409, 'Cloud account changed. Try again.');
        const entitlements = this.store.getEntitlements(username);
        if (!entitlements.active || entitlements.cloudSyncTier === 'none') {
          throw new HttpError(402, 'Keeping a group online in SeedHost Cloud needs Cloud Sync. Add 15 GB ($2.50/mo) or 50 GB ($5.00/mo).', { requiredAddon: 'cloudSync' });
        }
        let group;
        try { group = cloud.begin({ invite: String(body.invite ?? ''), label: String(body.label ?? ''), owner: username }); }
        catch (error) {
          const message = (error as Error).message;
          throw new HttpError(/already/i.test(message) ? 409 : 400, /invite|invitation|JSON|Unexpected|base64/i.test(message) ? 'That group invitation is not valid. Create a new one and try again.' : message);
        }
        sendJson(res, 202, { cloudDevice: cloud.fingerprint, group });
        return;
      }
      throw new HttpError(405, 'Method not allowed');
    }

    // ---- Cloud Sync Snapshots (15 GB / 50 GB Encrypted World Storage) ----
    if (method === 'POST' && pathname === '/v1/cloud-sync/retention') {
      const policy = await readJsonBody(req, 1024);
      if (!validCloudRetention(policy)) throw new HttpError(400, 'Choose 1–30 automatic backups, or turn cleanup off.');
      if (this.requireAuth(req) !== username) throw new HttpError(409, 'Cloud account changed. Try again.');
      const plan = this.store.getEntitlements(username);
      if (policy.keepAutomatic !== null && (!plan.active || plan.cloudSyncTier === 'none')) {
        throw new HttpError(402, 'Only an active Cloud Sync plan can turn on automatic cleanup.');
      }
      this.store.setCloudRetention(username, policy);
      sendJson(res, 200, policy);
      return;
    }
    const rotate = /^\/v1\/cloud-sync\/snapshots\/([a-f0-9]{32})\/confirm$/.exec(pathname);
    if (method === 'POST' && rotate) {
      const body = await readJsonBody(req, 1024);
      const replacement = this.store.getCloudSnapshot(username, rotate[1]!);
      if (Object.keys(body).sort().join(',') !== 'revision,sha256' || !replacement || replacement.sha256 !== body.sha256 ||
          typeof body.revision !== 'string') throw new HttpError(409, 'Could not confirm the new automatic backup.');
      const stillSignedIn = () => !req.aborted && !res.destroyed && this.requireAuth(req) === username;
      const result = await rotateAutomaticBackups({ store: this.store, objects: this.objectStore, busy: this.deletions,
        replacement, revision: body.revision, stillSignedIn }).catch(() => {
        throw new HttpError(409, 'The new backup was saved. Automatic cleanup was not confirmed.');
      });
      if (!stillSignedIn()) throw new HttpError(409, 'Cloud account changed. Check your backups.');
      sendJson(res, 200, { ...result, ...this.cloudUsage(username) });
      return;
    }
    if (method === 'GET' && pathname === '/v1/cloud-sync/capacity') {
      const plan = this.store.getEntitlements(username);
      sendJson(res, 200, { ...this.cloudUsage(username, plan.cloudSyncQuotaBytes), entitled: plan.active && plan.cloudSyncTier !== 'none' });
      return;
    }
    if (method === 'GET' && pathname === '/v1/cloud-sync/snapshots') {
      const serverId = url.searchParams.get('serverId') || undefined;
      const cursor = url.searchParams.get('before') || undefined, id = url.searchParams.get('id');
      if (cursor) {
        const anchor = this.store.getCloudSnapshot(username, cursor);
        if (!anchor || (serverId && anchor.serverId !== serverId)) throw new HttpError(400, 'Backup list changed. Reopen Cloud backups.');
      }
      const selected = id ? this.store.getCloudSnapshot(username, id) : null;
      const snapshots = id ? (selected && (!serverId || selected.serverId === serverId) ? [selected] : [])
        : this.store.listCloudSnapshots(username, serverId, cursor, 201);
      const entitlements = this.store.getEntitlements(username);
      sendJson(res, 200, {
        entitled: entitlements.active && entitlements.cloudSyncTier !== 'none',
        ...this.cloudUsage(username, entitlements.cloudSyncQuotaBytes),
        worlds: this.store.cloudWorlds(username), retention: this.store.cloudRetention(username),
        groupStorage: cloud?.ownerStorage?.(username),
        snapshots: snapshots.slice(0, 200).map(snapshotView),
        nextCursor: snapshots.length > 200 ? snapshots[199]!.id : null,
      });
      return;
    }
    if (method === 'POST' && pathname === '/v1/cloud-sync/snapshots') {
      const entitlements = this.store.getEntitlements(username);
      if (!entitlements.active || entitlements.cloudSyncTier === 'none') {
        sendJson(res, 402, {
          error: 'Cloud Sync is not included in your SeedHost Premium plan. Add 15 GB ($2.50/mo) or 50 GB ($5.00/mo) to upload encrypted backups.',
          requiredAddon: 'cloudSync',
        });
        return;
      }
      const serverId = String(req.headers['x-seedhost-server-id'] ?? '').trim();
      const serverName = decodeURIComponent(String(req.headers['x-seedhost-server-name'] ?? 'World')).slice(0, 100);
      const game = req.headers['x-seedhost-game'] === 'rust' ? 'rust' as const : 'minecraft' as const;
      const snapshotId = String(req.headers['x-seedhost-snapshot-id'] ?? '').trim();
      const noteRaw = req.headers['x-seedhost-note'];
      const note = typeof noteRaw === 'string' && noteRaw ? decodeURIComponent(noteRaw).slice(0, 200) : null;
      const encrypted = req.headers['x-seedhost-encrypted'] !== '0';
      const keyMode = req.headers['x-seedhost-key-mode'] ?? 'unknown';
      const autoSeries = req.headers['x-seedhost-auto-series'] ?? null;
      const expectedDigest = req.headers['x-seedhost-content-sha256'];
      if ((autoSeries !== null || expectedDigest !== undefined) && (typeof expectedDigest !== 'string' || !/^[a-f0-9]{64}$/.test(expectedDigest))) {
        throw new HttpError(400, 'Missing or invalid Cloud Sync verification details.');
      }
      if ((keyMode !== 'device' && keyMode !== 'passphrase' && keyMode !== 'unknown') ||
          (!encrypted && keyMode !== 'unknown') ||
          (autoSeries !== null && (keyMode !== 'device' || typeof autoSeries !== 'string' || !/^[a-f0-9]{32}$/.test(autoSeries)))) {
        throw new HttpError(400, 'Invalid Cloud Sync backup type.');
      }

      if (!/^[a-f0-9]{32}$/.test(serverId) || !/^[a-f0-9]{64}$/.test(snapshotId)) {
        sendJson(res, 400, { error: 'Missing or invalid serverId / snapshotId headers' });
        return;
      }
      // Pin the choice at the beginning of this upload. Selecting a count is not a command to delete now.
      const retention = autoSeries ? this.store.retentionPolicy(username, serverId, game) : null;
      // Bound disk use on the shared host and serialize quota checks for each account.
      const remaining = this.cloudUsage(username, entitlements.cloudSyncQuotaBytes).availableBytes;
      const max = Math.min(this.maxSnapshotBytes, remaining);
      const expected = Number(req.headers['content-length']) || max;
      if (max <= 0 || expected > max) throw new HttpError(413, 'Cloud Sync storage quota or snapshot size limit exceeded.');
      const free = await statfs(this.options.root).then(s => Number(s.bavail) * Number(s.bsize)).catch(() => 0);
      // The request may have ended while waiting on disk. Do not admit disconnected senders.
      if (req.aborted || res.destroyed) throw new HttpError(409, 'The backup was interrupted.');
      // Admission is synchronous after statfs: concurrent reads may all have seen the same free space.
      const ownerKey = this.store.accountIdOf(username) ?? username;
      if (this.uploads.has(ownerKey) || this.uploads.size >= MAX_UPLOADS) {
        throw new HttpError(429, 'Another backup is uploading. Please try again shortly.');
      }
      const reserved = [...this.uploads.values()].reduce((sum, bytes) => sum + bytes, 0);
      if (!Number.isFinite(free) || free < expected + reserved + 1024 ** 3) {
        throw new HttpError(503, 'Cloud Sync is short on staging space. Keep your local backup and try again shortly.');
      }
      this.uploads.set(ownerKey, expected);
      const file = path.join(this.options.root, `incoming-${randomUUID()}`);
      let staged = false;
      try {
        const digest = createHash('sha256');
        let sizeBytes = 0;
        const output = await open(file, 'wx', 0o600);
        staged = true;
        try {
          for await (const chunk of req.iterator({ destroyOnReturn: false })) {
            sizeBytes += chunk.length;
            if (sizeBytes > max) {
              req.resume();
              throw new HttpError(413, 'Cloud Sync storage quota or snapshot size limit exceeded.');
            }
            digest.update(chunk);
            await output.writeFile(chunk);
          }
          if (!sizeBytes) throw new HttpError(400, 'Snapshot payload cannot be empty');
          await output.sync();
        } finally { await output.close(); }
        const sha256 = digest.digest('hex');
        if (expectedDigest && expectedDigest !== sha256) throw new HttpError(400, 'The backup changed during upload. No new copy was saved.');
        const objectKey = `users/${username}/worlds/${serverId}/${snapshotId}-${randomUUID()}.shsync`;
        const checkQuota = (additional: number) => {
          if (req.aborted || res.destroyed) throw new HttpError(409, 'The backup was interrupted.');
          if (this.requireAuth(req) !== username) throw new HttpError(409, 'Cloud account changed. Sign in again before retrying.');
          const current = this.store.getEntitlements(username);
          if (!current.active || current.cloudSyncTier === 'none') throw new HttpError(402, 'Cloud Sync is no longer active.');
          const { usedBytes, reservedBytes } = this.cloudUsage(username, current.cloudSyncQuotaBytes);
          if (usedBytes + reservedBytes + additional > current.cloudSyncQuotaBytes) {
            throw new HttpError(413, 'Cloud Sync storage quota changed. Check available space and try again.');
          }
          return current.cloudSyncQuotaBytes;
        };
        checkQuota(sizeBytes);
        // Both solo and group admissions see the charge before bytes leave the service.
        const upload = this.cleanup.begin(username, { objectKey, serverId, snapshotId, sizeBytes, sha256 });
        let record, quotaBytes;
        let stored = false;
        try {
          await this.objectStore.putFile(objectKey, file, sha256);
          stored = true;
          // Release disk space before acknowledging the write, then recheck the login, plan and group holds.
          await rm(file, { force: true });
          staged = false;
          quotaBytes = checkQuota(0); // this upload already counts
          record = this.store.insertCloudSnapshot({ username, serverId, serverName, game, snapshotId,
            objectKey, sizeBytes, sha256, encrypted, note, keyMode, autoSeries });
        } catch (error) {
          // A commit can outlive its receipt. Never undo a committed or uncertain reference.
          let retained = true;
          try { retained = this.store.referencesObject(objectKey); } catch { /* keep it */ }
          if (retained) throw new HttpError(503, 'Upload could not be confirmed. Check Cloud backups before retrying.');
          const removed = await this.cleanup.rejected(upload, !!this.options.s3 && !stored).catch(() => false);
          if (!removed) {
            const reason = error instanceof HttpError ? error.message : 'Cloud backup was not confirmed.';
            throw new HttpError(error instanceof HttpError ? error.statusCode : 503,
              `${reason} Cleanup is pending. This upload still counts against storage. Check Cloud backups before retrying.`);
          }
          throw error;
        } finally { this.cleanup.end(upload); }
        sendJson(res, 201, { snapshot: snapshotView(record), ...this.cloudUsage(username, quotaBytes),
          ...(retention ? { retentionRevision: retention.revision } : {}) });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOSPC') {
          throw new HttpError(507, 'Cloud storage is out of space. Keep your local backup and try again later.');
        }
        throw error;
      } finally {
        // A failed/cancelled transfer keeps its disk reservation until cleanup has finished too.
        try { if (staged) await rm(file, { force: true }); }
        finally { this.uploads.delete(ownerKey); }
      }
      return;
    }
    const snapDownloadMatch = /^\/v1\/cloud-sync\/snapshots\/([a-f0-9]{32})\/download$/.exec(pathname);
    if (method === 'GET' && snapDownloadMatch) {
      const record = this.store.getCloudSnapshot(username, snapDownloadMatch[1]!);
      if (!record) {
        sendJson(res, 404, { error: 'Cloud snapshot not found' });
        return;
      }
      const stream = await this.objectStore.openStream(record.objectKey);
      if (!stream) {
        sendJson(res, 404, { error: 'Cloud snapshot archive is missing from object storage' });
        return;
      }
      try {
        // Opening remote storage can take time. Do not start sending a deleted backup or a former owner's data.
        if (this.requireAuth(req) !== username) throw new HttpError(409, 'Cloud account changed. Try again.');
        const current = this.store.getCloudSnapshot(username, record.id);
        if (!current || current.objectKey !== record.objectKey || current.sha256 !== record.sha256) {
          throw new HttpError(404, 'This backup is no longer available. Reopen Cloud backups.');
        }
        if (res.destroyed) { stream.destroy(); return; }
      } catch (error) { stream.destroy(); throw error; }
      res.writeHead(200, {
        'content-type': 'application/octet-stream',
        'content-length': record.sizeBytes,
        'x-seedhost-sha256': record.sha256,
        'x-seedhost-encrypted': record.encrypted ? '1' : '0',
        'x-seedhost-game': record.game,
      });
      await pipeline(stream, res);
      return;
    }
    const snapDeleteMatch = /^\/v1\/cloud-sync\/snapshots\/([a-f0-9]{32})$/.exec(pathname);
    if (method === 'DELETE' && snapDeleteMatch) {
      const deleted = this.store.getCloudSnapshot(username, snapDeleteMatch[1]!);
      if (!deleted) {
        sendJson(res, 404, { error: 'Cloud snapshot not found' });
        return;
      }
      if (this.deletions.has(deleted.id)) throw new HttpError(409, 'This backup is already being removed.');
      this.deletions.add(deleted.id);
      try {
        const result = await removeStoredBackup(this.store, this.objectStore, deleted);
        if (result === 'mismatch') throw new HttpError(409, 'The backup does not match its storage record. Contact support before deleting it.');
        if (result === 'unconfirmed') throw new HttpError(503, 'Deletion could not be confirmed. Retry deleting this backup before relying on the available space.');
        if (result !== 'deleted') throw new HttpError(409, 'The backup list changed. Check Cloud backups before trying again.');
        if (this.requireAuth(req) !== username) throw new HttpError(409, 'Cloud account changed. Sign in again to check Cloud backups.');
        sendJson(res, 200, { deleted: true, ...this.cloudUsage(username) });
      } finally { this.deletions.delete(deleted.id); }
      return;
    }

    sendJson(res, 404, { error: 'Not found' });
  }

  private async handleStripeWebhook(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const secret = this.options.stripe?.webhookSecret;
    if (!secret) {
      sendJson(res, 503, { error: 'Stripe webhook secret is not configured' });
      return;
    }
    const raw = await readBodyBuffer(req, 1024 * 1024);
    const sig = req.headers['stripe-signature'];
    if (!verifyStripeWebhookSignature(raw, typeof sig === 'string' ? sig : undefined, secret)) {
      sendJson(res, 400, { error: 'Invalid Stripe webhook signature' });
      return;
    }
    const event = JSON.parse(raw.toString('utf8')) as { id?: string; type?: string; data?: { object?: Record<string, any> } };
    const eventId = typeof event.id === 'string' ? event.id : '';
    const eventType = String(event.type ?? '');
    let obj = event.data?.object ?? {};
    if (eventType === 'charge.refunded' || eventType.startsWith('charge.dispute.')) {
      if (this.options.stripe?.secretKey) await this.processReversal(eventId, eventType, obj, this.options.stripe);
      sendJson(res, 200, { received: true });
      return;
    }
    const checkout = eventType === 'checkout.session.completed' || eventType === 'checkout.session.async_payment_succeeded';
    if (checkout && obj.metadata?.seedhost_username && this.options.stripe?.secretKey && obj.payment_status !== 'unpaid') {
      // Fetch current subscription items instead of replaying stale checkout metadata after a plan edit.
      obj = await retrieveStripeCheckoutSession(this.options.stripe, obj.id);
    }
    const invoice = eventType === 'invoice.paid' || eventType === 'invoice.payment_failed';
    const subscriptionEvent = ['customer.subscription.created', 'customer.subscription.updated', 'customer.subscription.deleted'].includes(eventType);
    const ref = invoice ? (obj.parent?.subscription_details?.subscription ?? obj.subscription) : obj.id;
    const subId: string | undefined = invoice || subscriptionEvent ? (typeof ref === 'string' ? ref : ref?.id) : undefined;
    // Only paid Checkout links a subscription. Neither an unrelated invoice for the same customer
    // nor a delayed deletion for a previous subscription can change the current plan.
    const knownOwner = subId ? this.store.findUsernameByStripeSubscription(subId) : null;
    let current = false;
    if (knownOwner && subId && this.options.stripe?.secretKey) {
      // Events arrive late, duplicated and out of order: apply what Stripe holds now, not the event snapshot.
      // A newer event or plan change can land while Stripe is answering, so that answer is read again.
      this.subscriptionChanged(subId);
      let sub: Awaited<ReturnType<typeof retrieveStripeSubscription>>;
      for (let tries = 1; ; tries++) {
        const version = this.subscriptionVersions.get(subId);
        sub = await retrieveStripeSubscription(this.options.stripe, subId);
        if (this.subscriptionVersions.get(subId) === version) break;
        if (tries === 3) throw new HttpError(503, 'The subscription is still changing. Retry this event.');
      }
      if (obj.customer && sub.customer !== obj.customer) {
        sendJson(res, 200, { received: true });
        return;
      }
      obj = sub;
      current = true;
    }
    const fresh = this.store.applyStripeEvent(eventId, eventType, () => {
      if (eventType === 'checkout.session.async_payment_failed' || eventType === 'checkout.session.expired') {
        if (obj.id) this.store.finishCheckout(obj.id);
        return;
      }
      if (checkout) {
        this.applyCheckout(obj);
        return;
      }
      if (!knownOwner || !subId) return;
      const username = this.store.findUsernameByStripeSubscription(subId);
      if (!username) return;
      const existing = this.store.getUser(username);
      if (obj.customer && existing.stripeCustomerId !== obj.customer) return;
      if (invoice && !current) {
        const paid = eventType === 'invoice.paid';
        const lineEnd = obj.lines?.data?.[0]?.period?.end;
        this.store.upsertUserSubscription({
          username,
          status: paid ? 'active' : 'past_due',
          selection: existing.selection,
          currentPeriodEnd: paid && typeof lineEnd === 'number'
            ? Math.max(existing.currentPeriodEnd ?? 0, lineEnd * 1000) : existing.currentPeriodEnd,
        });
        return;
      }
      const status = eventType === 'customer.subscription.deleted' && !current ? 'canceled' : normalizeStripeStatus(obj.status);
      this.store.upsertUserSubscription({
        username,
        stripeSubscriptionId: status === 'canceled' ? null : subId,
        status,
        selection: status === 'canceled' ? EMPTY_SELECTION
          : extractSelectionFromStripeSubscription(obj, this.options.stripe?.priceIds) ?? existing.selection,
        cancelAtPeriodEnd: status !== 'canceled' && Boolean(obj.cancel_at_period_end),
        currentPeriodEnd: stripePeriodEnd(obj) ?? existing.currentPeriodEnd,
      });
    });
    if (!fresh) {
      sendJson(res, 200, { received: true, duplicate: true });
      return;
    }

    sendJson(res, 200, { received: true });
  }
}
