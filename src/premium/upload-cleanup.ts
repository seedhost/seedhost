import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { durableWriteFile } from '../core/atomic-fs.js';
import { matchesSoloKey, type CloudObjectStore, type S3CompatConfig } from './storage.js';
import type { CloudUpload, PremiumStore } from './store.js';

// S3 PUTs can last 30 minutes. Do not read a single early 404 as proof
// that an interrupted PUT will never arrive.
const SETTLE_MS = 60 * 60_000;
// A refused removal re-reads the whole object, so don't repeat it every sweep.
const REFUSED_MS = 15 * 60_000;
export const UPLOAD_ORIGIN = 'cloud-upload-origin';

/** One writer per service root. The origin is deliberately outside the
 * archived database: a restored point may predate a successful INSERT. */
export class UploadCleanup {
  private source = '';
  private readonly active = new Set<string>();
  private cursor = '';
  private draining?: Promise<void>;
  private stopping = new AbortController();
  private readonly refused = new Map<string, number>();

  constructor(private readonly store: PremiumStore, private readonly objects: CloudObjectStore) {}

  async open(root: string, s3?: S3CompatConfig): Promise<void> {
    this.stopping = new AbortController();
    this.refused.clear();
    const file = path.join(root, UPLOAD_ORIGIN);
    const id = await readFile(file, 'utf8').catch(async error => {
      if (error.code !== 'ENOENT') throw error;
      const value = randomUUID();
      await durableWriteFile(file, value, { verify: true });
      return value;
    });
    if (!/^[a-f0-9-]{36}$/.test(id)) throw new Error('Check the Cloud Sync upload journal before starting the service.');
    const target = s3 ? [new URL(s3.endpoint).origin, s3.bucket] : [path.resolve(root, 'objects')];
    this.source = JSON.stringify([id, ...target]);
  }

  private origin(upload: Omit<CloudUpload, 'origin'>): string {
    return createHash('sha256').update(JSON.stringify([this.source, upload.objectKey, upload.sizeBytes, upload.sha256])).digest('hex');
  }

  begin(username: string, file: Omit<CloudUpload, 'origin'>): CloudUpload {
    const upload = { ...file, origin: this.origin(file) };
    this.store.reserveCloudUpload(username, upload, Date.now() + SETTLE_MS);
    this.active.add(upload.objectKey);
    return upload;
  }

  end(upload: CloudUpload): void { this.active.delete(upload.objectKey); }

  async rejected(upload: CloudUpload, uncertainPut: boolean): Promise<boolean> {
    const when = uncertainPut ? Date.now() + SETTLE_MS : 0;
    if (!this.store.scheduleUploadCleanup(upload, when) || uncertainPut) return false;
    return this.attempt(upload);
  }

  // One bounded page per pass. A permanently unavailable first key must
  // neither starve later keys nor cause two drains to race one another.
  retry(scheduled = false): Promise<void> {
    return this.draining ??= this.drain(scheduled).finally(() => { this.draining = undefined; });
  }

  async stop(): Promise<void> { this.stopping.abort(); await this.draining; }

  private async drain(scheduled: boolean): Promise<void> {
    const rows = this.store.pendingCloudUploads(this.cursor, Date.now());
    for (const upload of rows) {
      if (this.stopping.signal.aborted) break;
      if (scheduled && (this.refused.get(upload.objectKey) ?? 0) > Date.now()) continue;
      if (!this.active.has(upload.objectKey)) await this.attempt(upload).catch(() => false);
    }
    this.cursor = rows.length === 32 ? rows[rows.length - 1]!.objectKey : '';
  }

  private async attempt(upload: CloudUpload): Promise<boolean> {
    let removed = false;
    try { removed = await this.remove(upload); }
    finally {
      // In memory only: a restart or an explicit retry still tries at once.
      if (removed) this.refused.delete(upload.objectKey);
      else this.refused.set(upload.objectKey, Date.now() + REFUSED_MS);
    }
    return removed;
  }

  private async remove(upload: CloudUpload): Promise<boolean> {
    const key = upload.objectKey;
    if (!matchesSoloKey(key, upload.serverId, upload.snapshotId) || this.origin(upload) !== upload.origin
        || this.store.referencesObject(key)) return false;
    // Never remove an unexpected replacement, even at a well-formed key.
    const signal = AbortSignal.any([this.stopping.signal, AbortSignal.timeout(30 * 60_000)]);
    signal.throwIfAborted();
    const existing = await this.objects.openStream(key, signal);
    if (existing) {
      const hash = createHash('sha256');
      let size = 0;
      for await (const chunk of existing) {
        signal.throwIfAborted();
        size += chunk.length;
        if (size > upload.sizeBytes) return false;
        hash.update(chunk);
      }
      if (size !== upload.sizeBytes || hash.digest('hex') !== upload.sha256
          || this.store.referencesObject(key) || !this.store.scheduleUploadCleanup(upload, 0)) return false;
      signal.throwIfAborted();
      await this.objects.deleteObject(key, signal).catch(() => undefined);
      const remaining = await this.objects.openStream(key, signal);
      if (remaining) { remaining.destroy(); return false; }
    }
    signal.throwIfAborted();
    this.store.finishUploadCleanup(upload);
    return true;
  }
}
