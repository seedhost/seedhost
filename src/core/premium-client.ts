import { createHash, randomBytes } from 'node:crypto';
import { constants, createReadStream, createWriteStream } from 'node:fs';
import { mkdir, open, readFile, rm, stat } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { durableWriteJson } from './atomic-fs.js';
import { plainMessage } from './plain-errors.js';
import type { IdentityVault } from './identity-store.js';
import {
  EMPTY_SELECTION,
  getPremiumCatalog,
  quoteModularSelection,
  type ModularQuote,
  type ModularSelection,
  type PremiumEntitlements,
} from '../premium/plans.js';
import type { AgentChatMessage, AgentToolCall, AgentToolSpec, DeepSeekUsageBreakdown } from '../premium/deepseek.js';

export interface AiBudgetQuotaView {
  periodYm: string;
  messagesUsed: number;
  tokensUsed: number;
  spendMicroUsd: number;
  budgetMicroUsd: number;
  budgetPercentUsed: number;
}

export interface PremiumSubscriptionView {
  username: string;
  status: 'none' | 'active' | 'trialing' | 'past_due' | 'canceled';
  selection: ModularSelection;
  monthlyCents: number;
  formattedMonthly: string;
  cancelAtPeriodEnd: boolean;
  currentPeriodEnd: number | null;
  /** Set while a payment dispute pauses Premium; worlds and backups are kept. */
  paused?: 'dispute' | null;
  pausedReason?: string | null;
  hasStripeCustomer: boolean;
  hasActiveSubscription: boolean;
  devMock: boolean;
  entitlements: PremiumEntitlements;
  aiUsage: AiBudgetQuotaView;
  cloudSync: {
    usedBytes: number;
    quotaBytes: number;
    snapshotCount: number;
  };
}

export interface CloudSnapshotView {
  id: string;
  username: string;
  serverId: string;
  serverName: string;
  game: 'minecraft' | 'rust';
  snapshotId: string;
  sizeBytes: number;
  sha256: string;
  encrypted: boolean;
  note: string | null;
  createdAt: number;
}

export interface AgentProxyResponse {
  model: string;
  content: string | null;
  toolCalls: AgentToolCall[];
  finishReason: string;
  usage: DeepSeekUsageBreakdown;
  quota: AiBudgetQuotaView;
}

interface StoredPremiumSession {
  version: 1;
  baseUrl: string;
  username: string;
  encryptedToken?: string;
  plainToken?: string;
  expiresAt: number;
  encryptedSyncKey?: string;
  plainSyncKey?: string;
  autoSyncOnStop?: boolean;
}

export class PremiumApiError extends Error {
  constructor(
    message: string,
    readonly statusCode: number,
    readonly requiredAddon?: string,
  ) {
    super(message);
    this.name = 'PremiumApiError';
  }
}

export const DEFAULT_PREMIUM_SERVICE_URL = 'https://premium.seedhost.org';

export function validatePremiumBaseUrl(raw: string): string {
  const url = new URL(raw.trim());
  const isLoopback = ['127.0.0.1', 'localhost', '[::1]', '::1'].includes(url.hostname);
  if (url.protocol !== 'https:' && !(isLoopback && url.protocol === 'http:')) {
    throw new Error('SeedHost Premium service URL must use HTTPS (or HTTP on localhost for local dev)');
  }
  return url.origin;
}

