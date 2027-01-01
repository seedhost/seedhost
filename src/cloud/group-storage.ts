// Cloudflare R2 (any S3-compatible store) as the durable home of worlds resting in SeedHost Cloud.
// The server's disk is a cache: a revision is copied to R2 after it commits, its files may then be evicted locally,
// and they are restored (and re-verified) before they are ever sent to a member. Per the owner's Cloud Sync plan,
// R2 keeps the current revision plus as many older revisions as fit; the current one is never dropped.
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { copyFile, lstat, mkdir, open, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { durableWriteFile } from '../core/atomic-fs.js';
import type { RelayStorageTier } from '../core/relay.js';
import { loadManifest, parseManifest, type SnapshotManifest } from '../core/snapshots.js';
import type { CloudObjectStore } from '../premium/storage.js';

interface Revision { id: string; at: number }
interface TierState {
  version: 1;
  uploaded: Record<string, number>;
  revisions: Revision[];
  pending: string[];
  problem: string | null;
  /** Write-ahead deletion intent, relative to this group. As with uploads, only file content counts towards quota. */
  removals: Record<string, number>;
  purging?: true;
  prefix?: string;
  /** True only for a head queued by this writer, before its first provider write. Absent on legacy queues. */
  notStarted?: true;
}

const digest = /^[a-f0-9]{64}$/;
const removalKey = /^(?:objects\/[a-f0-9]{64}|snapshots\/[a-f0-9]{64}\.json)$/;
const clearingSpace = `SeedHost Cloud is still clearing a previous copy. This world stays on the host's PC. Try again in a few minutes.`;

export function tierState(text: string, prefix: string): TierState {
  let state: TierState;
  try { state = JSON.parse(text); } catch { throw new Error('The cloud storage record is damaged.'); }
  const sizes = (map: Record<string, number>, pattern: RegExp) => map && typeof map === 'object' && !Array.isArray(map)
    && Object.entries(map).every(([key, size]) => pattern.test(key) && Number.isSafeInteger(size) && size >= 0);
  if (state?.version !== 1 || (state.prefix !== undefined ? state.prefix !== prefix : prefix.includes('/homes/')) || !sizes(state.uploaded, digest)
    || (state.problem != null && typeof state.problem !== 'string')
    || !Array.isArray(state.revisions) || !state.revisions.every(r => typeof r?.id === 'string' && digest.test(r.id) && Number.isSafeInteger(r.at) && r.at >= 0)
    || new Set(state.revisions.map(r => r.id)).size !== state.revisions.length
    || !Array.isArray(state.pending) || !state.pending.every(id => typeof id === 'string' && digest.test(id))
    // A → B → A is legitimate; ensure() never queues the same head twice in succession.
    || state.pending.some((id, i) => id === (i ? state.pending[i - 1] : state.revisions.at(-1)?.id))
    || state.notStarted !== undefined && (state.notStarted !== true || !state.pending.length)
    || state.removals !== undefined && !sizes(state.removals, removalKey)
    || state.purging !== undefined && (state.purging !== true || state.revisions.length || state.pending.length || Object.keys(state.uploaded).length)) {
    throw new Error('The cloud storage record is damaged. Check the group before retrying cleanup.');
  }
  state.removals ??= {};
  if (!Number.isSafeInteger(tierBytes(state))) throw new Error('Invalid cloud storage total.');
  return state;
}

export function tierBytes(state: TierState): number {
  let bytes = Object.values(state.uploaded).reduce((sum, n) => sum + n, 0);
  for (const [key, size] of Object.entries(state.removals)) {
    if (key.startsWith('objects/') && state.uploaded[key.slice(8)] === undefined) bytes += size;
  }
  return bytes;
}

export interface GroupStorageOptions {
  objectStore: CloudObjectStore;
  /** Durable key prefix for this group, e.g. `groups/<fingerprint>/`. */
  prefix: string;
  /** Folder for this tier's own state and manifest copies (inside the group's folder). */
  dir: string;
  /** Bytes the owner's plan allows in R2 right now. */
  quota: () => number;
  /** Also subtract other groups' temporary holds for admission, never for retention. */
  admissionQuota?: () => number;
  retryMs?: number;
  log?: (line: string) => void;
}

const gib = (n: number) => `${(n / 1024 ** 3).toFixed(n < 1024 ** 3 ? 2 : 1)} GB`;

export class GroupStorage implements RelayStorageTier {
  private state: TierState = { version: 1, uploaded: {}, revisions: [], pending: [], problem: null, removals: {} };
  private readonly pendingSizes = new Map<string, number>();
  private purgeRun: Promise<void> | undefined;
  private cleanupTimer: NodeJS.Timeout | undefined;
  private cleanupDue = false;
  private readonly inUse = new Map<string, number>();
  private readonly evicting = new Map<string, Promise<void>>();
  private readers = 0;
  private retentionDeferred = false;
  private resuming = false;
  private running: Promise<void> | undefined;
  private timer: NodeJS.Timeout | undefined;
  private closed = false;
  private writing: Promise<void> = Promise.resolve();
  private storeDir: string | undefined;

  constructor(private readonly options: GroupStorageOptions) {}

  private get stateFile(): string { return path.join(this.options.dir, 'cloud-storage.json'); }
  private get manifestsDir(): string { return path.join(this.options.dir, 'cloud-manifests'); }
  private key(kind: 'objects' | 'snapshots', name: string): string { return `${this.options.prefix}${kind}/${name}`; }

  async open(storeDir: string, options?: { waitForCustody?: boolean; resume?: boolean }): Promise<void> {
    this.storeDir = storeDir;
    const inspect = (file: string) => lstat(file).catch(error => {
      if (error.code !== 'ENOENT') throw error;
      return null;
    });
    const inventory = await inspect(this.stateFile);
    const mirrors = await inspect(this.manifestsDir);
    if (mirrors && !mirrors.isDirectory() || inventory && !inventory.isFile()) {
      throw new Error('Check the group storage record and manifest folder before retrying.');
    }
    if (inventory) {
      this.state = tierState(await readFile(this.stateFile, 'utf8'), this.options.prefix);
    } else {
      // A fresh move has no prior tier, even when there is no custody snapshot to queue.
      // A restart needs independent evidence: a missing inventory alone is not an empty tier.
      if (mirrors && (await readdir(this.manifestsDir)).length ||
          (options?.resume || mirrors) && !await this.options.objectStore.emptyGroupPrefix?.(this.options.prefix)) {
        throw new Error('The group storage record is missing. Restore its inventory or verify the backing store before retrying.');
      }
      await mkdir(this.options.dir, { recursive: true });
      await this.save();
    }
    await mkdir(this.manifestsDir, { recursive: true });
    if (this.state.purging) throw new Error('This group has left SeedHost Cloud. Finish clearing its old copy before using it again.');
    this.cleanupDue = Object.keys(this.state.removals).length > 0;
    if (this.state.pending.length) this.resuming = true;
    // After a crash the ledger can be ahead of the queue. Do not act on an old deletion
    // until the host has supplied the actual committed head via ensure().
    if (!options?.waitForCustody && (this.pendingUpload || this.cleanupDue)) this.kick();
  }

  /** Make sure the revision a group rests on is in R2 (also covers a crash between commit and the queued copy). */
  async ensure(snapshotId: string | null | undefined): Promise<void> {
    if (this.closed) throw new Error('Cloud storage is closed');
    if (!snapshotId || (this.state.pending.at(-1) ?? this.state.revisions.at(-1)?.id) === snapshotId) {
      if (this.pendingUpload || this.cleanupDue) this.kick();
      return;
    }
    if (!this.state.pending.length) this.state.notStarted = true;
    this.state.pending.push(snapshotId);
    try { await this.save(); }
    catch (error) { this.retry(); throw error; }
    this.kick();
  }

  // ---- RelayStorageTier ----

  async admit(_storeDir: string, snapshot: SnapshotManifest): Promise<string | null> {
    const bytes = uniqueBytes([snapshot]);
    const quota = (this.options.admissionQuota ?? this.options.quota)();
    const wanted = new Set(snapshot.files.map(f => `objects/${f.hash}`));
    const held = Object.entries(this.state.removals).reduce((sum, [key, size]) => sum + (wanted.has(key) ? 0 : size), 0);
    if (quota > 0 && bytes + held <= quota) {
      this.pendingSizes.set(snapshot.id, bytes + held);
      return null;
    }
    if (quota > 0 && bytes <= quota) {
      // Another upload would stack a third copy beyond the plan. The host keeps this one until the old files are gone.
      this.cleanupDue = true; this.kick();
      this.state.problem = clearingSpace;
      await this.save();
      return clearingSpace;
    }
    // Kept apart from the saved state: another upload can finish, or fail to save, while this answer is on its way.
    const refusal = quota <= 0
      ? 'Cloud Sync is not active for the group owner, so the world stays on the host\'s PC. The owner can renew Cloud Sync or move the group back to their PC.'
      : `This world (${gib(bytes)}) is larger than the owner's Cloud Sync plan (${gib(quota)}), so it stays on the host's PC. Upgrade the plan or make the world smaller.`;
    this.state.problem = refusal;
    await this.save();
    return refusal;
  }

  stillAdmitted(snapshotId: string): boolean {
    const quota = (this.options.admissionQuota ?? this.options.quota)();
    const bytes = this.pendingSizes.get(snapshotId);
    return bytes !== undefined && quota > 0 && bytes <= quota;
  }

  releaseAdmission(snapshotId: string): void {
    if (!this.state.pending.includes(snapshotId)) this.pendingSizes.delete(snapshotId);
  }

  committed(_storeDir: string, snapshotId: string): void {
    void this.ensure(snapshotId).catch(error => this.options.log?.(`Could not queue the cloud copy: ${(error as Error).message}`));
  }

  async hydrate(storeDir: string, snapshotId: string): Promise<() => void> {
    // Pin before the first async read: a newer park can commit during hydration.
    if (this.closed) throw new Error('Cloud storage is closed');
    this.readers++;
    let hashes: string[] = [];
    let released = false;
    const release = () => {
      if (released) return; released = true;
      for (const h of hashes) { const n = (this.inUse.get(h) ?? 1) - 1; if (n > 0) this.inUse.set(h, n); else this.inUse.delete(h); }
      this.readers--;
      if (!this.readers && this.retentionDeferred) this.kick();
    };
    try {
      const manifest = await loadManifest(storeDir, snapshotId);
      hashes = [...new Set(manifest.files.map(f => f.hash))];
      for (const h of hashes) this.inUse.set(h, (this.inUse.get(h) ?? 0) + 1);
      const sizes = new Map(manifest.files.map(f => [f.hash, f.size]));
      for (const hash of hashes) await this.restoreObject(storeDir, hash, sizes.get(hash)!);
      return release;
    } catch (error) { release(); throw error; }
  }

  // ---- views and maintenance ----

  // Reserve enough for the biggest accepted revision, not the sum: history can be
  // trimmed to fit, but the current world cannot. Unknown size on restart fails closed.
  get reservedBytes(): number {
    let floor = 0;
    for (const bytes of this.pendingSizes.values()) floor = Math.max(floor, bytes);
    if (this.state.pending.some(id => !this.pendingSizes.has(id))) floor = Math.max(floor, this.options.quota());
    return Math.max(0, floor - this.cloudBytes);
  }

  get pendingUpload(): boolean { return this.state.pending.length > 0; }
  get revisions(): number { return this.state.revisions.length; }
  get problem(): string | null { return this.state.problem; }
  get cloudBytes(): number { return tierBytes(this.state); }

  /** Remove local copies of files R2 already holds and nobody is being sent right now. Returns bytes freed. */
  async evict(): Promise<number> {
    const storeDir = this.storeDir; if (!storeDir) return 0;
    let freed = 0;
    for (const [hash, size] of Object.entries(this.state.uploaded)) {
      if (this.inUse.has(hash)) continue;
      const file = path.join(storeDir, 'objects', hash);
      try {
        const stat = await lstat(file);
        // Older records may say uploaded even when the durable copy is no longer usable.
        if (!stat.isFile() || !await this.storedObjectMatches(hash)) continue;
        // A handoff can reserve the file during verification. If removal already started,
        // the next reader must wait for it before trusting or restoring the cache.
        if (this.inUse.has(hash) || this.evicting.has(hash) || this.state.uploaded[hash] === undefined) continue;
        const removing = rm(file);
        this.evicting.set(hash, removing);
        try { await removing; freed += stat.size || size; }
        finally { this.evicting.delete(hash); }
      } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    }
    return freed;
  }

  /** Wait until every queued revision is in R2 and its retention pass has finished (retrying while R2 is unreachable). */
  async flush(timeoutMs = 60_000): Promise<void> {
    const end = Date.now() + timeoutMs;
    // The queue empties before the retention pass after the last upload ends: wait for the running pass too.
    while ((this.pendingUpload || this.running || this.timer) && !this.closed) {
      if (Date.now() > end) throw new Error('Timed out waiting for SeedHost Cloud storage');
      if (this.pendingUpload || this.timer) this.kick();
      await this.running;
      if ((this.pendingUpload || this.timer) && !this.running) await new Promise(r => setTimeout(r, 50));
    }
  }

  /** Only after the verified hand-back. Record every target before deleting even the first manifest. */
  async purge(): Promise<void> {
    if (!this.purgeRun) this.purgeRun = this.purgeStored().finally(() => { this.purgeRun = undefined; });
    return this.purgeRun;
  }

  private async purgeStored(): Promise<void> {
    if (this.readers) throw new Error('This world is still in use. Retry cleanup after the transfer finishes.');
    await this.close();
    let text: string;
    try {
      if (!(await lstat(this.stateFile)).isFile()) throw new Error('Check the group storage record before cleanup.');
      text = await readFile(this.stateFile, 'utf8');
    }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      throw new Error('Cloud cleanup is incomplete: the group storage record is missing. Check the backing store.');
    }
    this.state = tierState(text, this.options.prefix);
    if (!this.state.purging) {
      const removals: Record<string, number> = {};
      // A PUT can land before its response, including before the progress checkpoint.
      const ids = new Set([...this.state.pending, ...this.state.revisions.map(r => r.id)]);
      // Superseded entries at the front of a queue that never started its head have no stored files.
      let skipped = 0;
      for (const id of ids) {
        let manifest: SnapshotManifest;
        try { manifest = await this.pendingManifest(this.storeDir ?? path.join(this.options.dir, 'store'), id); }
        catch (error) {
          // The same narrow exception the uploader makes: a superseded head that never started a PUT.
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || this.state.notStarted !== true || id === this.state.pending.at(-1)
            || id !== this.state.pending[skipped] || this.state.revisions.some(r => r.id === id)) throw error;
          skipped++;
          continue;
        }
        for (const file of manifest.files) removals[`objects/${file.hash}`] = file.size;
        removals[`snapshots/${id}.json`] = 0;
      }
      for (const [hash, size] of Object.entries(this.state.uploaded)) removals[`objects/${hash}`] = size;
      // Drain previous failures first. Do not dismantle the last active copy if old cleanup is still blocked.
      for (const key of Object.keys(this.state.removals)) {
        if (removals[key] === undefined) await this.remove(key);
      }
      this.state = { version: 1, uploaded: {}, pending: [], revisions: [], problem: null, removals, purging: true };
      await this.save();
    }
    for (const key of Object.keys(this.state.removals)) {
      await this.remove(key);
      delete this.state.removals[key];
      await this.save('progress');
    }
    await this.save();
  }

  private async pendingManifest(store: string, id: string): Promise<SnapshotManifest> {
    try { return await loadManifest(store, id); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    try { return await this.savedManifest(id); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    return this.rebuildManifest(id);
  }

  /** A successful response can be a no-op. A failed response can mean an already completed delete. */
  private async remove(relative: string): Promise<void> {
    if (!removalKey.test(relative)) throw new Error('Invalid cloud storage deletion target');
    const key = this.options.prefix + relative;
    const store = this.options.objectStore;
    let failure: unknown;
    try { await store.deleteObject(key); } catch (error) { failure = error; }
    const remaining = await store.openStream(key);
    if (remaining) {
      remaining.destroy();
      throw failure ?? new Error('A cloud file is still in storage. Retry cleanup.');
    }
  }

  private live(key: string): boolean {
    return key.startsWith('objects/') ? this.state.uploaded[key.slice(8)] !== undefined
      : this.state.revisions.some(r => key === `snapshots/${r.id}.json`);
  }

  async close(): Promise<void> {
    this.closed = true;
    if (this.timer) clearTimeout(this.timer);
    if (this.cleanupTimer) clearTimeout(this.cleanupTimer);
    await this.running?.catch(() => undefined);
    await this.writing.catch(() => undefined);
  }

  // ---- internals ----

  private retry(): void {
    if (this.closed || this.timer) return;
    this.timer = setTimeout(() => { this.timer = undefined; this.kick(); }, this.options.retryMs ?? 30_000);
    this.timer.unref?.();
  }

  private kick(): void {
    if (this.running || this.closed) return;
    if (this.timer) { clearTimeout(this.timer); this.timer = undefined; }
    this.running = this.drain().catch(error => {
      this.resuming = this.pendingUpload;
      this.options.log?.(`Cloud copy will retry: ${(error as Error).message}`);
      this.retry();
    }).finally(() => {
      this.running = undefined;
      // A new park or the last reader can arrive during the previous retention pass.
      if (this.storeDir && !this.timer && (this.pendingUpload || this.retentionDeferred && !this.readers || this.cleanupDue)) this.kick();
    });
  }

  private async drain(): Promise<void> {
    const storeDir = this.storeDir; if (!storeDir) return;
    while (this.state.pending.length && !this.closed) {
      const id = this.state.pending[0]!;
      let manifest: SnapshotManifest;
      try { manifest = await this.pendingManifest(storeDir, id); }
      catch (error) {
        // Relay history can prune an obsolete entry before it ever reached the uploader.
        // Never discard the current entry or forget a possible partial PUT from an older service.
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || this.state.pending.length < 2
          || this.state.notStarted !== true) throw error;
        this.state.pending.shift();
        this.releaseAdmission(id);
        await this.save();
        continue;
      }
      this.pendingSizes.set(id, uniqueBytes([manifest]));
      const files = uniqueFiles(manifest);
      // Pin the inventory before the first PUT. Relay retention may remove the queued source manifest.
      const mirror = path.join(this.manifestsDir, `${id}.json`);
      await durableWriteFile(mirror, JSON.stringify(manifest), { verify: true });
      delete this.state.notStarted;
      await this.save();
      const unchanged = await this.unchangedObjects(files);
      for (const file of files) {
        if (this.closed) return;
        if (this.state.uploaded[file.hash] !== undefined) {
          if (unchanged.has(file.hash) || await this.storedObjectMatches(file.hash)) continue;
          delete this.state.uploaded[file.hash];
          await this.save();
        }
        await this.uploadObject(storeDir, file.hash);
        this.state.uploaded[file.hash] = file.size;
        delete this.state.removals[`objects/${file.hash}`];
        await this.save('progress');
      }
      if (this.closed) return;
      const body = Buffer.from(JSON.stringify(manifest));
      const key = this.key('snapshots', `${id}.json`);
      await this.options.objectStore.putObject(key, body, 'application/json');
      if (!(await this.options.objectStore.getObject(key))?.equals(body)) throw new Error('The stored world manifest failed verification');
      const { revisions, problem } = this.state;
      delete this.state.removals[`snapshots/${id}.json`];
      this.state.revisions = revisions.filter(r => r.id !== id).concat({ id, at: Date.now() });
      this.state.pending.shift();
      if (this.pendingUpload) this.state.notStarted = true;
      if (uniqueBytes([manifest]) <= this.options.quota()) this.state.problem = null;
      try { await this.save(); }
      catch (error) {
        // Do not acknowledge this upload or skip its retry on a failed state write.
        this.state.pending.unshift(id);
        delete this.state.notStarted;
        this.state.revisions = revisions;
        if (this.state.problem === null) this.state.problem = problem;
        throw error;
      }
      this.releaseAdmission(id);
    }
    this.resuming = false;
    // A later queued revision may reuse an older object whose local copy was evicted.
    // Never prune that object just because an intermediate revision did not need it.
    const current = this.state.revisions.at(-1)?.id;
    if (current && !this.closed) await this.retain(current);
    this.cleanupDue = false;
    if (!this.closed) await this.cleanup();
  }

  /** A restored records backup can name a revision whose local mirror was written after the folder scan.
   * The verified durable manifest is the authority: copy it back instead of deferring cleanup forever. */
  private async rebuildManifest(id: string): Promise<SnapshotManifest> {
    const body = await this.options.objectStore.getObject(this.key('snapshots', `${id}.json`));
    if (!body) throw Object.assign(new Error('The stored world manifest is missing'), { code: 'ENOENT' });
    const manifest = parseManifest(JSON.parse(body.toString('utf8')), id);
    await mkdir(this.manifestsDir, { recursive: true });
    await writeFile(path.join(this.manifestsDir, `${id}.json`), body, { mode: 0o600 });
    return manifest;
  }

  private async savedManifest(id: string): Promise<SnapshotManifest> {
    const raw = await readFile(path.join(this.manifestsDir, `${id}.json`), 'utf8');
    return parseManifest(JSON.parse(raw), id);
  }

  /** An old upload flag alone doesn't prove we can restore a reintroduced file.
   * At quota, a file missing from any predecessor could make that revision the
   * last usable one. Verify those dependencies before advancing the queue. Don't
   * re-download common unchanged game assets on every park. Retry checks all. */
  private async unchangedObjects(files: Array<{ hash: string; size: number }>): Promise<Set<string>> {
    const { revisions, uploaded } = this.state;
    const common = new Set<string>();
    if (this.resuming || !revisions.length) return common;
    for (const file of files) if (uploaded[file.hash] === file.size) common.add(file.hash);
    // A sibling park or plan change may shrink the quota before retention. Exempt only assets
    // common to every possible fallback, regardless of the budget at the start of the upload.
    for (const { id } of revisions) {
      if (!common.size) break;
      try {
        const previous = new Set((await this.savedManifest(id)).files.map(file => file.hash));
        for (const hash of common) if (!previous.has(hash)) common.delete(hash);
      } catch { common.clear(); } // Unknown history: use the verified, slower path.
    }
    return common;
  }

  // An acknowledged PUT is not enough to retire the previous revision. Check the
  // durable bytes independently before allowing eviction or advancing the queue.
  private async storedObjectMatches(hash: string): Promise<boolean> {
    const stream = await this.options.objectStore.openStream(this.key('objects', hash));
    if (!stream) return false;
    const digest = createHash('sha256');
    await pipeline(stream, digest);
    return digest.digest('hex') === hash;
  }

  private async uploadObject(storeDir: string, hash: string): Promise<void> {
    // Uploads read a private copy: the store may prune or evict while a slow upload runs.
    const temporary = path.join(this.options.dir, `.upload-${randomUUID()}`);
    try {
      try { await copyFile(path.join(storeDir, 'objects', hash), temporary); }
      catch (error) {
        // A records backup can capture the queue just before a successful upload and
        // the cache just after eviction. Reuse only this group's verified object.
        if ((error as NodeJS.ErrnoException).code === 'ENOENT' && await this.storedObjectMatches(hash)) return;
        throw error;
      }
      const actual = await hashFileSha256(temporary);
      if (actual !== hash) {
        if (await this.storedObjectMatches(hash)) return;
        throw new Error('A stored world file failed its check before upload');
      }
      try { await this.options.objectStore.putFile(this.key('objects', hash), temporary, hash); }
      catch (error) {
        if (await this.storedObjectMatches(hash)) return;
        throw error;
      }
      if (!await this.storedObjectMatches(hash)) throw new Error('The uploaded world file failed verification');
    } finally { await rm(temporary, { force: true }); }
  }

  /** Drop the oldest revisions until R2 fits the plan; the newest (current) revision always stays. */
  private async retain(current: string): Promise<void> {
    this.retentionDeferred = false;
    const quota = this.options.quota();
    // A paused or ended plan (dispute, lapse) keeps every revision: worlds are always kept. Retention resumes once
    // the plan is active again.
    if (quota <= 0) return;
    const manifests = new Map<string, SnapshotManifest>();
    for (const r of this.state.revisions) {
      try {
        manifests.set(r.id, await this.savedManifest(r.id).catch(error => {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
          return this.rebuildManifest(r.id);
        }));
      } catch {
        this.options.log?.('Cloud cleanup deferred: a saved backup record could not be verified.');
        return;
      }
    }
    const bytes = (ids: string[]) => uniqueBytes(ids.map(id => manifests.get(id)!));
    let kept = this.state.revisions.map(r => r.id);
    while (kept.length > 1 && bytes(kept) > quota) kept = kept.filter(id => id !== kept.find(k => k !== current));
    const dropped = this.state.revisions.map(r => r.id).filter(id => !kept.includes(id));
    if (!dropped.length || this.pendingUpload) return;
    if (this.readers) { this.retentionDeferred = true; return; }
    const needed = new Set(kept.flatMap(id => manifests.get(id)!.files.map(f => f.hash)));
    // Bookkeeping first, so a crash never leaves a kept revision pointing at a deleted object.
    const { revisions, uploaded } = this.state;
    this.state.revisions = revisions.filter(r => kept.includes(r.id));
    const gone = Object.keys(uploaded).filter(h => !needed.has(h));
    this.state.uploaded = { ...uploaded };
    const removals = this.state.removals;
    this.state.removals = { ...removals };
    // The deletion is recorded together with the decision, and stays until storage confirms it. Manifests go first:
    // a park arriving during cleanup may still need an evicted object, and must find it.
    for (const id of dropped) this.state.removals[`snapshots/${id}.json`] = 0;
    for (const h of gone) { this.state.removals[`objects/${h}`] = uploaded[h]!; delete this.state.uploaded[h]; }
    try { await this.save(); }
    catch (error) {
      this.state.revisions = revisions;
      this.state.uploaded = uploaded;
      this.state.removals = removals;
      throw error;
    }
    for (const id of dropped) await rm(path.join(this.manifestsDir, `${id}.json`), { force: true });
  }

  /** One serial drain handles uploads and deletes. A new park or reader may arrive between any two awaits. */
  private async cleanup(): Promise<void> {
    // A failed final checkpoint can leave no removals but still show the warning.
    if (!Object.keys(this.state.removals).length && this.state.problem !== clearingSpace) return;
    // Recompute dependencies after a restart. A leftover intent is not permission to remove live bytes.
    const kept = new Set<string>();
    try {
      for (const { id } of this.state.revisions) {
        const manifest = await this.pendingManifest(this.storeDir!, id);
        kept.add(`snapshots/${id}.json`);
        for (const file of manifest.files) kept.add(`objects/${file.hash}`);
      }
      for (const key of Object.keys(this.state.removals)) {
        if (this.closed || this.pendingUpload) return;
        if (this.readers) { this.retentionDeferred = true; return; }
        if (!this.live(key) && !kept.has(key)) await this.remove(key);
        else if (!this.live(key)) throw new Error('A retained world still needs a file marked for removal');
        delete this.state.removals[key];
        await this.save('progress');
      }
      if (this.state.problem === clearingSpace) this.state.problem = null;
      await this.save();
    } catch (error) {
      this.options.log?.(`Cloud cleanup will retry: ${(error as Error).message}`);
      if (this.closed || this.cleanupTimer) return;
      this.cleanupTimer = setTimeout(() => {
        this.cleanupTimer = undefined;
        this.cleanupDue = true;
        this.kick();
      }, this.options.retryMs ?? 30_000);
      this.cleanupTimer.unref?.();
    }
  }

  private async restoreObject(storeDir: string, hash: string, size: number): Promise<void> {
    const file = path.join(storeDir, 'objects', hash);
    const removing = this.evicting.get(hash);
    if (removing) await removing.catch(() => undefined); // Recheck the actual file even if removal failed.
    try {
      const stat = await lstat(file);
      if (stat.isFile() && stat.size === size && await hashFileSha256(file) === hash) return;
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    if (this.state.uploaded[hash] === undefined) throw new Error('A file of this world is missing from SeedHost Cloud storage. The world was not handed out.');
    const stream = await this.options.objectStore.openStream(this.key('objects', hash));
    if (!stream) throw new Error('A file of this world is missing from SeedHost Cloud storage. The world was not handed out.');
    const temporary = path.join(storeDir, `.hydrate-${randomUUID()}`);
    try {
      // After a restore from backup every file may be in R2 only, so the local objects folder may not exist yet.
      await mkdir(path.dirname(file), { recursive: true });
      const handle = await open(temporary, 'wx', 0o600);
      const digest = createHash('sha256');
      let bytes = 0;
      try {
        await pipeline(stream, async function* (source) { for await (const chunk of source) { digest.update(chunk); bytes += chunk.length; yield chunk; } }, handle.createWriteStream());
      } finally { await handle.close().catch(() => undefined); }
      if (bytes !== size || digest.digest('hex') !== hash) throw new Error('A file of this world failed its check when restored from SeedHost Cloud storage. The world was not handed out.');
      const sync = await open(temporary, 'r+'); try { await sync.sync(); } finally { await sync.close(); }
      // The stream check alone cannot see a bad local write.
      if (await hashFileSha256(temporary) !== hash) throw new Error('The restored world file failed its check on disk. The world was not handed out.');
      await rename(temporary, file);
    } finally {
      // pipeline does not own the download yet if mkdir or open failed.
      stream.destroy();
      await rm(temporary, { force: true });
    }
  }

  private save(kind: 'checkpoint' | 'progress' = 'checkpoint'): Promise<void> {
    const next = this.writing.then(async () => {
      const text = JSON.stringify({ ...this.state, prefix: this.options.prefix });
      await durableWriteFile(this.stateFile, text);
      // Verify the exact serialized checkpoint within the write queue, before
      // acknowledging the park or allowing a prune. Per-file progress is resumable.
      if (kind === 'checkpoint' && await readFile(this.stateFile, 'utf8') !== text) {
        throw new Error('The saved cloud storage state could not be verified');
      }
    });
    this.writing = next.catch(() => undefined);
    return next;
  }
}

function uniqueFiles(manifest: SnapshotManifest): Array<{ hash: string; size: number }> {
  const seen = new Map<string, number>();
  for (const f of manifest.files) seen.set(f.hash, f.size);
  return [...seen].map(([hash, size]) => ({ hash, size }));
}

export function uniqueBytes(manifests: SnapshotManifest[]): number {
  const seen = new Map<string, number>();
  for (const m of manifests) for (const f of m.files) seen.set(f.hash, f.size);
  let total = 0; for (const s of seen.values()) total += s; return total;
}

async function hashFileSha256(file: string): Promise<string> {
  const digest = createHash('sha256');
  await pipeline(createReadStream(file), digest);
  return digest.digest('hex');
}
