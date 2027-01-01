import { validAddressLabel } from './address-router.js';

export interface CloudGroupRecord { group: string; label: string; owner: string; root: string; since: number; releasedAt?: number; objectsCleared?: true; removing?: string }

// A bad entry must stop both startup and backup. Filtering it out loses the
// only inventory, and coercing a damaged release marker could trigger a purge.
export function cloudGroupRecords(data: unknown): CloudGroupRecord[] {
  const saved = data as { version: number; groups: CloudGroupRecord[] };
  if (saved?.version !== 1 || !Array.isArray(saved.groups)) throw new Error('Damaged cloud group list');
  const ids = new Set<string>(), labels = new Set<string>();
  for (const g of saved.groups) {
    if (typeof g?.group !== 'string' || !/^[a-f0-9]{64}$/.test(g.group) || ids.has(g.group)
      || !validAddressLabel(g.label) || typeof g.owner !== 'string' || typeof g.root !== 'string' || !g.root
      || !Number.isSafeInteger(g.since) || g.since < 0
      || g.releasedAt !== undefined && (!Number.isSafeInteger(g.releasedAt) || g.releasedAt <= 0)
      || g.objectsCleared !== undefined && (g.objectsCleared !== true || !g.releasedAt)
      || g.removing !== undefined && (typeof g.removing !== 'string' || !g.removing || !g.objectsCleared)
      || !g.releasedAt && labels.has(g.label)) {
      throw new Error('Damaged cloud group record. Check the group list before retrying.');
    }
    ids.add(g.group);
    if (!g.releasedAt) labels.add(g.label);
  }
  return saved.groups;
}
