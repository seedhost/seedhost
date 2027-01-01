import { createHash, createHmac, randomUUID } from 'node:crypto';
import { lstat, mkdir, readdir, readFile, rename, rm, open } from 'node:fs/promises';
import { createReadStream, openAsBlob } from 'node:fs';
import { Readable } from 'node:stream';
import path from 'node:path';
import { durableWriteFile, renameRetryingWindowsLock, syncDirectory } from '../core/atomic-fs.js';

export interface CloudObjectStore {
  putFile(key: string, file: string, digest: string): Promise<void>;
  openStream(key: string, signal?: AbortSignal): Promise<Readable | null>;
  putObject(key: string, data: Buffer, contentType?: string): Promise<void>;
  getObject(key: string): Promise<Buffer | null>;
  deleteObject(key: string, signal?: AbortSignal): Promise<void>;
  listBackupArchives?(): Promise<string[]>;
  /** Positive evidence that an existing group has no provider objects. Never guess on an unavailable store. */
  emptyGroupPrefix?(prefix: string): Promise<boolean>;
  /** Identity of an immutable, locally written archive, or undefined for a full reread. */
  archiveRevision?(key: string): Promise<string | undefined>;
}

const soloPath = /^users\/[A-Za-z0-9_.-]+\/worlds\/([a-f0-9]{32})\/([a-f0-9]{64})-[a-f0-9-]{36}\.shsync$/;

/** Object paths retain the name at upload even after a user renames their account. */
export function matchesSoloKey(key: string, serverId: unknown, snapshotId: unknown): boolean {
  const match = soloPath.exec(key);
  return !!match && !key.includes('..') && match[1] === serverId && match[2] === snapshotId;
}

const SAFE_OBJECT_KEY = /^[A-Za-z0-9/_.-]{1,256}$/;

function assertSafeKey(key: string): string {
  if (!SAFE_OBJECT_KEY.test(key) || key.includes('..') || key.startsWith('/')) {
    throw new Error(`Unsafe cloud object key: ${key}`);
  }
  return key;
}

/**
 * Local disk object store for self-hosted, dev, and test runs (zero external dependencies).
 */
export class LocalDiskObjectStore implements CloudObjectStore {
  constructor(private readonly rootDir: string) {}

  private resolve(key: string): string {
    const safe = assertSafeKey(key);
    const base = path.resolve(this.rootDir);
    const target = path.resolve(base, safe);
    if (!target.startsWith(base + path.sep)) {
      throw new Error(`Cloud object key escapes storage root: ${key}`);
    }
    return target;
  }

