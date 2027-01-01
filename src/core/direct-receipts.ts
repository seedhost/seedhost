import { createHash } from 'node:crypto';
import { lstat } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { isOrdinaryFolder } from './atomic-fs.js';
import type { TransferOffer } from './ownership.js';

// One bounded row per immutable offer. Each completion carries only its own fresh
// attempt ID, never the sender's history. The peer folds in *only* terminal refusals.
// A missing decision, lost receipt database or legacy stream leaves a permanent gap;
// more refusals cannot fill it. Acceptance and return still use the normal ledger.
function key(offer: TransferOffer): string {
  const { id, source, target, lineage, snapshotId, generation } = offer;
  return JSON.stringify([id, source, target, lineage, snapshotId, generation]);
}

export function directHistory(db: DatabaseSync, offer: TransferOffer) {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='direct_completions'").get()) return undefined;
  return db.prepare('SELECT attempts, proof FROM direct_completions WHERE offer = ?').get(key(offer));
}

/** Caller holds BEGIN IMMEDIATE. On the sender this shares the ownership commit. */
export function recordCompletion(db: DatabaseSync, offer: TransferOffer, attempt: string): string {
  db.exec('CREATE TABLE IF NOT EXISTS direct_completions (offer TEXT PRIMARY KEY, attempts INTEGER NOT NULL, proof TEXT NOT NULL) STRICT');
  const row = directHistory(db, offer);
  const attempts = Number(row?.attempts ?? 0) + 1;
  const proof = createHash('sha256').update(JSON.stringify([key(offer), row?.proof ?? null, attempt])).digest('hex');
  db.prepare('INSERT OR REPLACE INTO direct_completions(offer,attempts,proof) VALUES (?,?,?)').run(key(offer), attempts, proof);
  return proof;
}

export function coversCompletions(db: DatabaseSync, offer: TransferOffer, count: number, proof?: string): boolean {
  if (!proof || !Number.isSafeInteger(count) || count < 2) return false;
  const row = directHistory(db, offer);
  return row?.attempts === count && row.proof === proof;
}

/** A receiver may have no world yet. Keep refusals outside the library; never
 * create an ownership record (or use the currently selected world's ledger). */
export async function recordDirectDecline(root: string, offer: TransferOffer, attempt: string): Promise<string> {
  if (!await isOrdinaryFolder(root)) throw new Error('Cannot verify the handoff receipt folder');
  const file = path.join(root, 'direct-declines.sqlite');
  for (const suffix of ['', '-journal', '-wal', '-shm']) {
    const info = await lstat(file + suffix).catch(error => { if (error.code !== 'ENOENT') throw error; });
    if (info && (!info.isFile() || info.nlink !== 1)) throw new Error('Unsafe handoff receipt storage');
  }
  const db = new DatabaseSync(file, { timeout: 5000 });
  try {
    db.exec('PRAGMA journal_mode=DELETE; PRAGMA synchronous=EXTRA; BEGIN IMMEDIATE');
    if (db.prepare('PRAGMA journal_mode').get()?.journal_mode !== 'delete' || db.prepare('PRAGMA synchronous').get()?.synchronous !== 3) {
      throw new Error('Could not ensure durable handoff receipts');
    }
    const proof = recordCompletion(db, offer, attempt);
    db.exec('COMMIT');
    return proof;
  } finally { db.close(); }
}
