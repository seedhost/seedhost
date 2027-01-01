import { createHash, randomBytes } from 'node:crypto';
import { constants, createReadStream } from 'node:fs';
import { lstat, mkdir, open, readFile, rm, stat } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { durableWriteJson } from './atomic-fs.js';
import { CloudTransfers, reportTransfer, type CloudProgressEvent, type CloudTransfer } from './cloud-transfer.js';
import { plainMessage } from './plain-errors.js';
import type { CloudKeyMode } from '../premium/store.js';
import { verifiedGroupInventory, type CloudGroupInventory } from '../premium/cloud-inventory.js';
import type { CloudRetention } from '../premium/cloud-retention.js';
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
  reservedMicroUsd?: number;
  availableMicroUsd?: number;
  budgetMicroUsd: number;
  budgetPercentUsed: number;
}

export interface CloudUsageView {
  usedBytes: number;
  quotaBytes: number;
  // Older services report only total usage and quota.
  soloBytes?: number;
  pendingSoloBytes?: number;
  groupBytes?: number;
  groupCount?: number;
  reservedBytes?: number;
  availableBytes?: number;
  groupsAvailable?: boolean;
  maxUploadBytes?: number;
}

export interface CloudUploadReceipt {
  snapshot: CloudSnapshotView;
  usedBytes: number;
  quotaBytes: number;
  cleanup?: { removed: number; warning?: string };
}

export interface CloudInventory extends CloudUsageView {
  groupStorage?: CloudGroupInventory;
  retention?: CloudRetention[];
  entitled: boolean;
  snapshotCount?: number;
  nextCursor?: string | null;
  worlds?: Array<{ serverId: string; serverName: string; game: 'minecraft' | 'rust'; sizeBytes: number; snapshotCount: number; automaticCount?: number }>;
  snapshots: CloudSnapshotView[];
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
  cloudSync: CloudUsageView & { snapshotCount: number };
}

export interface CloudSnapshotView {
  automatic?: boolean;
  keyMode?: CloudKeyMode;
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
  supportsCapacity?: boolean;
  engineerSessionId?: string;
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
const UPLOAD_UNCONFIRMED = 'Cloud Sync could not confirm this upload. Check Cloud backups before uploading again.';
/** `fetch` gives up when no reply starts within five minutes, even mid-upload. This only ends when nothing moves. */
async function postFile(url: string, headers: Record<string, string>, payload: Buffer | string, beforeSend: () => Promise<void>, transfer?: CloudTransfer): Promise<{ status: number; data: Record<string, any>; length: number; sha256: string | null }> {
  const length = typeof payload === 'string' ? (await stat(payload)).size : payload.length;
  const digest = createHash('sha256');
  let sent = 0;
  await beforeSend();
  reportTransfer(transfer, 'uploading', 0, length);
  const send = url.startsWith('https:') ? httpsRequest : httpRequest;
  let drain: Promise<void> | undefined;
  return new Promise<{ status: number; data: Record<string, any>; length: number; sha256: string | null }>((resolve, reject) => {
    const failed = (error: Error) => reject(sent === length ? new Error(UPLOAD_UNCONFIRMED, { cause: error }) : error);
    const req = send(url, { method: 'POST', signal: transfer?.signal, headers: { accept: 'application/json', ...headers, 'content-length': length } }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('error', failed);
      res.on('end', () => {
        let data: Record<string, any> = {};
        try { data = JSON.parse(Buffer.concat(chunks).toString('utf8')) ?? {}; } catch { /* reported by status */ }
        resolve({ status: res.statusCode ?? 0, data, length, sha256: sent === length ? digest.digest('hex') : null });
        req.destroy(); // A refusal can arrive before the whole file was sent.
      });
    });
    req.setTimeout(UPLOAD_STALL_MS, () => req.destroy(new Error('The Cloud Sync upload stopped moving. Check your connection and try again.')));
    req.on('error', failed);
    // A failed send surfaces through the request; after a refusal the reply above has already settled this.
    drain = pipeline(typeof payload === 'string' ? createReadStream(payload) : Readable.from([payload]), async function* (source: AsyncIterable<Buffer>) {
      for await (const chunk of source) {
        transfer?.signal?.throwIfAborted();
        digest.update(chunk);
        const last = sent + chunk.length >= length;
        // The service may commit once it has these bytes. Do not offer Cancel beyond that boundary.
        if (last) reportTransfer(transfer, 'uploading', sent, length, false);
        sent += chunk.length;
        yield chunk;
        reportTransfer(transfer, 'uploading', sent, length, !last);
        if (last) reportTransfer(transfer, 'confirming', sent, length, false);
      }
    }, req).catch((error) => { if (!req.destroyed) req.destroy(error); });
  }).finally(async () => { await drain; });
}

