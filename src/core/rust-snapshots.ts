import { createHash } from 'node:crypto';
import { mkdir, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { durableWriteFile } from './atomic-fs.js';
import { MAX_SNAPSHOT_LOG_BYTES, readSnapshot } from './snapshots.js';
import { RUST_CONFIG_FILE } from './rust-config.js';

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
): Promise<{ fileCount: number }> {
  const manifest = await readSnapshot(storeDir, snapshotId);
  const verified: Array<{ rel: string; data: Buffer }> = [];
  for (const entry of manifest.files) {
    if (!isRustSnapshotIncludedPath(entry.path, entry.size)) continue;
    const objPath = path.join(storeDir, 'objects', entry.hash);
    const data = await readFile(objPath);
    if (data.length !== entry.size || createHash('sha256').update(data).digest('hex') !== entry.hash) {
      throw new Error(`Rust snapshot object integrity check failed for ${entry.path}`);
    }
    verified.push({ rel: entry.path, data });
  }

  const baseResolved = path.resolve(serverDir);
  await mkdir(baseResolved, { recursive: true });
  await rm(path.join(baseResolved, 'server'), { recursive: true, force: true });
  await rm(path.join(baseResolved, 'oxide'), { recursive: true, force: true });
  await rm(path.join(baseResolved, RUST_CONFIG_FILE), { force: true });

  for (const item of verified) {
    const dest = path.resolve(baseResolved, item.rel);
    if (!dest.startsWith(baseResolved + path.sep)) {
      throw new Error(`Unsafe Rust snapshot path: ${item.rel}`);
    }
    await mkdir(path.dirname(dest), { recursive: true });
    await durableWriteFile(dest, item.data, { ensureDir: true });
  }
  return { fileCount: verified.length };
}

