// Encrypted off-server backups of the Premium service's own records: the Premium database (accounts' Stripe
// customer links, sessions, AI usage) and SeedHost Cloud's group folders (which groups the cloud keeps, each group's
// sealed key, members, ownership ledger, snapshot manifests). World files that R2 already holds are left out; they
// come back from R2 on demand. Backups go to the same object store under backups/server-data/ (docs/cloud-groups.md).
import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes } from 'node:crypto';
import { lstat, mkdir, open, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { gunzipSync, gzipSync } from 'node:zlib';
import type { CloudObjectStore } from './storage.js';

const PREFIX = 'backups/server-data/';
const LATEST = `${PREFIX}latest.json`;
const MAGIC = Buffer.from('SHB1');
const MAX_BYTES = 512 * 1024 ** 2;
const SQLITE_MAGIC = Buffer.from('SQLite format 3\0');

interface BackupFile { path: string; data: Buffer }
interface Latest { version: 1; key: string; createdAt: number; contentSha256: string; bytes: number; history: string[] }

function backupKey(hexKey: string): Buffer {
  if (!/^[a-f0-9]{64}$/i.test(hexKey)) throw new Error('The backup key must be 64 hex characters');
  return Buffer.from(hkdfSync('sha256', Buffer.from(hexKey, 'hex'), 'seedhost-server-data-backup', 'v1', 32));
}

function seal(hexKey: string, files: BackupFile[]): Buffer {
  const header = Buffer.from(JSON.stringify({ version: 1, files: files.map(f => ({ path: f.path, size: f.data.length, sha256: sha256(f.data) })) }));
  const length = Buffer.alloc(4); length.writeUInt32BE(header.length);
  const plain = gzipSync(Buffer.concat([length, header, ...files.map(f => f.data)]));
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', backupKey(hexKey), iv);
  cipher.setAAD(MAGIC);
  const body = Buffer.concat([cipher.update(plain), cipher.final()]);
  return Buffer.concat([MAGIC, iv, cipher.getAuthTag(), body]);
}

function unseal(hexKey: string, blob: Buffer): BackupFile[] {
  let plain: Buffer;
  try {
    if (!blob.subarray(0, 4).equals(MAGIC)) throw new Error('magic');
    const decipher = createDecipheriv('aes-256-gcm', backupKey(hexKey), blob.subarray(4, 16));
    decipher.setAAD(MAGIC);
    decipher.setAuthTag(blob.subarray(16, 32));
    plain = gunzipSync(Buffer.concat([decipher.update(blob.subarray(32)), decipher.final()]), { maxOutputLength: MAX_BYTES + 64 * 1024 ** 2 });
  } catch { throw new Error('The backup could not be decrypted (wrong key, or the backup is damaged)'); }
  const headerLength = plain.readUInt32BE(0);
  const header = JSON.parse(plain.subarray(4, 4 + headerLength).toString('utf8')) as { version: number; files: Array<{ path: string; size: number; sha256: string }> };
  if (header.version !== 1 || !Array.isArray(header.files)) throw new Error('Unknown backup format');
  const files: BackupFile[] = [];
  let at = 4 + headerLength;
  for (const entry of header.files) {
    safeRelative(entry.path);
    const data = plain.subarray(at, at + entry.size); at += entry.size;
    if (data.length !== entry.size || sha256(data) !== entry.sha256) throw new Error(`The backup is damaged (${entry.path})`);
    files.push({ path: entry.path, data });
  }
  if (at !== plain.length) throw new Error('The backup is damaged (trailing data)');
  return files;
}

/** Test hook: seal arbitrary entries (used to prove restore refuses unsafe paths). */
export const sealBackupForTest = seal;

function sha256(data: Buffer | string): string { return createHash('sha256').update(data).digest('hex'); }

function safeRelative(rel: string): string {
  if (typeof rel !== 'string' || !rel || rel.includes('\\') || rel.includes('\0') || path.posix.isAbsolute(rel) || /^[a-zA-Z]:/.test(rel)
    || rel.split('/').some(part => part === '' || part === '.' || part === '..')) throw new Error(`The backup has an unsafe path: ${JSON.stringify(rel)}`);
  return rel;
}

async function isSqlite(file: string): Promise<boolean> {
  const handle = await open(file, 'r');
  try { const head = Buffer.alloc(16); const { bytesRead } = await handle.read(head, 0, 16, 0); return bytesRead === 16 && head.equals(SQLITE_MAGIC); }
  finally { await handle.close(); }
}

/** A consistent copy of a live SQLite database, including rows still in its WAL. */
async function sqliteSnapshot(file: string): Promise<Buffer> {
  const copy = `${file}.backup-${randomBytes(6).toString('hex')}.tmp`;
  try {
    const db = new DatabaseSync(file, { readOnly: true });
    try { db.exec(`VACUUM INTO '${copy.replaceAll("'", "''")}'`); } finally { db.close(); }
    return await readFile(copy);
  } finally { await rm(copy, { force: true }); }
}

/** World files a group's cloud tier has already copied to durable storage (left out of backups). */
async function uploadedObjects(groupRoot: string): Promise<Set<string>> {
  try {
    const state = JSON.parse(await readFile(path.join(groupRoot, 'cloud-storage.json'), 'utf8')) as { uploaded?: Record<string, number> };
    return new Set(Object.keys(state.uploaded ?? {}));
  } catch { return new Set(); }
}

async function collect(root: string, paths: string[]): Promise<BackupFile[]> {
  const files: BackupFile[] = [];
  let total = 0;
  const add = async (rel: string) => {
    const abs = path.join(root, ...rel.split('/'));
    const data = await isSqlite(abs) ? await sqliteSnapshot(abs) : await readFile(abs);
    total += data.length;
    if (total > MAX_BYTES) throw new Error('The server records are too large to back up');
    files.push({ path: rel, data });
  };
  const walk = async (rel: string): Promise<void> => {
    const abs = path.join(root, ...rel.split('/'));
    let info; try { info = await lstat(abs); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error; }
    if (info.isSymbolicLink()) return;
    if (info.isFile()) {
      const name = path.basename(rel);
      if (/(\.tmp|-wal|-shm|-journal)$/.test(name) || /\.backup-[a-f0-9]+\.tmp$/.test(name)) return;
      const parts = rel.split('/');
      // <group>/store/objects/<hash>: skip when R2 already has it.
      if (parts.length >= 3 && parts.at(-2) === 'objects' && parts.at(-3) === 'store' && /^[a-f0-9]{64}$/.test(name)) {
        const groupRoot = path.join(root, ...parts.slice(0, -3));
        if ((await uploadedCache(groupRoot)).has(name)) return;
      }
      await add(rel);
      return;
    }
    if (!info.isDirectory()) return;
    for (const entry of (await readdir(abs)).sort()) await walk(`${rel}/${entry}`);
  };
  const cache = new Map<string, Promise<Set<string>>>();
  const uploadedCache = (dir: string) => { let hit = cache.get(dir); if (!hit) { hit = uploadedObjects(dir); cache.set(dir, hit); } return hit; };
  for (const p of paths) await walk(safeRelative(p));
  return files;
}

export interface DataBackupOptions {
  /** The service's data folder. */
  root: string;
  /** What to back up, relative to root (files or folders). */
  paths: string[];
  store: CloudObjectStore;
  /** 64 hex chars; the service derives it from SEEDHOST_CLOUD_VAULT_KEY. */
  key: string;
  /** How many backups to keep (newest). */
  keep?: number;
  intervalMs?: number;
  log?: (line: string) => void;
}

export class DataBackups {
  private chain: Promise<unknown> = Promise.resolve();
  private timer: NodeJS.Timeout | undefined;
  private closed = false;

  constructor(private readonly options: DataBackupOptions) { backupKey(options.key); }

  /** Back up now unless nothing changed since the last backup. */
  backupNow(): Promise<{ uploaded: boolean; key?: string; bytes?: number }> {
    const run = this.chain.then(() => this.run(), () => this.run());
    this.chain = run.catch(() => undefined);
    return run;
  }

  start(): void {
    const every = this.options.intervalMs ?? 10 * 60_000;
    const tick = (delay: number) => {
      if (this.closed) return;
      this.timer = setTimeout(async () => {
        try { const r = await this.backupNow(); if (r.uploaded) this.options.log?.(`Server records backed up (${r.bytes} bytes).`); }
        catch (error) { this.options.log?.(`Server records backup failed, will retry: ${(error as Error).message}`); }
        tick(every);
      }, delay);
      this.timer.unref?.();
    };
    tick(Math.min(every, 30_000));
  }

  async close(): Promise<void> {
    this.closed = true;
    if (this.timer) clearTimeout(this.timer);
    await this.chain;
  }

  private async run(): Promise<{ uploaded: boolean; key?: string; bytes?: number }> {
    const { store, key, root, paths } = this.options;
    const files = await collect(root, paths);
    const contentSha256 = sha256(files.map(f => `${f.path}\0${sha256(f.data)}\n`).join(''));
    const previous = await readLatest(store);
    if (previous?.contentSha256 === contentSha256) return { uploaded: false };
    const blob = seal(key, files);
    const name = `${PREFIX}${new Date().toISOString().replace(/[:.]/g, '-')}-${randomBytes(3).toString('hex')}.shb`;
    await store.putObject(name, blob);
    const keep = Math.max(1, this.options.keep ?? 48);
    const history = [...(previous?.history ?? []), name];
    const dropped = history.splice(0, Math.max(0, history.length - keep));
    const latest: Latest = { version: 1, key: name, createdAt: Date.now(), contentSha256, bytes: blob.length, history };
    await store.putObject(LATEST, Buffer.from(JSON.stringify(latest)), 'application/json');
    for (const old of dropped) await store.deleteObject(old).catch(error => this.options.log?.(`Could not delete old backup ${old}: ${(error as Error).message}`));
    return { uploaded: true, key: name, bytes: blob.length };
  }
}

async function readLatest(store: CloudObjectStore): Promise<Latest | null> {
  const raw = await store.getObject(LATEST);
  if (!raw) return null;
  const parsed = JSON.parse(raw.toString('utf8')) as Latest;
  if (typeof parsed?.key !== 'string' || !parsed.key.startsWith(PREFIX)) throw new Error('The backup index is not valid');
  return { ...parsed, history: Array.isArray(parsed.history) ? parsed.history.filter(k => typeof k === 'string' && k.startsWith(PREFIX)) : [] };
}

/** Restore the newest backup into `root`. Refuses to overwrite anything that already exists there. */
export async function restoreDataBackup(input: { root: string; store: CloudObjectStore; key: string; object?: string }): Promise<{ files: number; key: string; createdAt?: number }> {
  const latest = input.object ? null : await readLatest(input.store);
  const name = input.object ?? latest?.key;
  if (!name) throw new Error('No server backup was found in this storage');
  const blob = await input.store.getObject(name);
  if (!blob) throw new Error(`The backup ${name} is missing`);
  const files = unseal(input.key, blob);
  const tops = [...new Set(files.map(f => f.path.split('/')[0]!))];
  for (const top of tops) {
    try { await lstat(path.join(input.root, top)); throw new Error(`This folder already has server data (${top}); restore into an empty folder`); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  }
  await mkdir(input.root, { recursive: true, mode: 0o700 });
  const staging = path.join(input.root, `.seedhost-restore-${randomBytes(6).toString('hex')}`);
  try {
    for (const file of files) {
      const target = path.join(staging, ...file.path.split('/'));
      await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
      await writeFile(target, file.data, { mode: 0o600, flag: 'wx' });
    }
    for (const top of tops) await rename(path.join(staging, top), path.join(input.root, top));
  } finally { await rm(staging, { recursive: true, force: true }); }
  return { files: files.length, key: name, ...(latest ? { createdAt: latest.createdAt } : {}) };
}
