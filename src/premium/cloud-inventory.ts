/** Shared storage receipt. No membership, private key, local path, invite or player details. */
export interface CloudGroupSpace {
  group: string;
  label: string;
  address: string | null;
  state: 'moving' | 'serving' | 'unavailable' | 'released';
  bytes: number | null;
  reservedBytes: number;
  revisions: number | null;
  pendingUpload: boolean;
  releasedAt?: number;
  purgeAfter?: number;
}

export interface CloudGroupInventory {
  owner: string;
  releaseGraceMs: number;
  entries: CloudGroupSpace[];
}

const whole = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
const validLabel = (label: string) => typeof label === 'string' && /^[a-z0-9](?:[a-z0-9]|-(?=[a-z0-9])){2,31}$/.test(label);

export function groupAddress(address: unknown, label: string): boolean {
  return validLabel(label) && typeof address === 'string' && address.startsWith(label + '.') && address.length <= 253 &&
    address.split('.').every(part => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(part));
}

/** Older services only supplied totals. When a breakdown is present it must belong to this
 * login and balance with the same response. Retained copies stay charged until deletion is confirmed. */
export function verifiedGroupInventory(list: { groupStorage?: CloudGroupInventory; groupBytes?: number; reservedBytes?: number }, owner?: string) {
  const report = list.groupStorage;
  if (report === undefined) return true;
  if (!owner || report?.owner !== owner || !whole(report.releaseGraceMs) || !Array.isArray(report.entries)) return false;
  const active = new Set<string>(), labels = new Set<string>();
  let stored = 0, held = 0;
  for (const row of report.entries) {
    if (!row || typeof row.group !== 'string' || !/^[a-f0-9]{64}$/.test(row.group) || !validLabel(row.label) ||
        (row.bytes !== null && !whole(row.bytes)) || (row.revisions !== null && !whole(row.revisions)) ||
        !whole(row.reservedBytes) || typeof row.pendingUpload !== 'boolean') return false;
    if (row.state === 'released') {
      if (!whole(row.releasedAt) || !row.releasedAt || !whole(row.purgeAfter) || row.purgeAfter < row.releasedAt ||
          row.purgeAfter > 8640000000000000 || row.address !== null || row.reservedBytes || row.pendingUpload) return false;
      stored += row.bytes ?? 0;
      continue;
    }
    if (active.has(row.group) || labels.has(row.label) || row.releasedAt !== undefined || row.purgeAfter !== undefined ||
        !['serving', 'moving', 'unavailable'].includes(row.state)) return false;
    if (row.state === 'serving' ? !groupAddress(row.address, row.label) : row.address !== null) return false;
    active.add(row.group); labels.add(row.label);
    stored += row.bytes ?? 0;
    held += row.reservedBytes;
  }
  // During startup an unavailable group can make the service hold the entire remaining plan.
  return whole(stored) && whole(held) && stored === list.groupBytes && whole(list.reservedBytes) && held <= list.reservedBytes;
}
