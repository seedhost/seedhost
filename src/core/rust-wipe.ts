import { lstat, readdir, rm } from 'node:fs/promises';
import path from 'node:path';
import {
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
  /** Optional explicit seed for the next map; pass `null` or omit to keep or pass `'random'` to roll a new seed. */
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
  /^(?:proceduralmap|barren|hapisisland|savasisland)\..*$/i,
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
export async function wipeRustServer(options: RustWipeOptions): Promise<RustWipeResult> {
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

  const nextWorldSize = options.worldSize ?? existing.worldSize;
  const idDir = rustIdentityDir(options.serverDir, existing.identity);

  const removedFiles: string[] = [];
  const preservedBlueprintFiles: string[] = [];

  const dirStat = await lstat(idDir).catch(() => null);
  if (dirStat) {
    if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) {
      throw new Error('Rust server identity directory must be an ordinary directory');
    }
    const entries = await readdir(idDir);
    for (const name of entries) {
      const full = path.join(idDir, name);
      const st = await lstat(full).catch(() => null);
      if (!st || !st.isFile() || st.isSymbolicLink()) continue;

      const isBlueprintOrPlayer = matchesAny(name, BLUEPRINT_AND_PLAYER_DB_PATTERNS);
      const isMapOrSave = matchesAny(name, MAP_AND_SAVE_PATTERNS);

      if (isMapOrSave || (options.mode === 'full' && isBlueprintOrPlayer)) {
        await rm(full, { force: true });
        removedFiles.push(name);
      } else if (isBlueprintOrPlayer) {
        preservedBlueprintFiles.push(name);
      }
    }
  }

  const updated = await writeRustConfig(options.serverDir, {
    ...existing,
    seed: nextSeed,
    worldSize: nextWorldSize,
  });

  return {
    mode: options.mode,
    removedFiles: removedFiles.sort(),
    preservedBlueprintFiles: preservedBlueprintFiles.sort(),
    config: updated,
  };
}
