import { createHash, X509Certificate } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import { tierState } from '../cloud/group-storage.js';
import { checkGroupLedger, objectPrefix, parseGroupRegistry, verifyRelease } from '../cloud/group-records.js';
import { decodeStoredIdentity, type IdentityVault } from '../core/identity-store.js';
import type { OwnershipState } from '../core/ownership.js';
import { fingerprintOK, parseRelayConfig } from '../core/relay-friends-store.js';
import { parseManifest } from '../core/snapshots.js';

/** Only presence flags are public. Never publish labels, account names, keys or group fingerprints in latest.json. */
export interface GroupRecordFlags { registry: boolean; device: boolean }
export interface GroupVerification {
  vault?: IdentityVault;
  requireCloudVault?: boolean;
  requireCloudDevice?: boolean;
}

/** Inspect the exact VACUUM copy, not the original DB: ownership may advance while the backup runs. */
export function archivedCustody(db: DatabaseSync): OwnershipState | undefined {
  const row = db.prepare('SELECT data FROM ownership WHERE id=1').get();
  return row && JSON.parse(String(row.data));
}

export function restoredCustody(file: string): OwnershipState | undefined {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    if (db.prepare('PRAGMA quick_check(1)').get()?.quick_check !== 'ok') throw new Error('Invalid ownership ledger');
    return archivedCustody(db);
  } finally { db.close(); }
}

function verifyIdentity(text: string, options: GroupVerification): string {
  if (options.vault) return decodeStoredIdentity(text, options.vault).fingerprint;
  if (options.requireCloudVault) throw new Error('Missing cloud vault');
  // Offline inspection without the service vault can check the certificate and envelope, never issue a new key.
  const saved = JSON.parse(text);
  if (saved?.version !== 1 || typeof saved.encryptedKey !== 'string' || !saved.encryptedKey ||
      Buffer.from(saved.encryptedKey, 'base64').toString('base64') !== saved.encryptedKey ||
      createHash('sha256').update(new X509Certificate(saved.certPem).raw).digest('hex') !== saved.fingerprint) {
    throw new Error('Invalid group identity');
  }
  return saved.fingerprint;
}

/** Check the relationships needed to recover a group, in addition to individual file checksums. */
export function verifyGroupRecords(files: readonly { path: string; data: Buffer }[], custody: (file: string) => OwnershipState | undefined,
  options: GroupVerification, previous?: GroupRecordFlags): GroupRecordFlags {
  const contents = new Map(files.map(file => [file.path, file.data]));
  const registry = contents.get('cloud/cloud-groups.json')?.toString('utf8');
  const device = contents.get('cloud/device/identity.json')?.toString('utf8');
  const homes = new Set([...contents.keys()].flatMap(name => {
    const match = /^cloud\/groups\/([^/]+)\/identity\.json$/.exec(name);
    return match && !match[1]!.endsWith('.staging') ? [match[1]!] : [];
  }));
  const managed = Boolean(homes.size || device !== undefined || options.requireCloudVault || options.vault ||
    previous?.registry || previous?.device || (registry && /"(?:version|group)"\s*:/.test(registry)));
  // Older installations could back up unrelated operator files under cloud/.
  if (!managed) return { registry: false, device: false };
  if ((previous?.device || options.requireCloudDevice) && !device) throw new Error('Missing cloud device identity. Restore the service records first.');
  if ((previous?.registry || homes.size) && !registry) throw new Error('Missing cloud group registry. Restore the service records first.');
  try {
    if (device !== undefined) verifyIdentity(device, options);
    const records = registry === undefined ? [] : parseGroupRegistry(registry);
    for (const record of records) {
      // The path in the registry is for CloudHome's relocation check, never a path to read during recovery.
      const home = path.win32.basename(record.root);
      if (record.objectsCleared) { homes.delete(home); continue; } // Local removal may already have finished.
      if (!homes.delete(home)) throw new Error('Missing group home');
      const prefix = `cloud/groups/${home}/`;
      const get = (name: string) => contents.get(prefix + name);
      const read = (name: string) => {
        const entry = get(name);
        if (!entry) throw new Error('Missing group record');
        return entry.toString('utf8');
      };
      if (verifyIdentity(read('identity.json'), options) !== record.group) throw new Error('Mismatched group identity');
      const relay = parseRelayConfig(JSON.parse(read('relay.json')), record.label);
      verifyRelease(record, relay);
      if (record.releasedAt) continue; // Never resume a retired world or require payloads already in cleanup.
      const storage = get('cloud-storage.json') ? tierState(read('cloud-storage.json'), objectPrefix(record)) : undefined;
      const ledger = get('ownership.sqlite') ? custody(prefix + 'ownership.sqlite') : undefined;
      checkGroupLedger(record.group, relay, ledger, Boolean(storage?.revisions.length || storage?.pending.length));
      const required = new Set<string>(storage?.pending ?? []);
      if (ledger) required.add(ledger.snapshotId);
      for (const id of required) {
        if (!fingerprintOK(id)) throw new Error('Bad revision');
        const manifest = parseManifest(JSON.parse(read(`store/snapshots/${id}.json`)), id);
        for (const file of manifest.files) {
          if (storage?.uploaded[file.hash] === file.size) continue; // Hydration verifies the remote bytes on demand.
          const local = get(`store/objects/${file.hash}`);
          if (!local || local.length !== file.size || createHash('sha256').update(local).digest('hex') !== file.hash) {
            throw new Error('Missing or damaged pending world object');
          }
        }
      }
    }
    if (homes.size) throw new Error('Unregistered cloud group');
  } catch (error) {
    throw new Error('Cloud group records could not be verified. Check the vault key, membership, ledger and world files. Nothing was published.', { cause: error });
  }
  return { device: device !== undefined, registry: registry !== undefined };
}