  async archiveRevision(key: string): Promise<string | undefined> {
    // Our local writes always replace the file; they never edit it in place.
    try {
      const s = await lstat(this.resolve(key), { bigint: true });
      if (s.isFile() && s.ino !== 0n && s.nlink === 1n) {
        return [s.dev, s.ino, s.size, s.birthtimeNs, s.mtimeNs, s.ctimeNs].join(':');
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    return undefined;
  }

  async emptyGroupPrefix(prefix: string): Promise<boolean> {
    if (!/^groups\/[a-f0-9]{64}\/$/.test(prefix) || !(await lstat(this.rootDir)).isDirectory()) return false;
    for (const sub of ['groups', prefix.slice(0, -1)]) {
      const info = await lstat(this.resolve(sub)).catch(error => {
        if (error.code !== 'ENOENT') throw error;
        return null;
      });
      if (!info) return true;
      if (!info.isDirectory()) return false;
    }
    return (await readdir(this.resolve(prefix))).length === 0;
  }

  async listBackupArchives(): Promise<string[]> {
    const prefix = 'backups/server-data/';
    const entries = await readdir(this.resolve(prefix), { withFileTypes: true }).catch(error => {
      if (error.code !== 'ENOENT') throw error;
      return [];
    });
    return entries.filter(e => e.isFile() && e.name.endsWith('.shb')).map(e => prefix + e.name);
  }

  // Preserve the concrete two-argument API; CloudObjectStore callers supply the expected digest.
  async putFile(key: string, file: string, digest?: string): Promise<void> {
    const target = this.resolve(key);
    await mkdir(path.dirname(target), { recursive: true });
    if (digest === undefined) return rename(file, target);
    const matches = async (name: string) => {
      const hash = createHash('sha256');
      for await (const chunk of createReadStream(name)) hash.update(chunk);
      return hash.digest('hex') === digest;
    };
    // A group upload retry can target an already durable content-addressed object.
    const existing = await lstat(target).catch(error => {
      if (error.code !== 'ENOENT') throw error;
      return null;
    });
    if (existing?.isFile() && await matches(target)) return;
    const incoming = await lstat(file, { bigint: true });
    await rename(file, target);
    if (!await matches(target)) {
      const now = await lstat(target, { bigint: true });
      if (now.dev === incoming.dev && now.ino === incoming.ino) await rm(target, { force: true });
      throw new Error('The stored cloud backup failed verification. Try the upload again.');
    }
  }

  async openStream(key: string): Promise<Readable | null> {
    try { return (await open(this.resolve(key), 'r')).createReadStream(); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
  }

  async putObject(key: string, data: Buffer): Promise<void> {
    const target = this.resolve(key);
    const dir = path.dirname(target);
    if (!key.endsWith('.json')) return durableWriteFile(target, data, { ensureDir: true });
    // A readback after publishing latest.json is too late: a short write would
    // already have damaged the pointer required for both restore and retry.
    const candidate = path.join(dir, `.${randomUUID()}.tmp`);
    try {
      await durableWriteFile(candidate, data, { ensureDir: true });
      const hash = createHash('sha256');
      for await (const chunk of createReadStream(candidate)) hash.update(chunk);
      if (hash.digest('hex') !== sha256(data)) throw new Error('The replacement cloud record failed verification');
      await renameRetryingWindowsLock(candidate, target);
      await syncDirectory(dir);
    } finally { await rm(candidate, { force: true }); }
  }

  async getObject(key: string): Promise<Buffer | null> {
    const target = this.resolve(key);
    try {
      return await readFile(target);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
  }

  async deleteObject(key: string): Promise<void> {
    await rm(this.resolve(key), { force: true });
  }
}

export interface S3CompatConfig {
  endpoint: string;
  bucket: string;
  region?: string;
  accessKeyId: string;
  secretAccessKey: string;
}

function sha256(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex');
}

function hmac(key: Buffer | string, data: string): Buffer {
  return createHmac('sha256', key).update(data, 'utf8').digest();
}

/**
 * Minimal, dependency-free AWS Signature Version 4 client for Cloudflare R2 & AWS S3.
 */
export class S3CompatObjectStore implements CloudObjectStore {
  private readonly endpoint: URL;
  private readonly region: string;

  constructor(private readonly cfg: S3CompatConfig) {
    this.endpoint = new URL(cfg.endpoint);
    this.region = cfg.region ?? 'auto';
  }

  // `query` is an already-encoded, name-sorted bucket query; it replaces the object key.
  private signHeaders(method: string, key: string, body: Buffer | { digest: string }, contentType?: string, now = new Date(), query = ''): { url: string; headers: Record<string, string> } {
    const safe = query ? '' : assertSafeKey(key);
    const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
    const dateStamp = amzDate.slice(0, 8);
    const payloadHash = Buffer.isBuffer(body) ? sha256(body) : body.digest;
    const encodedPath = `/${encodeURIComponent(this.cfg.bucket)}${safe ? `/${safe.split('/').map(encodeURIComponent).join('/')}` : ''}`;
    const host = this.endpoint.host;

    const headerMap: Record<string, string> = {
      host,
      'x-amz-content-sha256': payloadHash,
      'x-amz-date': amzDate,
    };
    if (contentType) headerMap['content-type'] = contentType;

    const sortedKeys = Object.keys(headerMap).sort();
    const canonicalHeaders = sortedKeys.map((k) => `${k}:${headerMap[k]!.trim()}\n`).join('');
    const signedHeaders = sortedKeys.join(';');
    const canonicalRequest = [method, encodedPath, query, canonicalHeaders, signedHeaders, payloadHash].join('\n');

    const credentialScope = `${dateStamp}/${this.region}/s3/aws4_request`;
    const stringToSign = ['AWS4-HMAC-SHA256', amzDate, credentialScope, sha256(canonicalRequest)].join('\n');

    const kDate = hmac(`AWS4${this.cfg.secretAccessKey}`, dateStamp);
    const kRegion = hmac(kDate, this.region);
    const kService = hmac(kRegion, 's3');
    const kSigning = hmac(kService, 'aws4_request');
    const signature = createHmac('sha256', kSigning).update(stringToSign, 'utf8').digest('hex');

    const headers: Record<string, string> = {
      'x-amz-content-sha256': payloadHash,
      'x-amz-date': amzDate,
      authorization: `AWS4-HMAC-SHA256 Credential=${this.cfg.accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
    };
    if (contentType) headers['content-type'] = contentType;

    return { url: `${this.endpoint.origin}${encodedPath}${query ? `?${query}` : ''}`, headers };
  }

  /** True only for a complete, successful and empty listing of one group's prefix. */
  async emptyGroupPrefix(prefix: string): Promise<boolean> {
    if (!/^groups\/[a-f0-9]{64}\/$/.test(prefix)) return false;
    const query = `list-type=2&max-keys=1&prefix=${encodeURIComponent(prefix)}`;
    const { url, headers } = this.signHeaders('GET', '', Buffer.alloc(0), undefined, new Date(), query);
    const res = await fetch(url, { headers, redirect: 'error', signal: AbortSignal.timeout(60_000) });
    if (!res.ok) { await res.body?.cancel(); throw new Error(`S3/R2 LIST failed (HTTP ${res.status})`); }
    const listing = await res.text();
    return /<ListBucketResult[\s>]/.test(listing) && listing.includes('</ListBucketResult>')
      && listing.includes('<IsTruncated>false</IsTruncated>') && !/<(Contents|CommonPrefixes)[\s>/]/.test(listing);
  }

  // A file-backed Blob gives fetch a Content-Length without holding the archive in RAM.
  async putFile(key: string, file: string, digest: string): Promise<void> {
    const { url, headers } = this.signHeaders('PUT', key, { digest }, 'application/octet-stream');
    const res = await fetch(url, { method: 'PUT', headers, body: await openAsBlob(file), redirect: 'error',
      signal: AbortSignal.timeout(30 * 60 * 1000) });
    await res.body?.cancel();
    if (!res.ok) throw new Error(`S3/R2 PUT failed (HTTP ${res.status})`);
  }

  async openStream(key: string, signal?: AbortSignal): Promise<Readable | null> {
    const { url, headers } = this.signHeaders('GET', key, Buffer.alloc(0));
    const res = await fetch(url, { headers, redirect: 'error', signal: signal ?? AbortSignal.timeout(30 * 60 * 1000) });
    if (!res.ok || !res.body) {
      await res.body?.cancel();
      if (res.status === 404) return null;
      throw new Error(`S3/R2 GET failed (HTTP ${res.status})`);
    }
    return Readable.from(res.body, { objectMode: false });
  }

  async putObject(key: string, data: Buffer, contentType = 'application/octet-stream'): Promise<void> {
    const { url, headers } = this.signHeaders('PUT', key, data, contentType);
    const res = await fetch(url, { method: 'PUT', headers, body: new Uint8Array(data) });
    if (!res.ok) throw new Error(`S3/R2 PUT failed (HTTP ${res.status}): ${await res.text().catch(() => '')}`);
  }

  async getObject(key: string): Promise<Buffer | null> {
    const { url, headers } = this.signHeaders('GET', key, Buffer.alloc(0));
    const res = await fetch(url, { method: 'GET', headers });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`S3/R2 GET failed (HTTP ${res.status})`);
    return Buffer.from(await res.arrayBuffer());
  }

  async deleteObject(key: string, signal?: AbortSignal): Promise<void> {
    const { url, headers } = this.signHeaders('DELETE', key, Buffer.alloc(0));
    const res = await fetch(url, { method: 'DELETE', headers, redirect: 'error', signal });
    await res.body?.cancel();
    if (!res.ok && res.status !== 404) throw new Error(`S3/R2 DELETE failed (HTTP ${res.status})`);
  }
}
