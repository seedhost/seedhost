import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, mkdir, mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { durableWriteFile, renameRetryingWindowsLock } from './atomic-fs.js';
import { MAX_SNAPSHOT_LOG_BYTES, readSnapshot } from './snapshots.js';
import { readRustConfig, RUST_CONFIG_FILE } from './rust-config.js';

/**
 * Rust Dedicated Server installations contain ~8-12 GB of SteamCMD binaries and Unity bundles
 * (`RustDedicated_Data/`, `Bundles/`, `steamapps/`, native `.dll`/`.so` binaries).
 *
 * For SeedHost backups, Cloud Sync, and Hosting Group handoffs, we snapshot ONLY portable world,
 * blueprint, config, and Oxide plugin state — NEVER SteamCMD binaries! Any friend or target PC
 * restores/installs the Rust binary locally via SteamCMD and overlays the compact world snapshot.
 */
export function isRustSnapshotIncludedPath(relativePath: string, size: number, identity?: string): boolean {
  const normalized = relativePath.replaceAll('\\', '/');
  const lower = normalized.toLowerCase();

  if (lower === RUST_CONFIG_FILE.toLowerCase()) {
    return size <= 256 * 1024;
  }

  // Portable Rust world, blueprint databases, and server/<identity>/cfg/*
  if (lower.startsWith('server/')) {
    const parts = lower.split('/');
    const folderIdentity = parts[1];
    if (!folderIdentity) return false;
    if (identity && folderIdentity !== identity.toLowerCase()) return false;
    // Skip giant rotated logs inside server/<identity>/Log.*
    if (lower.endsWith('.log') || lower.endsWith('.gz')) {
      return size <= MAX_SNAPSHOT_LOG_BYTES;
    }
    return true;
  }

  // Portable Oxide / uMod plugins, configs, data, and localization
  if (lower.startsWith('oxide/')) {
    if (lower.startsWith('oxide/logs/')) {
      return !lower.endsWith('.gz') && size <= MAX_SNAPSHOT_LOG_BYTES;
    }
    if (lower.startsWith('oxide/temp/')) return false;
    return true;
  }

  // Everything else (RustDedicated.exe, RustDedicated_Data/, Bundles/, steamapps/, DLLs, etc.) is runtime binary.
  return false;
}

/** Predicate compatible with `SnapshotOptions.exclude` (`true` = exclude from snapshot). */
export function isRustSnapshotExcludedPath(relativePath: string, size: number, identity?: string): boolean {
  return !isRustSnapshotIncludedPath(relativePath, size, identity);
}

/**
 * Overlay a Rust save-only snapshot onto an existing Rust `serverDir` WITHOUT disturbing the
 * ~10 GB SteamCMD binary installation (`RustDedicated.exe`, `Bundles/`, `RustDedicated_Data/`).
 * Verifies every object's SHA-256 hash before clearing/replacing `server/`, `oxide/`, and `seedhost-rust.json`.
 */
