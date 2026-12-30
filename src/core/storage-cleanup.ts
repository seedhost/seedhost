// "Free up space": the categories of disk space SeedHost can clear, and the small file helpers that size them.
// Deciding WHAT is safe to delete (worlds, backups, ownership) lives in application.ts.
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, readdir, realpath, rmdir, unlink } from 'node:fs/promises';
import path from 'node:path';
import { assertSafeStore, loadManifest } from './snapshots.js';

export const STORAGE_CATEGORIES = [
  'old-backups', 'unused-store', 'old-server-copies', 'unfinished', 'mod-downloads',
  'java-runtimes', 'old-updates', 'old-logs', 'startup-cache',
] as const;
export type StorageCategoryId = typeof STORAGE_CATEGORIES[number];
export type StorageScope = 'world' | 'app';

/** Ticked unless the user unticks it. Java is downloaded again only when a world needs it, so it is opt-in. */
export function selectedByDefault(id: StorageCategoryId): boolean { return id !== 'java-runtimes'; }
export function isStorageCategory(value: unknown): value is StorageCategoryId {
  return typeof value === 'string' && (STORAGE_CATEGORIES as readonly string[]).includes(value);
}
export function isStorageScope(value: unknown): value is StorageScope { return value === 'world' || value === 'app'; }

/** Leftovers touched more recently than this may still be in use (a download, an install, a transfer). */
export const LEFTOVER_AGE_MS = 10 * 60 * 1000;

export interface StorageCategoryView { id: StorageCategoryId; bytes: number; items: number; selected: boolean }
export interface StorageScan { review: string; scope: StorageScope; serverId: string | null; categories: StorageCategoryView[]; totalBytes: number }
export interface FreeUpSpaceResult { changed?: boolean; scope: StorageScope; freedBytes: number; categories: Array<{ id: StorageCategoryId; freedBytes: number; items: number }> }

/** Before a user-requested cleanup, verify that the retained current backups are readable.
 * The caller holds the operation lock and supplies all affected heads in this store.
 * Unlike the read-only size preview, this check must see the actual bytes, not just file sizes. */
export async function assertCleanupBackups(storeDir: string, heads: readonly string[]): Promise<void> {
  try {
    await assertSafeStore(storeDir);
    const verified = new Map<string, number>();
    for (const id of new Set(heads)) {
      const manifest = await loadManifest(storeDir, id);
      for (const { hash, size } of manifest.files) {
        if (verified.get(hash) === size) continue;
        const file = path.join(storeDir, 'objects', hash);
        const info = await lstat(file);
        if (!info.isFile() || info.size !== size) throw new Error('Invalid backup object');
        const digest = createHash('sha256');
        for await (const chunk of createReadStream(file)) digest.update(chunk);
        if (digest.digest('hex') !== hash) throw new Error('Backup object integrity mismatch');
        verified.set(hash, size);
      }
    }
  } catch (error) {
    throw new Error('The current backup could not be verified. Older backups were kept. Check the drive and back up again.', { cause: error });
  }
}

// A category directory can be a junction even when each child looks ordinary.
// Never plan a recursive removal through an alias to a different location.
async function directPath(target: string): Promise<boolean> {
  try { return path.relative(path.resolve(target), await realpath(target)) === ''; }
  catch { return false; }
}

interface ReviewedEntry { file: string; directory: boolean; identity: string; stamp: string }

function identities(stat: import('node:fs').BigIntStats) {
  const identity = `${stat.dev}:${stat.ino}`;
  return { identity, stamp: `${identity}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}` };
}

/** Null for missing, shared, redirected or incompletely readable trees. A digest, not a list of
 * every path, survives the preview. Collect the entries only during the final recheck. */
export async function treeInfo(target: string, inventory?: ReviewedEntry[]) {
  if (!await directPath(target)) return null;
  const digest = createHash('sha256');
  let bytes = 0, newestMs = -Infinity;
  const walk = async (file: string): Promise<boolean> => {
    const info = await lstat(file, { bigint: true });
    const directory = info.isDirectory();
    if (!directory && (!info.isFile() || info.nlink !== 1n)) throw new Error('Linked or shared file');
    const revision = identities(info);
    digest.update(JSON.stringify([file, directory, revision.stamp]));
    inventory?.push({ file, directory, ...revision });
    newestMs = Math.max(newestMs, Number(info.mtimeMs));
    if (directory) {
      for (const name of (await readdir(file)).sort()) await walk(path.join(file, name));
    } else bytes += Number(info.size);
    return directory;
  };
  try {
    const directory = await walk(target);
    return { bytes, newestMs, directory, revision: digest.digest('hex') };
  } catch { return null; }
}

/** Never recursively remove a changing directory: a new child was not part of the review. */
export async function removeReviewedTree(target: string, revision: string) {
  const inventory: ReviewedEntry[] = [];
  let freedBytes = 0, complete = true;
  if ((await treeInfo(target, inventory))?.revision !== revision) return { freedBytes, complete: false };
  for (const entry of inventory.reverse()) {
    try {
      if (!await directPath(entry.file)) { complete = false; continue; }
      const info = await lstat(entry.file, { bigint: true });
      if (entry.directory) {
        // Removing reviewed children changes the directory timestamps.
        if (!info.isDirectory() || identities(info).identity !== entry.identity) { complete = false; continue; }
        await rmdir(entry.file);
      } else {
        if (!info.isFile() || info.nlink !== 1n || identities(info).stamp !== entry.stamp) { complete = false; continue; }
        await unlink(entry.file);
        freedBytes += Number(info.size);
      }
    } catch { complete = false; }
  }
  return { freedBytes, complete };
}

/** Entries of a folder (empty when it is missing). */
export async function entriesOf(dir: string): Promise<string[]> {
  try { return await directPath(dir) ? await readdir(dir) : []; } catch { return []; }
}
