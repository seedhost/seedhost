import { randomUUID, createHash, randomBytes, scrypt as derive, timingSafeEqual } from 'node:crypto';
import { availableParallelism } from 'node:os';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import { mkdir, chmod } from 'node:fs/promises';
import path from 'node:path';
import type { TLSSocket } from 'node:tls';
import { RelayRendezvous, type RendezvousLimits } from './directory-relay.js';
import { connectPeer, isRetryablePeerError, listenPeer, peerClientAddress, readFrame, writeFrame, type PeerIdentity } from './peer-transport.js';
import { decodeInvite } from './invites.js';
import { fingerprintOK, validAdvertise } from './relay-friends-store.js';
import { validAppVersion } from './app-version.js';
import { ACCOUNT_CAPABILITIES, MAX_PROFILE_BATCH, MAX_PROFILE_PHOTO_BYTES, profileBio, profileColor, validateProfilePhoto } from './account-profile.js';

export interface AccountEndpoint { host: string; port: number; fingerprint: string }
export function accountEndpoint(value: unknown): AccountEndpoint {
  const v = value as AccountEndpoint;
  if (!v || !validAdvertise(v) || !fingerprintOK(v.fingerprint)) throw new Error('Account service configuration is invalid');
  return { host: v.host, port: v.port, fingerprint: v.fingerprint };
}
export function accountUsername(value: unknown): string {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9_]{3,24}$/.test(value)) throw new Error('Username must be 3–24 letters, numbers or underscores');
  return value.toLowerCase();
}
export function accountPassword(value: unknown): string {
  if (typeof value !== 'string' || value.length < 12 || value.length > 128 || /\p{Cc}/u.test(value)) throw new Error('Use a password of 12–128 characters with no control characters');
  return value;
}
/** Sign-in and current-password checks still accept accounts created under the earlier 4-character policy. */
export function accountSignInPassword(value: unknown): string {
  if (typeof value !== 'string' || value.length < 4 || value.length > 128 || /\p{Cc}/u.test(value)) throw new Error('Use a password of 4–128 characters with no control characters');
  return value;
}
/** 100 random bits as four groups of five characters without look-alikes (Crockford base 32). */
const RECOVERY_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const newRecoveryCode = () => [...randomBytes(20)].map((byte, i) => (i && i % 5 === 0 ? '-' : '') + RECOVERY_ALPHABET[byte & 31]).join('');
/** A typed recovery code, without the dashes, spaces and look-alike letters people add. */
export function accountRecoveryCode(value: unknown): string {
  const code = typeof value === 'string' && value.length <= 64 ? value.toUpperCase().replace(/[\s-]/g, '').replace(/O/g, '0').replace(/[IL]/g, '1') : '';
  if (!/^[0-9A-HJKMNP-TV-Z]{20}$/.test(code)) throw new Error('A recovery code has 20 letters and numbers, like 1A2B3-C4D5E-F6G7H-J8K9M');
  return code;
}
const digest = (s: string) => createHash('sha256').update(s).digest('hex');
const hashPassword = (s: string, salt: string) => new Promise<Buffer>((resolve,reject) => derive(s,salt,64,{N:32768,r:8,p:1,maxmem:64*1024*1024},(e,key)=>e?reject(e):resolve(key)));
const DAY = 86400000;
/** A friend counts as online for this long after their app last checked in (a hidden app checks in every minute). */
const PRESENCE_MS = 150000;
const RATE_WINDOW_MS = 60000;
const MAX_RATE_ENTRIES_PER_CATEGORY = 10000;
const DEFAULT_HASH_QUEUE_MAX = 32;
const DEFAULT_HASH_PER_IP_MAX = 2;
const KEEPALIVE_IDLE_MS = 30000;
const MAX_KEEPALIVE_REQUESTS = 256;
const PRUNE_INTERVAL_MS = 30000;
type RateCategory = 'ip' | 'account' | 'relayHost' | 'relayHostIo';
interface RateEntry { window: number; count: number; prev: number }
interface HashWaiter { ip: string; resolve: () => void; reject: (error: Error) => void }
export interface AccountServiceOptions {
  presenceMs?: number;
  rendezvous?: Partial<RendezvousLimits>;
  maxRateEntries?: number;
  hashConcurrency?: number;
  hashQueueMax?: number;
  hashPerIpMax?: number;
}
/** Ops that never mutate durable account/friendship/invitation state: safe for pooled keep-alive reuse. */
const READ_ONLY_OPS = new Set([
  'capabilities', 'me', 'client-version', 'lookup', 'sent', 'inbox', 'request',
  'friend-list', 'friend-presence', 'friend-inbox', 'profile-get', 'profile-photo',
]);

/** No world files, relay authority or game traffic ever pass through this directory. */
/** Who may redeem a service ticket. Premium is the only SeedHost service that signs users in through the directory. */
const TICKET_AUDIENCES = new Set(['premium']);
const TICKET_TTL_MS = 60_000;
const MAX_TICKETS = 10_000;

