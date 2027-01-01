import type { BigIntStats } from 'node:fs';
import { lstat, mkdir, readdir, realpath, rm } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { isServerId } from './saved-state.js';
import { readSnapshot, syncDirectory } from './snapshots.js';
import { writeZip, type ZipEntry } from './zip.js';
import { isValidMirrorPath, DEFAULT_BACKUP_RETENTION, MIN_BACKUP_RETENTION, MAX_BACKUP_RETENTION } from './hosting-prefs.js';

export interface MirrorResult {
  archivePath: string;
  bytes: number;
  fileCount: number;
  prunedArchives: number;
}

function normalizeKey(p: string): string {
  const resolved = path.resolve(p).replaceAll('\\', '/').replace(/\/$/, '');
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isNested(a: string, b: string): boolean {
  const ka = normalizeKey(a);
  const kb = normalizeKey(b);
  return ka === kb || ka.startsWith(kb + '/') || kb.startsWith(ka + '/');
}

export function safeMirrorSlug(serverName: string): string {
  const cleaned = serverName.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[.-]+|[.-]+$/g, '').slice(0, 48).replace(/[.-]+$/g, '');
  if (!cleaned || cleaned === '.' || cleaned === '..') return 'seedhost-world';
  return /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(cleaned) ? `seedhost-${cleaned}` : cleaned;
}

export async function validateMirrorDir(mirrorDir: string, forbiddenRoots: string[]): Promise<string> {
  return (await inspectMirrorDir(mirrorDir, forbiddenRoots)).canonical;
}

async function inspectMirrorDir(mirrorDir: string, forbiddenRoots: string[]) {
  if (!isValidMirrorPath(mirrorDir)) throw new Error('Choose an absolute folder path for backup mirroring');
  const st = await lstat(mirrorDir, { bigint: true }).catch(() => null);
  if (!st || !st.isDirectory() || st.isSymbolicLink()) {
    throw new Error('Backup mirror folder must be an existing ordinary directory (not a symlink)');
  }
  const canonical = await realpath(mirrorDir);
  for (const root of forbiddenRoots) {
    if (!root) continue;
    const canonicalForbidden = await realpath(root).catch(() => path.resolve(root));
    if (isNested(canonical, canonicalForbidden)) {
      throw new Error('Backup mirror folder must be outside SeedHost profile, server, and snapshot folders');
    }
  }
  return { canonical, info: st };
}

async function assertSameDirectory(dir: string, expected: BigIntStats): Promise<void> {
  const current = await lstat(dir, { bigint: true });
  if (!current.isDirectory() || current.dev !== expected.dev || current.ino !== expected.ino) {
    throw new Error('Backup drive changed while saving. Reconnect the original drive and retry.');
  }
}

