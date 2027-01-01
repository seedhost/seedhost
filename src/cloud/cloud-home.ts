// SeedHost Cloud as a hosting group's always-on home (docs/cloud-groups.md).
// Headless and Electron-free. One process serves many groups: each group keeps its own identity, member list, ledger
// and stored world in its own folder and is served by an ordinary AlwaysOnHost in "Address + hand-offs" mode (the cloud
// never runs Minecraft). Groups arrive through the same crash-safe home move a member's PC uses.
import { randomUUID } from 'node:crypto';
import { mkdir, lstat, readdir, readFile, realpath, rm, stat, writeFile, access } from 'node:fs/promises';
import path from 'node:path';
import { AlwaysOnHost } from '../core/always-on.js';
import type { AccountEndpoint } from '../core/accounts.js';
import { durableWriteJson } from '../core/atomic-fs.js';
import { assertBound, bindFolder, removeGroupFolder } from './group-root.js';
import { loadIdentity, readIdentityFingerprint, type IdentityVault } from '../core/identity-store.js';
import { decodeInvite } from '../core/invites.js';
import { finishHomeMove, readPendingHome, receiveGroupHome, relayKeepOnlineRequest, relayKeepOnlineWithdraw, removeStagedHomes } from '../core/keep-online.js';
import type { PeerIdentity } from '../core/peer-transport.js';
import { joinRelayInvite, relayLeaveGroup } from '../core/relay-client.js';
import { validAddressLabel } from './address-router.js';
import { GroupStorage, uniqueBytes, tierBytes, tierState } from './group-storage.js';
import type { CloudGroupInventory, CloudGroupSpace } from '../premium/cloud-inventory.js';
import type { CloudObjectStore } from '../premium/storage.js';
import { checkRemovingHome, objectPrefix, readGroupAuthority, readGroupRegistry, UnconfirmedGroupReturn, type CloudGroupRecord } from './group-records.js';

export type { CloudGroupRecord } from './group-records.js';
export interface CloudGroupView {
  group: string; label: string; owner: string; since: number; custody: string; storedBytes: number; serving: boolean; root: string;
  /** Durable storage (R2): bytes held, revisions kept, a copy still on its way, and any plan problem for the owner. */
  cloudBytes: number; revisions: number; pendingUpload: boolean; problem: string | null;
}

export interface CloudHomeOptions {
  /** This cloud service's own device identity: the member the groups approve to keep them online. */
  identity: PeerIdentity;
  /** Server-side key store for each group's private key (and any shared address key). */
  vault: IdentityVault;
  suffix: string;
  /** The account directory: members on any network reach each served group through it. */
  directory?: AccountEndpoint;
  log?: (line: string) => void;
  /** Name members see for the PC that keeps their group online. */
  deviceName?: string;
  /** Durable storage for resting worlds (Cloudflare R2). Without it the server's disk is the only copy. */
  objectStore?: CloudObjectStore;
  /** Bytes the owner's Cloud Sync plan has left for group worlds (the Premium service supplies this). */
  quotaFor?: (owner: string) => number;
  uploadRetryMs?: number;
  /** How long a takeover waits for the owner's app to approve SeedHost Cloud (default 10 minutes). */
  approvalTimeoutMs?: number;
  /** After a group moves back to a member's PC, its durable copy is kept this long before deletion (default 7 days). */
  releaseGraceMs?: number;
}

export interface CloudGroupStatus {
  group: string; label: string; address: string; state: 'moving' | 'serving' | 'failed'; error: string | null;
  custody: string | null; cloudBytes: number; revisions: number; pendingUpload: boolean; problem: string | null; since: number;
}

interface Job { group: string; label: string; owner: string; state: 'moving' | 'failed'; error: string | null; since: number }

interface Served { record: CloudGroupRecord; host: AlwaysOnHost; gamePort: number; storage?: GroupStorage }

const clean = (error: unknown) => String((error as Error)?.message ?? error).replace(/[a-fA-F0-9]{32,}/g, '[id]').slice(0, 300);