export async function applyRustSaveSnapshot(
  storeDir: string,
  snapshotId: string,
  serverDir: string,
  commit?: () => Promise<void>,
  /** Called with the replaced originals once they are out of the way, before the commit. Throw to undo. */
  verifyPrevious?: (previousDir: string) => Promise<void>,
): Promise<{ fileCount: number }> {
  const manifest = await readSnapshot(storeDir, snapshotId);
  const base = path.resolve(serverDir);
  await mkdir(base, { recursive: true });
  const stage = await mkdtemp(path.join(base, '.seedhost-rust-restore-'));
  const prepared = path.join(stage, 'new');
  const previous = path.join(stage, 'old');
  const undo: Array<() => Promise<void>> = [];
  const roots = new Set<string>();
  const published: Array<{ file: string; hash: string; size: number; root: string }> = [];
  const swapped = new Set<string>();
  let keepStage = false, keptEdits = false;
  try {
    // Finish all writes and parse the config before touching the active folder. A correct
    // object hash alone does not prove that Rust can use the config in this backup.
    for (const entry of manifest.files) {
      if (!isRustSnapshotIncludedPath(entry.path, entry.size)) continue;
      // Portable roots are matched case-insensitively. Use canonical spelling on case-sensitive hosts too.
      const [root, ...parts] = entry.path.split('/');
      const name = root!.toLowerCase();
      roots.add(name);
      const dest = path.resolve(prepared, name, ...parts);
      if (!dest.startsWith(prepared + path.sep)) throw new Error(`Unsafe Rust snapshot path: ${entry.path}`);
      const data = await readFile(path.join(storeDir, 'objects', entry.hash));
      if (data.length !== entry.size || createHash('sha256').update(data).digest('hex') !== entry.hash) {
        throw new Error(`Rust snapshot object integrity check failed for ${entry.path}`);
      }
      await durableWriteFile(dest, data, { ensureDir: true });
      published.push({ file: path.join(base, name, ...parts), hash: entry.hash, size: entry.size, root: name });
    }
    if (!await readRustConfig(prepared)) throw new Error('Rust configuration is missing from this backup.');
    await mkdir(previous);
    const exists = async (file: string) => lstat(file).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    const move = async (from: string, to: string) => {
      const source = await lstat(from, { bigint: true });
      const matches = async (file: string) => {
        const info = await lstat(file, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
          if (error.code === 'ENOENT') return null;
          throw error;
        });
        return info?.dev === source.dev && info.ino === source.ino;
      };
      // Neither activation nor undo owns a file another writer recreated while the root was staged.
      const transfer = (a: string, b: string) => renameRetryingWindowsLock(a, b, async () => {
        if (!await matches(a) || await exists(b)) throw new Error('Rust restore target changed during activation.');
      });
      const rollback = () => transfer(to, from);
      try { await transfer(from, to); }
      catch (error) {
        // A failed rename may already be visible. If the outcome can't be established,
        // keep the stage instead of deleting a possible sole copy of the originals.
        try {
          if (await matches(to)) undo.push(rollback);
          else if (!await matches(from)) keepStage = true;
        } catch { keepStage = true; }
        throw error;
      }
      undo.push(rollback);
    };
    // Swap only the portable roots. Never replace the Steam installation or discard the
    // old files (including non-snapshotted plugin data) during a partial swap.
    for (const name of ['server', 'oxide', RUST_CONFIG_FILE]) {
      const current = path.join(base, name), next = path.join(prepared, name);
      const info = await exists(current);
      if (info) {
        if (info.isSymbolicLink() || !(name === RUST_CONFIG_FILE ? info.isFile() : info.isDirectory())) {
          throw new Error(`Unexpected Rust restore target: ${name}`);
        }
        await move(current, path.join(previous, name));
      }
      if (roots.has(name)) { await move(next, current); swapped.add(name); }
    }
    // What was just replaced must still be exactly what the safety backup holds. A newer edit is undone, not discarded.
    await verifyPrevious?.(previous);
    // The source hash does not prove every staged file made it into the final tree. Keep
    // the rollback roots until the complete portable set has been read back successfully.
    for (const { file, size, hash } of published) {
      const info = await exists(file);
      if (!info?.isFile() || info.size !== size) throw new Error(`Missing or incomplete restored Rust file: ${path.basename(file)}`);
      const digest = createHash('sha256');
      for await (const chunk of createReadStream(file)) digest.update(chunk);
      if (digest.digest('hex') !== hash) throw new Error(`Restored Rust file failed verification: ${path.basename(file)}`);
    }
    // The application may still fail to create or commit the new revision.
    await commit?.();
    return { fileCount: published.length };
  } catch (error) {
    for (const rollback of undo.reverse()) {
      try { await rollback(); } catch { keepStage = true; }
    }
    if (keepStage) throw new Error(`Rust restore was interrupted. Keep the recovery folder at ${stage} and restore the safety backup before starting.`, { cause: error });
    // Inspect the roots after undo, before deleting staging. A plugin may have added a
    // brand-new file during commit; rereading just the manifest would miss that file.
    const expected = new Map(published.map(entry => [path.relative(base, entry.file), entry]));
    const pending = [...swapped];
    try {
      while (pending.length && !keptEdits) {
        const relative = pending.pop()!;
        const file = path.join(prepared, relative);
        const info = await lstat(file);
        if (info.isDirectory()) {
          for (const child of await readdir(file)) pending.push(path.join(relative, child));
          continue;
        }
        const entry = expected.get(relative);
        if (!entry || !info.isFile() || info.size !== entry.size) { keptEdits = true; break; }
        const digest = createHash('sha256');
        for await (const chunk of createReadStream(file)) digest.update(chunk);
        keptEdits = digest.digest('hex') !== entry.hash;
      }
    } catch { keptEdits = true; } // An unreadable tree is not proof it is safe to delete.
    if (keptEdits) {
      keepStage = true;
      throw new Error(`The restore was undone, but files changed while it was running. Their newer copies are kept in ${path.join(stage, 'new')}.`, { cause: error });
    }
    throw error;
  } finally {
    if (!keepStage) await rm(stage, { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined);
  }
}

/**
 * Whether files about to be deleted are still the bytes the safety backup holds. A file made or changed
 * after that backup would otherwise vanish without any copy.
 */
export async function assertRustFilesInSnapshot(
  storeDir: string, snapshotId: string, files: ReadonlyArray<{ relative: string; file: string }>,
): Promise<void> {
  const manifest = await readSnapshot(storeDir, snapshotId);
  const known = new Map(manifest.files.map(entry => [entry.path, entry]));
  for (const { relative, file } of files) {
    const info = await lstat(file);
    if (!info.isFile() || !isRustSnapshotIncludedPath(relative, info.size)) continue; // Never in a backup.
    const want = known.get(relative.replaceAll('\\', '/'));
    const digest = createHash('sha256');
    if (want?.size === info.size) for await (const chunk of createReadStream(file)) digest.update(chunk);
    if (!want || want.size !== info.size || digest.digest('hex') !== want.hash) {
      throw new Error(`${path.basename(file)} changed after SeedHost made the safety backup, so nothing was removed. Try again.`);
    }
  }
}
