import { randomUUID } from 'node:crypto';
import { link, lstat, mkdir, open, readFile, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const WINDOWS_RENAME_DELAYS_MS = [10, 20, 40, 80, 160, 320];
const WINDOWS_LOCK_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);

/** What linking a file reports on a drive without hard links (exFAT, FAT32, some network drives). Windows says EISDIR. */
export const NO_HARD_LINK_CODES: ReadonlySet<string> = new Set(['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EXDEV', 'EACCES', 'EISDIR', 'EMLINK']);

/**
 * Give a finished temporary file its final name without replacing a file that is already there. Returns false when one
 * was; the caller verifies it. Without hard links the temporary is renamed: fine for files named by their own content.
 */
export async function placeNewFile(temporary: string, target: string): Promise<boolean> {
  try { await link(temporary, target); return true; }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? '';
    if (code === 'EEXIST') return false;
    if (!NO_HARD_LINK_CODES.has(code)) throw error;
    const taken = await lstat(target).then(() => true, (missing: NodeJS.ErrnoException) => { if (missing.code === 'ENOENT') return false; throw missing; });
    if (taken) return false;
    await renameRetryingWindowsLock(temporary, target);
    return true;
  }
}

/**
 * True when no part of an existing path is a link or junction. Looks at each part rather than comparing with
 * realpath: Windows also spells long names short (C:\Users\RUNNER~1), and that is the same folder, not a link.
 */
export async function hasNoLinks(target: string): Promise<boolean> {
  for (let part = path.resolve(target); ; part = path.dirname(part)) {
    if ((await lstat(part)).isSymbolicLink()) return false;
    if (part === path.dirname(part)) return true;
  }
}

export async function isOrdinaryFolder(folder: string): Promise<boolean> {
  return (await lstat(folder)).isDirectory() && hasNoLinks(folder);
}

/** Flush directory metadata on POSIX so renames and newly linked entries survive power loss. */
export async function syncDirectory(directory: string): Promise<void> {
  if (process.platform === 'win32') return;
  const handle = await open(directory, 'r');
  try { await handle.sync(); } finally { await handle.close(); }
}

/**
 * Windows briefly denies replacing a file that another process (antivirus, Search Indexer, or a
 * concurrent reader without delete-sharing) holds open. Retry only those transient lock codes;
 * lasting permission or path errors still fail closed.
 */
export async function renameRetryingWindowsLock(from: string, to: string, beforeRename?: () => Promise<void>): Promise<void> {
  const delays = process.platform === 'win32' ? WINDOWS_RENAME_DELAYS_MS : [];
  for (let attempt = 0; ; attempt++) {
    if (beforeRename) await beforeRename();
    try { await rename(from, to); return; }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? '';
      if (attempt >= delays.length || !WINDOWS_LOCK_CODES.has(code)) throw error;
      await delay(delays[attempt]);
    }
  }
}

export interface DurableWriteOptions {
  /** POSIX file permissions mode (default 0o600). */
  mode?: number;
  /** Sync parent directory after rename on POSIX (default true). */
  dirSync?: boolean;
  /** Create parent directories before writing (default false). */
  ensureDir?: boolean;
  /** Revalidate the target after flushing bytes and before every replace attempt. */
  beforeRename?: () => Promise<void>;
  /** Read the flushed temporary file back and refuse to publish it unless every byte matches. For small files only. */
  verify?: boolean;
}

/**
 * Atomic, crash-safe file replacement: exclusive temp file (`wx`), full write + `fsync`,
 * Windows transient lock-retrying `rename`, and POSIX parent-directory `fsync`.
 */
export async function durableWriteFile(
  file: string,
  data: string | Uint8Array,
  options: DurableWriteOptions = {},
): Promise<void> {
  const dir = path.dirname(file);
  if (options.ensureDir) await mkdir(dir, { recursive: true });
  const temporary = `${file}.${randomUUID()}.tmp`;
  const handle = await open(temporary, 'wx', options.mode ?? 0o600);
  try {
    try {
      await handle.writeFile(data);
      await handle.sync();
    } finally {
      await handle.close();
    }
    // A call that returned normally can still have stored fewer or different bytes. Check before the name changes.
    if (options.verify && !(await readFile(temporary)).equals(typeof data === 'string' ? Buffer.from(data) : Buffer.from(data.buffer, data.byteOffset, data.byteLength))) {
      throw new Error(`${path.basename(file)} was not saved completely. Nothing was replaced. Check the drive and try again.`);
    }
    await renameRetryingWindowsLock(temporary, file, options.beforeRename);
    if (options.dirSync !== false) await syncDirectory(dir);
  } finally {
    await rm(temporary, { force: true }).catch(() => undefined);
  }
}

export async function durableWriteJson(
  file: string,
  value: unknown,
  options: DurableWriteOptions & { space?: number } = {},
): Promise<void> {
  const text = options.space !== undefined ? JSON.stringify(value, null, options.space) : JSON.stringify(value);
  await durableWriteFile(file, text, options);
}