export class CloudHome {
  private readonly served = new Map<string, Served>();
  private readonly offlineBytes = new WeakMap<CloudGroupRecord, number>();
  private records: CloudGroupRecord[] = [];
  private recordWrites: Promise<void> = Promise.resolve();
  private purgeTimer: NodeJS.Timeout | undefined;
  private readonly purging = new Map<CloudGroupRecord, Promise<void>>();
  private readonly releasing = new Set<string>();
  /** Groups SeedHost Cloud keeps online now (released groups only wait for their durable copy to be deleted). */
  private get active(): CloudGroupRecord[] { return this.records.filter(r => !r.releasedAt); }
  private readonly pending = new Set<string>();
  private readonly incoming = new Map<string, { owner: string; label: string; bytes: number }>();
  private readonly jobs = new Map<string, Job>();
  private quotaSource: ((owner: string) => number) | undefined;
  private closed = false;

  readonly releaseGraceMs: number;

  constructor(readonly root: string, private readonly options: CloudHomeOptions) {
    this.releaseGraceMs = options.releaseGraceMs ?? 7 * 24 * 60 * 60 * 1000;
    if (!Number.isSafeInteger(this.releaseGraceMs) || this.releaseGraceMs < 0 || !Number.isSafeInteger(Date.now() + this.releaseGraceMs)) {
      throw new Error('Invalid cloud storage grace period');
    }
  }

  get fingerprint(): string { return this.options.identity.fingerprint; }
  get suffix(): string { return this.options.suffix; }

  /** The Premium service tells the cloud how much of each owner's plan is left for group worlds. */
  useQuota(source: (owner: string) => number): void { this.quotaSource = source; }

  /** Plan bytes left for this owner's group worlds (before what those worlds already use). 0 = no Cloud Sync. */
  quotaFor(owner: string): number {
    const source = this.quotaSource ?? this.options.quotaFor;
    const value = source ? source(owner) : 0;
    return Number.isFinite(value) && value > 0 ? value : 0;
  }

  private storedBytes(record: CloudGroupRecord): number | null {
    if (record.objectsCleared) return 0;
    const serving = this.served.get(record.group);
    if (serving?.record === record) return serving.storage?.cloudBytes ?? 0;
    return this.offlineBytes.get(record) ?? record.releasedBytes ?? null;
  }

  /** Count each distinct home until its removal is confirmed, including earlier stays of the same group. */
  ownerBytes(owner: string, except?: string | CloudGroupRecord): number {
    let total = 0;
    for (const record of this.records) {
      if (record.owner === owner && record !== except && record.group !== except) total += this.storedBytes(record) ?? 0;
    }
    return total;
  }