function timestampTag(date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}_${pad(date.getHours())}-${pad(date.getMinutes())}-${pad(date.getSeconds())}`;
}

export async function mirrorSnapshotToFolder(options: {
  storeDir: string;
  snapshotId: string;
  serverId: string;
  serverName: string;
  mirrorDir: string;
  forbiddenRoots: string[];
  retentionCount?: number;
  /** Old histories lack a base revision. A conflicting archive vetoes replacement. */
  competingRevision?: string;
  /** The choice of save rests on file dates only: copy it, but remove nothing. */
  keepExisting?: boolean;
}): Promise<MirrorResult> {
  if (!isServerId(options.serverId)) throw new Error('Invalid backup server ID');
  const retention = options.retentionCount ?? DEFAULT_BACKUP_RETENTION;
  if (!Number.isInteger(retention) || retention < MIN_BACKUP_RETENTION || retention > MAX_BACKUP_RETENTION) {
    throw new Error('Invalid mirror retention count');
  }
  const { canonical: safeRoot, info: rootStat } = await inspectMirrorDir(options.mirrorDir, options.forbiddenRoots);
  const manifest = await readSnapshot(options.storeDir, options.snapshotId).catch(cause => {
    throw new Error('The latest backup could not be verified. Check the local backup before mirroring. External copies were kept.', { cause });
  });
  if (!manifest.files.length) throw new Error('Snapshot contains no files to mirror');

  const slug = safeMirrorSlug(options.serverName);
  // The persistent world ID survives renames and moves. A space is impossible in a legacy
  // slug, so older installations cannot accidentally share this retention namespace.
  const targetDir = path.join(safeRoot, `SeedHost ${options.serverId}`);
  const relative = path.relative(safeRoot, targetDir);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative) || relative.includes(path.sep)) {
    throw new Error('Mirror server subfolder must stay inside the chosen backup mirror folder');
  }
  // Only create our child, never recreate a mount point that just disappeared.
  try { await mkdir(targetDir); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
  const targetStat = await lstat(targetDir, { bigint: true });
  if (!targetStat.isDirectory() || targetStat.isSymbolicLink()) {
    throw new Error('Mirror server subfolder must be an ordinary directory');
  }

  // Only consider our own files present before writing. Simultaneous writers must never
  // prune one another's new copy. Legacy archives remain outside this folder.
  const pattern = /^\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}-[a-f0-9]{8}-[a-f0-9]{32}-[A-Za-z0-9._-]{1,48}\.zip$/;
  const identity = (s: BigIntStats) => `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`;
  const existing: Array<{ name: string; mtimeMs: number; identity: string }> = [];
  for (const name of await readdir(targetDir)) {
    if (!pattern.test(name)) continue;
    const st = await lstat(path.join(targetDir, name), { bigint: true }).catch(() => null);
    if (st && st.isFile() && !st.isSymbolicLink()) existing.push({ name, mtimeMs: Number(st.mtimeNs) / 1e6, identity: identity(st) });
  }
  existing.sort((a, b) => b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name));
  // This short name fragment is a veto only, never proof that two saves
  // match. A collision also leaves every external copy in place.
  if (options.competingRevision) {
    const other = options.competingRevision.slice(0, 8);
    if (existing.some(({ name }) => name.split('-')[5] === other)) {
      throw new Error('Cannot tell which backup is newer. Make a new local backup with the drive connected. External copies were kept.');
    }
  }
  // Even two retries of the same revision in one second must have different destinations.
  const nonce = randomUUID().replaceAll('-', '');
  const filename = `${timestampTag()}-${options.snapshotId.slice(0, 8)}-${nonce}-${slug}.zip`;
  const archivePath = path.join(targetDir, filename);
  const entries: ZipEntry[] = manifest.files.map((file) => ({
    name: file.path,
    expected: file,
    file: path.join(options.storeDir, 'objects', file.hash),
  }));
  await assertSameDirectory(safeRoot, rootStat);
  await assertSameDirectory(targetDir, targetStat);
  const { bytes } = await writeZip(archivePath, entries);
  const published = identity(await lstat(archivePath, { bigint: true }));
  await syncDirectory(targetDir);
  // writeZip verified the staged bytes. Check the published name and drive again
  // before deleting older copies: a removable volume can disappear or be replaced.
  const checkPublished = async () => {
    await assertSameDirectory(targetDir, targetStat);
    const archive = await lstat(archivePath, { bigint: true });
    if (!archive.isFile() || archive.size !== BigInt(bytes) || identity(archive) !== published) throw new Error('Published backup ZIP failed verification');
  };
  let prunedArchives = 0;
  for (const stale of options.keepExisting ? [] : existing.slice(retention - 1)) {
    const file = path.join(targetDir, stale.name);
    const info = await lstat(file, { bigint: true }).catch(() => null);
    if (!info?.isFile() || identity(info) !== stale.identity) continue;
    await checkPublished();
    try { await rm(file); prunedArchives++; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  }
  await checkPublished();
  return { archivePath, bytes, fileCount: manifest.files.length, prunedArchives };
}