/**
 * Local desktop client for the SeedHost Premium companion service.
 * Persists session tokens & client-side Cloud Sync AES-256 encryption key via OS vault (or 0600 file fallback).
 */
export class PremiumClient {
  private readonly sessionFile: string;
  private baseUrlOverride?: string;
  private sessionCache: StoredPremiumSession | null | undefined;
  private loadingSession?: Promise<StoredPremiumSession | null>;
  private sessionWrites = Promise.resolve();
  private accountEpoch = 0;
  private signedOut = false;
  private capacityAdvertised?: boolean;
  private subscriptionRead = 0;
  private engineerReceipt?: { owner: string; engineerOwner?: string; eligible: boolean; checkedAt: number };
  private checkingEngineer?: Promise<PremiumSubscriptionView>;
  readonly cloudTransfers: CloudTransfers;

  private invalidateEngineerReceipt(): void {
    ++this.subscriptionRead;
    this.engineerReceipt = undefined;
    this.checkingEngineer = undefined;
  }

  private advanceAccount(): void {
    this.invalidateEngineerReceipt();
    this.accountEpoch++;
    this.capacityAdvertised = undefined;
    this.cloudTransfers.disconnect();
  }

  get accountGeneration(): number { return this.accountEpoch; }

  private checkAccount(epoch: number): void {
    if (epoch !== this.accountEpoch) throw new Error('Premium account changed. Try again.');
  }

  // Serialize only local commits. A slow service reply must never block signing out.
  private commitSession<T>(commit: () => Promise<T>): Promise<T> {
    const task = this.sessionWrites.then(commit);
    this.sessionWrites = task.then(() => undefined, () => undefined);
    return task;
  }

  constructor(
    private readonly root: string,
    private readonly options: { baseUrl?: string; vault?: IdentityVault; directoryUser?: () => Promise<string | null>;
      onCloudProgress?: (progress: CloudProgressEvent) => void } = {},
  ) {
    this.cloudTransfers = new CloudTransfers(options.onCloudProgress);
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
    const next = validatePremiumBaseUrl(url);
    if (next !== this.baseUrlOverride) this.advanceAccount();
    this.baseUrlOverride = next;
    return next;
  }

  private async readSession(): Promise<StoredPremiumSession | null> {
    if (this.sessionCache !== undefined) return this.sessionCache;
    return this.loadingSession ??= this.loadSession().finally(() => { this.loadingSession = undefined; });
  }