const UPLOAD_STALL_MS = 15 * 60 * 1000;
/** `fetch` gives up when no reply starts within five minutes, even mid-upload. This only ends when nothing moves. */
async function postFile(url: string, headers: Record<string, string>, payload: Buffer | string): Promise<{ status: number; data: Record<string, any> }> {
  const length = typeof payload === 'string' ? (await stat(payload)).size : payload.length;
  const send = url.startsWith('https:') ? httpsRequest : httpRequest;
  return new Promise((resolve, reject) => {
    const req = send(url, { method: 'POST', headers: { accept: 'application/json', ...headers, 'content-length': length } }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('error', reject);
      res.on('end', () => {
        let data: Record<string, any> = {};
        try { data = JSON.parse(Buffer.concat(chunks).toString('utf8')) ?? {}; } catch { /* reported by status */ }
        resolve({ status: res.statusCode ?? 0, data });
        req.destroy(); // A refusal can arrive before the whole file was sent.
      });
    });
    req.setTimeout(UPLOAD_STALL_MS, () => req.destroy(new Error('The Cloud Sync upload stopped moving. Check your connection and try again.')));
    req.on('error', reject);
    // A failed send surfaces through the request; after a refusal the reply above has already settled this.
    pipeline(typeof payload === 'string' ? createReadStream(payload) : Readable.from([payload]), req).catch((error) => { if (!req.destroyed) req.destroy(error); });
  });
}

/**
 * Local desktop client for the SeedHost Premium companion service.
 * Persists session tokens & client-side Cloud Sync AES-256 encryption key via OS vault (or 0600 file fallback).
 */
export class PremiumClient {
  private readonly sessionFile: string;
  private baseUrlOverride?: string;
  private sessionCache: StoredPremiumSession | null | undefined;

  constructor(
    private readonly root: string,
    private readonly options: { baseUrl?: string; vault?: IdentityVault } = {},
  ) {
    this.sessionFile = path.join(root, 'premium-session.json');
    if (options.baseUrl) this.baseUrlOverride = validatePremiumBaseUrl(options.baseUrl);
  }

  async resolveBaseUrl(): Promise<string> {
    if (this.baseUrlOverride) return this.baseUrlOverride;
    const envUrl = process.env.SEEDHOST_PREMIUM_URL?.trim();
    if (envUrl) return validatePremiumBaseUrl(envUrl);
    // A session records where its token came from, not where to send the next ticket.
    // In 1.1.0 the embedded demo left a random localhost port in this file.
    const configFile = path.join(this.root, 'premium-service.json');
    try {
      const parsed = JSON.parse(await readFile(configFile, 'utf8')) as { baseUrl?: string };
      if (parsed?.baseUrl) return validatePremiumBaseUrl(parsed.baseUrl);
    } catch { /* use default */ }
    return DEFAULT_PREMIUM_SERVICE_URL;
  }

  setBaseUrl(url: string): string {
    this.baseUrlOverride = validatePremiumBaseUrl(url);
    return this.baseUrlOverride;
  }

  private async readSession(): Promise<StoredPremiumSession | null> {
    if (this.sessionCache !== undefined) return this.sessionCache;
    let handle;
    try {
      handle = await open(this.sessionFile, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        this.sessionCache = null;
        return null;
      }
      throw error;
    }
    try {
      const info = await handle.stat();
      if (!info.isFile() || info.size > 32 * 1024) throw new Error('Invalid saved Premium session');
      const parsed = JSON.parse((await handle.readFile()).toString('utf8')) as StoredPremiumSession;
      if (parsed?.version !== 1 || typeof parsed.username !== 'string') {
        this.sessionCache = null;
        return null;
      }
      this.sessionCache = parsed;
      return parsed;
    } catch {
      this.sessionCache = null;
      return null;
    } finally {
      await handle.close();
    }
  }

  private async writeSession(session: StoredPremiumSession): Promise<void> {
    await mkdir(this.root, { recursive: true });
    await durableWriteJson(this.sessionFile, session, { ensureDir: true, mode: 0o600 });
    this.sessionCache = session;
  }

  private decodeSecret(encrypted?: string, plain?: string): string | null {
    if (encrypted && this.options.vault) {
      try { return this.options.vault.decrypt(Buffer.from(encrypted, 'base64')); } catch { return null; }
    }
    return plain ?? null;
  }

  private encodeSecret(secret: string): { encrypted?: string; plain?: string } {
    if (this.options.vault) {
      return { encrypted: this.options.vault.encrypt(secret).toString('base64') };
    }
    return { plain: secret };
  }

