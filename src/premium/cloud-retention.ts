import { createHash } from 'node:crypto';
import type { CloudObjectStore } from './storage.js';
import type { CloudSnapshotRecord, PremiumStore } from './store.js';

export interface CloudRetention {
  serverId: string;
  game: 'minecraft' | 'rust';
  /** Disabled unless the user explicitly chooses a count. */
  keepAutomatic: number | null;
}

export function validCloudRetention(value: unknown): value is CloudRetention {
  if (!value || typeof value !== 'object' || Object.keys(value).sort().join(',') !== 'game,keepAutomatic,serverId') return false;
  const { serverId, game, keepAutomatic } = value as CloudRetention;
  return typeof serverId === 'string' && /^[a-f0-9]{32}$/.test(serverId) && (game === 'minecraft' || game === 'rust') &&
    (keepAutomatic === null || (Number.isSafeInteger(keepAutomatic) && keepAutomatic >= 1 && keepAutomatic <= 30));
}

async function verifyReplacement(objects: CloudObjectStore, record: CloudSnapshotRecord): Promise<void> {
  const stream = await objects.openStream(record.objectKey);
  if (!stream) throw new Error('Replacement unavailable');
  let bytes = 0;
  const hash = createHash('sha256');
  for await (const chunk of stream) {
    bytes += chunk.length;
    if (bytes > record.sizeBytes) throw new Error('Replacement size changed');
    hash.update(chunk);
  }
  if (!bytes || bytes !== record.sizeBytes || hash.digest('hex') !== record.sha256) throw new Error('Replacement not verified');
}

/**
 * Only the desktop that received and verified a committed upload requests rotation. Never use space it
 * might reclaim to admit an upload. Keep the receipt's replacement locked against ordinary deletes and
 * other rotations until every removal has finished. Stop if the policy or verified owner changes.
 */
export async function rotateAutomaticBackups(input: {
  store: PremiumStore; objects: CloudObjectStore; busy: Set<string>; replacement: CloudSnapshotRecord;
  revision: string; stillSignedIn: () => boolean;
}): Promise<{ removed: number; more: boolean }> {
  const { store, objects, busy, replacement, revision, stillSignedIn } = input;
  const { id, username, serverId, game } = replacement;
  if (!replacement.autoSeries || !replacement.encrypted || replacement.keyMode !== 'device' || busy.has(id)) {
    throw new Error('This backup is not eligible for automatic cleanup.');
  }
  const next = () => {
    const plan = store.getEntitlements(username);
    const policy = store.retentionPolicy(username, serverId, game);
    if (!stillSignedIn() || !plan.active || plan.cloudSyncTier === 'none' || !policy || policy.revision !== revision) {
      throw new Error('The account, plan or retention choice changed.');
    }
    return store.nextAutomaticRemoval(replacement, policy.keepAutomatic);
  };
  let removed = 0;
  busy.add(id);
  try {
    if (!next()) return { removed, more: false };
    await verifyReplacement(objects, replacement);
    // A large pre-existing history is cleaned in batches, not one unbounded job on a Stop.
    while (removed < 50) {
      const candidate = next();
      if (!candidate) return { removed, more: false };
      if (busy.has(candidate.id)) throw new Error('Another cleanup is in progress');
      busy.add(candidate.id);
      try {
        if (!store.hasSnapshotCopy(candidate.objectKey, candidate.id)) await objects.deleteObject(candidate.objectKey);
        if (!store.finishCloudDeletion(candidate)) throw new Error('The selected backup changed');
        removed++;
      } finally { busy.delete(candidate.id); }
    }
    return { removed, more: Boolean(next()) };
  } finally { busy.delete(id); }
}