export class AccountService {
  private db?: DatabaseSync;
  /** Single-use service tickets by digest. In memory only: a restart just makes the app ask for a new one. */
  private readonly tickets = new Map<string, { username: string; audience: string; expires: number }>();
  private statements = new Map<string, StatementSync>();
  private listener?: Awaited<ReturnType<typeof listenPeer>>;
  private readonly rateMaps: Record<RateCategory, Map<string, RateEntry>> = {
    ip: new Map(),
    account: new Map(),
    relayHost: new Map(),
    relayHostIo: new Map(),
  };
  /** Backwards-compatible facade for tests clearing or sizing rate-limit state across categories. */
  private readonly rates = (() => {
    const maps = this.rateMaps;
    return {
      clear() { for (const map of Object.values(maps)) map.clear(); },
      get size() { return Object.values(maps).reduce((sum, map) => sum + map.size, 0); },
    };
  })();
  private readonly maxRateEntries: number;
  private rateSweepAt = 0;
  private lastPruneAt = 0;
  private lastSeenPruneAt = 0;
  private hashing = 0;
  private readonly hashingByIp = new Map<string, number>();
  private readonly hashQueue: HashWaiter[] = [];
  private readonly hashConcurrency: number;
  private readonly hashQueueMax: number;
  private readonly hashPerIpMax: number;
  /** Test seam: simulate a 0.9.6 directory without keep-alive support. */
  disableKeepAliveForTest = false;
  /** Splices encrypted group connections between a friend and a group's host PC that is not directly reachable. */
  readonly rendezvous: RelayRendezvous;
  /** When each account last checked in (any signed-in request; open apps poll every 15-60 s). Memory only: presence
   *  is never stored, and a restarted directory simply shows everyone offline until their apps check in again. */
  private readonly seen = new Map<string, Map<string, number>>(); // account → session digest → last check-in
  private readonly presenceMs: number;
  constructor(readonly root: string, readonly identity: PeerIdentity, options: AccountServiceOptions = {}) {
    this.presenceMs = Number.isSafeInteger(options.presenceMs) && options.presenceMs! > 0 ? options.presenceMs! : PRESENCE_MS;
    this.maxRateEntries = Number.isSafeInteger(options.maxRateEntries) && options.maxRateEntries! > 0 ? options.maxRateEntries! : MAX_RATE_ENTRIES_PER_CATEGORY;
    const defaultConcurrency = Math.max(4, Math.min(8, availableParallelism()));
    this.hashConcurrency = Number.isSafeInteger(options.hashConcurrency) && options.hashConcurrency! > 0 ? options.hashConcurrency! : defaultConcurrency;
    this.hashQueueMax = Number.isSafeInteger(options.hashQueueMax) && options.hashQueueMax! >= 0 ? options.hashQueueMax! : DEFAULT_HASH_QUEUE_MAX;
    this.hashPerIpMax = Number.isSafeInteger(options.hashPerIpMax) && options.hashPerIpMax! > 0 ? options.hashPerIpMax! : DEFAULT_HASH_PER_IP_MAX;
    this.rendezvous = new RelayRendezvous(options.rendezvous);
  }
  get endpoint() { return this.listener && { host: this.listener.host, port: this.listener.port }; }
  private stmt(sql: string): StatementSync {
    let cached = this.statements.get(sql);
    if (!cached) { cached = this.db!.prepare(sql); this.statements.set(sql, cached); }
    return cached;
  }
  /** Make the decision and the write against the same snapshot, even with a second directory open. */
  private socialWrite<T>(username: string, token: unknown, fp: string, action: () => T): T {
    const db = this.db!;
    db.exec('BEGIN IMMEDIATE');
    try {
      // A second connection could have renamed the account before we acquired the lock.
      if (this.session(token, fp) !== username) throw new Error('Account changed; sign in again');
      const result = action();
      db.exec('COMMIT');
      return result;
    } catch (error) { db.exec('ROLLBACK'); throw error; }
  }
  private maybePruneSeen(now: number): void {
    const interval = Math.min(PRUNE_INTERVAL_MS, this.presenceMs);
    if (now - this.lastSeenPruneAt < interval) return;
    this.lastSeenPruneAt = now;
    for (const [name, sessions] of this.seen) {
      for (const [id, at] of sessions) if (now - at >= this.presenceMs) sessions.delete(id);
      if (!sessions.size) this.seen.delete(name);
    }
  }
  private maybePruneExpired(now: number, force = false): void {
    this.maybePruneSeen(now);
    if (!force && now - this.lastPruneAt < PRUNE_INTERVAL_MS) return;
    this.lastPruneAt = now;
    this.stmt('DELETE FROM requests WHERE expires<=?').run(now);
    this.stmt('DELETE FROM friend_requests WHERE expires<=?').run(now);
  }
  private decHashIp(ip: string): void {
    const count = this.hashingByIp.get(ip);
    if (count === undefined) return;
    if (count <= 1) this.hashingByIp.delete(ip);
    else this.hashingByIp.set(ip, count - 1);
  }
  /** Bounded FIFO scrypt gate: higher parallelism across distinct clients while capping any single IP to 2 slots. */
  private async withHashSlot<T>(ip: string, work: () => Promise<T>): Promise<T> {
    const perIp = this.hashingByIp.get(ip) ?? 0;
    if (perIp >= this.hashPerIpMax) throw new Error('Service is busy; try again shortly');
    if (this.hashing >= this.hashConcurrency) {
      if (this.hashQueue.length >= this.hashQueueMax) throw new Error('Service is busy; try again shortly');
      this.hashingByIp.set(ip, perIp + 1);
      await new Promise<void>((resolve, reject) => {
        this.hashQueue.push({ ip, resolve, reject });
      });
    } else {
      this.hashing++;
      this.hashingByIp.set(ip, perIp + 1);
    }
    try {
      return await work();
    } finally {
      this.decHashIp(ip);
      const next = this.hashQueue.shift();
      if (next) {
        // Transfer active slot directly to the next FIFO waiter so new callers cannot jump ahead.
        next.resolve();
      } else {
        this.hashing--;
      }
    }
  }
  async listen(options: { host?: string; port?: number; proxyProtocolFrom?: string[]; maxConnections?: number; maxHandshakes?: number } = {}): Promise<void> {
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(path.join(this.root, 'accounts.sqlite'));
    await chmod(path.join(this.root, 'accounts.sqlite'), 0o600);
    // WAL + NORMAL sync keeps SQLite writes from stalling the event loop while splicing live group/game traffic.
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA busy_timeout=5000; PRAGMA temp_store=MEMORY; PRAGMA foreign_keys=ON;
      CREATE TABLE IF NOT EXISTS accounts(username TEXT PRIMARY KEY, salt TEXT NOT NULL, hash TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS sessions(digest TEXT PRIMARY KEY, username TEXT NOT NULL REFERENCES accounts(username), fingerprint TEXT NOT NULL, expires INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS sessions_user ON sessions(username);
      CREATE INDEX IF NOT EXISTS sessions_expires ON sessions(expires);
      CREATE TABLE IF NOT EXISTS requests(id TEXT PRIMARY KEY, sender TEXT NOT NULL, recipient TEXT NOT NULL, fingerprint TEXT NOT NULL, code TEXT NOT NULL, expires INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS requests_recipient ON requests(recipient);
      CREATE INDEX IF NOT EXISTS requests_sender_expires ON requests(sender, expires);
      CREATE INDEX IF NOT EXISTS requests_expires ON requests(expires);
      CREATE TABLE IF NOT EXISTS friend_requests(id TEXT PRIMARY KEY, sender TEXT NOT NULL REFERENCES accounts(username), recipient TEXT NOT NULL REFERENCES accounts(username), expires INTEGER NOT NULL, UNIQUE(sender,recipient), CHECK(sender<>recipient));
      CREATE INDEX IF NOT EXISTS friend_requests_recipient ON friend_requests(recipient);
      CREATE INDEX IF NOT EXISTS friend_requests_expires ON friend_requests(expires);
      CREATE TABLE IF NOT EXISTS account_friends(username TEXT NOT NULL REFERENCES accounts(username), friend TEXT NOT NULL REFERENCES accounts(username), since INTEGER NOT NULL, PRIMARY KEY(username,friend), CHECK(username<>friend));
      CREATE INDEX IF NOT EXISTS account_friends_friend ON account_friends(friend);
      -- Protocol 2. No foreign keys on purpose: a directory rolled back to 0.8.x code renames accounts without knowing
      -- these tables, and a foreign key would then refuse that rename. Rows are cleaned up by this code instead.
      CREATE TABLE IF NOT EXISTS profiles(username TEXT PRIMARY KEY, color TEXT, bio TEXT NOT NULL DEFAULT '', photo TEXT, photo_data BLOB, updated INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS group_links(relay TEXT NOT NULL, username TEXT NOT NULL, role TEXT NOT NULL CHECK(role IN ('owner','member')), PRIMARY KEY(relay,username));
      CREATE INDEX IF NOT EXISTS group_links_user ON group_links(username);
      -- An account's permanent ID, and the names it used before: nobody else can take those (Premium plans, backups and
      -- friends would follow the name). Separate tables, because older directory code inserts accounts by position.
      CREATE TABLE IF NOT EXISTS account_ids(username TEXT PRIMARY KEY, id TEXT NOT NULL UNIQUE);
      CREATE TABLE IF NOT EXISTS recovery_codes(account TEXT PRIMARY KEY, digest TEXT NOT NULL, created INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS retired_names(username TEXT PRIMARY KEY, id TEXT NOT NULL, retired INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS retired_names_id ON retired_names(id);
      INSERT OR IGNORE INTO account_ids(username,id) SELECT username,lower(hex(randomblob(16))) FROM accounts;`);
    // The SeedHost version each signed-in PC reports (NULL: an app that never reports, so older than 0.8.2), and the
    // sender's version on each hosting invitation. Added in place to databases from earlier directories.
    for (const table of ['sessions', 'requests']) {
      const columns = this.stmt(`PRAGMA table_info(${table})`).all().map(c => c.name);
      if (!columns.includes('version')) this.db.exec(`ALTER TABLE ${table} ADD COLUMN version TEXT`);
    }
    const maxConnections = options.maxConnections ?? 2048;
    const maxHandshakes = options.maxHandshakes ?? 64;
    try {
      // Any certificate may reach account registration; this is a separate listener with no transfer APIs.
      // Relayed group connections hold two sockets each (plus one control socket per online group host), so the total
      // cap is generous, while sockets that have not finished TLS stay tightly capped against handshake floods.
      this.listener = await listenPeer(this.identity, [], (socket, fp) => { void this.handle(socket, fp); }, { ...options, maxConnections, maxHandshakes, authorizeCertificate: async () => 'trusted' });
    } catch (e) { this.statements.clear(); this.db.close(); this.db = undefined; throw e; }
  }
  /** Taken = in use, or used before by another account. `id` is the account asking, which may take its own name back. */
  private nameTaken(username: string, id?: string): boolean {
    if (this.stmt('SELECT 1 FROM accounts WHERE username=?').get(username)) return true;
    const retired = this.stmt('SELECT id FROM retired_names WHERE username=?').get(username);
    return Boolean(retired) && retired!.id !== id;
  }
  private accountId(username: string): string {
    this.stmt('INSERT OR IGNORE INTO account_ids(username,id) VALUES(?,?)').run(username, randomBytes(16).toString('hex'));
    return this.stmt('SELECT id FROM account_ids WHERE username=?').get(username)!.id as string;
  }
  private limit(category: RateCategory, key: string, max: number) {
    const now = Date.now();
    const currentWindow = Math.floor(now / RATE_WINDOW_MS);
    if (now - this.rateSweepAt >= 15000) {
      this.rateSweepAt = now;
      for (const map of Object.values(this.rateMaps)) {
        for (const [k, v] of map) if (currentWindow - v.window > 1) map.delete(k);
      }
    }
    const map = this.rateMaps[category];
    let entry = map.get(key);
    if (!entry) {
      while (map.size >= this.maxRateEntries) {
        const oldest = map.keys().next().value;
        if (oldest === undefined) break;
        map.delete(oldest);
      }
      entry = { window: currentWindow, count: 0, prev: 0 };
      map.set(key, entry);
    } else {
      // Refresh LRU position so active/hot keys stay at the tail while stale keys evict first.
      map.delete(key);
      map.set(key, entry);
      if (entry.window !== currentWindow) {
        entry.prev = currentWindow - entry.window === 1 ? entry.count : 0;
        entry.count = 0;
        entry.window = currentWindow;
      }
    }
    const elapsed = (now % RATE_WINDOW_MS) / RATE_WINDOW_MS;
    const effective = entry.count + entry.prev * (1 - elapsed);
    if (effective + 1 > max) throw new Error('Too many requests; try again in a minute');
    entry.count++;
  }
  private async handle(socket: TLSSocket, fp: string) {
    let handedOff = false;
    let keepAlive = false;
    let handled = 0;
    const client = peerClientAddress(socket);
    try {
      for (;;) {
        let request: Record<string, unknown>;
        try {
          request = await readFrame(socket, 8192, keepAlive ? KEEPALIVE_IDLE_MS : 5000) as Record<string, unknown>;
        } catch (readErr) {
          // Idle timeout or clean client close between keep-alive requests is normal, not an error.
          if (keepAlive && handled > 0 && isRetryablePeerError(readErr)) return;
          throw readErr;
        }
        if (!request || request.type !== 'account' || request.version !== 1 || typeof request.op !== 'string' || !request.payload || typeof request.payload !== 'object' || Array.isArray(request.payload) || Object.keys(request).sort().join(',') !== 'op,payload,type,version') {
          throw new Error('Invalid account request');
        }
        const payload = request.payload as Record<string, unknown>;
        if (RelayRendezvous.handles(request.op)) {
          // Rendezvous connections have their own rate budgets so busy host PCs / friends never hit the account RPC cap.
          // Enforce per-IP budgets before per-fingerprint budgets so rotating client certificates cannot bypass IP caps.
          if (request.op === 'relay-host') {
            this.limit('ip', 'relay-host-ip:' + client, 120);
            this.limit('relayHost', 'relay-host:' + fp, 60);
          } else if (request.op === 'relay-accept' || request.op === 'relay-standby') {
            this.limit('ip', 'relay-host-io-ip:' + client, 2400);
            this.limit('relayHostIo', 'relay-host-io:' + fp, 1200);
          } else {
            this.limit('ip', 'relay-connect:' + client, 600);
          }
          // The rendezvous owns the socket from here on (a control channel, standby socket, or one end of a splice).
          await this.rendezvous.handle(socket, request.op, payload, fp, client);
          handedOff = true;
          return;
        }
        if (request.op === 'keepalive') {
          this.limit('ip', 'keepalive:' + client, 60);
          if (Object.keys(payload).length !== 0) throw new Error('Invalid account request');
          if (this.disableKeepAliveForTest) throw new Error('Unsupported account operation');
          keepAlive = true;
          socket.setKeepAlive(true, 15000);
          socket.setNoDelay(true);
          await writeFrame(socket, { type: 'account-result', data: { keepalive: true, idleMs: KEEPALIVE_IDLE_MS } });
          continue;
        }
        this.limit('ip', 'request:' + client, 120);
        let photo: Buffer | undefined;
        let opError: unknown;
        let data: unknown;
        try {
          if (request.op === 'profile-photo-set') photo = await this.receivePhoto(socket, payload, fp);
          data = await this.perform(request.op, payload, fp, client, photo);
        } catch (err) {
          opError = err;
        }
        handled++;
        if (opError !== undefined) {
          await writeFrame(socket, { type: 'account-error', message: opError instanceof Error ? opError.message.slice(0, 200) : 'Account operation failed' });
          // Protocol/photo errors close the socket; application-level errors keep a negotiated keep-alive socket open.
          if (!keepAlive || request.op === 'profile-photo-set' || handled >= MAX_KEEPALIVE_REQUESTS) return;
          continue;
        }
        await writeFrame(socket, { type: 'account-result', data });
        if (!keepAlive || handled >= MAX_KEEPALIVE_REQUESTS) return;
      }
    } catch (e) {
      await writeFrame(socket, { type: 'account-error', message: e instanceof Error ? e.message.slice(0, 200) : 'Account operation failed' }).catch(() => {});
    } finally { if (!handedOff) socket.destroy(); }
  }
  /** A photo upload is two frames: the signed-in request, then the bytes. Nothing is read until the session is proven,
   *  and the bytes must be exactly the declared size; their type and dimensions are then checked from the bytes alone. */
  private async receivePhoto(socket:TLSSocket,p:Record<string,unknown>,fp:string):Promise<Buffer> {
    if(Object.keys(p).sort().join(',')!=='size,token'||!Number.isSafeInteger(p.size)||(p.size as number)<1)throw new Error('Invalid account request');
    const username=this.session(p.token,fp);
    if((p.size as number)>MAX_PROFILE_PHOTO_BYTES)throw new Error('The photo must be 128 KB or smaller');
    this.limit('account','profile:'+username,30);
    await writeFrame(socket,{type:'account-ready'});
    const frame=await readFrame(socket,Math.ceil(MAX_PROFILE_PHOTO_BYTES/3)*4+64,10000) as Record<string,unknown>;
    if(!frame||frame.type!=='account-photo'||Object.keys(frame).sort().join(',')!=='data,type'||typeof frame.data!=='string'||frame.data.length%4||!/^[A-Za-z0-9+/]*={0,2}$/.test(frame.data))throw new Error('The photo must be a valid PNG or WebP image');
    const bytes=Buffer.from(frame.data,'base64');
    if(bytes.length!==p.size)throw new Error('The photo did not arrive at its declared size; try again');
    return bytes;
  }
  /** Who may see an account's profile look: its owner, friends, someone it has a pending friend request out to, either
   *  side of a pending hosting invitation, and the accounts its owner invited to the same hosting group. */
  private canSee(viewer:string,target:string):boolean {
    if(viewer===target)return true;
    const now=Date.now();
    return Boolean(this.stmt(`SELECT 1 WHERE EXISTS(SELECT 1 FROM account_friends WHERE username=? AND friend=?)
      OR EXISTS(SELECT 1 FROM friend_requests WHERE sender=? AND recipient=? AND expires>?)
      OR EXISTS(SELECT 1 FROM requests WHERE ((sender=? AND recipient=?) OR (sender=? AND recipient=?)) AND expires>?)
      OR EXISTS(SELECT 1 FROM group_links a JOIN group_links b ON a.relay=b.relay WHERE a.username=? AND b.username=?)`)
      .get(viewer,target,target,viewer,now,viewer,target,target,viewer,now,viewer,target));
  }
  private profileRow(username:string) {
    const row=this.stmt('SELECT color,bio,photo FROM profiles WHERE username=?').get(username);
    return {username,color:(row?.color as string|null)??null,bio:(row?.bio as string)??'',photo:(row?.photo as string|null)??null};
  }
  private saveProfile(username:string,change:{color:string|null;bio:string}|{photo:string|null;photoData:Buffer|null}) {
    // Look and photo are independent edits. Never write a stale copy of fields the caller didn't change.
    if ('photo' in change) {
      this.stmt(`INSERT INTO profiles(username,photo,photo_data,updated) VALUES(?,?,?,?)
        ON CONFLICT(username) DO UPDATE SET photo=excluded.photo,photo_data=excluded.photo_data,updated=excluded.updated`)
        .run(username,change.photo,change.photoData,Date.now());
    } else {
      this.stmt(`INSERT INTO profiles(username,color,bio,updated) VALUES(?,?,?,?)
        ON CONFLICT(username) DO UPDATE SET color=excluded.color,bio=excluded.bio,updated=excluded.updated`)
        .run(username,change.color,change.bio,Date.now());
    }
  }
  /** A session for this PC. Up to 8 PCs stay signed in; one more signs out the PC that signed in longest ago (which may be gone for good). */
  private signIn(username:string,fp:string):{username:string;token:string;expiresAt:number} {
    this.stmt('DELETE FROM sessions WHERE expires<=?').run(Date.now());
    this.stmt('DELETE FROM sessions WHERE username=? AND fingerprint=?').run(username,fp);
    this.stmt('DELETE FROM sessions WHERE username=? AND digest NOT IN (SELECT digest FROM sessions WHERE username=? ORDER BY expires DESC,rowid DESC LIMIT 7)').run(username,username);
    const token=randomBytes(32).toString('hex'), expiresAt=Date.now()+30*DAY;
    this.stmt('INSERT INTO sessions(digest,username,fingerprint,expires) VALUES(?,?,?,?)').run(digest(token),username,fp,expiresAt);
    return {username,token,expiresAt};
  }
  private session(token:unknown,fp:string):string {
    if(typeof token!=='string'||!fingerprintOK(token))throw new Error('Sign in again');
    const now=Date.now(),id=digest(token);
    const row=this.stmt('SELECT username FROM sessions WHERE digest=? AND fingerprint=? AND expires>?').get(id,fp,now);
    if(!row)throw new Error('Sign in again');
    const username=row.username as string;
    let sessions=this.seen.get(username);
    if(!sessions)this.seen.set(username,sessions=new Map());
    sessions.set(id,now);
    this.maybePruneSeen(now);
    return username;
  }
  private async perform(op:string,p:Record<string,unknown>,fp:string,ip:string,photo?:Buffer):Promise<unknown> {
    const db=this.db!;
    // Asked before signing in, so an app can tell what this directory supports. 0.8.x directories answer
    // "Sign in again" here, which the app reads as protocol 1.
    if(op==='capabilities') {
      if(Object.keys(p).length)throw new Error('Invalid account request');
      return {protocol:ACCOUNT_CAPABILITIES.protocol,features:[...ACCOUNT_CAPABILITIES.features]};
    }
    if(op==='register'||op==='login') {
      if(Object.keys(p).sort().join(',')!=='password,username')throw new Error('Invalid account request');
      this.limit('ip','auth:'+ip,10);
      const username=accountUsername(p.username);
      // Account-scoped attempt budget: unlike the per-IP cap, this binds even when guesses come from many source addresses.
      if(op==='login')this.limit('account','auth-account:'+username,10);
      const secret=op==='login'?accountSignInPassword(p.password):accountPassword(p.password);
      if(op==='register' && this.nameTaken(username))throw new Error('That username is taken');
      if(op==='register' && Number(this.stmt('SELECT COUNT(*) AS n FROM accounts').get()!.n)>=100000)throw new Error('Service is full');
      const { row, salt, hashed } = await this.withHashSlot(ip, async () => {
        if (!this.db) throw new Error('Service is busy; try again shortly');
        const currentRow = this.stmt('SELECT salt,hash FROM accounts WHERE username=?').get(username);
        const currentSalt = currentRow?.salt as string || randomBytes(32).toString('hex');
        const derived = await hashPassword(secret, currentSalt);
        return { row: currentRow, salt: currentSalt, hashed: derived };
      });
      if (!this.db) throw new Error('Service is busy; try again shortly');
      if(op==='login'&&(!row||!timingSafeEqual(hashed,Buffer.from(row.hash as string,'hex'))))throw new Error('Username or password is incorrect');
      // Reserve a name or replace existing sessions only if the new session also commits.
      db.exec('BEGIN IMMEDIATE');
      try {
        if(op==='login') {
          const current=this.stmt('SELECT salt,hash FROM accounts WHERE username=?').get(username);
          if(!current||current.salt!==row?.salt||current.hash!==row?.hash)throw new Error('Account changed; sign in again');
        } else {
          // Recheck after asynchronous hashing: concurrent registrations cannot steal or overwrite a name.
          if(this.nameTaken(username))throw new Error('That username is taken');
          this.stmt('INSERT INTO accounts VALUES(?,?,?)').run(username,salt,hashed.toString('hex'));
          this.stmt('INSERT OR REPLACE INTO account_ids(username,id) VALUES(?,?)').run(username,randomBytes(16).toString('hex'));
        }
        const session=this.signIn(username,fp);
        db.exec('COMMIT');
        return session;
      } catch(e) {db.exec('ROLLBACK');throw e;}
    }
    if(op==='recover') {
      if(Object.keys(p).sort().join(',')!=='code,password,username')throw new Error('Invalid account request');
      this.limit('ip','auth:'+ip,10);
      const username=accountUsername(p.username),code=digest(accountRecoveryCode(p.code)),secret=accountPassword(p.password);
      this.limit('account','auth-account:'+username,10);
      const salt=randomBytes(32).toString('hex'),hashed=await this.withHashSlot(ip,()=>hashPassword(secret,salt));
      if (!this.db) throw new Error('Service is busy; try again shortly');
      db.exec('BEGIN IMMEDIATE');
      try {
        const row=this.stmt('SELECT r.account,r.digest FROM recovery_codes r JOIN account_ids i ON i.id=r.account JOIN accounts a ON a.username=i.username WHERE a.username=?').get(username);
        // The same answer for a wrong name, a wrong code and an account without a code.
        if(!row||!timingSafeEqual(Buffer.from(row.digest as string,'hex'),Buffer.from(code,'hex')))throw new Error('Username or recovery code is incorrect');
        this.stmt('DELETE FROM recovery_codes WHERE account=?').run(row.account as string);
        this.stmt('UPDATE accounts SET salt=?,hash=? WHERE username=?').run(salt,hashed.toString('hex'),username);
        this.stmt('DELETE FROM sessions WHERE username=?').run(username);
        const session=this.signIn(username,fp);
        db.exec('COMMIT');
        return session;
      } catch(e) {db.exec('ROLLBACK');throw e;}
    }
    if(op==='redeem-service-ticket') {
      // Called by a SeedHost service (Premium), not by the app: proves which account a ticket was minted for. Single use.
      if(Object.keys(p).sort().join(',')!=='audience,ticket')throw new Error('Invalid account request');
      const key=typeof p.ticket==='string'&&/^[a-f0-9]{64}$/.test(p.ticket)?digest(p.ticket):'';
      const ticket=key?this.tickets.get(key):undefined;
      if(key)this.tickets.delete(key);
      if(!ticket||ticket.audience!==p.audience||ticket.expires<=Date.now()||!this.stmt('SELECT 1 FROM accounts WHERE username=?').get(ticket.username))throw new Error('Ticket is invalid or expired');
      const account=this.accountId(ticket.username);
      const previous=this.stmt('SELECT username FROM retired_names WHERE id=? ORDER BY retired DESC LIMIT 20').all(account).map(r=>r.username as string);
      return {username:ticket.username,account,previous};
    }
    const username=this.session(p.token,fp);
    if(op==='recovery-code') {
      // A new code replaces the last one. Only its digest is kept, so nobody can read it back later.
      if(Object.keys(p).sort().join(',')!=='password,token')throw new Error('Invalid account request');
      this.limit('ip','auth:'+ip,10);
      this.limit('account','auth-account:'+username,10);
      const secret=accountSignInPassword(p.password);
      const row=this.stmt('SELECT salt,hash FROM accounts WHERE username=?').get(username)!;
      const hashed=await this.withHashSlot(ip,()=>hashPassword(secret,row.salt as string));
      if (!this.db) throw new Error('Service is busy; try again shortly');
      if(!timingSafeEqual(hashed,Buffer.from(row.hash as string,'hex')))throw new Error('Current password is incorrect');
      const current=this.session(p.token,fp),now=this.stmt('SELECT hash FROM accounts WHERE username=?').get(current);
      if(now?.hash!==row.hash)throw new Error('Account changed; sign in again');
      const code=newRecoveryCode();
      this.stmt('INSERT OR REPLACE INTO recovery_codes(account,digest,created) VALUES(?,?,?)').run(this.accountId(current),digest(accountRecoveryCode(code)),Date.now());
      return {code};
    }
    if(op==='service-ticket') {
      // Lets the signed-in app open a SeedHost service as this account without sending the password anywhere else.
      if(Object.keys(p).sort().join(',')!=='audience,token'||typeof p.audience!=='string'||!TICKET_AUDIENCES.has(p.audience))throw new Error('Invalid account request');
      this.limit('account','ticket:'+username,30);
      const now=Date.now();
      for(const [k,v] of this.tickets)if(v.expires<=now)this.tickets.delete(k);
      if(this.tickets.size>=MAX_TICKETS)throw new Error('Service is busy; try again shortly');
      const ticket=randomBytes(32).toString('hex'), expiresAt=now+TICKET_TTL_MS;
      this.tickets.set(digest(ticket),{username,audience:p.audience,expires:expiresAt});
      return {ticket,expiresAt};
    }
    if(['friend-send','friend-accept','friend-decline','friend-remove'].includes(op))this.limit('account','social:'+username,30);
    if(op==='friend-list') {
      if(Object.keys(p).join(',')!=='token')throw new Error('Invalid account request');
      return {friends:this.stmt('SELECT friend AS username,since FROM account_friends WHERE username=? ORDER BY friend').all(username)};
    }
    if(op==='friend-presence') {
      // Only this account's own friends, and only whether their app checked in recently: nothing else about them.
      if(Object.keys(p).join(',')!=='token')throw new Error('Invalid account request');
      // A sign-out (even through another directory instance) ends that PC's presence, not another PC's.
      const now=Date.now(),online=new Set<string>();
      const rows=this.stmt(`SELECT f.friend,s.digest FROM account_friends f JOIN sessions s ON s.username=f.friend
        WHERE f.username=? AND s.expires>? ORDER BY f.friend`).all(username,now);
      for(const row of rows) {
        const name=row.friend as string,at=this.seen.get(name)?.get(row.digest as string);
        if(at!==undefined && now-at<this.presenceMs)online.add(name);
      }
      return {online:[...online]};
    }
    if(op==='friend-inbox') {
      if(Object.keys(p).join(',')!=='token')throw new Error('Invalid account request');
      const now=Date.now();
      return {requests:this.stmt('SELECT id,sender AS "from",expires AS expiresAt FROM friend_requests WHERE recipient=? AND expires>? ORDER BY expires,id').all(username,now),
        sent:this.stmt('SELECT id,recipient AS username,expires AS expiresAt FROM friend_requests WHERE sender=? AND expires>? ORDER BY expires,id').all(username,now)};
    }
    if(op==='friend-send') {
      if(Object.keys(p).sort().join(',')!=='token,username')throw new Error('Invalid account request');
      const recipient=accountUsername(p.username);
      if(recipient===username)throw new Error('You cannot add yourself');
      return this.socialWrite(username, p.token, fp, () => {
        if(!this.stmt('SELECT 1 FROM accounts WHERE username=?').get(recipient))throw new Error('That username does not exist');
        this.stmt('DELETE FROM friend_requests WHERE expires<=?').run(Date.now());
        if(this.stmt('SELECT 1 FROM account_friends WHERE username=? AND friend=?').get(username,recipient))throw new Error('Already friends');
        // Mutual intent: they already asked you, so sending back is acceptance. One atomic step, no second click.
        const reverse=this.stmt('SELECT id FROM friend_requests WHERE sender=? AND recipient=?').get(recipient,username);
        if(reverse) {
          for(const name of [username,recipient])if(Number(this.stmt('SELECT COUNT(*) AS n FROM account_friends WHERE username=?').get(name)!.n)>=1000)throw new Error('Too many friends');
          const since=Date.now();
          this.stmt('INSERT INTO account_friends VALUES(?,?,?)').run(username,recipient,since);
          this.stmt('INSERT INTO account_friends VALUES(?,?,?)').run(recipient,username,since);
          this.stmt('DELETE FROM friend_requests WHERE id=?').run(reverse.id as string);
          return {added:true,username:recipient};
        }
        if(this.stmt('SELECT 1 FROM friend_requests WHERE sender=? AND recipient=?').get(username,recipient))throw new Error('A friend request is already waiting');
        if(Number(this.stmt('SELECT COUNT(*) AS n FROM friend_requests WHERE sender=?').get(username)!.n)>=30 || Number(this.stmt('SELECT COUNT(*) AS n FROM friend_requests WHERE recipient=?').get(recipient)!.n)>=100)throw new Error('Too many pending friend requests');
        const id=randomUUID();this.stmt('INSERT INTO friend_requests VALUES(?,?,?,?)').run(id,username,recipient,Date.now()+30*DAY);
        return {sent:true,username:recipient,id};
      });
    }
    if(op==='friend-accept'||op==='friend-decline') {
      if(Object.keys(p).sort().join(',')!=='id,token'||typeof p.id!=='string'||! /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(p.id))throw new Error('Invalid friend request');
      db.exec('BEGIN IMMEDIATE');
      try {
        const r=this.stmt('SELECT sender FROM friend_requests WHERE id=? AND recipient=? AND expires>?').get(p.id,username,Date.now());
        if(!r)throw new Error('Friend request not found');
        const sender=r.sender as string;
        if(op==='friend-accept') {
          for(const name of [username,sender])if(Number(this.stmt('SELECT COUNT(*) AS n FROM account_friends WHERE username=?').get(name)!.n)>=1000)throw new Error('Too many friends');
          const since=Date.now();
          this.stmt('INSERT INTO account_friends VALUES(?,?,?)').run(username,sender,since);
          this.stmt('INSERT INTO account_friends VALUES(?,?,?)').run(sender,username,since);
        }
        this.stmt('DELETE FROM friend_requests WHERE id=?').run(p.id);db.exec('COMMIT');
        return op==='friend-accept'?{added:true,username:r.sender}:{declined:true,id:p.id};
      }catch(e){db.exec('ROLLBACK');throw e;}
    }
    if(op==='friend-remove') {
      if(Object.keys(p).sort().join(',')!=='token,username')throw new Error('Invalid account request');
      const friend=accountUsername(p.username);
      db.exec('BEGIN IMMEDIATE');
      try {
        if(!this.stmt('SELECT 1 FROM account_friends WHERE username=? AND friend=?').get(username,friend))throw new Error('Friend not found');
        this.stmt('DELETE FROM account_friends WHERE (username=? AND friend=?) OR (username=? AND friend=?)').run(username,friend,friend,username);
        // A removed friend must not keep a live hosting invitation (or friend request) addressed to or from you.
        this.stmt('DELETE FROM requests WHERE (sender=? AND recipient=?) OR (sender=? AND recipient=?)').run(username,friend,friend,username);
        this.stmt('DELETE FROM friend_requests WHERE (sender=? AND recipient=?) OR (sender=? AND recipient=?)').run(username,friend,friend,username);
        db.exec('COMMIT');return {removed:true,username:friend};
      }catch(e){db.exec('ROLLBACK');throw e;}
    }
    if(op==='update-profile') {
      const keys=Object.keys(p).sort().join(',');
      if(keys!=='currentPassword,token,username'&&keys!=='currentPassword,newPassword,token,username')throw new Error('Invalid account request');
      this.limit('ip','auth:'+ip,10);
      this.limit('account','auth-profile:'+username,10);
      const nextUsername=accountUsername(p.username), secret=accountSignInPassword(p.currentPassword);
      const newSecret=keys.includes('newPassword')?accountPassword(p.newPassword):undefined;
      // Hold one hashing slot across both derivations.
      const { row, salt, hash } = await this.withHashSlot(ip, async () => {
        if (!this.db) throw new Error('Service is busy; try again shortly');
        const currentRow = this.stmt('SELECT salt,hash FROM accounts WHERE username=?').get(username);
        if (!currentRow) throw new Error('Account changed; sign in again');
        let nextSalt = currentRow.salt as string, nextHash = currentRow.hash as string;
        const hashed = await hashPassword(secret, nextSalt);
        if (!timingSafeEqual(hashed, Buffer.from(nextHash, 'hex'))) throw new Error('Current password is incorrect');
        if (newSecret !== undefined) {
          nextSalt = randomBytes(32).toString('hex');
          nextHash = (await hashPassword(newSecret, nextSalt)).toString('hex');
        }
        return { row: currentRow, salt: nextSalt, hash: nextHash };
      });
      if (!this.db) throw new Error('Service is busy; try again shortly');
      db.exec('BEGIN IMMEDIATE');
      try {
        if(this.session(p.token,fp)!==username)throw new Error('Account changed; sign in again');
        const current=this.stmt('SELECT salt,hash FROM accounts WHERE username=?').get(username);
        if(!current||current.salt!==row.salt||current.hash!==row.hash)throw new Error('Account changed; sign in again');
        if(nextUsername!==username) {
          const id=this.accountId(username);
          if(this.nameTaken(nextUsername,id))throw new Error('That username is taken');
          // Insert before moving the session foreign keys; the original credentials and device bindings remain intact.
          this.stmt('INSERT INTO accounts VALUES(?,?,?)').run(nextUsername,row.salt as string,row.hash as string);
          this.stmt('UPDATE sessions SET username=? WHERE username=?').run(nextUsername,username);
          this.stmt('UPDATE requests SET sender=? WHERE sender=?').run(nextUsername,username);
          this.stmt('UPDATE requests SET recipient=? WHERE recipient=?').run(nextUsername,username);
          this.stmt('UPDATE friend_requests SET sender=? WHERE sender=?').run(nextUsername,username);
          this.stmt('UPDATE friend_requests SET recipient=? WHERE recipient=?').run(nextUsername,username);
          this.stmt('UPDATE account_friends SET username=? WHERE username=?').run(nextUsername,username);
          this.stmt('UPDATE account_friends SET friend=? WHERE friend=?').run(nextUsername,username);
          // The look travels with the account; a stale row left under the new name (a rename made by older code) yields.
          this.stmt('DELETE FROM profiles WHERE username=?').run(nextUsername);
          this.stmt('UPDATE profiles SET username=? WHERE username=?').run(nextUsername,username);
          this.stmt('DELETE FROM group_links WHERE username=?').run(nextUsername);
          this.stmt('UPDATE group_links SET username=? WHERE username=?').run(nextUsername,username);
          this.stmt('DELETE FROM accounts WHERE username=?').run(username);
          this.stmt('DELETE FROM account_ids WHERE username IN (?,?)').run(username,nextUsername);
          this.stmt('INSERT INTO account_ids(username,id) VALUES(?,?)').run(nextUsername,id);
          this.stmt('DELETE FROM retired_names WHERE username=?').run(nextUsername);
          this.stmt('INSERT OR REPLACE INTO retired_names(username,id,retired) VALUES(?,?,?)').run(username,id,Date.now());
        }
        if(newSecret!==undefined) {
          this.stmt('UPDATE accounts SET salt=?,hash=? WHERE username=?').run(salt,hash,nextUsername);
          this.stmt('DELETE FROM sessions WHERE username=? AND digest<>?').run(nextUsername,digest(p.token as string));
        }
        db.exec('COMMIT');
      } catch(e) {db.exec('ROLLBACK');throw e;}
      if (nextUsername !== username) {
        const sessions = this.seen.get(username);
        this.seen.delete(username);
        if (sessions) this.seen.set(nextUsername, sessions);
      }
      return {username:nextUsername};
    }
    if(op==='profile-get') {
      if(Object.keys(p).sort().join(',')!=='token,usernames'||!Array.isArray(p.usernames)||!p.usernames.length||p.usernames.length>MAX_PROFILE_BATCH)throw new Error('Invalid account request');
      const names=[...new Set(p.usernames.map(name=>accountUsername(name)))];
      const now=Date.now();
      const placeholders=names.map(()=>'?').join(',');
      // Resolve existence, visibility and profile fields in one batched SQLite query (cached per batch size <= 100).
      const rows=this.stmt(`SELECT a.username,p.color,p.bio,p.photo FROM accounts a
        LEFT JOIN profiles p ON p.username=a.username
        WHERE a.username IN (${placeholders})
          AND (a.username=?
            OR EXISTS(SELECT 1 FROM account_friends WHERE username=? AND friend=a.username)
            OR EXISTS(SELECT 1 FROM friend_requests WHERE sender=a.username AND recipient=? AND expires>?)
            OR EXISTS(SELECT 1 FROM requests WHERE ((sender=? AND recipient=a.username) OR (sender=a.username AND recipient=?)) AND expires>?)
            OR EXISTS(SELECT 1 FROM group_links g1 JOIN group_links g2 ON g1.relay=g2.relay WHERE g1.username=? AND g2.username=a.username))`)
        .all(...names,username,username,username,now,username,username,now,username);
      const byName=new Map<string,{username:string;color:string|null;bio:string;photo:string|null}>();
      for(const row of rows) {
        const uname=row.username as string;
        byName.set(uname,{username:uname,color:(row.color as string|null)??null,bio:(row.bio as string|null)??'',photo:(row.photo as string|null)??null});
      }
      // Strangers get nothing back for a name, exactly as for one that does not exist.
      const profiles=names.map(name=>byName.get(name)).filter((row):row is NonNullable<typeof row>=>row!==undefined);
      return {profiles};
    }
    if(op==='profile-set') {
      if(Object.keys(p).sort().join(',')!=='bio,color,token')throw new Error('Invalid account request');
      this.limit('account','profile:'+username,30);
      const color=profileColor(p.color),bio=profileBio(p.bio);
      return this.socialWrite(username, p.token, fp, () => {
        this.saveProfile(username,{color,bio});
        return this.profileRow(username);
      });
    }
    if(op==='profile-photo-set') {
      if(!photo)throw new Error('Invalid account request');
      validateProfilePhoto(photo);
      const hash=createHash('sha256').update(photo).digest('hex');
      return this.socialWrite(username, p.token, fp, () => {
        this.saveProfile(username,{photo:hash,photoData:photo});
        return {photo:hash};
      });
    }
    if(op==='profile-photo-remove') {
      if(Object.keys(p).join(',')!=='token')throw new Error('Invalid account request');
      this.limit('account','profile:'+username,30);
      return this.socialWrite(username, p.token, fp, () => {
        this.saveProfile(username,{photo:null,photoData:null});
        return {photo:null};
      });
    }
    if(op==='profile-photo') {
      if(Object.keys(p).sort().join(',')!=='token,username')throw new Error('Invalid account request');
      const target=accountUsername(p.username);
      const row=this.canSee(username,target)?this.stmt('SELECT photo,photo_data FROM profiles WHERE username=? AND photo IS NOT NULL').get(target):undefined;
      if(!row||!row.photo_data)throw new Error('Profile photo not found');
      return {username:target,photo:row.photo,data:Buffer.from(row.photo_data as Uint8Array).toString('base64')};
    }
    if(op==='me') {if(Object.keys(p).join(',')!=='token')throw new Error('Invalid account request');return {username};}
    if(op==='client-version') {
      // Which SeedHost this signed-in PC runs, so a friend inviting it (or invited by it) can be told it is too old.
      if(Object.keys(p).sort().join(',')!=='token,version'||!validAppVersion(p.version))throw new Error('Invalid account request');
      this.stmt('UPDATE sessions SET version=? WHERE digest=? AND fingerprint=?').run(p.version,digest(p.token as string),fp);
      return {version:p.version};
    }
    if(op==='logout') {if(Object.keys(p).join(',')!=='token')throw new Error('Invalid account request');this.stmt('DELETE FROM sessions WHERE digest=?').run(digest(p.token as string));return {signedOut:true};}
    if(op==='lookup') {
      if(Object.keys(p).sort().join(',')!=='token,username')throw new Error('Invalid account request');
      const recipient=accountUsername(p.username);
      if(recipient===username)throw new Error('You cannot invite yourself');
      // Hosting invitations carry a relay address the recipient may trust and join: strangers never get one.
      if(!this.stmt('SELECT 1 FROM account_friends WHERE username=? AND friend=?').get(username,recipient))throw new Error('Add this person as a friend before inviting them');
      const rows=this.stmt('SELECT fingerprint,version FROM sessions WHERE username=? AND expires>? ORDER BY expires DESC').all(recipient,Date.now());
      const devices:string[]=[],versions:(string|null)[]=[];
      for(const r of rows)if(!devices.includes(r.fingerprint as string)){devices.push(r.fingerprint as string);versions.push(validAppVersion(r.version)?r.version:null);}
      if(!devices.length)throw new Error('That username is not available; ask your friend to sign in');
      // versions[i] is the SeedHost version devices[i] reported, or null when that PC's app never reports one.
      return {username:recipient,devices,versions};
    }
    const now=Date.now();
    this.maybePruneExpired(now);
    if(op==='send') {
      if(Object.keys(p).sort().join(',')!=='code,fingerprint,token,username' || !fingerprintOK(p.fingerprint) || typeof p.code!=='string' || p.code.length>1500)throw new Error('Invalid friend request');
      const recipient=accountUsername(p.username);
      if(recipient===username)throw new Error('You cannot invite yourself');
      const {code,fingerprint}=p;
      return this.socialWrite(username, p.token, fp, () => {
        const now=Date.now();
        if(!this.stmt('SELECT 1 FROM account_friends WHERE username=? AND friend=?').get(username,recipient))throw new Error('Add this person as a friend before inviting them');
        if(!this.stmt('SELECT 1 FROM sessions WHERE username=? AND fingerprint=? AND expires>?').get(recipient,fingerprint,now))throw new Error('Friend must sign in on that PC first');
        const invite=decodeInvite(code), expires=invite.expiresAt*1000;
        if(expires<=now || expires>now+31*DAY)throw new Error('Invalid invitation expiry');
        // Scope replacement to this sender, recipient device AND hosting group.
        // Fresh IDs fence stale inbox views; exact delivery retries preserve the ID.
        const pending=this.stmt('SELECT id,code FROM requests WHERE sender=? AND recipient=? AND fingerprint=? AND expires>?').all(username,recipient,fingerprint,now);
        const sameGroup=pending.find(row=>{try{return decodeInvite(row.code as string).relayFingerprint===invite.relayFingerprint}catch{return false}});
        if(sameGroup?.code===code)return {id:sameGroup.id};
        if(!sameGroup&&(Number(this.stmt('SELECT COUNT(*) AS n FROM requests WHERE sender=? AND expires>?').get(username,now)!.n)>=30 || Number(this.stmt('SELECT COUNT(*) AS n FROM requests WHERE recipient=? AND expires>?').get(recipient,now)!.n)>=100))throw new Error('Too many pending invitations');
        const id=randomUUID();
        if(sameGroup)this.stmt('DELETE FROM requests WHERE id=?').run(sameGroup.id as string);
        const sender=this.stmt('SELECT version FROM sessions WHERE digest=? AND fingerprint=?').get(digest(p.token as string),fp);
        this.stmt('INSERT INTO requests(id,sender,recipient,fingerprint,code,expires,version) VALUES(?,?,?,?,?,?,?)').run(id,username,recipient,fingerprint,code,expires,validAppVersion(sender?.version)?sender!.version as string:null);
        this.linkGroup(invite.relayFingerprint,username,recipient);
        return {id};
      });
    }
    if(op==='retract') {
      // A disbanded or replaced group can never admit anyone again: its owner withdraws the invitations already
      // delivered for it. Sender-scoped: only the signed-in account's own requests for that exact group are removed,
      // for every recipient; nobody can withdraw another sender's invitation or one they received.
      if(Object.keys(p).sort().join(',')!=='relayFingerprint,token'||!fingerprintOK(p.relayFingerprint))throw new Error('Invalid account request');
      this.limit('account','retract:'+username,30);
      const relay=p.relayFingerprint;
      return this.socialWrite(username, p.token, fp, () => {
        const ids=this.stmt('SELECT id,code FROM requests WHERE sender=? AND expires>?').all(username,Date.now())
          .filter(row=>{try{return decodeInvite(row.code as string).relayFingerprint===relay}catch{return false}}).map(row=>row.id as string);
        for(const id of ids)this.stmt('DELETE FROM requests WHERE id=? AND sender=?').run(id,username);
        // A closed group links nobody any more; only its owner can close it here.
        if(this.stmt('SELECT 1 FROM group_links WHERE relay=? AND username=? AND role=?').get(relay,username,'owner'))this.stmt('DELETE FROM group_links WHERE relay=?').run(relay);
        return {retracted:ids.length};
      });
    }
    if(op==='sent') {
      if(Object.keys(p).join(',')!=='token')throw new Error('Invalid account request');
      return {ids:this.stmt('SELECT id FROM requests WHERE sender=? AND expires>?').all(username,now).map(r=>r.id)};
    }
    if(op==='inbox') {
      if(Object.keys(p).join(',')!=='token')throw new Error('Invalid account request');
      // Newest first: an invitation for a group the sender has since replaced must not be the one on top.
      // Expiry has one-second precision; break ties by insertion rather than a random invitation ID.
      const requests=this.stmt('SELECT id,sender AS "from",code,expires AS expiresAt,version AS fromVersion FROM requests WHERE recipient=? AND fingerprint=? AND expires>? ORDER BY expires DESC,rowid DESC').all(username,fp,now);
      return {requests};
    }
    if(op==='request'||op==='dismiss') {
      if(Object.keys(p).sort().join(',')!=='id,token' || typeof p.id!=='string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(p.id))throw new Error('Invalid friend request');
      const row=this.stmt('SELECT id,sender AS "from",code,expires AS expiresAt,version AS fromVersion FROM requests WHERE id=? AND recipient=? AND fingerprint=? AND expires>?').get(p.id,username,fp,now);
      if(!row)throw new Error('Invitation not found');
      if(op==='dismiss'){this.stmt('DELETE FROM requests WHERE id=?').run(p.id);return {dismissed:true};}
      return row;
    }
    throw new Error('Unsupported account operation');
  }
  /** Group members see each other's look. The first account to invite anyone to a group owns its links; an invitation
   *  another account makes for the same group (or a forged one) delivers normally but links nobody. */
  private linkGroup(relay:string,sender:string,recipient:string) {
    const owner=this.stmt('SELECT username FROM group_links WHERE relay=? AND role=?').get(relay,'owner');
    if(owner&&owner.username!==sender)return;
    if(Number(this.stmt('SELECT COUNT(*) AS n FROM group_links WHERE relay=?').get(relay)!.n)>=100)return;
    if(!owner)this.stmt('INSERT OR IGNORE INTO group_links VALUES(?,?,?)').run(relay,sender,'owner');
    this.stmt('INSERT OR IGNORE INTO group_links VALUES(?,?,?)').run(relay,recipient,'member');
  }
  async close() {
    while (this.hashQueue.length) {
      const waiter = this.hashQueue.shift()!;
      this.decHashIp(waiter.ip);
      waiter.reject(new Error('Service is busy; try again shortly'));
    }
    this.rendezvous.close();
    if(this.listener){await this.listener.close();this.listener=undefined;}
    this.seen.clear();
    this.statements.clear();
    if(this.db){
      try{this.db.exec('PRAGMA wal_checkpoint(TRUNCATE);');}catch{/* best-effort clean checkpoint */}
      this.db.close();
      this.db=undefined;
    }
  }
}

// Only this typed error proves a complete, authenticated service error frame was received.
export class AccountOperationError extends Error {}

interface PooledAccountSocket {
  socket: TLSSocket;
  used: number;
  idleTimer?: NodeJS.Timeout;
  onClose?: () => void;
}
const MAX_ACCOUNT_POOL = 4;
const CLIENT_KEEPALIVE_IDLE_MS = 25000;
const CLIENT_KEEPALIVE_RECHECK_MS = 10 * 60_000;

export class AccountClient {
  readonly endpoint: AccountEndpoint;
  private readonly idle: PooledAccountSocket[] = [];
  private keepAlive: { supported: boolean; at: number } | undefined;
  private closed = false;
  constructor(private readonly identity: PeerIdentity, endpoint: AccountEndpoint) { this.endpoint = accountEndpoint(endpoint); }

  private dropEntry(entry: PooledAccountSocket): void {
    if (entry.idleTimer) { clearTimeout(entry.idleTimer); entry.idleTimer = undefined; }
    if (entry.onClose) { entry.socket.off('close', entry.onClose); entry.onClose = undefined; }
    const idx = this.idle.indexOf(entry);
    if (idx !== -1) this.idle.splice(idx, 1);
  }

  private park(entry: PooledAccountSocket): void {
    if (this.closed || entry.socket.destroyed || !entry.socket.writable || entry.socket.readableEnded || entry.socket.writableEnded || entry.used >= MAX_KEEPALIVE_REQUESTS - 1 || this.idle.length >= MAX_ACCOUNT_POOL) {
      entry.socket.destroy();
      return;
    }
    entry.onClose = () => { this.dropEntry(entry); };
    entry.socket.once('close', entry.onClose);
    entry.idleTimer = setTimeout(() => { this.dropEntry(entry); entry.socket.destroy(); }, CLIENT_KEEPALIVE_IDLE_MS);
    entry.idleTimer.unref?.();
    entry.socket.unref?.();
    this.idle.push(entry);
  }

  private checkoutIdle(): PooledAccountSocket | null {
    while (this.idle.length) {
      const entry = this.idle.pop()!;
      this.dropEntry(entry);
      if (!entry.socket.destroyed && entry.socket.writable && !entry.socket.readableEnded && !entry.socket.writableEnded) {
        entry.socket.ref?.();
        return entry;
      }
      entry.socket.destroy();
    }
    return null;
  }

  private async openKeepAlive(): Promise<PooledAccountSocket | null> {
    if (this.keepAlive && !this.keepAlive.supported && Date.now() - this.keepAlive.at < CLIENT_KEEPALIVE_RECHECK_MS) return null;
    const socket = await connectPeer(this.identity, this.endpoint.fingerprint, this.endpoint.host, this.endpoint.port);
    try {
      await writeFrame(socket, { type: 'account', version: 1, op: 'keepalive', payload: {} });
      const reply = await readFrame(socket, 4096, 10000) as Record<string, unknown>;
      if (reply?.type === 'account-result' && reply.data && (reply.data as Record<string, unknown>).keepalive === true) {
        this.keepAlive = { supported: true, at: Date.now() };
        return { socket, used: 0 };
      }
      if (reply?.type === 'account-error') {
        if (reply.message === 'Unsupported account operation' || reply.message === 'Sign in again') {
          this.keepAlive = { supported: false, at: Date.now() };
          socket.destroy();
          return null;
        }
        if (Object.keys(reply).sort().join(',') === 'message,type' && typeof reply.message === 'string' && reply.message && reply.message.length <= 200) {
          throw new AccountOperationError(reply.message);
        }
      }
      throw new Error('Invalid account service reply');
    } catch (error) {
      socket.destroy();
      throw error;
    }
  }

  private async exchange(socket: TLSSocket, op: string, payload: Record<string, unknown>, photo?: Buffer): Promise<any> {
    await writeFrame(socket, { type: 'account', version: 1, op, payload });
    let reply = await readFrame(socket, 262144, 10000) as Record<string, unknown>;
    if (photo && reply?.type === 'account-ready' && Object.keys(reply).join(',') === 'type') {
      await writeFrame(socket, { type: 'account-photo', data: photo.toString('base64') });
      reply = await readFrame(socket, 262144, 10000) as Record<string, unknown>;
    }
    if (reply?.type === 'account-error') {
      if (Object.keys(reply).sort().join(',') !== 'message,type' || typeof reply.message !== 'string' || !reply.message || reply.message.length > 200) throw new Error('Invalid account service reply');
      throw new AccountOperationError(reply.message);
    }
    if (reply?.type !== 'account-result' || !reply.data || typeof reply.data !== 'object' || Array.isArray(reply.data)) throw new Error('Invalid account service reply');
    return reply.data;
  }

  /** `photo` sends image bytes after the request, only once the directory has accepted the session (profile photos). */
  async call(op: string, payload: Record<string, unknown>, photo?: Buffer): Promise<any> {
    const readOnly = !photo && READ_ONLY_OPS.has(op);
    const invitation = readOnly && (op === 'request' || op === 'inbox');
    for (let attempt = 0; ; attempt++) {
      let entry = readOnly && !this.closed && !attempt ? this.checkoutIdle() : null;
      const pooled = entry !== null;
      let sent = false;
      try {
        if (readOnly && !this.closed && !entry) entry = await this.openKeepAlive();
        if (entry) {
          try {
            const data = await this.exchange(entry.socket, op, payload);
            entry.used++;
            this.park(entry);
            return data;
          } catch (error) {
            if (error instanceof AccountOperationError) { entry.used++; this.park(entry); }
            else entry.socket.destroy();
            throw error;
          }
        }
        const socket = await connectPeer(this.identity, this.endpoint.fingerprint, this.endpoint.host, this.endpoint.port);
        try {
          sent = true;
          return await this.exchange(socket, op, payload, photo);
        } finally { socket.destroy(); }
      } catch (error) {
        if (!isRetryablePeerError(error)) throw error;
        // Never replay credentials: the server may have committed before the connection dropped.
        if (sent && op === 'register') {
          throw new Error('Connection lost. Your account may have been created. Try Log in with the same username and password.', { cause: error });
        }
        if (sent && op === 'recover') {
          throw new Error('Connection lost. Your password may have changed. Try Log in with the new password before using the recovery code again.', { cause: error });
        }
        const beforeAuth = !sent && (op === 'register' || op === 'login');
        if (attempt || this.closed || !(pooled || invitation || beforeAuth)) throw error;
        if (!pooled) await new Promise(resolve => setTimeout(resolve, 250));
        if (this.closed) throw error;
      }
    }
  }

  close(): void {
    this.closed = true;
    for (const entry of [...this.idle]) {
      this.dropEntry(entry);
      entry.socket.destroy();
    }
  }
}
