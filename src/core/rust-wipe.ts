import { lstat, mkdtemp, readdir, rm } from 'node:fs/promises';
import { placeNewFile, renameRetryingWindowsLock } from './atomic-fs.js';
import path from 'node:path';
import {
  assertRustDirectory,
  validateRustConfig,
  MAX_RUST_SEED,
  randomRustSeed,
  readRustConfig,
  rustIdentityDir,
  writeRustConfig,
  type RustServerConfig,
} from './rust-config.js';

export type RustWipeMode = 'map' | 'full';

export interface RustWipeOptions {
  serverDir: string;
  mode: RustWipeMode;
  /** Optional explicit seed for the next map; omit to keep or pass `'random'` to roll a new seed. */
  seed?: number | 'random';
  /** Optional new world size (1000..6000). */
  worldSize?: number;
}

export interface RustWipeResult {
  mode: RustWipeMode;
  removedFiles: string[];
  preservedBlueprintFiles: string[];
  config: RustServerConfig;
}

const MAP_AND_SAVE_PATTERNS: readonly RegExp[] = [
  /\.map$/i,
  /\.sav(?:\.\d+)?$/i,
  /^sv\.files\..*\.db(?:-wal|-shm|-journal)?$/i,
  /^companion\.id$/i,
];

const BLUEPRINT_AND_PLAYER_DB_PATTERNS: readonly RegExp[] = [
  /^player\.blueprints\..*\.db(?:-wal|-shm|-journal)?$/i,
  /^player\.deaths\..*\.db(?:-wal|-shm|-journal)?$/i,
  /^player\.identities\..*\.db(?:-wal|-shm|-journal)?$/i,
  /^player\.states\..*\.db(?:-wal|-shm|-journal)?$/i,
  /^player\.tokens\..*\.db(?:-wal|-shm|-journal)?$/i,
];

function matchesAny(filename: string, patterns: readonly RegExp[]): boolean {
  return patterns.some((re) => re.test(filename));
}

/**
 * Wipe a stopped Rust server cleanly:
 * - `'map'` removes map/save files while preserving `player.blueprints.*.db` and `cfg/`.
 * - `'full'` removes map/save files AND player blueprint/state databases while preserving `cfg/` and `oxide/`.
 */
export async function wipeRustServer(
  options: RustWipeOptions,
  commit?: (result: RustWipeResult) => Promise<void>,
  /** Called once every file is staged and before the settings change. Throw to put the files back. */
  verifyStaged?: (staged: ReadonlyArray<{ from: string; staged: string }>) => Promise<void>,
): Promise<RustWipeResult> {
  if (options.mode !== 'map' && options.mode !== 'full') {
    throw new Error('Rust wipe mode must be "map" or "full"');
  }
  const existing = await readRustConfig(options.serverDir);
  if (!existing) {
    throw new Error('Cannot wipe Rust server: seedhost-rust.json was not found');
  }

  let nextSeed = existing.seed;
  if (options.seed === 'random') {
    nextSeed = randomRustSeed();
  } else if (options.seed !== undefined) {
    if (!Number.isInteger(options.seed) || options.seed < 0 || options.seed > MAX_RUST_SEED) {
      throw new Error(`Rust seed must be a whole number from 0 to ${MAX_RUST_SEED}`);
    }
    nextSeed = options.seed;
  }

  // Validate the entire prospective config before touching even one save file.
  const next = validateRustConfig({ ...existing, seed: nextSeed,
    worldSize: options.worldSize === undefined ? existing.worldSize : options.worldSize });
  const idDir = rustIdentityDir(options.serverDir, existing.identity);
  await assertRustDirectory(options.serverDir, path.join(idDir, 'cfg'));

  const removedFiles: string[] = [];
  const preservedBlueprintFiles: string[] = [];

  const missing = (error: NodeJS.ErrnoException) => { if (error.code === 'ENOENT') return null; throw error; };
  const dirStat = await lstat(idDir).catch(missing);
  if (dirStat) {
    if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) {
      throw new Error('Rust server identity directory must be an ordinary directory');
    }
    const entries = await readdir(idDir);
    for (const name of entries) {
      const full = path.join(idDir, name);
      const st = await lstat(full).catch(missing);
      if (!st || !st.isFile() || st.isSymbolicLink()) continue;

      const isBlueprintOrPlayer = matchesAny(name, BLUEPRINT_AND_PLAYER_DB_PATTERNS);
      const isMapOrSave = matchesAny(name, MAP_AND_SAVE_PATTERNS);

      if (isMapOrSave || (options.mode === 'full' && isBlueprintOrPlayer)) {
        removedFiles.push(name);
      } else if (isBlueprintOrPlayer) {
        preservedBlueprintFiles.push(name);
      }
    }
  }

  // Keep the originals on this drive until both the files and the library revision are committed.
  // Restoring the entire world here would also erase unrelated, intentionally untracked plugin files.
  const stage = await mkdtemp(path.join(options.serverDir, '.seedhost-rust-wipe-'));
  const moved: Array<{ from: string; staged: string }> = [];
  let keepStage = false;
  try {
    for (const name of removedFiles) {
      const from = path.join(idDir, name), staged = path.join(stage, name);
      // A failed move can already be visible. Include this save in recovery before attempting it.
      moved.push({ from, staged });
      await renameRetryingWindowsLock(from, staged);
    }
    await verifyStaged?.(moved);
    const files = { mode: options.mode, removedFiles: removedFiles.sort(), preservedBlueprintFiles: preservedBlueprintFiles.sort() };
    // The pair writer owns the rollback bytes until the revision commits. A second rollback
    // here would restore an older copy over a manual edit made while the wipe was pending.
    const config = await writeRustConfig(options.serverDir, next, {
      expected: existing,
      commit: async config => { await commit?.({ ...files, config }); },
    });
    return { ...files, config };
  } catch (error) {
    // Try every independent restore even if another file is still locked. Never discard an unrestored save.
    const restore = async (action: () => Promise<void>) => {
      try { await action(); } catch { keepStage = true; }
    };
    for (const { from, staged } of moved) await restore(async () => {
      if (!await lstat(staged).catch(missing) && await lstat(from).catch(missing)) return;
      // A save recreated since staging is not ours to replace. Keep both copies for recovery.
      if (!await placeNewFile(staged, from)) throw new Error('Another save is already there');
      await rm(staged, { force: true });
    });
    if (keepStage) throw new Error(`Wipe interrupted. Originals kept in ${stage}. Restore the pre-wipe backup before starting the server.`, { cause: error });
    throw error;
  } finally {
    if (!keepStage) await rm(stage, { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined);
  }
}