  // A closed endpoint does not free the owner's storage. Read the durable
  // inventory without opening a tier (and thus without starting a worker).
  private async accountOffline(record: CloudGroupRecord): Promise<void> {
    if (record.objectsCleared) return;
    try {
      const raw = await readFile(path.join(record.root, 'cloud-storage.json'), 'utf8');
      this.offlineBytes.set(record, tierBytes(tierState(raw, objectPrefix(record))));
    } catch (error) {
      // Keep the last known reservation on a read failure. A newly moved or
      // disk-only group need not have a storage record yet.
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || record.releasedAt && this.options.objectStore) {
        this.log(`Cannot verify cloud usage for ${record.label}. Check the storage record.`);
      }
    }
  }

  /** Headroom held by verified worlds still being copied, separate from actual stored bytes. */
  reservedBytes(owner: string, except?: string): number {
    let held = 0;
    // Unknown usage after an incomplete read cannot turn into free space.
    if (this.options.objectStore && this.records.some(row => row.owner === owner && row.releasedAt && this.storedBytes(row) === null)) {
      return this.quotaFor(owner);
    }
    for (const [group, move] of this.incoming) {
      if (group !== except && move.owner === owner && !this.served.has(group)) held += move.bytes;
    }
    for (const record of this.active) {
      if (record.owner !== owner || record.group === except) continue;
      const served = this.served.get(record.group);
      if (!served && this.incoming.has(record.group)) continue;
      if (!served) return this.quotaFor(owner); // Still starting: do not guess the world's size.
      held += served.storage?.reservedBytes ?? 0;
    }
    return held;
  }

  private groupQuota(record: CloudGroupRecord): number {
    return Math.max(0, this.quotaFor(record.owner) - this.ownerBytes(record.owner, record));
  }

  /** A free address name made from a world name: "Moss Island!" -> "moss-island" (or "moss-island-2" if taken). */
  suggestLabel(name: string): string {
    let base = String(name ?? '').toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
      .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 28).replace(/-+$/g, '');
    if (!validAddressLabel(base)) base = validAddressLabel(`${base}-mc`) ? `${base}-mc` : 'world';
    const taken = (label: string) => this.active.some(r => r.label === label) || [...this.jobs.values()].some(j => j.label === label && j.state === 'moving');
    if (!taken(base) && validAddressLabel(base)) return base;
    for (let n = 2; n < 1000; n++) { const label = `${base}-${n}`; if (validAddressLabel(label) && !taken(label)) return label; }
    return `world-${randomUUID().slice(0, 8)}`;
  }

  /** Start a takeover in the background (validation errors throw now). The owner's app then approves SeedHost Cloud. */
  begin(input: { invite: string; label: string; owner: string }): CloudGroupStatus {
    const label = String(input.label ?? '');
    if (!validAddressLabel(label)) throw new Error('Choose a different address name: 3–32 lowercase letters, numbers or hyphens.');
    const group = decodeInvite(String(input.invite)).relayFingerprint;
    const busy = this.jobs.get(group);
    if (busy?.state === 'moving') throw new Error('SeedHost Cloud is already taking over this group.');
    if (this.active.some(r => r.label === label) || [...this.jobs.values()].some(j => j.label === label && j.state === 'moving' && j.group !== group)) throw new Error('That address name is already in use. Choose another.');
    if (this.active.some(r => r.group === group)) throw new Error('SeedHost Cloud already keeps this group online.');
    const job: Job = { group, label, owner: input.owner, state: 'moving', error: null, since: Date.now() };
    this.jobs.set(group, job);
    void this.takeOver(input).then(() => { this.jobs.delete(group); }, (error) => {
      if (this.active.some(r => r.group === group)) { this.jobs.delete(group); return; }
      job.state = 'failed'; job.error = clean(error);
      this.log(`Taking over ${label} failed: ${job.error}`);
    });
    return this.statusOf(job);
  }

  /** The owner changed their SeedHost username: their groups, and any takeover under way, stay theirs. */
  async renameOwner(from: string, to: string): Promise<void> {
    await this.saveRecords({ from, to });
  }

  /** Synchronous with ownerBytes/reservedBytes. Never await a relay or expose another owner's
   * metadata while building the billing view. Released addresses can already belong to someone else. */
  ownerStorage(owner: string): CloudGroupInventory {
    const entries: CloudGroupSpace[] = [];
    const seen = new Set<string>();
    for (const record of this.records) {
      if (record.owner !== owner) continue;
      const { group, label, releasedAt } = record;
      if (releasedAt) {
        entries.push({ group, label, address: null, state: 'released', bytes: this.storedBytes(record),
          reservedBytes: 0, revisions: record.releasedRevisions ?? null, pendingUpload: false,
          releasedAt, purgeAfter: record.purgeAfter ?? releasedAt + this.releaseGraceMs });
        continue;
      }
      seen.add(group);
      const current = this.served.get(group);
      const tier = current?.storage;
      const moving = this.pending.has(`${group}:${label}`);
      entries.push({ group, label, address: current ? `${label}.${this.suffix}` : null,
        state: current ? 'serving' : moving ? 'moving' : 'unavailable', bytes: this.storedBytes(record),
        reservedBytes: tier?.reservedBytes ?? this.incoming.get(group)?.bytes ?? 0,
        revisions: tier?.revisions ?? null, pendingUpload: tier?.pendingUpload ?? false });
    }
    for (const [group, item] of this.incoming) {
      if (item.owner !== owner || seen.has(group)) continue;
      entries.push({ group, label: item.label, address: null, state: 'moving', bytes: null,
        reservedBytes: item.bytes, revisions: null, pendingUpload: true });
    }
    return { owner, releaseGraceMs: this.releaseGraceMs, entries };
  }

  /** What an owner sees: their groups in SeedHost Cloud plus any takeover in progress or failed. */
  async ownerGroups(owner: string): Promise<CloudGroupStatus[]> {
    const checked = await Promise.all(this.active.filter(r => r.owner === owner).map(async record => {
      const served = this.served.get(record.group);
      let custody: string | null = null;
      try { custody = (await served?.host.groupRelay?.custody())?.state ?? null; } catch { custody = null; }
      return { record, served, custody };
    }));
    const out: CloudGroupStatus[] = [];
    for (const { record, served, custody } of checked) {
      if (record.owner !== owner || record.releasedAt || !this.records.includes(record) || this.served.get(record.group) !== served) continue;
      const s = served?.storage;
      out.push({ group: record.group, label: record.label, address: `${record.label}.${this.options.suffix}`, state: served ? 'serving' : 'moving', error: null,
        custody, cloudBytes: s?.cloudBytes ?? this.offlineBytes.get(record) ?? 0, revisions: s?.revisions ?? 0, pendingUpload: s?.pendingUpload ?? false, problem: this.serviceProblem(record, served), since: record.since });
    }
    for (const job of this.jobs.values()) if (job.owner === owner && !this.active.some(r => r.group === job.group)) out.push(this.statusOf(job));
    return out;
  }

  private serviceProblem(record: CloudGroupRecord, served?: Served): string | null {
    // The move has already committed. An unserved record is not permission to start another move.
    if (served) return served.storage?.problem ?? null;
    return this.pending.has(`${record.group}:${record.label}`) ? null
      : 'SeedHost Cloud could not start this group. Keep your copy and contact support.';
  }

  private statusOf(job: Job): CloudGroupStatus {
    return { group: job.group, label: job.label, address: `${job.label}.${this.options.suffix}`, state: job.state, error: job.error,
      custody: null, cloudBytes: 0, revisions: 0, pendingUpload: false, problem: null, since: job.since };
  }
  private get groupsDir(): string { return path.join(this.root, 'groups'); }
  private get recordsFile(): string { return path.join(this.root, 'cloud-groups.json'); }
  private log(line: string): void { this.options.log?.(line); }

  async open(): Promise<void> {
    await mkdir(this.groupsDir, { recursive: true });
    this.records = await readGroupRegistry(this.root) ?? [];
    // Records hold absolute folders. After a disaster restore to a new location they would point at the
    // old service's copy: it could serve an older or newer world, or purgeDue() could delete the other folder.
    // Hold everything until the folders are back where the records say, or the group is reconciled.
    for (const record of this.records) {
      if (!await this.rootIsHere(record.root)) {
        throw new Error(`SeedHost Cloud data for ${record.label} was restored to a different folder. Restore it to its original location or reconcile the group before starting. Nothing was served or deleted.`);
      }
    }
    // Never let a timestamp alone retire a live group, even after an operator restore.
    for (const record of this.records) {
      if (record.releasedAt) {
        try { await readGroupAuthority(record, this.options.vault); }
        catch (error) {
          if (error instanceof UnconfirmedGroupReturn) throw error;
          // A failed read blocks that home's removal, not unrelated group startups.
          this.log(`Cannot verify the release of ${record.label}. Keep its records until cleanup can retry.`);
        }
      }
      await this.accountOffline(record);
    }
    await removeStagedHomes(this.groupsDir);
    for (const record of this.active) {
      try { await this.finishAndServe(record); }
      catch (error) {
        if (/now runs on another member/i.test(String((error as Error)?.message))) await this.release(record);
        else this.log(`Group ${record.label} is not served yet: ${clean(error)}`);
      }
    }
    // Released copies are not live routes. A storage outage must not keep the healthy
    // homes from starting; the index survives so the regular cleanup can finish later.
    const cleanup = () => this.purgeDue().catch(error => this.log(`Cleanup will retry: ${clean(error)}`));
    await cleanup();
    this.purgeTimer = setInterval(() => { void cleanup(); }, 60 * 60 * 1000);
    this.purgeTimer.unref?.();
  }

  private async rootIsHere(root: string): Promise<boolean> {
    // A group is created as a direct child. Compare the actual parents, so an alias
    // of the service directory works even when an individual group has been removed.
    // The group itself can be a link to a larger disk mounted under groups/.
    const base = await realpath(this.groupsDir);
    const parent = await realpath(path.dirname(path.resolve(root))).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    return parent !== null && path.relative(base, parent) === '';
  }

  /** Where the group's authority listens on this server (members normally find it through the account directory). */
  endpointOf(group: string): { host: string; port: number } | null {
    const endpoint = this.served.get(group)?.host.groupRelay?.endpoint;
    return endpoint ? { host: endpoint.host, port: endpoint.port } : null;
  }

  /** Where the router sends players who typed `<label>.<suffix>`: the group's loopback game gateway. */
  resolve(label: string): { host: string; port: number } | null {
    for (const served of this.served.values()) if (served.record.label === label) return { host: '127.0.0.1', port: served.gamePort };
    return null;
  }

  async groups(): Promise<CloudGroupView[]> {
    const views: CloudGroupView[] = [];
    for (const record of this.active) {
      const served = this.served.get(record.group);
      let custody = 'unknown';
      try { custody = (await served?.host.groupRelay?.custody())?.state ?? (served ? 'empty' : 'unknown'); } catch { /* unknown */ }
      const s = served?.storage;
      views.push({ group: record.group, label: record.label, owner: record.owner, since: record.since, custody, storedBytes: await folderBytes(path.join(record.root, 'store')), serving: Boolean(served), root: record.root,
        cloudBytes: s?.cloudBytes ?? this.offlineBytes.get(record) ?? 0, revisions: s?.revisions ?? 0, pendingUpload: s?.pendingUpload ?? false, problem: this.serviceProblem(record, served) });
    }
    return views;
  }

  /**
   * Become the always-on home of the group the invitation belongs to. Joins as a member, asks to keep the group online
   * (Address + hand-offs), waits for the owner's approval, then receives the group with the verified home move.
   * Nothing is kept when any step fails before the move commits.
   */
  async takeOver(input: { invite: string; label: string; owner: string; approvalTimeoutMs?: number }): Promise<{ group: string; label: string; state: 'serving' }> {
    const label = String(input.label ?? '');
    if (!validAddressLabel(label)) throw new Error('Choose a different address name: 3–32 lowercase letters, numbers or hyphens.');
    if (this.active.some(r => r.label === label) || [...this.pending].some(p => p.endsWith(':' + label))) throw new Error('That address name is already in use. Choose another.');
    const invite = decodeInvite(String(input.invite));
    const group = invite.relayFingerprint;
    if (this.active.some(r => r.group === group)) throw new Error('SeedHost Cloud already keeps this group online.');
    if (this.releasing.has(group) || [...this.pending].some(p => p.startsWith(group + ':'))) {
      throw new Error('SeedHost Cloud is still moving this group. Wait a moment and try again.');
    }
    // An invitation is not authority to delete the old copy. A new stay gets its own keys,
    // even if a cleanup of the previous stay finishes while this PC is waiting for approval.
    const returning = this.records.some(r => r.group === group);
    const lock = `${group}:${label}`;
    this.pending.add(lock);
    const me = this.options.identity;
    const job = this.jobs.get(group);
    const ownerName = () => job?.state === 'moving' ? job.owner : input.owner;
    let peer: { fingerprint: string; host: string; port: number } | undefined;
    let root: string | undefined;
    try {
      const joined = await joinRelayInvite(me, input.invite, this.options.deviceName ?? 'SeedHost Cloud');
      peer = { fingerprint: group, host: joined.host, port: joined.port };
      await relayKeepOnlineRequest(me, peer, 'address');
      root = path.join(this.groupsDir, randomUUID());
      const deadline = Date.now() + (input.approvalTimeoutMs ?? this.options.approvalTimeoutMs ?? 10 * 60_000);
      for (;;) {
        try {
          await receiveGroupHome(me, peer, root, this.options.vault, {
            recordEmpty: this.options.objectStore ? 'tiered' : 'disk',
            checkIncoming: snapshot => {
              if (!this.quotaSource && !this.options.quotaFor) return; // No Premium service attached.
              const owner = ownerName();
              const remaining = this.quotaFor(owner) - this.ownerBytes(owner) - this.reservedBytes(owner, group);
              const bytes = snapshot ? uniqueBytes([snapshot]) : 0;
              if (remaining <= 0 || bytes > remaining) {
                throw new Error('Not enough Cloud Sync space. The group has not moved. Free space or increase storage first.');
              }
              this.incoming.set(group, { owner, label, bytes });
            },
          });
          break;
        }
        catch (error) {
          if (!/allowed this PC/i.test(String((error as Error)?.message)) || Date.now() > deadline || this.closed) throw error;
          await new Promise(resolve => setTimeout(resolve, 500));
        }
      }
      const record: CloudGroupRecord = { group, label, owner: String(this.incoming.get(group)?.owner ?? ownerName() ?? '').slice(0, 64),
        root, since: Date.now(), ...(returning ? { objectHome: path.basename(root) } : {}) };
      // From here the move may already be committed: the record must survive so a restart finishes serving it.
      this.records.push(record);
      await this.saveRecords();
      await this.finishAndServe(record);
      if (!this.served.has(group)) throw new Error('The group moved to SeedHost Cloud but is not reachable yet; it will start serving shortly.');
      this.log(`Now keeping ${label} online.`);
      return { group, label, state: 'serving' };
    } catch (error) {
      if (!this.active.some(r => r.group === group)) {
        if (root) await rm(root, { recursive: true, force: true }).catch(() => undefined);
        if (peer) {
          await relayKeepOnlineWithdraw(me, peer).catch(() => undefined);
          await relayLeaveGroup(me, peer).catch(() => undefined);
        }
        if (/allowed this PC/i.test(String((error as Error)?.message))) throw new Error('The group owner didn’t approve SeedHost Cloud in time. Nothing was moved.');
      }
      throw error;
    } finally { this.incoming.delete(group); this.pending.delete(lock); }
  }

  // A missing storage configuration is not permission to forget files already evicted to the provider.
  private async requireProvider(record: CloudGroupRecord): Promise<void> {
    if (this.options.objectStore) return;
    const exists = await access(path.join(record.root, 'cloud-storage.json')).then(() => true, (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return false;
      throw error;
    });
    if (exists) throw new Error('Restore the cloud storage provider before serving or cleaning up this group.');
  }

  /** Finish a received move if needed, then serve the group with its address. Idempotent. */
  private async finishAndServe(record: CloudGroupRecord): Promise<void> {
    if (this.served.has(record.group) || this.closed) return;
    // Establish the empty tier before clearing the move marker. A crash between
    // these two checkpoints must not turn a new tier into an unexplained loss.
    // A group folder may be a link to a larger disk. Snapshot safety rejects
    // links on the path, so serve the verified folder at its real location.
    const folder = await bindFolder(record.root);
    const identity = await readGroupAuthority(record, this.options.vault);
    await this.requireProvider(record);
    await assertBound(folder);
    const dir = folder.physical;
    const arriving = await readPendingHome(dir);
    let storage: GroupStorage | undefined;
    if (this.options.objectStore) {
      if (await readIdentityFingerprint(dir) !== record.group) throw new Error('The stored group identity does not match');
      storage = new GroupStorage({
        objectStore: this.options.objectStore, prefix: objectPrefix(record), dir,
        quota: () => this.groupQuota(record),
        admissionQuota: () => Math.max(0, this.groupQuota(record) - this.reservedBytes(record.owner, record.group)),
        log: line => this.log(`${record.label}: ${line}`),
        ...(this.options.uploadRetryMs ? { retryMs: this.options.uploadRetryMs } : {}),
      });
      await storage.open(path.join(dir, 'store'), { waitForCustody: true, resume: !arriving });
    }
    if (arriving) {
      const age = Date.now() - (await stat(path.join(dir, 'home-pending.json')).then(s => s.mtimeMs).catch(() => Date.now()));
      const result = await finishHomeMove(this.options.identity, dir, { markerAgeMs: age });
      if (result === 'cancelled') { await this.saveRecords(undefined, record); throw new Error('The group cancelled the move'); }
      if (result === 'waiting') throw new Error('Waiting for the old PC to confirm the move');
    }
    try { await access(path.join(dir, 'always-on.json')); }
    catch { await writeFile(path.join(dir, 'always-on.json'), JSON.stringify({ version: 1, enabled: false, groupEnabled: true }), { mode: 0o600 }); }
    const vault = this.options.vault;
    await assertBound(folder);
    const host = new AlwaysOnHost(dir, identity, {
      host: '127.0.0.1', port: 0, discoveryPort: 0, vault, ...(storage ? { storageTier: storage } : {}),
      loadGroupIdentity: (root: string) => loadIdentity(root, vault, { requireExisting: true }),
      localDevice: () => this.fingerprint, cloudHome: true,
      ...(this.options.directory ? { directory: this.options.directory } : {}),
    });
    try {
      await host.restore();
      const gamePort = await host.ensureKeepOnlineListener();
      if (!gamePort) throw new Error('This group is not kept online by SeedHost Cloud');
      // The owner moved the group back to a PC ("Move to this PC", or Cloud Sync ended): stop serving and let go.
      const relay = host.groupRelay;
      if (relay) {
        const previous = relay.onMovedAway;
        relay.onMovedAway = async () => { await previous?.(); await this.release(record); };
      }
      // Only publish the endpoint once the last startup step succeeds. A failed queue write
      // closes the host below and must not leave the router or the owner's card pointing at it.
      if (storage) await storage.ensure((await host.groupRelay?.custody())?.snapshotId);
      if (this.closed || record.releasedAt) throw new Error('The cloud host stopped while starting the group.');
      this.served.set(record.group, { record, host, gamePort, ...(storage ? { storage } : {}) });
      // Members get the same routed address as the owner, only once it resolves to a ready home.
      relay?.setKeepOnlineAddress({ address: `${record.label}.${this.suffix}`, phase: 'online', detail: null });
    } catch (error) { await host.close().catch(() => undefined); await storage?.close(); throw error; }
  }

  /** The group now runs on a member's PC (the move committed): stop serving it and its address; delete later. */
  private async release(record: CloudGroupRecord): Promise<void> {
    if (record.releasedAt || !this.records.includes(record)) return;
    const { group } = record;
    const served = this.served.get(group);
    if (served && served.record !== record) throw new Error('The group home has changed. Check its status.');
    record.releasedAt = Math.max(Date.now(), record.since);
    record.purgeAfter = record.releasedAt + this.releaseGraceMs;
    this.releasing.add(group);
    try {
      if (served?.storage) this.offlineBytes.set(record, served.storage.cloudBytes);
      this.served.delete(group);
      await served?.host.close().catch(() => undefined);
      await served?.storage?.close();
      await this.accountOffline(record);
      if (served?.storage) {
        record.releasedBytes = served.storage.cloudBytes;
        record.releasedRevisions = served.storage.revisions;
      }
      await this.saveRecords();
    } finally { this.releasing.delete(group); }
    this.log(`${record.label} moved back to a member's PC; SeedHost Cloud no longer keeps it online.`);
    await this.purgeDue().catch(error => this.log(`Cleanup will retry: ${clean(error)}`));
  }

  private async purgeDue(): Promise<void> {
    let failed: unknown;
    for (const record of this.records) {
      if (this.closed || !record.releasedAt || this.releasing.has(record.group) ||
          Date.now() < (record.purgeAfter ?? record.releasedAt + this.releaseGraceMs)) continue;
      try { await this.purge(record); }
      catch (error) { failed ??= error; } // Give other expired copies a chance too.
    }
    if (failed) throw failed;
  }

  private async purge(record: CloudGroupRecord): Promise<void> {
    if (!this.records.includes(record)) return;
    const existing = this.purging.get(record);
    if (existing) return existing;
    const work = this.purgeReleased(record).catch(async error => {
      await this.accountOffline(record);
      throw error;
    }).finally(() => this.purging.delete(record));
    this.purging.set(record, work);
    return work;
  }

  private async purgeReleased(record: CloudGroupRecord): Promise<void> {
    if (!record.releasedAt || Date.now() < (record.purgeAfter ?? record.releasedAt + this.releaseGraceMs)
      || this.served.get(record.group)?.record === record || this.releasing.has(record.group)
      || this.records.some(r => r !== record && (objectPrefix(r) === objectPrefix(record) || path.relative(r.root, record.root) === ''))) {
      throw new Error('The cloud copy may still be in use. Check the group before retrying cleanup.');
    }
    if (!await this.rootIsHere(record.root)) throw new Error('The group folder moved. Check the storage location before retrying cleanup.');
    const entry = await lstat(record.root).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
      return null;
    });
    const folder = entry ? await bindFolder(record.root) : null;
    if (folder) {
      if (record.removing && record.removing !== folder.id) throw new Error('The released group folder changed.');
      if (record.removing) await checkRemovingHome(record, folder.physical);
      else await readGroupAuthority(record, this.options.vault);
      const fingerprint = await readIdentityFingerprint(record.root);
      // Only an interrupted removal of this exact folder may lack its identity.
      if (fingerprint !== record.group && !(record.objectsCleared && record.removing === folder.id && fingerprint === null)) {
        throw new Error('The group folder or identity changed. Verify its storage before removing it.');
      }
      for (const row of this.records) {
        if (row === record) continue;
        const other = await realpath(row.root).catch(() => null);
        if (other && path.relative(other, folder.physical) === '') throw new Error('Two groups share a storage folder. Check both before cleanup.');
      }
    }
    if (!record.objectsCleared) {
      if (!folder) throw new Error('The released group folder is missing. Check the backing store.');
      await this.requireProvider(record);
      await this.saveRecords(); // A release receipt must be durable before any destructive step.
      await assertBound(folder);
      if (this.options.objectStore) {
        await new GroupStorage({ objectStore: this.options.objectStore, prefix: objectPrefix(record), dir: folder.physical, quota: () => 0 }).purge();
      }
      record.objectsCleared = true;
      try { await this.saveRecords(); }
      catch (error) { delete record.objectsCleared; throw error; }
    }
    if (folder) {
      record.removing = folder.id;
      await this.saveRecords();
      await removeGroupFolder(folder);
    }
    await this.saveRecords(undefined, record);
  }

  private saveRecords(move?: { from: string; to: string }, retire?: CloudGroupRecord): Promise<void> {
    // Keep saves in order. An older filesystem operation must not resurrect a home or reverse an account move.
    const write = this.recordWrites.then(async () => {
      if (!move || this.records.some(row => row.owner === move.from)) {
        const groups = this.records.filter(row => row !== retire).map(row => move && row.owner === move.from ? { ...row, owner: move.to } : row);
        const version = groups.some(row => row.objectHome || row.purgeAfter !== undefined) ? 2 : 1;
        await durableWriteJson(this.recordsFile, { version, groups }, { ensureDir: true, verify: true });
        if (retire) this.records = this.records.filter(row => row !== retire);
      }
      if (!move) return;
      // Only publish an account change in memory after disk verification. A failed login can retry it safely.
      for (const record of this.records) if (record.owner === move.from) record.owner = move.to;
      for (const job of this.jobs.values()) if (job.owner === move.from) job.owner = move.to;
      for (const incoming of this.incoming.values()) if (incoming.owner === move.from) incoming.owner = move.to;
    });
    this.recordWrites = write.catch(() => undefined);
    return write;
  }

  /** Wait until every resting world is copied to durable storage. */
  async flushUploads(timeoutMs?: number): Promise<void> {
    for (const served of this.served.values()) await served.storage?.flush(timeoutMs);
  }

  /** Free the server's disk: drop local copies of files durable storage already holds. Returns bytes freed. */
  async evictAll(): Promise<number> {
    let freed = 0;
    for (const served of this.served.values()) freed += await served.storage?.evict() ?? 0;
    return freed;
  }

  async close(): Promise<void> {
    this.closed = true;
    if (this.purgeTimer) clearInterval(this.purgeTimer);
    for (const served of this.served.values()) {
      await served.host.close().catch(() => undefined);
      await served.storage?.close().catch(() => undefined);
    }
    this.served.clear();
    await Promise.allSettled(this.purging.values());
    await this.recordWrites;
  }
}

async function folderBytes(dir: string): Promise<number> {
  let total = 0;
  const walk = async (d: string, depth: number): Promise<void> => {
    if (depth > 12) return;
    for (const entry of await readdir(d, { withFileTypes: true }).catch(() => [])) {
      const p = path.join(d, entry.name);
      if (entry.isDirectory()) await walk(p, depth + 1);
      else if (entry.isFile()) total += (await stat(p).catch(() => ({ size: 0 }))).size;
    }
  };
  await walk(dir, 0);
  return total;
}
