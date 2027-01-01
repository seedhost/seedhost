// A configured group root can be a junction/symlink to a larger volume.
// Bind both the directory entry and its destination. Never turn the resolved
// path into permission to recursively remove an operator's external directory.
import { lstat, readdir, readFile, realpath, rm, rmdir, unlink } from 'node:fs/promises';
import path from 'node:path';
import { decodeStoredIdentity, type IdentityVault } from '../core/identity-store.js';

export interface BoundFolder {
  logical: string;
  physical: string;
  linked: boolean;
  id: string;
}

const changed = 'The cloud group folder or link changed. Verify its storage before retrying.';
const stamp = (stat: { dev: bigint; ino: bigint; birthtimeNs: bigint }): string => {
  if (!stat.ino) throw new Error('Cannot identify the cloud group folder. Check its disk before retrying.');
  return `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`;
};

export async function bindFolder(logical: string): Promise<BoundFolder> {
  const entry = await lstat(logical, { bigint: true });
  const physical = await realpath(logical);
  const target = await lstat(physical, { bigint: true });
  const linked = entry.isSymbolicLink();
  if (!target.isDirectory() || !linked && (!entry.isDirectory() || stamp(entry) !== stamp(target))) throw new Error(changed);
  return { logical, physical, linked, id: `${stamp(entry)}/${stamp(target)}` };
}

export async function assertBound(folder: BoundFolder): Promise<void> {
  const current = await bindFolder(folder.logical);
  if (current.linked !== folder.linked || current.id !== folder.id || current.physical !== folder.physical) throw new Error(changed);
}

export async function verifyFolderIdentity(folder: BoundFolder, group: string, vault: IdentityVault): Promise<void> {
  await assertBound(folder);
  const file = path.join(folder.physical, 'identity.json');
  try {
    const info = await lstat(file);
    if (info.isFile() && info.size <= 1024 * 1024 && decodeStoredIdentity(await readFile(file, 'utf8'), vault).fingerprint === group) {
      await assertBound(folder);
      return;
    }
  } catch { /* Do not expose vault or private key details. */ }
  throw new Error('The cloud group folder or identity changed. Verify its storage before retrying.');
}

/** Remove one released group's folder, identity last. For a linked root, clear the
 * verified destination but keep that directory (it may be a mount point), then
 * remove only the link. Neighbours of the destination are never touched. */
export async function removeGroupFolder(folder: BoundFolder): Promise<void> {
  await assertBound(folder);
  const entries = (await readdir(folder.physical)).sort((a, b) => Number(a === 'identity.json') - Number(b === 'identity.json'));
  for (const name of entries) {
    await assertBound(folder);
    await rm(path.join(folder.physical, name), { recursive: true, force: true, maxRetries: 5 });
  }
  await assertBound(folder);
  if (folder.linked) await unlink(folder.logical);
  else await rmdir(folder.logical);
}