  async getSessionInfo(): Promise<{ signedIn: boolean; username: string | null; baseUrl: string; autoSyncOnStop: boolean }> {
    const stored = await this.readSession();
    const baseUrl = await this.resolveBaseUrl();
    const token = stored?.baseUrl === baseUrl ? this.decodeSecret(stored.encryptedToken, stored.plainToken) : null;
    const valid = Boolean(stored && token && stored.expiresAt > Date.now());
    return {
      signedIn: valid,
      username: valid ? stored!.username : null,
      baseUrl,
      autoSyncOnStop: valid && Boolean(stored?.autoSyncOnStop),
    };
  }

  async setAutoSyncOnStop(enabled: boolean): Promise<{ autoSyncOnStop: boolean }> {
    const stored = await this.readSession();
    if (!stored || stored.baseUrl !== await this.resolveBaseUrl()) throw new Error('Connect to Premium before changing Cloud Sync auto-sync');
    await this.writeSession({ ...stored, autoSyncOnStop: Boolean(enabled) });
    return { autoSyncOnStop: Boolean(enabled) };
  }

  // Backup keys outlive login tokens. Scope them by both service and account, never by display name alone.
  private syncKeyFile(baseUrl: string, username: string): string {
    const id = createHash('sha256').update(JSON.stringify([baseUrl, username])).digest('hex');
    return path.join(this.root, 'premium-keys', `${id}.json`);
  }

  private async keepSyncKey(session: StoredPremiumSession | null): Promise<void> {
    if (!session?.encryptedSyncKey && !session?.plainSyncKey) return;
    const key = { encryptedSyncKey: session.encryptedSyncKey, plainSyncKey: session.plainSyncKey };
    await durableWriteJson(this.syncKeyFile(session.baseUrl, session.username), key, { ensureDir: true, mode: 0o600 });
  }

  /** `previous`: names this same account used before, whose key opens the backups made under them. */
  private async loadSyncKey(baseUrl: string, username: string, previous: string[] = []): Promise<Pick<StoredPremiumSession, 'encryptedSyncKey' | 'plainSyncKey'>> {
    const file = this.syncKeyFile(baseUrl, username);
    try {
      const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      try {
        const info = await handle.stat();
        if (!info.isFile() || info.size > 32768) throw new Error('Invalid saved Cloud Sync key');
        const { encryptedSyncKey, plainSyncKey } = JSON.parse(await handle.readFile('utf8'));
        if (!encryptedSyncKey && !plainSyncKey) throw new Error('Missing saved Cloud Sync key');
        return { encryptedSyncKey, plainSyncKey };
      } finally { await handle.close(); }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      if (previous.length) return this.loadSyncKey(baseUrl, previous[0]!, previous.slice(1));
      const key = this.encodeSecret(randomBytes(32).toString('hex'));
      return { encryptedSyncKey: key.encrypted, plainSyncKey: key.plain };
    }
  }

  async getOrCreateSyncKey(passphrase?: string): Promise<Buffer> {
    if (passphrase && passphrase.trim()) {
      return createHash('sha256').update(`seedhost-cloud-sync-v1:${passphrase.trim()}`, 'utf8').digest();
    }
    const stored = await this.readSession();
    if (stored && stored.baseUrl !== await this.resolveBaseUrl()) throw new Error('Connect to Premium before using Cloud Sync');
    if (stored) {
      const hex = this.decodeSecret(stored.encryptedSyncKey, stored.plainSyncKey);
      if (hex && /^[a-f0-9]{64}$/i.test(hex)) return Buffer.from(hex, 'hex');
      if (stored.encryptedSyncKey || stored.plainSyncKey) throw new Error('Could not open the saved Cloud Sync key on this PC');
      const fresh = randomBytes(32).toString('hex');
      const enc = this.encodeSecret(fresh);
      await this.writeSession({
        ...stored,
        encryptedSyncKey: enc.encrypted,
        plainSyncKey: enc.plain,
      });
      return Buffer.from(fresh, 'hex');
    }
    return randomBytes(32);
  }

