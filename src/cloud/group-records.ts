import { lstat, readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { decodeStoredIdentity, type IdentityVault } from '../core/identity-store.js';
import { OwnershipLedger, type OwnershipState } from '../core/ownership.js';
import { fingerprintOK, parseRelayConfig, type RelayConfig } from '../core/relay-friends-store.js';
import { bindFolder, assertBound } from './group-root.js';
import { validAddressLabel } from './address-router.js';

export interface CloudGroupRecord {
  group: string; label: string; owner: string; root: string; since: number; releasedAt?: number;
  /** Version 2: a fixed cleanup deadline, and an isolated prefix on return during grace. */
  objectsCleared?: true; removing?: string;
  purgeAfter?: number; objectHome?: string; releasedBytes?: number; releasedRevisions?: number;
}

export function objectPrefix(record: CloudGroupRecord): string {
  return `groups/${record.group}/` + (record.objectHome ? `homes/${record.objectHome}/` : '');
}

export class UnconfirmedGroupReturn extends Error {}

export function verifyRelease(record: CloudGroupRecord, relay: RelayConfig): void {
  if (record.releasedAt && relay.movedTo?.done !== true) {
    throw new UnconfirmedGroupReturn('The cloud release has no confirmed move. Check the group records before cleanup.');
  }
}

/** Never filter damaged entries: doing so frees an address and drops its home on the next save. */
export function parseGroupRegistry(text: string): CloudGroupRecord[] {
  try { return cloudGroupRecords(JSON.parse(text)); }
  catch { throw new Error('Damaged cloud group list. Restore the service records before starting.'); }
}

export function cloudGroupRecords(input: unknown): CloudGroupRecord[] {
  const value = input as { version: number; groups: CloudGroupRecord[] };
  const invalid = () => new Error('Damaged cloud group record. Check the group list before retrying.');
  if ((value?.version !== 1 && value?.version !== 2) || !Array.isArray(value.groups)) throw invalid();
  const addresses = new Set<string>(), active = new Set<string>(), homes = new Set<string>(), prefixes = new Set<string>();
  for (const row of value.groups) {
    if (!fingerprintOK(row?.group) || typeof row.label !== 'string' || !validAddressLabel(row.label) ||
        typeof row.root !== 'string' || !row.root || row.root.includes('\0') || typeof row.owner !== 'string' ||
        !Number.isSafeInteger(row.since) || row.since < 0 ||
        (row.releasedAt !== undefined && (!Number.isSafeInteger(row.releasedAt) || row.releasedAt <= 0 || row.releasedAt < row.since)) ||
        (row.objectsCleared !== undefined && (row.objectsCleared !== true || !row.releasedAt)) ||
        (row.removing !== undefined && (typeof row.removing !== 'string' || !row.removing || !row.objectsCleared)) ||
        (row.purgeAfter !== undefined && (!row.releasedAt || !Number.isSafeInteger(row.purgeAfter) || row.purgeAfter < row.releasedAt)) ||
        ([row.releasedBytes, row.releasedRevisions].some(n => n !== undefined &&
          (!row.purgeAfter || !Number.isSafeInteger(n) || n < 0))) ||
        (value.version === 1 && (row.objectHome !== undefined || row.purgeAfter !== undefined))) throw invalid();
    const home = path.win32.basename(row.root).toLowerCase();
    if (row.objectHome !== undefined && (row.objectHome !== home || !/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/.test(home))) throw invalid();
    // Several old stays can coexist, never two active homes, directories or object namespaces.
    const prefix = objectPrefix(row);
    if (!home || home === '.' || home === '..' || homes.has(home) || prefixes.has(prefix)) throw invalid();
    homes.add(home);
    prefixes.add(prefix);
    if (!row.releasedAt) {
      if (active.has(row.group) || addresses.has(row.label)) throw invalid();
      active.add(row.group);
      addresses.add(row.label);
    }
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

/** A bound local removal may have deleted relay.json already. If present it must still prove the return. */
export async function checkRemovingHome(record: CloudGroupRecord, dir: string) {
  const file = path.join(dir, 'relay.json');
  const entry = await lstat(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (!entry) return;
  if (!entry.isFile()) throw new Error('The group receipt is not a file.');
  verifyRelease(record, parseRelayConfig(JSON.parse(await readFile(file, 'utf8')), record.label));
}

/** These homes were already initialized by a move. Never generate replacement keys or an empty membership. */
export async function readGroupAuthority(row: CloudGroupRecord, vault: IdentityVault) {
  const folder = await bindFolder(row.root);
  const required = async (name: string) => {
    const file = path.join(folder.physical, name);
    if (!(await lstat(file)).isFile()) throw new Error('Cloud group records must be regular files.');
    return readFile(file, 'utf8');
  };
  const identity = decodeStoredIdentity(await required('identity.json'), vault);
  if (identity.fingerprint !== row.group) throw new Error('The stored group identity does not match');
  const relay = parseRelayConfig(JSON.parse(await required('relay.json')), row.label);
  verifyRelease(row, relay);
  const ledger = path.join(folder.physical, 'ownership.sqlite');
  const stat = await lstat(ledger).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });
  if (stat && !stat.isFile()) throw new Error('The cloud group ledger must be a regular file.');
  const state = await new OwnershipLedger(ledger, row.group).statusOrNull();
  checkGroupLedger(row.group, relay, state, false);
  await assertBound(folder);
  return identity;
}
