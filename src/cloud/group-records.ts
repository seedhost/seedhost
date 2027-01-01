import { lstat, readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { decodeStoredIdentity, type IdentityVault } from '../core/identity-store.js';
import { OwnershipLedger, type OwnershipState } from '../core/ownership.js';
import { fingerprintOK, parseRelayConfig, type RelayConfig } from '../core/relay-friends-store.js';
import { validAddressLabel } from './address-router.js';

export interface CloudGroupRecord { group: string; label: string; owner: string; root: string; since: number; releasedAt?: number }

/** Never filter damaged entries: doing so frees an address and drops its home on the next save. */
export function parseGroupRegistry(text: string): CloudGroupRecord[] {
  const invalid = () => new Error('Damaged cloud group list. Restore the service records before starting.');
  let value: { version: number; groups: CloudGroupRecord[] };
  try { value = JSON.parse(text); } catch { throw invalid(); }
  if (value?.version !== 1 || !Array.isArray(value.groups)) throw invalid();
  const addresses = new Set<string>(), ids = new Set<string>(), homes = new Set<string>();
  for (const row of value.groups) {
    if (!fingerprintOK(row?.group) || typeof row.label !== 'string' || !validAddressLabel(row.label) ||
        typeof row.root !== 'string' || !row.root || row.root.includes('\0') || typeof row.owner !== 'string' ||
        !Number.isSafeInteger(row.since) || row.since < 0 ||
        (row.releasedAt !== undefined && (!Number.isSafeInteger(row.releasedAt) || row.releasedAt <= 0))) throw invalid();
    const home = path.win32.basename(row.root).toLowerCase();
    if (!home || ids.has(row.group) || homes.has(home) || (!row.releasedAt && addresses.has(row.label))) throw invalid();
    ids.add(row.group);
    homes.add(home);
    if (!row.releasedAt) addresses.add(row.label);
  }
  return value.groups;
}

export async function readGroupRegistry(root: string): Promise<CloudGroupRecord[] | null> {
  try { return parseGroupRegistry(await readFile(path.join(root, 'cloud-groups.json'), 'utf8')); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  const folders = await readdir(path.join(root, 'groups'), { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
    return [];
  });
  if (folders.some(folder => !folder.name.endsWith('.staging') && (folder.isDirectory() || folder.isSymbolicLink()))) {
    throw new Error('The cloud group registry is missing. Restore the service records before starting.');
  }
  return null;
}

export function checkGroupLedger(group: string, relay: RelayConfig, state: OwnershipState | undefined, hasWorld: boolean): void {
  if (!state && !relay.history.length && !hasWorld) return; // A new group can be empty.
  if (!state || state.version !== 1 || !fingerprintOK(state.snapshotId) || !fingerprintOK(state.owner) ||
      !Number.isSafeInteger(state.generation) || state.generation < 0 ||
      !['owned', 'hosting', 'offered', 'transferred', 'uncertain'].includes(state.state) ||
      (state.state === 'owned' && state.owner !== group)) {
    throw new Error('Missing or damaged cloud group ownership ledger. Restore the group records first.');
  }
}

/** These homes were already initialized by a move. Never generate replacement keys or an empty membership. */
export async function readGroupAuthority(row: CloudGroupRecord, vault: IdentityVault) {
  const required = async (name: string) => {
    const file = path.join(row.root, name);
    if (!(await lstat(file)).isFile()) throw new Error('Cloud group records must be regular files.');
    return readFile(file, 'utf8');
  };
  if (!(await lstat(row.root)).isDirectory()) throw new Error('The cloud group folder is missing or moved.');
  const identity = decodeStoredIdentity(await required('identity.json'), vault);
  if (identity.fingerprint !== row.group) throw new Error('The stored group identity does not match');
  const relay = parseRelayConfig(JSON.parse(await required('relay.json')), row.label);
  const ledger = path.join(row.root, 'ownership.sqlite');
  const stat = await lstat(ledger).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });
  if (stat && !stat.isFile()) throw new Error('The cloud group ledger must be a regular file.');
  const state = await new OwnershipLedger(ledger, row.group).statusOrNull();
  checkGroupLedger(row.group, relay, state, false);
  return identity;
}
