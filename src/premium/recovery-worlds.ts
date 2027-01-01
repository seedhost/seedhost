// A service archive must stand on its own. Live group rotation, hand-back and
// solo snapshot removal can all retire keys before even the next backup runs.
import { createHash } from 'node:crypto';
import { decodeStoredIdentity, type IdentityVault } from '../core/identity-store.js';
import type { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import { cloudGroupRecords, objectPrefix, type CloudGroupRecord as CatalogEntry } from '../cloud/group-records.js';
import { tierState } from '../cloud/group-storage.js';
import { OwnershipLedger } from '../core/ownership.js';
import { parseManifest } from '../core/snapshots.js';
import { LocalDiskObjectStore, matchesSoloKey, type CloudObjectStore } from './storage.js';

export interface BackupFile { path: string; data: Buffer; cacheKey?: string }
interface Reference { key: string; size: number; hash: string; solo?: boolean }
const hex = /^[a-f0-9]{64}$/;
const groupPath = /^(cloud\/groups\/[A-Za-z0-9_-]+)\/(ownership\.sqlite|cloud-storage\.json)$/;
const sha = (data: Buffer) => createHash('sha256').update(data).digest('hex');

export const overCapacity = 'The server backup is too large. Any previous recovery point was kept. Check backup storage and make a separate synchronized copy before retrying.';

// Bound even a provider that delivers more bytes than the catalog specifies.
async function payload(store: CloudObjectStore, ref: Reference): Promise<Buffer | undefined> {
  const stream = await store.openStream(ref.key);
  if (!stream) return;
  const data = Buffer.allocUnsafe(ref.size);
  let at = 0;
  for await (const part of stream) {
    if (at + part.length > ref.size) return;
    data.set(part, at);
    at += part.length;
  }
  if (at === ref.size && sha(data) === ref.hash) return data;
}

/** Supply only a verified remote cache hit. An outage during restore must
 * never prevent a complete archive from restoring to independent storage. */
export async function cacheIntact(store: CloudObjectStore, file: BackupFile): Promise<boolean> {
  if (!file.cacheKey) return false;
  try {
    const hash = sha(file.data);
    if (!file.path.endsWith(`/store/objects/${hash}`) || !file.cacheKey.endsWith(`/objects/${hash}`)) return false;
    return !!await payload(store, { key: file.cacheKey, size: file.data.length, hash });
  } catch { return false; }
}

export class RecoveryWorlds {
  constructor(private readonly vault?: IdentityVault) {}

  // Use precisely the bytes going into the archive, and the service vault,
  // which can be different from the key protecting the backup itself.
  private checkIdentity(raw: Buffer | undefined, expected?: string): void {
    if (!this.vault) throw new Error('Cloud identity verification needs the original service vault key. Keep the service stopped during recovery.');
    try {
      if (raw) {
        const { fingerprint } = decodeStoredIdentity(raw.toString('utf8'), this.vault);
        if (expected === undefined || fingerprint === expected) return;
      }
    } catch { /* Do not log vault or key details. */ }
    throw new Error('Missing or damaged cloud identity. Check the service vault key and identity files before retrying.');
  }

  private validCatalog = false;
  private readonly empty = new Map<string, { group: string; tiered: boolean }>();
  private readonly heads = new Map<string, string>();
  private readonly required = new Map<string, Reference>();
  readonly cached = new Map<string, string>();

  // Read the actual VACUUM image, not the changing live database. A completed
  // ownership transaction can precede both the tier queue and its first upload.
  capture(rel: string, db: DatabaseSync): void {
    if (rel === 'premium.sqlite') {
      if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='cloud_snapshots'").get()) return;
      const rows = db.prepare('SELECT object_key, server_id, snapshot_id, size_bytes, sha256 FROM cloud_snapshots ORDER BY object_key');
      for (const row of rows.iterate()) {
        const key = String(row.object_key);
        if (!matchesSoloKey(key, row.server_id, row.snapshot_id)) {
          throw new Error('A world backup record does not match its storage key');
        }
        this.require(`objects/${key}`, { key, size: Number(row.size_bytes), hash: String(row.sha256), solo: true });
      }
    } else if (groupPath.test(rel) && rel.endsWith('/ownership.sqlite')) {
      const row = db.prepare('SELECT data FROM ownership WHERE id=1').get();
      const dir = path.posix.dirname(rel);
      if (row) this.heads.set(dir, JSON.parse(String(row.data)).snapshotId);
      else {
        const receipt = OwnershipLedger.emptyGroupReceipt(db);
        if (receipt) this.empty.set(dir, receipt);
      }
    }
  }

  private require(rel: string, ref: Reference): void {
    const other = this.required.get(rel);
    if (!Number.isSafeInteger(ref.size) || ref.size < 0 || !hex.test(ref.hash)
        || other && (other.hash !== ref.hash || other.key !== ref.key || other.size !== ref.size)) {
      throw new Error(`Inconsistent world file record: ${rel}`);
    }
    this.required.set(rel, ref);
  }

  private catalog(files: Map<string, Buffer>, groups: Set<string>): Map<string, CatalogEntry> {
    const records = new Map<string, CatalogEntry>();
    const device = files.get('cloud/device/identity.json');
    if (device) this.checkIdentity(device);
    const data = files.get('cloud/cloud-groups.json');
    if (!data) {
      if ([...groups].some(dir => files.has(`${dir}/identity.json`))) throw new Error('Missing cloud group catalog');
      return records;
    }
    let parsed;
    try { parsed = JSON.parse(data.toString('utf8')); }
    catch { if (!groups.size) return records; }
    if (parsed?.version === undefined && !this.heads.size && !parsed?.groups?.some?.((g: CatalogEntry) => g?.group)) return records;
    const entries = cloudGroupRecords(parsed);
    if (!device && entries.some(record => !record.releasedAt)) throw new Error('Missing cloud device identity.');
    this.validCatalog = true;
    for (const record of entries) {
      // Never follow an absolute path copied from another machine.
      const name = path.posix.basename(String(record?.root).replaceAll('\\', '/'));
      const dir = `cloud/groups/${name}`;
      if (!/^[A-Za-z0-9_-]+$/.test(name) || records.has(dir)
          || !record.releasedAt && !this.heads.has(dir) && this.empty.get(dir)?.group !== record.group) {
        throw new Error('A cloud world is missing its group folder or ownership record');
      }
      if (!record.releasedAt) {
        const config = files.get(`${dir}/relay.json`), raw = files.get(`${dir}/identity.json`);
        this.checkIdentity(raw, record.group);
        const relay = config && JSON.parse(config.toString('utf8'));
        if (relay?.version !== 1 || !Array.isArray(relay.trusted) || !Array.isArray(relay.history)
            || this.empty.has(dir) && relay.history.length) {
          throw new Error('Missing or damaged cloud group identity or membership');
        }
      }
      records.set(dir, record);
    }
    return records;
  }

  async include(root: string, files: BackupFile[], store: CloudObjectStore, remaining: number, verifyOnly = false) {
    const captured = new Map(files.map(f => [f.path, f.data]));
    const groups = new Set(this.heads.keys());
    const withManifests = new Set<string>();
    for (const rel of captured.keys()) {
      if (groupPath.test(rel)) groups.add(path.posix.dirname(rel));
      const manifest = /^(cloud\/groups\/[A-Za-z0-9_-]+)\/(?:cloud-manifests|store\/snapshots)\//.exec(rel);
      if (manifest?.[1]) withManifests.add(manifest[1]);
      const mirror = /^(cloud\/groups\/[A-Za-z0-9_-]+)\/cloud-manifests\/[^/]+\.json$/.exec(rel);
      if (mirror && !captured.has(`${mirror[1]}/cloud-storage.json`)) {
        throw new Error('Missing cloud storage record for a retained world');
      }
    }
    const records = this.catalog(captured, groups);
    for (const dir of groups) {
      const record = records.get(dir);
      if (!record && captured.has(`${dir}/identity.json`)) throw new Error('A cloud group is missing from the catalog');
      if (record?.releasedAt) continue; // Returned to the owner. Never resurrect a retired group.
      const prefix = record ? objectPrefix(record) : `groups/${path.posix.basename(dir)}/`;
      const state = captured.get(`${dir}/cloud-storage.json`);
      const tier = state && tierState(state.toString('utf8'), prefix);
      if (tier?.purging && record) throw new Error('An active group has an incomplete purge');
      const ids = new Set([...(tier?.revisions.map(r => r.id) ?? []), ...(tier?.pending ?? [])]);
      const empty = this.empty.get(dir);
      if (empty && (empty.tiered && !tier || ids.size || withManifests.has(dir)
          || tier && (Object.keys(tier.uploaded).length || Object.keys(tier.removals).length))) {
        throw new Error('An empty cloud group has missing or conflicting storage records. Check the original service before retrying.');
      }
      if (this.heads.has(dir)) ids.add(this.heads.get(dir)!);
      for (const id of ids) {
        if (typeof id !== 'string' || !hex.test(id)) throw new Error('Invalid world snapshot ID');
        const rel = `${dir}/store/snapshots/${id}.json`;
        const manifest = captured.get(rel) ?? captured.get(`${dir}/cloud-manifests/${id}.json`)
          ?? await store.getObject(`${prefix}snapshots/${id}.json`);
        if (!manifest) throw new Error(`Missing world manifest: ${id}`);
        const snapshot = parseManifest(JSON.parse(manifest.toString('utf8')), id);
        if (!captured.has(rel)) {
          if (verifyOnly) throw new Error(`Missing local world manifest: ${id}`);
          if ((remaining -= manifest.length) < 0) throw new Error(overCapacity);
          files.push({ path: rel, data: manifest });
        }
        for (const { hash, size } of snapshot.files) {
          this.require(`${dir}/store/objects/${hash}`, { key: `${prefix}objects/${hash}`, size, hash });
        }
      }
    }
    const disk = new LocalDiskObjectStore(path.join(root, 'objects'));
    const missing: string[] = [];
    for (const [rel, ref] of this.required) {
      const copy = captured.get(rel);
      if (copy && copy.length === ref.size && sha(copy) === ref.hash) continue;
      if (!copy && (remaining -= ref.size) < 0) throw new Error(overCapacity);
      // Never certify a corrupt copy that restore would put ahead of a good one.
      let data: Buffer | undefined;
      if (!copy) {
        if (ref.solo && !verifyOnly) data = await payload(disk, ref);
        // A restored copy may be the only surviving copy despite an old upload flag.
        const cached = this.cached.get(rel);
        if (cached) data = await payload(new LocalDiskObjectStore(path.dirname(cached)), { ...ref, key: path.basename(cached) });
        data ??= await payload(store, ref);
      }
      if (!data) {
        if (!verifyOnly) throw new Error(`Missing or damaged world file: ${rel}. Check storage and retry. No backup was replaced.`);
        missing.push(rel);
      } else if (!verifyOnly) {
        files.push({ path: rel, data, ...(!ref.solo && { cacheKey: ref.key }) });
      }
    }
    return { checked: this.required.size, missing, hasGroups: records.size > 0, validCatalog: this.validCatalog };
  }
}
