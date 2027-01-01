import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { validCloudRetention, type CloudRetention } from './cloud-retention.js';
import {
  EMPTY_SELECTION,
  entitlementsForSelection,
  validateModularSelection,
  type ModularSelection,
  type PremiumEntitlements,
} from './plans.js';

export type SubscriptionStatus = 'none' | 'active' | 'trialing' | 'past_due' | 'canceled';

export interface PremiumUserRecord {
  username: string;
  stripeCustomerId: string | null;
  stripeSubscriptionId: string | null;
  status: SubscriptionStatus;
  selection: ModularSelection;
  cancelAtPeriodEnd: boolean;
  currentPeriodEnd: number | null;
  updatedAt: number;
}

type AiUsageDelta = { messages?: number; inputTokens?: number; outputTokens?: number; spendMicroUsd?: number };

export interface AiUsageRecord {
  username: string;
  periodYm: string;
  messageCount: number;
  inputTokens: number;
  outputTokens: number;
  /** Cumulative DeepSeek API spend for this billing month in integer micro-dollars (1 USD = 1,000,000). */
  spendMicroUsd: number;
  reservedMicroUsd: number;
  updatedAt: number;
}

export type CloudKeyMode = 'device' | 'passphrase' | 'unknown';
export interface CloudUpload {
  objectKey: string;
  serverId: string;
  snapshotId: string;
  sizeBytes: number;
  sha256: string;
  origin: string;
}

export interface CloudSnapshotRecord {
  keyMode: CloudKeyMode;
  /** Identifier for automatic backups from one world and local encryption key. Never sent to the renderer. */
  autoSeries: string | null;
  id: string;
  username: string;
  serverId: string;
  serverName: string;
  game: 'minecraft' | 'rust';
  snapshotId: string;
  objectKey: string;
  sizeBytes: number;
  sha256: string;
  encrypted: boolean;
  note: string | null;
  createdAt: number;
}

