import { realpath } from 'node:fs/promises';
import path from 'node:path';
import { assertBound, bindFolder, verifyFolderIdentity, type BoundFolder } from '../cloud/group-root.js';
import { cloudGroupRecords } from '../cloud/group-records.js';
import type { IdentityVault } from '../core/identity-store.js';
import type { BackupFile } from './recovery-worlds.js';

const invalidLink = 'A server backup folder contains an unexpected link. Check the group storage location before retrying.';
const contains = (dir: string, file: string) => {
  const rel = path.relative(dir, file);
  return !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep);
};

/** Only permit the groups mount point or individual group roots. Never walk
 * unrelated siblings on a linked disk. Recover into ordinary directories. */
export class RecoveryFolders {
  private readonly bound: Array<{ folder: BoundFolder; group?: string }> = [];
  constructor(private readonly root: string, private readonly vault?: IdentityVault) {}

  async bind(rel: string, abs: string, files: BackupFile[]): Promise<string> {
    if (!this.vault || !/^cloud\/groups(?:\/[A-Za-z0-9_-]+)?$/.test(rel)) throw new Error(invalidLink);
    // The sorted backup walk has already captured the catalog. Match paths
    // against that copy; never open a path taken from a restored record.
    const catalog = files.find(f => f.path === 'cloud/cloud-groups.json');
    if (!catalog) throw new Error(invalidLink);
    const records = cloudGroupRecords(JSON.parse(catalog.data.toString('utf8')));
    const base = await realpath(this.root);
    const matches = (declared: string, relative: string) => [base, this.root].some(parent =>
      path.relative(path.join(parent, ...relative.split('/')), declared) === '');
    const parent = rel === 'cloud/groups';
    const candidates = records.filter(r => matches(parent ? path.dirname(r.root) : r.root, rel));
    // A linked groups folder stays after its last group is purged. Any child left in it still needs a record.
    if (parent ? !candidates.length && records.length : candidates.length !== 1) throw new Error(invalidLink);
    const folder = await bindFolder(abs);
    if (contains(base, folder.physical) || contains(folder.physical, base)) throw new Error(invalidLink);
    if (parent) {
      this.bound.push({ folder });
    } else {
      const group = candidates[0]!.group;
      await verifyFolderIdentity(folder, group, this.vault);
      this.bound.push({ folder, group });
    }
    return folder.physical;
  }

  async recheck(): Promise<void> {
    for (const { folder, group } of this.bound) {
      if (group) await verifyFolderIdentity(folder, group, this.vault!);
      else await assertBound(folder);
    }
  }
}