  private async loadSession(): Promise<StoredPremiumSession | null> {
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
      // A temporary read failure is not a new profile: reconnect must be able to
      // reload the original backup settings instead of permanently replacing them.
      const bytes = await handle.readFile();
      if (bytes.length !== info.size) throw new Error('Could not read the saved Premium settings. Try again.');
      const parsed = JSON.parse(bytes.toString('utf8')) as StoredPremiumSession;
      if (parsed?.version !== 1 || typeof parsed.username !== 'string') {
        this.sessionCache = null;
        return null;
      }
      this.sessionCache = parsed;
      return parsed;
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      this.sessionCache = null;
      return null;
    } finally {
      await handle.close();
    }
  }

  private async writeSession(session: StoredPremiumSession, beforeRename?: () => Promise<void>): Promise<void> {
    await mkdir(this.root, { recursive: true });
    await durableWriteJson(this.sessionFile, session, { ensureDir: true, mode: 0o600, verify: true, beforeRename });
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

  // The directory and Premium are two separate files. A restart may fall between their writes.
  // A different (or unreadable) link must never use the previous account's backup or billing access.
  private async sameDirectoryUser(username: string, onUnreadable?: () => void): Promise<boolean> {
    if (this.signedOut) return false;
    if (!this.options.directoryUser) return true;
    try { return await this.options.directoryUser() === username; }
    catch { onUnreadable?.(); return false; }
  }

  // The local directory identity can change before the desktop notifies Premium.
  // A write may already have landed. Never show its result or link to a different login.
  private async confirmOwner(epoch: number, owner: string | undefined, what = 'Cloud backups'): Promise<void> {
    if (!owner || !await this.sameDirectoryUser(owner) || epoch !== this.accountEpoch || this.sessionCache?.username !== owner) {
      throw new Error(`Account changed. Check ${what} on the original account before continuing.`);
    }
  }

  async getSessionInfo(): Promise<{ signedIn: boolean; username: string | null; baseUrl: string; autoSyncOnStop: boolean; autoSyncUnverified?: true }> {
    const epoch = this.accountEpoch;
    const stored = await this.readSession();
    const baseUrl = await this.resolveBaseUrl();
    const token = stored?.baseUrl === baseUrl ? this.decodeSecret(stored.encryptedToken, stored.plainToken) : null;
    let unreadable = false;
    const valid = Boolean(stored && token && Number.isSafeInteger(stored.expiresAt) && stored.expiresAt > Date.now() && await this.sameDirectoryUser(stored.username, () => { unreadable = true; }) && epoch === this.accountEpoch);
    return {
      signedIn: valid,
      username: valid ? stored!.username : null,
      baseUrl,
      autoSyncOnStop: valid && Boolean(stored?.autoSyncOnStop),
      // Auto-sync is on but this PC could not read which account is linked right now: not the same as signed out.
      ...(!valid && unreadable && epoch === this.accountEpoch && stored?.autoSyncOnStop ? { autoSyncUnverified: true as const } : {}),
    };
  }

  async setAutoSyncOnStop(enabled: boolean): Promise<{ autoSyncOnStop: boolean }> {
    const epoch = this.accountEpoch;
    const baseUrl = await this.resolveBaseUrl();
    await this.commitSession(async () => {
      this.checkAccount(epoch);
      const stored = await this.readSession();
      if (!stored || stored.baseUrl !== baseUrl || (!stored.encryptedToken && !stored.plainToken) || !await this.sameDirectoryUser(stored.username)) {
        throw new Error('Connect to Premium before changing Cloud Sync auto-sync');
      }
      this.checkAccount(epoch);
      const next = { ...stored, autoSyncOnStop: Boolean(enabled) };
      try {
        await this.writeSession(next, () => this.confirmOwner(epoch, stored.username));
        if (await readFile(this.sessionFile, 'utf8') !== JSON.stringify(next)) {
          throw new Error('Cloud Sync could not confirm the saved setting. Check it before continuing.');
        }
        this.checkAccount(epoch);
      } catch (error) {
        // A filesystem error may follow a completed rename. Reload the actual choice on the next read.
        this.sessionCache = undefined;
        throw error;
      }
    });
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
    await durableWriteJson(this.syncKeyFile(session.baseUrl, session.username), key, { ensureDir: true, mode: 0o600, verify: true });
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

  async getOrCreateSyncKey(passphrase?: string, account?: {username: string | null; baseUrl: string}): Promise<Buffer> {
    if (passphrase && passphrase.trim()) {
      return createHash('sha256').update(`seedhost-cloud-sync-v1:${passphrase.trim()}`, 'utf8').digest();
    }
    const epoch = this.accountEpoch;
    const baseUrl = await this.resolveBaseUrl();
    return this.commitSession(async () => {
      this.checkAccount(epoch);
      const stored = await this.readSession();
      if (account && (!stored || stored.username !== account.username || stored.baseUrl !== account.baseUrl)) throw new Error('Cloud account changed. Try again.');
      if (!stored) return randomBytes(32);
      if (stored.baseUrl !== baseUrl || !await this.sameDirectoryUser(stored.username)) throw new Error('Connect to Premium before using Cloud Sync');
      this.checkAccount(epoch);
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
    });
  }

  private async authToken(baseUrl: string, account?: {username: string | null; baseUrl: string}): Promise<string> {
    const stored = await this.readSession();
    if (account && (account.baseUrl !== baseUrl || account.username !== stored?.username)) throw new Error('Cloud account changed. Try again.');
    const token = stored?.baseUrl === baseUrl ? this.decodeSecret(stored.encryptedToken, stored.plainToken) : null;
    if (!stored || !token || !Number.isSafeInteger(stored.expiresAt) || stored.expiresAt <= Date.now() || !await this.sameDirectoryUser(stored.username)) {
      throw new PremiumApiError('Sign in to SeedHost Premium first', 401);
    }
    return token;
  }

  private async requestJson<T>(method: string, route: string, body?: unknown, auth = true, signal?: AbortSignal): Promise<T> {
    const epoch = this.accountEpoch;
    const baseUrl = await this.resolveBaseUrl();
    const headers: Record<string, string> = { accept: 'application/json' };
    if (auth) {
      headers.authorization = `Bearer ${await this.authToken(baseUrl)}`;
      this.checkAccount(epoch);
    }
    const owner = this.sessionCache?.username;
    if (body !== undefined) headers['content-type'] = 'application/json';
    const res = await fetch(`${baseUrl}${route}`, {
      method, headers, signal, redirect: 'error',
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const data = (await res.json().catch(() => ({}))) as Record<string, any>;
    if (auth) {
      const what = route.startsWith('/v1/subscription') ? 'your plan' : route.startsWith('/v1/cloud/') ? 'your groups'
        : route.startsWith('/v1/agent/') ? 'Server Engineer' : 'Cloud backups';
      await this.confirmOwner(epoch, owner, what);
    }
    if (!res.ok) {
      throw new PremiumApiError(String(data?.error ?? `Premium request failed (HTTP ${res.status})`), res.status, typeof data?.requiredAddon === 'string' ? data.requiredAddon : undefined);
    }
    if (route === '/v1/subscription' || route.startsWith('/v1/cloud-sync/snapshots') && method === 'GET') {
      this.capacityAdvertised = Number.isSafeInteger((data.cloudSync ?? data).maxUploadBytes);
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
  async signInWithTicket(ticket: string, username = ''): Promise<PremiumSubscriptionView> {
    return this.openSession({ ticket }, username);
  }

  private async openSession(credentials: Record<string, string>, username: string, serviceUrl?: string, epoch = this.accountEpoch): Promise<PremiumSubscriptionView> {
    this.checkAccount(epoch);
    const baseUrl = serviceUrl?.trim() ? validatePremiumBaseUrl(serviceUrl) : await this.resolveBaseUrl();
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
    this.checkAccount(epoch);
    const expiresAt = data.expiresAt === undefined ? Date.now() + 30 * 24 * 60 * 60 * 1000 : data.expiresAt;
    if (typeof data.token !== 'string' || !data.token || data.token.length > 4096 || /\s/.test(data.token) ||
        !Number.isSafeInteger(expiresAt) || expiresAt <= Date.now() || typeof data.subscription?.username !== 'string') {
      throw new PremiumApiError('SeedHost Premium sent an invalid sign-in reply. Retry Premium.', 502);
    }
    const tokenEnc = this.encodeSecret(data.token);
    const account = data.subscription.username;
    const previous: string[] = Array.isArray(data.previousUsernames) ? data.previousUsernames.filter((name: unknown) => typeof name === 'string' && /^[a-z0-9_]{3,24}$/.test(name)) : [];
    if (!/^[a-z0-9_]{3,24}$/.test(account) || (credentials.ticket && username && account !== username && !previous.includes(username))) throw new PremiumApiError('SeedHost Premium sent an invalid sign-in reply', 502);
    await this.commitSession(async () => {
      this.checkAccount(epoch);
      const prev = await this.readSession();
      await this.keepSyncKey(prev);
      const key = await this.loadSyncKey(baseUrl, account, previous);
      await this.writeSession({
        version: 1,
        baseUrl,
        username: account,
        encryptedToken: tokenEnc.encrypted,
        plainToken: tokenEnc.plain,
        expiresAt,
        supportsCapacity: Number.isSafeInteger(data.subscription.cloudSync?.maxUploadBytes),
        ...key,
        autoSyncOnStop: Boolean(prev?.baseUrl === baseUrl && (prev.username === account || previous.includes(prev.username)) && prev.autoSyncOnStop),
      }, async () => this.checkAccount(epoch));
      this.checkAccount(epoch);
      this.invalidateEngineerReceipt();
      this.signedOut = false;
      this.baseUrlOverride = baseUrl;
      if (prev?.baseUrl !== baseUrl || (prev.username !== account && !previous.includes(prev.username))) this.advanceAccount();
    });
    return data.subscription as PremiumSubscriptionView;
  }

  /** Fence stale redemptions before a directory login is announced. A previous key and its backup preference
   * remain available only to the server-confirmed owner (including a verified rename) on successful relinking. */
  async beginDirectoryLogin(_username: string): Promise<void> {
    // Even a reused name must present its own directory ticket before the old account can be used.
    this.signedOut = true;
    this.advanceAccount();
    await this.commitSession(async () => {
      const saved = await this.readSession();
      if (!saved?.expiresAt) return;
      const detached = { ...saved, encryptedToken: undefined, plainToken: undefined, expiresAt: 0 };
      this.sessionCache = detached;
      await this.writeSession(detached);
    });
  }

  async signOut(): Promise<void> {
    // Fence the previous login synchronously, even if preserving its only key is slow or fails.
    this.signedOut = true;
    this.advanceAccount();
    await this.commitSession(async () => {
      await this.keepSyncKey(await this.readSession());
      await rm(this.sessionFile, { force: true });
      this.sessionCache = null;
      this.baseUrlOverride = this.options.baseUrl ? validatePremiumBaseUrl(this.options.baseUrl) : undefined;
    });
  }

  async getSubscription(): Promise<PremiumSubscriptionView> {
    const epoch = this.accountEpoch, read = ++this.subscriptionRead;
    try {
      const data = await this.requestJson<PremiumSubscriptionView & { engineerOwner?: string }>('GET', '/v1/subscription');
      const owner = this.sessionCache?.username;
      if (!owner || data?.username !== owner) {
        throw new Error('Could not confirm Premium for this account. Retry Premium.');
      }
      this.checkAccount(epoch);
      const { engineerOwner, ...subscription } = data;
      if (read === this.subscriptionRead) {
        const { status, entitlements, paused } = subscription;
        const eligible = !paused && (status === 'active' || status === 'trialing') && entitlements?.active === true &&
          (entitlements.agentTier === 'agent_starter' || entitlements.agentTier === 'agent_pro');
        this.engineerReceipt = { owner, engineerOwner, eligible, checkedAt: Date.now() };
      }
      return subscription;
    } catch (error) {
      if (read === this.subscriptionRead) this.engineerReceipt = undefined;
      throw error;
    }
  }

  /** Local only. A name alone cannot identify an archive after a rename or a fresh login. */
  async getEngineerAccount({ localCheck = false } = {}): Promise<{ key: string; mode: 'account' | 'session' }> {
    const epoch = this.accountEpoch;
    const { signedIn, username, baseUrl } = await this.getSessionInfo();
    if (!signedIn || !username) throw new Error('Connect your SeedHost account before opening Server Engineer.');
    this.checkAccount(epoch);
    const age = Date.now() - (this.engineerReceipt?.checkedAt ?? 0);
    // A post-action guard may reject lost authority but must never depend on another provider round trip.
    if (!localCheck && (!this.engineerReceipt || age < 0 || age > 30_000)) {
      const check = this.checkingEngineer ??= this.getSubscription();
      try { await check; } finally { if (this.checkingEngineer === check) this.checkingEngineer = undefined; }
    }
    this.checkAccount(epoch);
    const receipt = this.engineerReceipt;
    if (!receipt || receipt.owner !== username) throw new Error('Could not confirm the Engineer account. Retry Premium.');
    if (!receipt.eligible) throw new Error('An active Agentic Server Engineer plan is required.');
    const mode = receipt.engineerOwner === undefined ? 'session' : 'account';
    let id = receipt.engineerOwner;
    if (id === undefined) {
      // For older services persist only across restarts of this login. Never reuse a backup key or token.
      id = await this.commitSession(async () => {
        await this.confirmOwner(epoch, username);
        const saved = this.sessionCache!;
        if (saved.engineerSessionId !== undefined) return saved.engineerSessionId;
        const engineerSessionId = randomBytes(32).toString('hex');
        await this.writeSession({ ...saved, engineerSessionId }, () => this.confirmOwner(epoch, username));
        return engineerSessionId;
      });
    }
    await this.confirmOwner(epoch, username, 'Server Engineer');
    if (typeof id !== 'string' || !/^[a-f0-9]{64}$/.test(id) || !this.engineerReceipt?.eligible ||
        this.engineerReceipt.engineerOwner !== receipt.engineerOwner) {
      throw new Error('Could not confirm the Engineer account. Retry Premium.');
    }
    const key = createHash('sha256').update(JSON.stringify(['engineer', baseUrl, mode, id])).digest('hex');
    return { key, mode };
  }

  async getSubscriptionOrSignedOut(renewTicket?: () => Promise<string>): Promise<{
    signedIn: boolean;
    baseUrl: string;
    autoSyncOnStop: boolean;
    catalog: ReturnType<typeof getPremiumCatalog>;
    subscription: PremiumSubscriptionView | null;
    error: string | null;
  }> {
    const epoch = this.accountEpoch;
    const info = await this.getSessionInfo();
    const catalog = this.getLocalCatalog();
    if (!info.signedIn) {
      return { signedIn: false, baseUrl: info.baseUrl, autoSyncOnStop: false, catalog, subscription: null, error: null };
    }
    try {
      // Only retry this read on a definitive authentication failure, never replay a billing operation.
      const subscription = await this.getSubscription().catch(async error => {
        if (!renewTicket || !(error instanceof PremiumApiError) || error.statusCode !== 401) throw error;
        this.checkAccount(epoch);
        return this.openSession({ ticket: await renewTicket() }, info.username!, info.baseUrl, epoch);
      });
      this.checkAccount(epoch);
      return { signedIn: true, baseUrl: info.baseUrl, autoSyncOnStop: Boolean(this.sessionCache?.autoSyncOnStop), catalog, subscription, error: null };
    } catch (error) {
      // A slow outage can overlap a preference save or an account change.
      const current = info.username && await this.sameDirectoryUser(info.username) &&
        epoch === this.accountEpoch && this.sessionCache?.username === info.username;
      return {
        signedIn: false,
        baseUrl: info.baseUrl,
        autoSyncOnStop: Boolean(current && this.sessionCache?.autoSyncOnStop),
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
    entitled: boolean; cloudDevice: string; quotaBytes: number; usedBytes: number; releaseGraceMs?: number;
    groups: Array<{ group: string; label: string; address: string; state: 'moving' | 'serving' | 'failed'; error: string | null;
      custody: string | null; cloudBytes: number; revisions: number; pendingUpload: boolean; problem: string | null; since: number }>;
  }> {
    return this.requestJson('GET', '/v1/cloud/groups');
  }

  async suggestCloudAddress(worldName: string): Promise<{ label: string; address: string }> {
    return this.requestJson('GET', `/v1/cloud/address?name=${encodeURIComponent(String(worldName).slice(0, 100))}`);
  }

  async startCloudGroup(invite: string, label: string): Promise<{ cloudDevice: string; group: { group: string } }> {
    return this.requestJson('POST', '/v1/cloud/groups', { invite, label });
  }

  // ---- Cloud Sync ----

  async listCloudSnapshots(serverId?: string, cursor?: string, id?: string, signal?: AbortSignal): Promise<CloudInventory> {
    const search = new URLSearchParams();
    if (serverId) search.set('serverId', serverId);
    if (cursor) search.set('before', cursor);
    if (id) search.set('id', id);
    const list = await this.requestJson<CloudInventory>('GET', `/v1/cloud-sync/snapshots${search.size ? '?' + search : ''}`, undefined, true, signal);
    signal?.throwIfAborted();
    if (!Array.isArray(list?.snapshots) || list.snapshots.some(row => !row || (row.username !== undefined && row.username !== this.sessionCache?.username))) {
      throw new Error('Cloud Sync could not confirm the backup list. Try again.');
    }
    if (!verifiedGroupInventory(list, this.sessionCache?.username)) throw new Error('Could not confirm group storage for this account. Try again.');
    return list;
  }

  async setCloudRetention(policy: CloudRetention): Promise<CloudRetention> {
    const saved = await this.requestJson<CloudRetention>('POST', '/v1/cloud-sync/retention', policy);
    if (!saved || saved.serverId !== policy.serverId || saved.game !== policy.game || saved.keepAutomatic !== policy.keepAutomatic) {
      throw new Error('Could not verify the automatic cleanup setting. Reopen Cloud backups.');
    }
    return saved;
  }

  /** Optional capability on older companion services. The server still rechecks at commit. */
  async checkCloudCapacity(bytes: number, signal?: AbortSignal): Promise<void> {
    if (!(this.capacityAdvertised ?? this.sessionCache?.supportsCapacity)) return;
    const space = await this.requestJson<CloudUsageView & { entitled: boolean }>('GET', '/v1/cloud-sync/capacity', undefined, true, signal);
    signal?.throwIfAborted();
    if (space.entitled === false) throw new PremiumApiError('Cloud Sync is inactive. Your existing backups are still available.', 402, 'cloudSync');
    const max = space.maxUploadBytes, free = space.availableBytes;
    if (space.entitled !== true || max === undefined || free === undefined || !Number.isSafeInteger(max) ||
        !Number.isSafeInteger(free) || max <= 0 || free < 0) throw new Error('Could not confirm available Cloud Sync space. Retry the backup.');
    const size = (n: number) => n >= 1024 ** 3 ? `${(n / 1024 ** 3).toFixed(2)} GB` : n >= 1024 ** 2 ? `${(n / 1024 ** 2).toFixed(1)} MB` : `${n.toLocaleString()} bytes`;
    if (bytes > max) throw new Error(`This archive is ${size(bytes)}. The per-backup limit is ${size(max)}. Try a smaller backup.`);
    if (bytes > free) throw new Error(`This backup needs ${size(bytes)}; ${size(free)} free. Remove older backups in Cloud Storage or increase storage. Nothing was deleted.`);
  }

  async uploadCloudSnapshot(
    meta: { serverId: string; serverName: string; game: 'minecraft' | 'rust'; snapshotId: string; encrypted: boolean; note?: string | null;
      keyMode?: CloudKeyMode; autoSeries?: string; expectedSha256?: string },
    payload: Buffer | string,
    account?: {username: string | null; baseUrl: string},
    transfer?: CloudTransfer,
  ): Promise<CloudUploadReceipt> {
    const epoch = this.accountEpoch;
    const baseUrl = await this.resolveBaseUrl();
    const token = await this.authToken(baseUrl, account);
    this.checkAccount(epoch);
    const owner = this.sessionCache?.username;
    const { status, data, length, sha256 } = await postFile(`${baseUrl}/v1/cloud-sync/snapshots`, {
      authorization: `Bearer ${token}`,
      'content-type': 'application/octet-stream',
      'x-seedhost-server-id': meta.serverId,
      'x-seedhost-server-name': encodeURIComponent(meta.serverName.replace(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g, '\ufffd')), // a half emoji in an old name must not block backups
      'x-seedhost-game': meta.game,
      'x-seedhost-snapshot-id': meta.snapshotId,
      'x-seedhost-encrypted': meta.encrypted ? '1' : '0',
      ...(meta.keyMode ? { 'x-seedhost-key-mode': meta.keyMode } : {}),
      ...(meta.expectedSha256 ? { 'x-seedhost-content-sha256': meta.expectedSha256 } : {}),
      ...(meta.autoSeries ? { 'x-seedhost-auto-series': meta.autoSeries } : {}),
      ...(meta.note ? { 'x-seedhost-note': encodeURIComponent(meta.note) } : {}),
    }, payload, () => this.confirmOwner(epoch, owner), transfer);
    // Once sent, a backup may already be saved. Never replay it or claim it for a new account.
    await this.confirmOwner(epoch, owner);
    if (status < 200 || status > 299) {
      throw new PremiumApiError(String(data?.error ?? `Cloud Sync upload failed (HTTP ${status})`), status, typeof data?.requiredAddon === 'string' ? data.requiredAddon : undefined);
    }
    if (meta.expectedSha256 && sha256 !== meta.expectedSha256) throw new Error('The staged backup changed during upload. Check your Cloud backups before retrying.');
    const row = data.snapshot;
    if (!row || !/^[a-f0-9]{32}$/.test(row.id) || row.username !== owner || row.serverId !== meta.serverId ||
        row.snapshotId !== meta.snapshotId || row.game !== meta.game || row.encrypted !== meta.encrypted ||
        (row.keyMode !== undefined && row.keyMode !== (meta.keyMode ?? 'unknown')) ||
        (row.automatic !== undefined && row.automatic !== Boolean(meta.autoSeries)) ||
        row.sizeBytes !== length || !sha256 || row.sha256 !== sha256) {
      throw new Error(UPLOAD_UNCONFIRMED);
    }
    const receipt: CloudUploadReceipt = { snapshot: row, usedBytes: data.usedBytes, quotaBytes: data.quotaBytes };
    if (meta.autoSeries && row.automatic === true && typeof data.retentionRevision === 'string') {
      // A failed or missing upload receipt can never trigger a delete. An unsuccessful rotation is not a failed upload.
      try {
        this.checkAccount(epoch);
        const result = await this.requestJson<{ removed: number; usedBytes: number; more: boolean }>(
          'POST', `/v1/cloud-sync/snapshots/${row.id}/confirm`, { revision: data.retentionRevision, sha256 });
        if (!Number.isSafeInteger(result.removed) || result.removed < 0 || !Number.isSafeInteger(result.usedBytes)) throw new Error('Incomplete cleanup receipt');
        receipt.usedBytes = result.usedBytes;
        receipt.cleanup = { removed: result.removed, ...(result.more ? { warning: 'Older copies remain. Cleanup continues after the next automatic backup.' } : {}) };
      } catch {
        receipt.cleanup = { removed: 0, warning: 'Backup saved. Automatic cleanup could not be confirmed. Check older copies in Cloud backups.' };
      }
      await this.confirmOwner(epoch, owner);
    }
    return receipt;
  }

  /** Saves the backup to the new file `target`, checked against the digest the service recorded. */
  async downloadCloudSnapshot(cloudSnapshotId: string, target: string, transfer?: CloudTransfer): Promise<{ sha256: string; encrypted: boolean; game: 'minecraft' | 'rust' }> {
    const epoch = this.accountEpoch;
    const baseUrl = await this.resolveBaseUrl();
    const token = await this.authToken(baseUrl);
    this.checkAccount(epoch);
    const owner = this.sessionCache?.username;
    const res = await fetch(`${baseUrl}/v1/cloud-sync/snapshots/${encodeURIComponent(cloudSnapshotId)}/download`, {
      headers: { authorization: `Bearer ${token}` }, redirect: 'error', signal: transfer?.signal,
    });
    if (!res.ok) {
      const data = (await res.json().catch(() => ({}))) as Record<string, any>;
      await this.confirmOwner(epoch, owner);
      throw new PremiumApiError(String(data?.error ?? `Cloud Sync download failed (HTTP ${res.status})`), res.status);
    }
    if (!res.body) throw new Error('Cloud Sync sent an empty backup');
    const sha256 = res.headers.get('x-seedhost-sha256') ?? '';
    const encrypted = res.headers.get('x-seedhost-encrypted'), game = res.headers.get('x-seedhost-game');
    const length = res.headers.get('content-length') === null ? null : Number(res.headers.get('content-length'));
    const maximum = 50 * 1024 ** 3;
    let created: { dev: bigint; ino: bigint } | undefined;
    try {
      if (!/^[a-f0-9]{64}$/.test(sha256) || (encrypted !== '1' && encrypted !== '0') ||
          (game !== 'minecraft' && game !== 'rust') ||
          (length !== null && (!Number.isSafeInteger(length) || length <= 0 || length > maximum))) {
        throw new Error('Missing or invalid Cloud Sync verification details. Reopen Cloud backups and try again.');
      }
      this.checkAccount(epoch);
      reportTransfer(transfer, 'downloading', 0, length);
      const file = await open(target, 'wx+', 0o600);
      try {
        created = await file.stat({ bigint: true });
        let received = 0;
        for await (const chunk of Readable.fromWeb(res.body as import('node:stream/web').ReadableStream)) {
          this.checkAccount(epoch);
          received += chunk.length;
          if (received > (length ?? maximum)) throw new Error('The backup is larger than expected.');
          await file.writeFile(chunk);
          reportTransfer(transfer, 'downloading', received, length);
        }
        if (!received || (length !== null && received !== length)) throw new Error('The downloaded backup is incomplete.');
        // Verify the saved bytes, not merely what arrived over the network.
        const hash = createHash('sha256');
        if (length === null) reportTransfer(transfer, 'downloading', received, received);
        let checked = 0;
        reportTransfer(transfer, 'checking-download', 0, received);
        for await (const chunk of file.createReadStream({ start: 0, autoClose: false })) {
          hash.update(chunk);
          checked += chunk.length;
          reportTransfer(transfer, 'checking-download', checked, received);
        }
        if (hash.digest('hex') !== sha256) throw new Error('Downloaded Cloud Sync snapshot failed SHA-256 verification');
        await this.confirmOwner(epoch, owner);
        const final = await lstat(target, { bigint: true });
        if (created.dev !== final.dev || created.ino !== final.ino || final.size !== BigInt(received)) {
          throw new Error('The downloaded backup changed during verification.');
        }
      } finally { await file.close(); }
      return { sha256, encrypted: encrypted === '1', game };
    } catch (error) {
      await res.body.cancel().catch(() => undefined);
      const current = created && await lstat(target, { bigint: true }).catch(() => null);
      if (created && current && current.dev === created.dev && current.ino === created.ino) await rm(target, { force: true });
      if ((error as NodeJS.ErrnoException).code === 'ENOSPC') throw new Error('Not enough disk space to restore this backup.');
      throw error;
    }
  }

  async deleteCloudSnapshot(cloudSnapshotId: string): Promise<{ deleted: true; usedBytes: number }> {
    const receipt = await this.requestJson<{ deleted: true; usedBytes: number }>('DELETE', `/v1/cloud-sync/snapshots/${encodeURIComponent(cloudSnapshotId)}`);
    if (receipt?.deleted !== true) throw new Error('Deletion could not be confirmed. Check Cloud backups before trying again.');
    return receipt;
  }
}

export { EMPTY_SELECTION };