function snapshotRecord(row: Record<string, unknown>): CloudSnapshotRecord {
  return {
    id: String(row.id),
    username: String(row.username),
    serverId: String(row.server_id),
    serverName: String(row.server_name),
    game: row.game === 'rust' ? 'rust' : 'minecraft',
    snapshotId: String(row.snapshot_id),
    objectKey: String(row.object_key),
    sizeBytes: Number(row.size_bytes),
    sha256: String(row.sha256),
    encrypted: Number(row.encrypted) === 1,
    note: (row.note as string | null) ?? null,
    keyMode: row.key_mode === 'device' || row.key_mode === 'passphrase' ? row.key_mode : 'unknown',
    autoSeries: typeof row.auto_series === 'string' ? row.auto_series : null,
    createdAt: Number(row.created_at),
  };
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

export function currentPeriodYm(now = Date.now()): string {
  const d = new Date(now);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

/** Everything stored under one name moves to another; `account` is relinked in the same step. */
export interface AccountMove { from: string; to: string; account?: string }

export class PremiumStore {
  private db!: DatabaseSync;

  constructor(private readonly root: string) {}

  async open(): Promise<void> {
    await mkdir(this.root, { recursive: true });
    const dbPath = path.join(this.root, 'premium.sqlite');
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS premium_users (
        username TEXT PRIMARY KEY,
        stripe_customer_id TEXT,
        stripe_subscription_id TEXT,
        status TEXT NOT NULL DEFAULT 'none',
        selection_json TEXT NOT NULL,
        cancel_at_period_end INTEGER NOT NULL DEFAULT 0,
        current_period_end INTEGER,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS sessions (
        token_hash TEXT PRIMARY KEY,
        username TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS ai_usage (
        username TEXT NOT NULL,
        period_ym TEXT NOT NULL,
        message_count INTEGER NOT NULL DEFAULT 0,
        input_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0,
        spend_micro_usd INTEGER NOT NULL DEFAULT 0,
        reserved_micro_usd INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (username, period_ym)
      );
      CREATE TABLE IF NOT EXISTS ai_holds (
        id TEXT PRIMARY KEY,
        username TEXT NOT NULL,
        period_ym TEXT NOT NULL,
        amount INTEGER NOT NULL,
        ceiling INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS cloud_snapshots (
        id TEXT PRIMARY KEY,
        username TEXT NOT NULL,
        server_id TEXT NOT NULL,
        server_name TEXT NOT NULL,
        game TEXT NOT NULL,
        snapshot_id TEXT NOT NULL,
        object_key TEXT NOT NULL,
        size_bytes INTEGER NOT NULL,
        sha256 TEXT NOT NULL,
        encrypted INTEGER NOT NULL DEFAULT 1,
        note TEXT,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_cloud_snapshots_user ON cloud_snapshots(username, created_at DESC);
      CREATE TABLE IF NOT EXISTS cloud_retention (
        username TEXT NOT NULL, server_id TEXT NOT NULL, game TEXT NOT NULL,
        keep_automatic INTEGER NOT NULL CHECK(keep_automatic BETWEEN 1 AND 30), revision TEXT NOT NULL,
        PRIMARY KEY (username, server_id, game)
      );
      CREATE TABLE IF NOT EXISTS cloud_uploads (
        object_key TEXT PRIMARY KEY,
        username TEXT NOT NULL,
        server_id TEXT NOT NULL,
        snapshot_id TEXT NOT NULL,
        size_bytes INTEGER NOT NULL,
        sha256 TEXT NOT NULL,
        origin TEXT NOT NULL,
        retry_after INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_cloud_uploads_user ON cloud_uploads(username);
      -- A committed snapshot replaces its reservation in the same SQLite statement,
      -- even if the process never sees the insert receipt.
      CREATE TRIGGER IF NOT EXISTS admit_cloud_upload AFTER INSERT ON cloud_snapshots
      BEGIN
        DELETE FROM cloud_uploads WHERE object_key = NEW.object_key AND username = NEW.username
          AND sha256 = NEW.sha256 AND size_bytes = NEW.size_bytes;
      END;
      CREATE TABLE IF NOT EXISTS checkout_attempts (
        username TEXT PRIMARY KEY,
        attempt_id TEXT NOT NULL UNIQUE,
        selection_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        session_id TEXT UNIQUE
      );
      CREATE TABLE IF NOT EXISTS stripe_disputes (
        dispute_id TEXT PRIMARY KEY,
        customer_id TEXT NOT NULL,
        status TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS stripe_events (
        event_id TEXT PRIMARY KEY,
        event_type TEXT NOT NULL,
        processed_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS account_links (
        account_id TEXT PRIMARY KEY,
        username TEXT NOT NULL UNIQUE
      );
    `);

    // Backwards-compatible migrations for existing SQLite databases
    // Missing metadata means legacy/manual. A display note is never permission to prune a backup.
    const cloudCols = this.db.prepare('PRAGMA table_info(cloud_snapshots)').all() as Array<{ name: string }>;
    if (!cloudCols.some(c => c.name === 'key_mode')) this.db.exec("ALTER TABLE cloud_snapshots ADD COLUMN key_mode TEXT NOT NULL DEFAULT 'unknown'");
    if (!cloudCols.some(c => c.name === 'auto_series')) this.db.exec('ALTER TABLE cloud_snapshots ADD COLUMN auto_series TEXT');
    const aiCols = this.db.prepare('PRAGMA table_info(ai_usage)').all() as Array<{ name: string }>;
    if (!aiCols.some((c) => c.name === 'spend_micro_usd')) {
      this.db.exec('ALTER TABLE ai_usage ADD COLUMN spend_micro_usd INTEGER NOT NULL DEFAULT 0;');
    }
    if (!aiCols.some((c) => c.name === 'reserved_micro_usd')) {
      this.db.exec('ALTER TABLE ai_usage ADD COLUMN reserved_micro_usd INTEGER NOT NULL DEFAULT 0;');
    }
    // Older services kept a monthly total but no individual receipts. Keep that money
    // reserved and give the operator a single reference; never assume a timeout was free.
    this.db.exec(`INSERT INTO ai_holds (id, username, period_ym, amount, ceiling, created_at)
      SELECT 'legacy-' || lower(hex(randomblob(16))), u.username, u.period_ym,
             u.reserved_micro_usd, u.spend_micro_usd + u.reserved_micro_usd, u.updated_at
      FROM ai_usage u WHERE u.reserved_micro_usd > 0 AND NOT EXISTS (
        SELECT 1 FROM ai_holds h WHERE h.username = u.username AND h.period_ym = u.period_ym
      )`);
    const userCols = this.db.prepare('PRAGMA table_info(premium_users)').all() as Array<{ name: string }>;
    const disputeCols = this.db.prepare('PRAGMA table_info(stripe_disputes)').all() as Array<{ name: string }>;
    if (!disputeCols.some((c) => c.name === 'customer_id')) {
      // Only test builds ever wrote the username-keyed table; Stripe re-sends nothing, so start it fresh.
      this.db.exec('DROP TABLE stripe_disputes; CREATE TABLE stripe_disputes (dispute_id TEXT PRIMARY KEY, customer_id TEXT NOT NULL, status TEXT NOT NULL, updated_at INTEGER NOT NULL);');
    }
    if (!userCols.some((c) => c.name === 'cancel_at_period_end')) {
      this.db.exec('ALTER TABLE premium_users ADD COLUMN cancel_at_period_end INTEGER NOT NULL DEFAULT 0;');
    }
  }

  close(): void {
    this.db?.close();
  }

  // ---- Which SeedHost account a name belongs to ----
  // Rows are keyed by username; the directory's permanent account ID says whose they are when a name changes.

  accountIdOf(username: string): string | null {
    const row = this.db.prepare('SELECT account_id FROM account_links WHERE username = ?').get(username) as { account_id: string } | undefined;
    return row?.account_id ?? null;
  }

  usernameOfAccount(accountId: string): string | null {
    const row = this.db.prepare('SELECT username FROM account_links WHERE account_id = ?').get(accountId) as { username: string } | undefined;
    return row?.username ?? null;
  }

  /** What has to move before this account can use this name. Apply in order with `moveAccount`, then `linkAccount`. */
  accountMoves(identity: { account: string; username: string; previous: string[] }): AccountMove[] {
    const moves: AccountMove[] = [];
    const holder = this.accountIdOf(identity.username);
    // The name's last owner renamed and hasn't been back: keep their data under their ID until they sign in again.
    if (holder && holder !== identity.account) moves.push({ from: identity.username, to: `#${holder}`, account: holder });
    const known = this.usernameOfAccount(identity.account);
    if (known) {
      if (known !== identity.username) moves.push({ from: known, to: identity.username, account: identity.account });
      return moves;
    }
    // First visit since accounts have IDs: collect what earlier names of this account hold.
    for (const name of identity.previous) {
      if (name === identity.username || this.accountIdOf(name)) continue;
      const held = ['premium_users', 'cloud_snapshots', 'cloud_retention', 'cloud_uploads', 'ai_usage', 'checkout_attempts']
        .some(table => this.db.prepare(`SELECT 1 FROM ${table} WHERE username = ? LIMIT 1`).get(name));
      if (held) moves.push({ from: name, to: identity.username });
    }
    return moves;
  }

  moveAccount({ from, to, account }: AccountMove): void {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      // Never replace a live subscription with another one; the row left behind still answers Stripe's events.
      if (this.getUser(from).updatedAt && !this.getUser(to).stripeSubscriptionId) {
        this.db.prepare('DELETE FROM premium_users WHERE username = ?').run(to);
        this.db.prepare('UPDATE premium_users SET username = ? WHERE username = ?').run(to, from);
      }
      this.db.prepare(`INSERT INTO ai_usage (username, period_ym, message_count, input_tokens, output_tokens, spend_micro_usd, reserved_micro_usd, updated_at)
        SELECT ?, period_ym, message_count, input_tokens, output_tokens, spend_micro_usd, reserved_micro_usd, updated_at FROM ai_usage WHERE username = ?
        ON CONFLICT(username, period_ym) DO UPDATE SET
          message_count = message_count + excluded.message_count,
          input_tokens = input_tokens + excluded.input_tokens,
          output_tokens = output_tokens + excluded.output_tokens,
          spend_micro_usd = spend_micro_usd + excluded.spend_micro_usd,
          reserved_micro_usd = reserved_micro_usd + excluded.reserved_micro_usd`).run(to, from);
      this.db.prepare('DELETE FROM ai_usage WHERE username = ?').run(from);
      this.db.prepare('UPDATE ai_holds SET username = ? WHERE username = ?').run(to, from);
      this.db.prepare('UPDATE cloud_snapshots SET username = ? WHERE username = ?').run(to, from);
      this.db.prepare('UPDATE OR IGNORE cloud_retention SET username = ? WHERE username = ?').run(to, from);
      this.db.prepare('DELETE FROM cloud_retention WHERE username = ?').run(from);
      this.db.prepare('UPDATE cloud_uploads SET username = ? WHERE username = ?').run(to, from);
      this.db.prepare('UPDATE sessions SET username = ? WHERE username = ?').run(to, from);
      this.db.prepare('UPDATE OR IGNORE checkout_attempts SET username = ? WHERE username = ?').run(to, from);
      if (account) this.linkAccount(account, to);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  linkAccount(account: string, username: string): void {
    this.db.prepare('INSERT INTO account_links (account_id, username) VALUES (?, ?) ON CONFLICT(account_id) DO UPDATE SET username = excluded.username').run(account, username);
  }

  /** Whose Checkout this is, even if they changed their username while paying. */
  checkoutUsername(sessionId: string): string | null {
    const row = this.db.prepare('SELECT username FROM checkout_attempts WHERE session_id = ?').get(sessionId) as { username: string } | undefined;
    return row?.username ?? null;
  }

  /** Forget a Checkout Stripe never confirmed opening: nobody has its payment page, so nothing can be paid on it. */
  dropUnopenedCheckout(username: string): void {
    this.db.prepare('DELETE FROM checkout_attempts WHERE username = ? AND session_id IS NULL').run(username);
  }

  // One attempt per account, kept across restarts: it leads back to the payment page that is already open.
  checkoutAttempt(username: string, selection: ModularSelection) {
    this.db.prepare(`INSERT OR IGNORE INTO checkout_attempts (username, attempt_id, selection_json, created_at)
      VALUES (?, ?, ?, ?)`).run(username, randomUUID(), JSON.stringify(selection), Date.now());
    return this.db.prepare('SELECT * FROM checkout_attempts WHERE username = ?').get(username) as {
      attempt_id: string; selection_json: string; created_at: number; session_id: string | null;
    };
  }

  linkCheckout(attempt: string, sessionId: string): void {
    this.db.prepare('UPDATE checkout_attempts SET session_id = ? WHERE attempt_id = ?').run(sessionId, attempt);
  }

  finishCheckout(sessionId: string): void {
    this.db.prepare('DELETE FROM checkout_attempts WHERE session_id = ?').run(sessionId);
  }

  // ---- Stripe Webhook Idempotency ----

  hasStripeEvent(eventId: string): boolean {
    return Boolean(this.db.prepare('SELECT 1 FROM stripe_events WHERE event_id = ?').get(eventId));
  }

  // Keep all network I/O outside this synchronous transaction. A failed update must be retryable.
  applyStripeEvent(eventId: string, eventType: string, apply: () => void): boolean {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const fresh = !eventId || Boolean(this.db.prepare(
        'INSERT OR IGNORE INTO stripe_events (event_id, event_type, processed_at) VALUES (?, ?, ?)',
      ).run(eventId, eventType, Date.now()).changes);
      if (fresh) apply();
      this.db.exec('COMMIT');
      return fresh;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  // ---- Sessions ----

  createSession(username: string, ttlMs = 30 * 24 * 60 * 60 * 1000): { token: string; expiresAt: number } {
    const token = `shprem_${randomBytes(32).toString('hex')}`;
    const now = Date.now();
    const expiresAt = now + ttlMs;
    this.db.prepare('INSERT INTO sessions (token_hash, username, expires_at, created_at) VALUES (?, ?, ?, ?)')
      .run(sha256Hex(token), username.toLowerCase(), expiresAt, now);
    return { token, expiresAt };
  }

  resolveSession(token: string, now = Date.now()): string | null {
    if (!token || token.length > 256) return null;
    const row = this.db.prepare('SELECT username, expires_at FROM sessions WHERE token_hash = ?').get(sha256Hex(token)) as
      | { username: string; expires_at: number }
      | undefined;
    if (!row) return null;
    if (row.expires_at <= now) {
      this.db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(sha256Hex(token));
      return null;
    }
    return row.username;
  }

  revokeSession(token: string): void {
    this.db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(sha256Hex(token));
  }

  // ---- Subscriptions & Entitlements ----

  getUser(username: string): PremiumUserRecord {
    const clean = username.toLowerCase();
    const row = this.db.prepare('SELECT * FROM premium_users WHERE username = ?').get(clean) as Record<string, unknown> | undefined;
    if (!row) {
      return {
        username: clean,
        stripeCustomerId: null,
        stripeSubscriptionId: null,
        status: 'none',
        selection: { ...EMPTY_SELECTION },
        cancelAtPeriodEnd: false,
        currentPeriodEnd: null,
        updatedAt: 0,
      };
    }
    let selection = { ...EMPTY_SELECTION };
    try { selection = validateModularSelection(JSON.parse(String(row.selection_json))); } catch { /* fallback empty */ }
    return {
      username: clean,
      stripeCustomerId: (row.stripe_customer_id as string | null) ?? null,
      stripeSubscriptionId: (row.stripe_subscription_id as string | null) ?? null,
      status: (row.status as SubscriptionStatus) ?? 'none',
      selection,
      cancelAtPeriodEnd: Number(row.cancel_at_period_end ?? 0) === 1,
      currentPeriodEnd: typeof row.current_period_end === 'number' ? row.current_period_end : null,
      updatedAt: Number(row.updated_at ?? 0),
    };
  }

  findUsernameByStripeCustomer(customerId: string): string | null {
    const row = this.db.prepare('SELECT username FROM premium_users WHERE stripe_customer_id = ?').get(customerId) as { username: string } | undefined;
    return row?.username ?? null;
  }

  findUsernameByStripeSubscription(subscriptionId: string): string | null {
    const row = this.db.prepare('SELECT username FROM premium_users WHERE stripe_subscription_id = ?').get(subscriptionId) as { username: string } | undefined;
    return row?.username ?? null;
  }

  upsertUserSubscription(input: {
    username: string;
    stripeCustomerId?: string | null;
    stripeSubscriptionId?: string | null;
    status: SubscriptionStatus;
    selection: ModularSelection;
    cancelAtPeriodEnd?: boolean;
    currentPeriodEnd?: number | null;
  }): PremiumUserRecord {
    const clean = input.username.toLowerCase();
    const prev = this.getUser(clean);
    const valid = validateModularSelection(input.selection);
    const now = Date.now();
    const customerId = input.stripeCustomerId !== undefined ? input.stripeCustomerId : prev.stripeCustomerId;
    const subId = input.stripeSubscriptionId !== undefined ? input.stripeSubscriptionId : prev.stripeSubscriptionId;
    const cancelAtPeriodEnd = input.cancelAtPeriodEnd !== undefined ? input.cancelAtPeriodEnd : prev.cancelAtPeriodEnd;
    const periodEnd = input.currentPeriodEnd !== undefined ? input.currentPeriodEnd : prev.currentPeriodEnd;
    this.db.prepare(`
      INSERT INTO premium_users (username, stripe_customer_id, stripe_subscription_id, status, selection_json, cancel_at_period_end, current_period_end, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(username) DO UPDATE SET
        stripe_customer_id = excluded.stripe_customer_id,
        stripe_subscription_id = excluded.stripe_subscription_id,
        status = excluded.status,
        selection_json = excluded.selection_json,
        cancel_at_period_end = excluded.cancel_at_period_end,
        current_period_end = excluded.current_period_end,
        updated_at = excluded.updated_at
    `).run(clean, customerId, subId, input.status, JSON.stringify(valid), cancelAtPeriodEnd ? 1 : 0, periodEnd, now);
    return this.getUser(clean);
  }

  /** Record what Stripe currently says about a dispute. Keyed by Stripe customer: a dispute can arrive before the
   * checkout webhook links that customer to a SeedHost account. */
  setDispute(disputeId: string, customerId: string, status: string): void {
    this.db.prepare(`INSERT INTO stripe_disputes (dispute_id, customer_id, status, updated_at) VALUES (?, ?, ?, ?)
      ON CONFLICT(dispute_id) DO UPDATE SET customer_id = excluded.customer_id, status = excluded.status, updated_at = excluded.updated_at`)
      .run(disputeId, customerId, status, Date.now());
  }

  /** An unsettled dispute pauses Premium (owner's policy); saved worlds and backups are never touched. */
  openDispute(username: string): { disputeId: string; status: string } | null {
    const customer = this.getUser(username).stripeCustomerId;
    if (!customer) return null;
    const row = this.db.prepare(`SELECT dispute_id, status FROM stripe_disputes WHERE customer_id = ?
      AND status NOT IN ('won', 'lost', 'warning_closed', 'prevented') ORDER BY updated_at DESC LIMIT 1`).get(customer) as { dispute_id: string; status: string } | undefined;
    return row ? { disputeId: row.dispute_id, status: row.status } : null;
  }

  getEntitlements(username: string): PremiumEntitlements {
    const user = this.getUser(username);
    if (this.openDispute(user.username)) return entitlementsForSelection(user.selection, false);
    // Access remains active throughout the paid period even when cancelAtPeriodEnd=true
    const ended = user.cancelAtPeriodEnd && user.currentPeriodEnd !== null && user.currentPeriodEnd <= Date.now();
    const isActive = !ended && (user.status === 'active' || user.status === 'trialing');
    return entitlementsForSelection(user.selection, isActive);
  }

  // ---- AI Spend & Usage Tracking ($1.50 Standard / $3.00 Pro hard caps) ----

  getAiUsage(username: string, periodYm = currentPeriodYm()): AiUsageRecord {
    const clean = username.toLowerCase();
    const row = this.db.prepare('SELECT * FROM ai_usage WHERE username = ? AND period_ym = ?').get(clean, periodYm) as Record<string, unknown> | undefined;
    if (!row) {
      return { username: clean, periodYm, messageCount: 0, inputTokens: 0, outputTokens: 0, spendMicroUsd: 0, reservedMicroUsd: 0, updatedAt: 0 };
    }
    return {
      username: clean,
      periodYm,
      messageCount: Number(row.message_count ?? 0),
      inputTokens: Number(row.input_tokens ?? 0),
      outputTokens: Number(row.output_tokens ?? 0),
      spendMicroUsd: Number(row.spend_micro_usd ?? 0),
      reservedMicroUsd: Number(row.reserved_micro_usd ?? 0),
      updatedAt: Number(row.updated_at ?? 0),
    };
  }

  /** Keep the receipt and monthly total atomic. A rename can move both while the provider is working. */
  reserveAiBudget(username: string, period: string, amount: number, ceiling: number): string | null {
    if (!Number.isSafeInteger(amount) || amount <= 0 || amount > ceiling) return null;
    const id = randomUUID(), owner = username.toLowerCase(), now = Date.now();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = this.db.prepare(`
        INSERT INTO ai_usage (username, period_ym, reserved_micro_usd, updated_at) VALUES (?, ?, ?, ?)
        ON CONFLICT(username, period_ym) DO UPDATE SET
          reserved_micro_usd = reserved_micro_usd + excluded.reserved_micro_usd, updated_at = excluded.updated_at
        WHERE spend_micro_usd + reserved_micro_usd + excluded.reserved_micro_usd <= ?
      `).run(owner, period, amount, now, ceiling);
      if (result.changes) this.db.prepare(`INSERT INTO ai_holds
        (id, username, period_ym, amount, ceiling, created_at) VALUES (?, ?, ?, ?, ?, ?)`)
        .run(id, owner, period, amount, ceiling, now);
      this.db.exec('COMMIT');
      return result.changes ? id : null;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  /** Operator reconciliation only. No account names, prompts, provider keys or tool output. */
  pendingAiRequests(): Array<{ id: string; period: string; amount: number; createdAt: number }> {
    return this.db.prepare(`SELECT id, period_ym AS period, amount, created_at AS createdAt
      FROM ai_holds ORDER BY created_at, id`).all() as Array<{ id: string; period: string; amount: number; createdAt: number }>;
  }

  settleAiBudget(id: string, delta: AiUsageDelta): AiUsageRecord {
    if (Object.values(delta).some(n => !Number.isSafeInteger(n) || n < 0)) throw new Error('Invalid Engineer usage');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const hold = this.db.prepare('DELETE FROM ai_holds WHERE id = ? RETURNING *').get(id) as
        { username: string; period_ym: string; amount: number; ceiling: number } | undefined;
      if (!hold) throw new Error('Unknown or already settled Engineer request');
      const current = this.getAiUsage(hold.username, hold.period_ym);
      if (current.reservedMicroUsd < hold.amount) throw new Error('Engineer reservation totals do not match');
      // Keep the provider's reported cost in the reply, but never debit beyond this plan
      // or spend another request's hold, even if the provider exceeded its estimate.
      const available = Math.max(0, hold.ceiling - current.spendMicroUsd - (current.reservedMicroUsd - hold.amount));
      const spendMicroUsd = Math.min(available, delta.spendMicroUsd ?? 0);
      const usage = this.recordAiUsage(hold.username, { ...delta, spendMicroUsd }, hold.period_ym, hold.amount);
      this.db.exec('COMMIT');
      return usage;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  recordAiUsage(
    username: string,
    delta: AiUsageDelta,
    periodYm = currentPeriodYm(),
    releaseMicroUsd = 0,
  ): AiUsageRecord {
    const clean = username.toLowerCase();
    const now = Date.now();
    this.db.prepare(`
      INSERT INTO ai_usage (username, period_ym, message_count, input_tokens, output_tokens, spend_micro_usd, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(username, period_ym) DO UPDATE SET
        message_count = message_count + excluded.message_count,
        input_tokens = input_tokens + excluded.input_tokens,
        output_tokens = output_tokens + excluded.output_tokens,
        spend_micro_usd = spend_micro_usd + excluded.spend_micro_usd,
        reserved_micro_usd = MAX(0, reserved_micro_usd - ?),
        updated_at = excluded.updated_at
    `).run(
      clean,
      periodYm,
      delta.messages ?? 0,
      delta.inputTokens ?? 0,
      delta.outputTokens ?? 0,
      Math.max(0, Math.round(delta.spendMicroUsd ?? 0)),
      now,
      releaseMicroUsd,
    );
    return this.getAiUsage(clean, periodYm);
  }

  // ---- Cloud Sync Snapshots ----

  setCloudRetention(username: string, policy: CloudRetention): void {
    if (!validCloudRetention(policy)) throw new Error('Choose 1–30 automatic backups, or turn cleanup off.');
    const { serverId, game, keepAutomatic } = policy;
    const key = [username.toLowerCase(), serverId, game];
    if (keepAutomatic === null) {
      this.db.prepare('DELETE FROM cloud_retention WHERE username = ? AND server_id = ? AND game = ?').run(...key);
      return;
    }
    this.db.prepare(`INSERT INTO cloud_retention (username, server_id, game, keep_automatic, revision) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(username, server_id, game) DO UPDATE SET keep_automatic = excluded.keep_automatic, revision = excluded.revision`)
      .run(...key, keepAutomatic, randomUUID());
  }

  getCloudSyncUsageBytes(username: string): number {
    const name = username.toLowerCase();
    const row = this.db.prepare(`SELECT COALESCE(SUM(size_bytes), 0) AS total FROM (
      SELECT size_bytes FROM cloud_snapshots WHERE username = ? UNION ALL
      SELECT size_bytes FROM cloud_uploads WHERE username = ?
    )`).get(name, name) as { total: number };
    return Number(row.total);
  }

  reserveCloudUpload(username: string, upload: CloudUpload, retryAfter: number): void {
    this.db.prepare(`INSERT INTO cloud_uploads
      (object_key, username, server_id, snapshot_id, size_bytes, sha256, origin, retry_after)
      VALUES (?,?,?,?,?,?,?,?)`).run(upload.objectKey, username, upload.serverId, upload.snapshotId,
        upload.sizeBytes, upload.sha256, upload.origin, retryAfter);
  }

  pendingCloudUploads(after: string, now: number): CloudUpload[] {
    return this.db.prepare(`SELECT object_key AS objectKey, server_id AS serverId, snapshot_id AS snapshotId,
      size_bytes AS sizeBytes, sha256, origin FROM cloud_uploads
      WHERE retry_after <= ? AND object_key > ? ORDER BY object_key LIMIT 32`).all(now, after) as unknown as CloudUpload[];
  }

  scheduleUploadCleanup(upload: CloudUpload, retryAfter: number): boolean {
    return this.db.prepare(`UPDATE cloud_uploads SET retry_after = ?
      WHERE object_key = ? AND origin = ? AND sha256 = ? AND size_bytes = ?`)
      .run(retryAfter, upload.objectKey, upload.origin, upload.sha256, upload.sizeBytes).changes === 1;
  }

  finishUploadCleanup(upload: CloudUpload): void {
    this.db.prepare('DELETE FROM cloud_uploads WHERE object_key = ? AND origin = ? AND sha256 = ? AND size_bytes = ?')
      .run(upload.objectKey, upload.origin, upload.sha256, upload.sizeBytes);
  }

  cloudRetention(username: string): CloudRetention[] {
    return this.db.prepare(`SELECT server_id, game, keep_automatic FROM cloud_retention WHERE username = ? ORDER BY server_id, game`)
      .all(username.toLowerCase()).map(row => ({ serverId: String(row.server_id), game: row.game === 'rust' ? 'rust' : 'minecraft',
        keepAutomatic: Number(row.keep_automatic) }));
  }

  retentionPolicy(username: string, serverId: string, game: string) {
    const row = this.db.prepare('SELECT keep_automatic, revision FROM cloud_retention WHERE username = ? AND server_id = ? AND game = ?')
      .get(username.toLowerCase(), serverId, game);
    if (!row) return null;
    const keepAutomatic = Number(row.keep_automatic);
    if (!validCloudRetention({ serverId, game, keepAutomatic })) throw new Error('Invalid retention policy');
    return { revision: String(row.revision), keepAutomatic };
  }

  nextAutomaticRemoval(proof: CloudSnapshotRecord, keep: number): CloudSnapshotRecord | null {
    // rowid reflects commit order even when clocks move backwards. Only this PC's new-format automatic
    // backups are eligible. Manual, older, passphrase, other game and other world backups cannot match.
    const rows = this.db.prepare(`SELECT * FROM cloud_snapshots WHERE username = ? AND server_id = ? AND game = ?
        AND encrypted = 1 AND key_mode = 'device' AND auto_series = ? ORDER BY rowid DESC LIMIT ?`)
      .all(proof.username, proof.serverId, proof.game, proof.autoSeries, keep + 1);
    if (!rows[0] || rows[0].id !== proof.id || rows[0].sha256 !== proof.sha256 || rows[0].object_key !== proof.objectKey) {
      throw new Error('The latest automatic backup changed.');
    }
    return rows[keep] ? snapshotRecord(rows[keep]) : null;
  }

  cloudTotals(username: string): { soloBytes: number; snapshotCount: number; pendingSoloBytes: number } {
    const name = username.toLowerCase();
    const row = this.db.prepare(`SELECT COALESCE(SUM(size_bytes), 0) AS total, COUNT(*) AS count,
      (SELECT COALESCE(SUM(size_bytes), 0) FROM cloud_uploads WHERE username = ?) AS pending
      FROM cloud_snapshots WHERE username = ?`).get(name, name)!;
    return { soloBytes: Number(row.total) + Number(row.pending), snapshotCount: Number(row.count), pendingSoloBytes: Number(row.pending) };
  }

  cloudWorlds(username: string) {
    // Names can change. Group by identity and show the name from the newest row, even when
    // several backups have the same timestamp. The 200-row history window does not limit totals.
    return this.db.prepare(`WITH worlds AS (
      SELECT server_id, game, COUNT(*) AS snapshotCount, COUNT(auto_series) AS automaticCount, SUM(size_bytes) AS sizeBytes, MAX(rowid) AS latest
      FROM cloud_snapshots WHERE username = ? GROUP BY server_id, game
    ) SELECT s.server_id AS serverId, s.server_name AS serverName, s.game, w.snapshotCount, w.automaticCount, w.sizeBytes
      FROM worlds w JOIN cloud_snapshots s ON s.rowid = w.latest ORDER BY s.created_at DESC, s.rowid DESC`)
      .all(username.toLowerCase());
  }

  listCloudSnapshots(username: string, serverId?: string, cursor?: string, limit = 200): CloudSnapshotRecord[] {
    const user = username.toLowerCase();
    const rows = this.db.prepare(`SELECT * FROM cloud_snapshots
      WHERE username = ? AND (? IS NULL OR server_id = ?)
        AND (? IS NULL OR (created_at, rowid) < (SELECT created_at, rowid FROM cloud_snapshots WHERE username = ? AND id = ?))
      ORDER BY created_at DESC, rowid DESC LIMIT ?`)
      .all(user, serverId ?? null, serverId ?? null, cursor ?? null, user, cursor ?? null, limit);
    return rows.map(snapshotRecord);
  }

  getCloudSnapshot(username: string, id: string): CloudSnapshotRecord | null {
    const row = this.db.prepare('SELECT * FROM cloud_snapshots WHERE username = ? AND id = ?').get(username.toLowerCase(), id) as Record<string, unknown> | undefined;
    return row ? snapshotRecord(row) : null;
  }

  insertCloudSnapshot(input: Omit<CloudSnapshotRecord, 'id' | 'createdAt' | 'keyMode' | 'autoSeries'> &
    Partial<Pick<CloudSnapshotRecord, 'keyMode' | 'autoSeries'>>): CloudSnapshotRecord {
    const id = randomUUID().replace(/-/g, '');
    const now = Date.now();
    this.db.prepare(`
      INSERT INTO cloud_snapshots (id, username, server_id, server_name, game, snapshot_id, object_key, size_bytes, sha256, encrypted, note, created_at, key_mode, auto_series)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id,
      input.username.toLowerCase(),
      input.serverId,
      input.serverName,
      input.game,
      input.snapshotId,
      input.objectKey,
      input.sizeBytes,
      input.sha256,
      input.encrypted ? 1 : 0,
      input.note,
      now,
      input.keyMode ?? 'unknown',
      input.autoSeries ?? null,
    );
    return this.getCloudSnapshot(input.username, id)!;
  }

  referencesObject(objectKey: string, exceptId?: string): boolean {
    return Boolean(this.db.prepare('SELECT 1 FROM cloud_snapshots WHERE object_key = ? AND id IS NOT ? LIMIT 1')
      .get(objectKey, exceptId ?? null));
  }

  /** Finish exactly the deletion authorized before contacting storage. A rename
   * can move that same row (and the session) while the provider is replying. */
  finishCloudDeletion(record: CloudSnapshotRecord): boolean {
    return this.db.prepare('DELETE FROM cloud_snapshots WHERE id = ? AND object_key = ? AND sha256 = ?')
      .run(record.id, record.objectKey, record.sha256).changes === 1;
  }
}
