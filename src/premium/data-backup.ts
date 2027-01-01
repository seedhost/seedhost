// Encrypted off-server backups of the Premium service's own records: the Premium database (accounts' Stripe
// customer links, sessions, AI usage) and SeedHost Cloud's group folders (which groups the cloud keeps, each group's
// sealed key, members, ownership ledger, snapshot manifests) plus the exact world bytes those records depend on.
// Backups go to the same object store under backups/server-data/ (docs/cloud-groups.md).
import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes } from 'node:crypto';
import { lstat, realpath, mkdir, mkdtemp, open, readdir, readFile, rename, rm, rmdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { gunzipSync, gzipSync } from 'node:zlib';
import { cacheIntact, overCapacity, RecoveryWorlds, type BackupFile } from './recovery-worlds.js';
import { RecoveryFolders } from './recovery-folders.js';
import { BackupJournal, backupWriter, LATEST, PREFIX, type Archive, type Latest } from './backup-journal.js';
import type { CloudObjectStore } from './storage.js';
import { UPLOAD_ORIGIN } from './upload-cleanup.js';
import type { IdentityVault } from '../core/identity-store.js';
import type { OwnershipState } from '../core/ownership.js';
import { archivedCustody, restoredCustody, verifyGroupRecords, type GroupVerification } from './group-backup.js';

export const RECOVERY_HOLD = 'review-restored-groups.txt';
const MAGIC = Buffer.from('SHB1');
const MAX_BYTES = 512 * 1024 ** 2;
const SQLITE_MAGIC = Buffer.from('SQLite format 3\0');

interface BackupResult { uploaded: boolean; key?: string; bytes?: number; cleanupPendingBytes: number }

function backupKey(hexKey: string): Buffer {
  if (!/^[a-f0-9]{64}$/i.test(hexKey)) throw new Error('The backup key must be 64 hex characters');
  return Buffer.from(hkdfSync('sha256', Buffer.from(hexKey, 'hex'), 'seedhost-server-data-backup', 'v1', 32));
}

function seal(hexKey: string, files: BackupFile[]): Buffer {
  const header = Buffer.from(JSON.stringify({ version: 1, files: files.map(f => ({ path: f.path, size: f.data.length, sha256: sha256(f.data), cacheKey: f.cacheKey })) }));
  if (header.length + 4 > 64 * 1024 ** 2) throw new Error(overCapacity);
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
  const header = JSON.parse(plain.subarray(4, 4 + headerLength).toString('utf8')) as { version: number; files: Array<{ path: string; size: number; sha256: string; cacheKey?: string }> };
  if (header.version !== 1 || !Array.isArray(header.files)) throw new Error('Unknown backup format');
  const files: BackupFile[] = [];
  let at = 4 + headerLength;
  for (const entry of header.files) {
    safeRelative(entry.path);
    const data = plain.subarray(at, at + entry.size); at += entry.size;
    if (data.length !== entry.size || sha256(data) !== entry.sha256) throw new Error(`The backup is damaged (${entry.path})`);
    files.push({ path: entry.path, data, cacheKey: entry.cacheKey });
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
async function sqliteSnapshot(file: string, room: number, capture: (db: DatabaseSync) => void): Promise<Buffer> {
  const copy = `${file}.backup-${randomBytes(6).toString('hex')}.tmp`;
  try {
    const db = new DatabaseSync(file, { readOnly: true });
    try { db.exec(`VACUUM INTO '${copy.replaceAll("'", "''")}'`); } finally { db.close(); }
    // Free pages are gone now; bound the image before holding it in memory.
    if ((await lstat(copy)).size > room) throw new Error(overCapacity);
    const data = await readFile(copy);
    // Archive verification alone would happily certify a truncated VACUUM image.
    const check = new DatabaseSync(copy, { readOnly: true });
    try {
      if (data.length !== (await lstat(copy)).size || check.prepare('PRAGMA quick_check(1)').get()?.quick_check !== 'ok') {
        throw new Error('The server database copy failed verification');
      }
      capture(check);
    } finally { check.close(); }
    return data;
  } finally { await rm(copy, { force: true }); }
}

// Work files can be large, incomplete, or disappear mid-backup. Skip only the names
// generated by the group tier, transfer and snapshot writers in their own directories.
const groupTemporary = /(?:^|\/)groups\/[^/]+\/(?:\.upload-[a-f0-9-]{36}|store\/\.(?:(?:hydrate|staging)-[a-f0-9-]{36}|transfer-[A-Za-z0-9]{6}))$/;

async function collect(root: string, paths: string[], store: CloudObjectStore, limit: number, vault?: IdentityVault, verifyOnly = false) {
  const worlds = new RecoveryWorlds(vault);
  const ledgers = new Map<string, OwnershipState | undefined>();
  const capture = (rel: string, db: DatabaseSync) => {
    worlds.capture(rel, db);
    if (/^cloud\/groups\/[^/]+\/ownership\.sqlite$/.test(rel)) ledgers.set(rel, archivedCustody(db));
  };
  const folders = new RecoveryFolders(root, verifyOnly ? undefined : vault);
  const files: BackupFile[] = [];
  const uploaded = new Map<string, Set<string>>();
  let total = 0;
  // A nested folder replaced by a link after it was listed must not redirect a
  // later read. Compare each path with where it resolves, before and after.
  const direct = async (abs: string) => {
    if (path.relative(abs, await realpath(abs)) !== '') throw new Error('A server backup folder changed or became a link during backup. Check the storage location before retrying.');
  };
  const add = async (rel: string, abs: string, immutable: boolean) => {
    // A world object is already a snapshot. VACUUM would change its content hash.
    let data: Buffer;
    if (!immutable && await isSqlite(abs)) {
      if (verifyOnly) {
        const db = new DatabaseSync(abs, { readOnly: true });
        try {
          if (db.prepare('PRAGMA quick_check(1)').get()?.quick_check !== 'ok') throw new Error('Invalid service database');
          capture(rel, db);
        } finally { db.close(); }
        data = SQLITE_MAGIC;
      } else data = await sqliteSnapshot(abs, limit - total, db => capture(rel, db));
    } else data = await readFile(abs);
    total += data.length;
    if (total > limit) throw new Error(overCapacity);
    files.push({ path: rel, data });
    // Sorted traversal sees the group's state before store/objects. A second read later
    // can claim files were uploaded that this very backup still records as pending.
    if (/(?:^|\/)groups\/[^/]+\/cloud-storage\.json$/.test(rel)) {
      const state = JSON.parse(data.toString('utf8')) as { uploaded?: Record<string, number> };
      uploaded.set(path.posix.dirname(rel), new Set(Object.keys(state.uploaded ?? {})));
    }
  };
  const walk = async (rel: string, abs: string, onLinkedDisk = false): Promise<void> => {
    if (groupTemporary.test(rel) || /^cloud\/groups\/[a-f0-9-]{36}\.staging$/.test(rel)) return;
    let info; try { info = await lstat(abs); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error; }
    if (info.isSymbolicLink() || onLinkedDisk && path.posix.dirname(rel) === 'cloud/groups') {
      abs = await folders.bind(rel, abs, files);
      onLinkedDisk = true;
      info = await lstat(abs);
      if (!info.isDirectory()) throw new Error('The linked cloud group folder changed during backup.');
    }
    if (info.isFile()) {
      const name = path.basename(rel);
      if (/(\.tmp|-wal|-shm|-journal)$/.test(name) || /\.backup-[a-f0-9]+\.tmp$/.test(name)) return;
      const parts = rel.split('/');
      // Uploaded files will be verified and included by reference below.
      const immutable = parts.at(-2) === 'objects' && parts.at(-3) === 'store' && /^[a-f0-9]{64}$/.test(name);
      if (immutable && !verifyOnly) {
        const groupRoot = parts.slice(0, -3).join('/');
        if (uploaded.get(groupRoot)?.has(name)) { worlds.cached.set(rel, abs); return; }
      }
      // A live database is compacted before it counts; everything else is taken as is.
      if ((immutable || verifyOnly || !await isSqlite(abs)) && total + info.size > limit) throw new Error(overCapacity);
      await direct(abs);
      await add(rel, abs, immutable);
      await direct(abs);
      return;
    }
    if (!info.isDirectory()) return;
    await direct(abs);
    const entries = (await readdir(abs)).sort();
    for (const entry of entries) await walk(`${rel}/${entry}`, path.join(abs, entry), onLinkedDisk);
  };
  const base = await realpath(root).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return root;
    throw error;
  });
  for (const p of paths) await walk(safeRelative(p), path.join(base, ...p.split('/')));
  // The Premium service always opens its database before scheduling backups.
  // Other configured roots (e.g. cloud when groups are disabled) may be absent.
  if (paths.includes('premium.sqlite') && !files.some(f => f.path === 'premium.sqlite' && f.data.subarray(0, SQLITE_MAGIC.length).equals(SQLITE_MAGIC))) {
    throw new Error('The Premium database is missing or invalid. No new backup was published.');
  }
  const result = await worlds.include(root, files, store, limit - total, verifyOnly);
  await folders.recheck();
  return { files, result, folders, ledgers };
}

/** Check a restored copy without publishing or deleting anything. Run while stopped. */
export async function verifyRestoredWorlds(root: string, store: CloudObjectStore, vault?: IdentityVault) {
  return (await collect(root, ['premium.sqlite', 'cloud'], store, MAX_BYTES, vault, true)).result;
}

function recordsDigest(files: BackupFile[]): string {
  return sha256(files.map(f => `${f.path}\0${sha256(f.data)}\n`).join(''));
}

/** Read back a new archive before publishing its index. Do not buffer a second archive in memory. */
async function verifyUpload(store: CloudObjectStore, name: string, expected: Buffer): Promise<void> {
  const stream = await store.openStream(name);
  if (!stream) throw new Error('The uploaded server backup is missing');
  let at = 0;
  for await (const part of stream) {
    if (!expected.subarray(at, at + part.length).equals(part)) throw new Error('The uploaded server backup is damaged');
    at += part.length;
  }
  if (at !== expected.length) throw new Error('The uploaded server backup is incomplete');
}

export interface DataBackupOptions extends GroupVerification {
  /** The service's data folder. */
  root: string;
  /** What to back up, relative to root (files or folders). */
  paths: string[];
  store: CloudObjectStore;
  /** 64 hex chars; may differ from the service vault key. */
  key: string;
  /** How many backups to keep (newest). */
  keep?: number;
  /** Optional lower ceiling for constrained recovery storage. */
  maxBytes?: number;
  intervalMs?: number;
  log?: (line: string) => void;
}

export class DataBackups {
  private chain: Promise<unknown> = Promise.resolve();
  private timer: NodeJS.Timeout | undefined;
  private closed = false;
  private verified?: Archive;

  constructor(private readonly options: DataBackupOptions) { backupKey(options.key); }

  /** Back up now unless nothing changed since the last backup. */
  backupNow(): Promise<BackupResult> {
    const run = backupWriter(this.options.root, this.options.store, () => this.run());
    this.chain = run.catch(() => undefined);
    return run;
  }

  private journal() {
    const { store, key, log } = this.options;
    return new BackupJournal(store, {
      encode: state => {
        const blob = seal(key, [{ path: 'writes.json', data: Buffer.from(JSON.stringify(state)) }]);
        return Buffer.from(JSON.stringify({ sealed: blob.toString('base64') }));
      },
      decode: raw => {
        const entry = unseal(key, Buffer.from(JSON.parse(raw.toString('utf8')).sealed, 'base64'));
        if (entry.length !== 1 || entry[0]?.path !== 'writes.json') throw Error('Invalid backup journal');
        return JSON.parse(entry[0].data.toString('utf8'));
      },
      identify: blob => recordsDigest(unseal(key, blob)),
    }, log);
  }

  /** Read-only: also usable when the service disk has been lost. */
  async inventory(additional: string[] = []) {
    const journal = this.journal();
    await journal.open();
    return journal.inventory(additional);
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

  // A matching index describes the intended backup, not what the store still holds.
  // On restart validate that archive just as restore would. Afterwards stream its bytes
  // against the known-good fingerprint, without keeping another full archive in memory.
  private async stillRestorable(latest: Latest): Promise<boolean> {
    const { store, key } = this.options;
    const known = this.verified;
    if (known?.name === latest.key && known.content === latest.contentSha256) {
      if (known.bytes !== latest.bytes) return false;
      const stream = await store.openStream(latest.key);
      if (!stream) return false;
      const hash = createHash('sha256');
      let size = 0;
      for await (const chunk of stream) {
        size += chunk.length;
        if (size > known.bytes) return false;
        hash.update(chunk);
      }
      return size === known.bytes && hash.digest('hex') === known.hash;
    }
    // Let I/O errors propagate: an outage is not evidence that we should rotate history.
    const blob = await store.getObject(latest.key);
    if (!blob || blob.length !== latest.bytes) return false;
    try { if (recordsDigest(unseal(key, blob)) !== latest.contentSha256) return false; }
    catch { return false; }
    this.verified = { name: latest.key, content: latest.contentSha256, bytes: blob.length, hash: sha256(blob) };
    return true;
  }

  private async run(): Promise<BackupResult> {
    const { store, key, root, paths } = this.options;
    const limit = this.options.maxBytes ?? MAX_BYTES;
    if (!Number.isSafeInteger(limit) || limit <= 0) throw new Error('Invalid backup size limit');
    const { files, result, folders, ledgers } = await collect(root, paths, store, Math.min(MAX_BYTES, limit), this.options.vault);
    const contentSha256 = recordsDigest(files);
    const keep = this.options.keep ?? 48;
    if (!Number.isSafeInteger(keep) || keep < 1) throw Error('Invalid backup retention limit');
    const journal = this.journal();
    const previous = await journal.open(true);
    // Cloud may be disabled or only the Premium database may be configured.
    // Do not let a detached volume look like a deliberate empty group list.
    const flags = verifyGroupRecords(files, name => ledgers.get(name), this.options);
    const cloudCatalog = flags.registry || result.hasGroups;
    const cloudDevice = flags.device;
    if (previous?.cloudCatalog && !result.validCatalog || previous?.cloudDevice && !cloudDevice) {
      throw new Error('A cloud group catalog or device identity is missing. Check the data folder before retrying.');
    }
    const unchanged = previous?.contentSha256 === contentSha256 && await this.stillRestorable(previous);
    let item = await journal.resume(unchanged ? null : contentSha256);
    const pending = await journal.reconcile(async () => !!previous && this.stillRestorable(previous));
    if (unchanged) return { uploaded: false, cleanupPendingBytes: pending };
    let firstRevision: string | undefined;
    if (!item) {
      const blob = seal(key, files);
      const name = `${PREFIX}${new Date().toISOString().replace(/[:.]/g, '-')}-${randomBytes(3).toString('hex')}.shb`;
      item = { name, content: contentSha256, bytes: blob.length, hash: sha256(blob) };
      await journal.reserve(item, keep, cloudCatalog, cloudDevice);
      await store.putObject(name, blob);
      if (!previous) firstRevision = await store.archiveRevision?.(name);
      await verifyUpload(store, name, blob);
    }
    await folders.recheck();
    this.verified = item;
    await journal.publish(firstRevision);
    const cleanupPendingBytes = await journal.reconcile(async () => {
      const latest = await readLatest(store);
      if (latest?.key !== item.name) throw Error('The backup index changed during retention. Check storage before retrying.');
      return this.stillRestorable(latest);
    }, true);
    return { uploaded: true, key: item.name, bytes: item.bytes, cleanupPendingBytes };
  }
}

async function readLatest(store: CloudObjectStore): Promise<Latest | null> {
  const raw = await store.getObject(LATEST);
  if (!raw) return null;
  const parsed = JSON.parse(raw.toString('utf8')) as Latest;
  if (typeof parsed?.key !== 'string' || !parsed.key.startsWith(PREFIX)) throw new Error('The backup index is not valid');
  return { ...parsed, history: Array.isArray(parsed.history) ? parsed.history.filter(k => typeof k === 'string' && k.startsWith(PREFIX)) : [] };
}

async function absent(file: string): Promise<boolean> {
  try { await lstat(file); return false; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true; throw error; }
}

async function requireVacant(root: string, top: string, published = false): Promise<void> {
  // A database recovered beside a previous database's WAL/journal is not a clean restore.
  // A journal appearing after publication may belong to a live DB: don't move it away.
  const names = published ? [] : [top];
  // A point-in-time database must never inherit the former writer's permission
  // to remove objects that might have been admitted after capture.
  if (top === 'premium.sqlite') names.push(UPLOAD_ORIGIN);
  if (top.endsWith('.sqlite')) names.push(`${top}-wal`, `${top}-shm`, `${top}-journal`);
  for (const name of names) if (!await absent(path.join(root, name))) {
    throw new Error(`This folder already has server data (${name}); restore into an empty folder`);
  }
}

/** Check actual disk bytes and the complete directory contents before taking a published tree back. */
function restoreVerifier(files: BackupFile[]) {
  const contents = new Map(files.map(file => [file.path, file.data]));
  const children = new Map<string, Set<string>>();
  for (const file of files) {
    for (let rel = file.path; rel.includes('/'); rel = path.posix.dirname(rel)) {
      const parent = path.posix.dirname(rel);
      if (!children.has(parent)) children.set(parent, new Set());
      children.get(parent)!.add(path.posix.basename(rel));
    }
  }
  return async function verify(root: string, rel: string): Promise<void> {
    const target = path.join(root, rel), info = await lstat(target);
    const data = contents.get(rel), names = children.get(rel);
    if (info.isFile() && data && info.size === data.length && (await readFile(target)).equals(data)) return;
    if (info.isDirectory() && names && (await readdir(target)).length === names.size) {
      for (const name of names) await verify(root, `${rel}/${name}`);
      return;
    }
    throw new Error(`The restored server data changed or is damaged (${rel})`);
  };
}

/** Restore the newest backup into `root`. Refuses to overwrite anything that already exists there. */
export async function restoreDataBackup(input: GroupVerification & { requirePremiumDatabase?: boolean; root: string; store: CloudObjectStore; key: string; object?: string; materializeWorlds?: boolean; reviewGroups?: boolean }): Promise<{ files: number; key: string; createdAt?: number }> {
  const latest = input.object ? null : await readLatest(input.store);
  const name = input.object ?? latest?.key;
  if (!name) throw new Error('No server backup was found in this storage');
  const blob = await input.store.getObject(name);
  if (!blob) throw new Error(`The backup ${name} is missing`);
  const archived = unseal(input.key, blob);
  if (archived.some(file => file.path.split('/')[0]!.toLowerCase() === UPLOAD_ORIGIN)) {
    throw new Error('A recovery archive cannot replace the Cloud Sync cleanup identity.');
  }
  if (latest && (latest.bytes !== blob.length || latest.contentSha256 !== recordsDigest(archived))) {
    throw new Error('The restored server records do not match the latest backup index');
  }
  // Preserve cache eviction only if the reconnected tier independently has
  // the exact bytes. Recovery to a new or damaged bucket stages them locally.
  const files: BackupFile[] = [];
  for (const file of archived) {
    if (!input.materializeWorlds && await cacheIntact(input.store, file)) continue;
    files.push(file);
  }
  // A point-in-time ledger cannot prove no ownership changes followed. The
  // operator CLI installs this interlock *before* publishing restored groups.
  if (input.reviewGroups && files.some(f => f.path.startsWith('cloud/groups/') || f.path === 'cloud/cloud-groups.json')) {
    files.unshift({ path: RECOVERY_HOLD, data: Buffer.from('Verify all world files, reconcile ownership and cleanup queues before starting.\n') });
  }
  const tops = [...new Set(files.map(f => f.path.split('/')[0]!))];
  for (const top of tops) await requireVacant(input.root, top);
  await mkdir(input.root, { recursive: true, mode: 0o700 });
  const staging = await mkdtemp(path.join(input.root, '.seedhost-restore-'));
  const stage = await lstat(staging, { bigint: true });
  const sameStage = async () => {
    const now = await lstat(staging, { bigint: true }).catch(() => null);
    return now?.dev === stage.dev && now.ino === stage.ino;
  };
  const verify = restoreVerifier(files);
  const attempted: { top: string; dev: bigint; ino: bigint }[] = [];
  try {
    for (const file of files) {
      const target = path.join(staging, ...file.path.split('/'));
      await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
      await writeFile(target, file.data, { mode: 0o600, flag: 'wx' });
    }
    for (const top of tops) await verify(staging, top);
    if (input.requirePremiumDatabase) {
      try {
        const db = new DatabaseSync(path.join(staging, 'premium.sqlite'), { readOnly: true });
        try {
          if (db.prepare('PRAGMA quick_check(1)').get()?.quick_check !== 'ok') throw new Error('Database check failed');
          db.prepare('SELECT username FROM premium_users LIMIT 1').get();
        } finally { db.close(); }
      } catch (error) { throw new Error('Missing or damaged Premium database. Nothing was restored.', { cause: error }); }
    }
    verifyGroupRecords(archived, name => restoredCustody(path.join(staging, name)), input,
      latest && { registry: !!latest.cloudCatalog, device: !!latest.cloudDevice } || undefined);
    for (const top of tops) {
      if (!await sameStage()) throw new Error('The server restore folder changed');
      const source = path.join(staging, top);
      const { dev, ino } = await lstat(source, { bigint: true });
      await requireVacant(input.root, top);
      // A rename may have landed even if its acknowledgement failed.
      attempted.push({ top, dev, ino });
      await rename(source, path.join(input.root, top));
    }
    for (const top of tops) await verify(input.root, top);
    for (const top of tops) await requireVacant(input.root, top, true);
  } catch (error) {
    const left: string[] = [];
    if (!await sameStage()) throw new Error(`Restore failed: ${(error as Error).message}. The staging folder changed; rollback stopped. Inspect ${staging}.`, { cause: error });
    for (const { top, dev, ino } of attempted.reverse()) {
      const source = path.join(staging, top), target = path.join(input.root, top);
      try {
        if (!await absent(source)) {
          const staged = await lstat(source, { bigint: true });
          if (staged.dev !== dev || staged.ino !== ino) throw new Error('Rollback target occupied');
          continue; // Rename did not land. A conflicting destination is not ours.
        }
        const now = await lstat(target, { bigint: true });
        if (now.dev !== dev || now.ino !== ino) throw new Error('Destination replaced');
        await verify(input.root, top);
        await requireVacant(input.root, top, true);
        await rename(target, source);
      } catch { left.push(top); }
    }
    if (!await sameStage()) left.push('staging folder changed');
    if (left.length) throw new Error(`Restore failed: ${(error as Error).message}. Incomplete rollback (${left.join(', ')}); keep the service stopped and inspect ${staging}.`, { cause: error });
    await rm(staging, { recursive: true, force: true });
    throw error;
  }
  // All data is already published. An empty staging folder left behind is not a failed restore.
  await rmdir(staging).catch(() => undefined);
  return { files: files.length, key: name, ...(latest ? { createdAt: latest.createdAt } : {}) };
}
