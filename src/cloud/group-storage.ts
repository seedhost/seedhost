// Cloudflare R2 (any S3-compatible store) as the durable home of worlds resting in SeedHost Cloud.
// The server's disk is a cache: a revision is copied to R2 after it commits, its files may then be evicted locally,
// and they are restored (and re-verified) before they are ever sent to a member. Per the owner's Cloud Sync plan,
// R2 keeps the current revision plus as many older revisions as fit; the current one is never dropped.
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { copyFile, lstat, mkdir, open, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import type { RelayStorageTier } from '../core/relay.js';
import { loadManifest, type SnapshotManifest } from '../core/snapshots.js';
import type { CloudObjectStore } from '../premium/storage.js';

interface Revision { id: string; at: number }
interface TierState { version: 1; uploaded: Record<string, number>; revisions: Revision[]; pending: string[]; problem: string | null }

export interface GroupStorageOptions {
  objectStore: CloudObjectStore;
  /** Durable key prefix for this group, e.g. `groups/<fingerprint>/`. */
  prefix: string;
  /** Folder for this tier's own state and manifest copies (inside the group's folder). */
  dir: string;
  /** Bytes the owner's plan allows in R2 right now. */
  quota: () => number;
  retryMs?: number;
  log?: (line: string) => void;
}

const gib = (n: number) => `${(n / 1024 ** 3).toFixed(n < 1024 ** 3 ? 2 : 1)} GB`;

export class GroupStorage implements RelayStorageTier {
  private state: TierState = { version: 1, uploaded: {}, revisions: [], pending: [], problem: null };
  private readonly inUse = new Map<string, number>();
  private running: Promise<void> | undefined;
  private timer: NodeJS.Timeout | undefined;
  private closed = false;
  private writing: Promise<void> = Promise.resolve();
  private storeDir: string | undefined;

  constructor(private readonly options: GroupStorageOptions) {}

  private get stateFile(): string { return path.join(this.options.dir, 'cloud-storage.json'); }
  private get manifestsDir(): string { return path.join(this.options.dir, 'cloud-manifests'); }
  private key(kind: 'objects' | 'snapshots', name: string): string { return `${this.options.prefix}${kind}/${name}`; }

  async open(storeDir: string): Promise<void> {
    this.storeDir = storeDir;
    await mkdir(this.manifestsDir, { recursive: true });
    try {
      const saved = JSON.parse(await readFile(this.stateFile, 'utf8')) as TierState;
      if (saved?.version !== 1) throw new Error('Unknown cloud storage state');
      this.state = { version: 1, uploaded: saved.uploaded ?? {}, revisions: saved.revisions ?? [], pending: saved.pending ?? [], problem: saved.problem ?? null };
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    if (this.state.pending.length) this.kick();
  }

  /** Make sure the revision a group rests on is in R2 (also covers a crash between commit and the queued copy). */
  async ensure(snapshotId: string | null | undefined): Promise<void> {
    if (!snapshotId || this.state.revisions.some(r => r.id === snapshotId) || this.state.pending.includes(snapshotId)) return;
    this.state.pending.push(snapshotId);
    await this.save();
    this.kick();
  }

  // ---- RelayStorageTier ----

  async admit(_storeDir: string, snapshot: SnapshotManifest): Promise<string | null> {
    const bytes = uniqueBytes([snapshot]);
    const quota = this.options.quota();
    if (bytes <= quota) return null;
    this.state.problem = quota <= 0
      ? 'Cloud Sync is not active for the group owner, so the world stays on the host\'s PC. The owner can renew Cloud Sync or move the group back to their PC.'
      : `This world (${gib(bytes)}) is larger than the owner's Cloud Sync plan (${gib(quota)}), so it stays on the host's PC. Upgrade the plan or make the world smaller.`;
    await this.save();
    return this.state.problem;
  }

  committed(_storeDir: string, snapshotId: string): void {
    void this.ensure(snapshotId).catch(error => this.options.log?.(`Could not queue the cloud copy: ${(error as Error).message}`));
  }

  async hydrate(storeDir: string, snapshotId: string): Promise<() => void> {
    const manifest = await loadManifest(storeDir, snapshotId);
    const hashes = [...new Set(manifest.files.map(f => f.hash))];
    for (const h of hashes) this.inUse.set(h, (this.inUse.get(h) ?? 0) + 1);
    let released = false;
    const release = () => {
      if (released) return; released = true;
      for (const h of hashes) { const n = (this.inUse.get(h) ?? 1) - 1; if (n > 0) this.inUse.set(h, n); else this.inUse.delete(h); }
    };
    try {
      const sizes = new Map(manifest.files.map(f => [f.hash, f.size]));
      for (const hash of hashes) await this.restoreObject(storeDir, hash, sizes.get(hash)!);
      return release;
    } catch (error) { release(); throw error; }
  }

  // ---- views and maintenance ----

  get pendingUpload(): boolean { return this.state.pending.length > 0; }
  get revisions(): number { return this.state.revisions.length; }
  get problem(): string | null { return this.state.problem; }
  get cloudBytes(): number { return Object.values(this.state.uploaded).reduce((a, b) => a + b, 0); }

  /** Remove local copies of files R2 already holds and nobody is being sent right now. Returns bytes freed. */
  async evict(): Promise<number> {
    const storeDir = this.storeDir; if (!storeDir) return 0;
    let freed = 0;
    for (const [hash, size] of Object.entries(this.state.uploaded)) {
      if (this.inUse.has(hash)) continue;
      const file = path.join(storeDir, 'objects', hash);
      try {
        const stat = await lstat(file);
        if (!stat.isFile()) continue;
        await rm(file); freed += stat.size || size;
      } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    }
    return freed;
  }

  /** Wait until every queued revision is in R2 and its retention pass has finished (retrying while R2 is unreachable). */
  async flush(timeoutMs = 60_000): Promise<void> {
    const end = Date.now() + timeoutMs;
    // The queue empties before the retention pass after the last upload ends: wait for the running pass too.
    while ((this.state.pending.length || this.running) && !this.closed) {
      if (Date.now() > end) throw new Error('Timed out waiting for SeedHost Cloud storage');
      if (this.state.pending.length) this.kick();
      await (this.running ?? new Promise(r => setTimeout(r, 50)));
      if (this.state.pending.length && !this.running) await new Promise(r => setTimeout(r, 50));
    }
  }

  /** Delete everything this group keeps in durable storage (after the group left SeedHost Cloud). */
  async purge(): Promise<void> {
    await this.close();
    try {
      const saved = JSON.parse(await readFile(this.stateFile, 'utf8')) as TierState;
      for (const r of saved.revisions ?? []) await this.options.objectStore.deleteObject(this.key('snapshots', `${r.id}.json`));
      for (const hash of Object.keys(saved.uploaded ?? {})) await this.options.objectStore.deleteObject(this.key('objects', hash));
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  }

  async close(): Promise<void> {
    this.closed = true;
    if (this.timer) clearTimeout(this.timer);
    await this.running?.catch(() => undefined);
    await this.writing.catch(() => undefined);
  }

  // ---- internals ----

  private kick(): void {
    if (this.running || this.closed) return;
    if (this.timer) { clearTimeout(this.timer); this.timer = undefined; }
    this.running = this.drain().catch(error => {
      this.options.log?.(`Cloud copy will retry: ${(error as Error).message}`);
      if (!this.closed) { this.timer = setTimeout(() => this.kick(), this.options.retryMs ?? 30_000); this.timer.unref?.(); }
    }).finally(() => { this.running = undefined; });
  }

  private async drain(): Promise<void> {
    const storeDir = this.storeDir; if (!storeDir) return;
    while (this.state.pending.length && !this.closed) {
      const id = this.state.pending[0]!;
      let manifest: SnapshotManifest;
      try { manifest = await loadManifest(storeDir, id); }
      catch (error) {
        // Pruned locally before its copy finished: a newer revision replaced it, nothing to keep.
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        this.state.pending.shift(); await this.save(); continue;
      }
      for (const file of uniqueFiles(manifest)) {
        if (this.state.uploaded[file.hash] !== undefined || this.closed) continue;
        await this.uploadObject(storeDir, file.hash);
        this.state.uploaded[file.hash] = file.size;
        await this.save();
      }
      if (this.closed) return;
      const body = Buffer.from(JSON.stringify(manifest));
      await this.options.objectStore.putObject(this.key('snapshots', `${id}.json`), body, 'application/json');
      await writeFile(path.join(this.manifestsDir, `${id}.json`), body, { mode: 0o600 });
      this.state.revisions = this.state.revisions.filter(r => r.id !== id).concat({ id, at: Date.now() });
      this.state.pending.shift();
      if (uniqueBytes([manifest]) <= this.options.quota()) this.state.problem = null;
      await this.save();
      await this.retain(id);
    }
  }

  private async uploadObject(storeDir: string, hash: string): Promise<void> {
    // Uploads read a private copy: the store may prune or evict while a slow upload runs.
    const temporary = path.join(this.options.dir, `.upload-${randomUUID()}`);
    try {
      await copyFile(path.join(storeDir, 'objects', hash), temporary);
      const actual = await hashFileSha256(temporary);
      if (actual !== hash) throw new Error('A stored world file failed its check before upload');
      await this.options.objectStore.putFile(this.key('objects', hash), temporary, hash);
    } finally { await rm(temporary, { force: true }); }
  }

  /** Drop the oldest revisions until R2 fits the plan; the newest (current) revision always stays. */
  private async retain(current: string): Promise<void> {
    const quota = this.options.quota();
    // A paused or ended plan (dispute, lapse) keeps every revision: worlds are always kept. Retention resumes once
    // the plan is active again.
    if (quota <= 0) return;
    const manifests = new Map<string, SnapshotManifest>();
    for (const r of this.state.revisions) {
      try { manifests.set(r.id, JSON.parse(await readFile(path.join(this.manifestsDir, `${r.id}.json`), 'utf8'))); }
      catch { return; } // Unreadable bookkeeping: keep everything rather than guess.
    }
    const bytes = (ids: string[]) => uniqueBytes(ids.map(id => manifests.get(id)!));
    let kept = this.state.revisions.map(r => r.id);
    while (kept.length > 1 && bytes(kept) > quota) kept = kept.filter(id => id !== kept.find(k => k !== current));
    const dropped = this.state.revisions.map(r => r.id).filter(id => !kept.includes(id));
    if (!dropped.length) return;
    const needed = new Set(kept.flatMap(id => manifests.get(id)!.files.map(f => f.hash)));
    // Bookkeeping first, so a crash never leaves a kept revision pointing at a deleted object.
    this.state.revisions = this.state.revisions.filter(r => kept.includes(r.id));
    const gone = Object.keys(this.state.uploaded).filter(h => !needed.has(h));
    for (const h of gone) delete this.state.uploaded[h];
    await this.save();
    for (const id of dropped) {
      await this.options.objectStore.deleteObject(this.key('snapshots', `${id}.json`)).catch(() => undefined);
      await rm(path.join(this.manifestsDir, `${id}.json`), { force: true });
    }
    for (const h of gone) await this.options.objectStore.deleteObject(this.key('objects', h)).catch(() => undefined);
  }

  private async restoreObject(storeDir: string, hash: string, size: number): Promise<void> {
    const file = path.join(storeDir, 'objects', hash);
    try { const stat = await lstat(file); if (stat.isFile() && stat.size === size) return; } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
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
      await rename(temporary, file);
    } finally { await rm(temporary, { force: true }); }
  }

  private save(): Promise<void> {
    const next = this.writing.then(async () => {
      const temporary = `${this.stateFile}.${randomUUID()}.tmp`;
      const handle = await open(temporary, 'wx', 0o600);
      try { await handle.writeFile(JSON.stringify(this.state)); await handle.sync(); } finally { await handle.close(); }
      await rename(temporary, this.stateFile);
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

function uniqueBytes(manifests: SnapshotManifest[]): number {
  const seen = new Map<string, number>();
  for (const m of manifests) for (const f of m.files) seen.set(f.hash, f.size);
  let total = 0; for (const s of seen.values()) total += s; return total;
}

async function hashFileSha256(file: string): Promise<string> {
  const digest = createHash('sha256');
  await pipeline(createReadStream(file), digest);
  return digest.digest('hex');
}