  private async authToken(baseUrl: string): Promise<string> {
    const stored = await this.readSession();
    const token = stored?.baseUrl === baseUrl ? this.decodeSecret(stored.encryptedToken, stored.plainToken) : null;
    if (!stored || !token || stored.expiresAt <= Date.now()) {
      throw new PremiumApiError('Sign in to SeedHost Premium first', 401);
    }
    return token;
  }

  private async requestJson<T>(method: string, route: string, body?: unknown, auth = true): Promise<T> {
    const baseUrl = await this.resolveBaseUrl();
    const headers: Record<string, string> = { accept: 'application/json' };
    if (auth) headers.authorization = `Bearer ${await this.authToken(baseUrl)}`;
    if (body !== undefined) headers['content-type'] = 'application/json';
    const res = await fetch(`${baseUrl}${route}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const data = (await res.json().catch(() => ({}))) as Record<string, any>;
    if (!res.ok) {
      throw new PremiumApiError(String(data?.error ?? `Premium request failed (HTTP ${res.status})`), res.status, typeof data?.requiredAddon === 'string' ? data.requiredAddon : undefined);
    }
    return data as T;
  }

  getLocalCatalog() {
    return getPremiumCatalog();
  }

  quoteLocal(selection: ModularSelection): ModularQuote {
    return quoteModularSelection(selection);
  }

  async getPlans() {
    return this.requestJson<ReturnType<typeof getPremiumCatalog>>('GET', '/v1/plans', undefined, false);
  }

  async signIn(username: string, password: string, serviceUrl?: string): Promise<PremiumSubscriptionView> {
    return this.openSession({ username: username.trim().toLowerCase(), password }, username.trim().toLowerCase(), serviceUrl);
  }

  /** Signs in as the SeedHost account this PC is already signed in to, using a single-use ticket from the directory. */
  async signInWithTicket(ticket: string): Promise<PremiumSubscriptionView> {
    return this.openSession({ ticket }, '');
  }

  private async openSession(credentials: Record<string, string>, username: string, serviceUrl?: string): Promise<PremiumSubscriptionView> {
    const baseUrl = serviceUrl?.trim() ? validatePremiumBaseUrl(serviceUrl) : await this.resolveBaseUrl();
    const prev = await this.readSession();
    const res = await fetch(`${baseUrl}/v1/auth/session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      redirect: 'error',
      body: JSON.stringify(credentials),
    });
    const data = (await res.json().catch(() => ({}))) as Record<string, any>;
    if (!res.ok) {
      throw new PremiumApiError(String(data?.error ?? 'Could not sign in to SeedHost Premium'), res.status);
    }
    const tokenEnc = this.encodeSecret(String(data.token));
    const account = String(data.subscription?.username ?? username);
    const previous: string[] = Array.isArray(data.previousUsernames) ? data.previousUsernames.filter((name: unknown) => typeof name === 'string' && /^[a-z0-9_]{3,24}$/.test(name)) : [];
    if (!/^[a-z0-9_]{3,24}$/.test(account) || (credentials.ticket && username && account !== username && !previous.includes(username))) throw new PremiumApiError('SeedHost Premium sent an invalid sign-in reply', 502);
    await this.keepSyncKey(prev);
    const key = await this.loadSyncKey(baseUrl, account, previous);
    await this.writeSession({
      version: 1,
      baseUrl,
      username: account,
      encryptedToken: tokenEnc.encrypted,
      plainToken: tokenEnc.plain,
      expiresAt: Number(data.expiresAt ?? Date.now() + 30 * 24 * 60 * 60 * 1000),
      ...key,
      autoSyncOnStop: Boolean(prev?.baseUrl === baseUrl && (prev.username === account || previous.includes(prev.username)) && prev.autoSyncOnStop),
    });
    this.baseUrlOverride = baseUrl;
    return data.subscription as PremiumSubscriptionView;
  }

  async signOut(): Promise<void> {
    await this.keepSyncKey(await this.readSession());
    await rm(this.sessionFile, { force: true });
    this.sessionCache = null;
    this.baseUrlOverride = this.options.baseUrl ? validatePremiumBaseUrl(this.options.baseUrl) : undefined;
  }

  async getSubscription(): Promise<PremiumSubscriptionView> {
    return this.requestJson<PremiumSubscriptionView>('GET', '/v1/subscription');
  }

  async getSubscriptionOrSignedOut(renewTicket?: () => Promise<string>): Promise<{
    signedIn: boolean;
    baseUrl: string;
    autoSyncOnStop: boolean;
    catalog: ReturnType<typeof getPremiumCatalog>;
    subscription: PremiumSubscriptionView | null;
    error: string | null;
  }> {
    const info = await this.getSessionInfo();
    const catalog = this.getLocalCatalog();
    if (!info.signedIn) {
      return { signedIn: false, baseUrl: info.baseUrl, autoSyncOnStop: false, catalog, subscription: null, error: null };
    }
    try {
      // Only retry this read on a definitive authentication failure, never replay a billing operation.
      const subscription = await this.getSubscription().catch(async error => {
        if (!renewTicket || !(error instanceof PremiumApiError) || error.statusCode !== 401) throw error;
        return this.openSession({ ticket: await renewTicket() }, info.username!, info.baseUrl);
      });
      return { signedIn: true, baseUrl: info.baseUrl, autoSyncOnStop: info.autoSyncOnStop, catalog, subscription, error: null };
    } catch (error) {
      return {
        signedIn: false,
        baseUrl: info.baseUrl,
        autoSyncOnStop: info.autoSyncOnStop,
        catalog,
        subscription: null,
        error: plainMessage(error),
      };
    }
  }

  async checkout(selection: ModularSelection): Promise<{
    mode: 'stripe' | 'instant' | 'updated';
    checkoutUrl?: string;
    sessionId?: string;
    canceledAtPeriodEnd?: boolean;
    subscription?: PremiumSubscriptionView;
    quote?: ModularQuote;
  }> {
    return this.requestJson('POST', '/v1/subscription/checkout', { selection });
  }

  async verifyCheckout(sessionId: string): Promise<{ synced: boolean; subscription: PremiumSubscriptionView }> {
    return this.requestJson('POST', '/v1/subscription/verify-checkout', { sessionId });
  }

  async resumeSubscription(): Promise<{ mode: 'updated' | 'instant'; subscription: PremiumSubscriptionView }> {
    return this.requestJson('POST', '/v1/subscription/resume', {});
  }

  async billingPortal(): Promise<{ portalUrl: string | null; detail?: string }> {
    return this.requestJson('POST', '/v1/subscription/portal', {});
  }

  async chatAgent(input: {
    messages: AgentChatMessage[];
    tools?: AgentToolSpec[];
    maxTokens?: number;
    temperature?: number;
    countTurn?: boolean;
  }): Promise<AgentProxyResponse> {
    return this.requestJson<AgentProxyResponse>('POST', '/v1/agent/chat', input);
  }

  // ---- SeedHost Cloud keeps groups online (docs/cloud-groups.md) ----

  async cloudGroups(): Promise<{
    entitled: boolean; cloudDevice: string; quotaBytes: number; usedBytes: number;
    groups: Array<{ group: string; label: string; address: string; state: 'moving' | 'serving' | 'failed'; error: string | null;
      custody: string | null; cloudBytes: number; revisions: number; pendingUpload: boolean; problem: string | null; since: number }>;
  }> {
    return this.requestJson('GET', '/v1/cloud/groups');
  }

  async suggestCloudAddress(worldName: string): Promise<{ label: string; address: string }> {
    return this.requestJson('GET', `/v1/cloud/address?name=${encodeURIComponent(String(worldName).slice(0, 100))}`);
  }

  async startCloudGroup(invite: string, label: string): Promise<{ cloudDevice: string }> {
    return this.requestJson('POST', '/v1/cloud/groups', { invite, label });
  }

  // ---- Cloud Sync ----

  async listCloudSnapshots(serverId?: string): Promise<{
    entitled: boolean;
    usedBytes: number;
    quotaBytes: number;
    snapshots: CloudSnapshotView[];
  }> {
    const qs = serverId ? `?serverId=${encodeURIComponent(serverId)}` : '';
    return this.requestJson('GET', `/v1/cloud-sync/snapshots${qs}`);
  }

  async uploadCloudSnapshot(
    meta: { serverId: string; serverName: string; game: 'minecraft' | 'rust'; snapshotId: string; encrypted: boolean; note?: string | null },
    payload: Buffer | string,
  ): Promise<{ snapshot: CloudSnapshotView; usedBytes: number; quotaBytes: number }> {
    const baseUrl = await this.resolveBaseUrl();
    const token = await this.authToken(baseUrl);
    const { status, data } = await postFile(`${baseUrl}/v1/cloud-sync/snapshots`, {
      authorization: `Bearer ${token}`,
      'content-type': 'application/octet-stream',
      'x-seedhost-server-id': meta.serverId,
      'x-seedhost-server-name': encodeURIComponent(meta.serverName),
      'x-seedhost-game': meta.game,
      'x-seedhost-snapshot-id': meta.snapshotId,
      'x-seedhost-encrypted': meta.encrypted ? '1' : '0',
      ...(meta.note ? { 'x-seedhost-note': encodeURIComponent(meta.note) } : {}),
    }, payload);
    if (status < 200 || status > 299) {
      throw new PremiumApiError(String(data?.error ?? `Cloud Sync upload failed (HTTP ${status})`), status, typeof data?.requiredAddon === 'string' ? data.requiredAddon : undefined);
    }
    return data as { snapshot: CloudSnapshotView; usedBytes: number; quotaBytes: number };
  }

  /** Saves the backup to the new file `target`, checked against the digest the service recorded. */
  async downloadCloudSnapshot(cloudSnapshotId: string, target: string): Promise<{ sha256: string; encrypted: boolean; game: 'minecraft' | 'rust' }> {
    const baseUrl = await this.resolveBaseUrl();
    const token = await this.authToken(baseUrl);
    const res = await fetch(`${baseUrl}/v1/cloud-sync/snapshots/${encodeURIComponent(cloudSnapshotId)}/download`, {
      headers: { authorization: `Bearer ${token}` },
    });
    if (!res.ok) {
      const data = (await res.json().catch(() => ({}))) as Record<string, any>;
      throw new PremiumApiError(String(data?.error ?? `Cloud Sync download failed (HTTP ${res.status})`), res.status);
    }
    if (!res.body) throw new Error('Cloud Sync sent an empty backup');
    const hash = createHash('sha256');
    await pipeline(Readable.fromWeb(res.body as import('node:stream/web').ReadableStream), async function* (source: AsyncIterable<Buffer>) {
      for await (const chunk of source) { hash.update(chunk); yield chunk; }
    }, createWriteStream(target, { flags: 'wx', mode: 0o600 }));
    const sha256 = String(res.headers.get('x-seedhost-sha256') ?? '');
    const actual = hash.digest('hex');
    if (sha256 && actual !== sha256) {
      throw new Error('Downloaded Cloud Sync snapshot failed SHA-256 verification');
    }
    return {
      sha256: actual,
      encrypted: res.headers.get('x-seedhost-encrypted') !== '0',
      game: res.headers.get('x-seedhost-game') === 'rust' ? 'rust' : 'minecraft',
    };
  }

  async deleteCloudSnapshot(cloudSnapshotId: string): Promise<{ deleted: true; usedBytes: number }> {
    return this.requestJson('DELETE', `/v1/cloud-sync/snapshots/${encodeURIComponent(cloudSnapshotId)}`);
  }
}

export { EMPTY_SELECTION };
