import { AsyncLocalStorage } from 'node:async_hooks';
import { lstat } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';

export type JarReceipt = { dev: number; ino: number; size: number; mtimeMs: number; hash: string };

/** Editors and sync clients can preserve mtime when changing a jar in place. */
export async function jarHash(file: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk as Buffer);
  return hash.digest('hex');
}

export async function matchesReceipt(file: string, expected: JarReceipt): Promise<boolean> {
  const before = await lstat(file);
  if (!before.isFile() || before.dev !== expected.dev || before.ino !== expected.ino ||
      before.size !== expected.size || before.mtimeMs !== expected.mtimeMs) return false;
  if (await jarHash(file) !== expected.hash) return false;
  const after = await lstat(file);
  return after.isFile() && after.dev === before.dev && after.ino === before.ino && after.ctimeMs === before.ctimeMs;
}

/** One guarded change, including any automatic fixes and dependencies it installs.
 * A new file in a scanned folder is NOT evidence that we put it there. The durable
 * install fence remains authoritative if a batch did not finish. This short-lived
 * receipt is only for rolling back the current attempt, not explicit user Undo. */
export class ModWrites {
  static readonly current = new AsyncLocalStorage<ModWrites>();
  readonly jars = new Map<string, JarReceipt | null>();
  readonly indexes = new Map<string, string>();

  /** Check the receipt before a second automatic fix as well as before rollback. */
  async checkJar(file: string): Promise<boolean> {
    const expected = this.jars.get(file);
    if (expected) {
      if (await matchesReceipt(file, expected)) return true;
    } else if (!await lstat(file).catch(error => { if (error.code !== 'ENOENT') throw error; return null; })) return false;
    throw new Error(`${path.basename(file)} changed.`);
  }
}
