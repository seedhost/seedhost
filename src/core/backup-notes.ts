import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { durableWriteJson } from './atomic-fs.js';

/**
 * Names shown next to backups in Backups ("Before switching to Fabric 26.4"), kept in their own file beside the
 * app's other settings so an older app version, which doesn't know them, reads its own files unchanged.
 */
export type BackupNotes = Record<string, Record<string, string>>;
const FILE = 'backup-notes.json';
const MAX_PER_SERVER = 50;

export async function readBackupNotes(root: string): Promise<BackupNotes> { return (await readNotes(root)).servers; }
/** What SeedHost itself called a backup, kept when the owner renames it: clean-up protects some of them by this. */
export async function readOriginalBackupNotes(root: string, strict = false): Promise<BackupNotes> {
  const { servers: names, originals } = await readNotes(root, strict);
  for (const [id, notes] of Object.entries(originals)) names[id] = { ...names[id], ...notes };
  return names;
}

// A missing file is normal on a fresh profile. An unreadable one must not be replaced
// with just the latest world's names: it also holds other worlds' recovery markers.
async function readNotes(root: string, forUpdate = false): Promise<{ servers: BackupNotes; originals: BackupNotes }> {
  try {
    const raw = JSON.parse(await readFile(path.join(root, FILE), 'utf8'));
    if (!raw || raw.version !== 1) throw new Error('Invalid backup notes');
    return { servers: parseNotes(raw.servers), originals: raw.originals === undefined ? {} : parseNotes(raw.originals) };
  } catch (error) {
    if (forUpdate && (error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw new Error('Could not read backup notes. Check the drive and try again.', { cause: error });
    }
    return { servers: {}, originals: {} };
  }
}

function parseNotes(servers: unknown): BackupNotes {
  if (!servers || typeof servers !== 'object' || Array.isArray(servers)) throw new Error('Invalid backup notes');
  const out: BackupNotes = {};
  for (const [serverId, notes] of Object.entries(servers as Record<string, unknown>)) {
    if (!/^[A-Za-z0-9-]{1,64}$/.test(serverId) || !notes || typeof notes !== 'object' || Array.isArray(notes)) continue;
    const kept: Record<string, string> = {};
    for (const [snapshotId, note] of Object.entries(notes as Record<string, unknown>)) {
      if (/^[a-f0-9]{64}$/.test(snapshotId) && typeof note === 'string' && note.length <= 120) kept[snapshotId] = note;
    }
    out[serverId] = kept;
  }
  return out;
}

/** An empty note removes it. `existing` are the backups that are still there: names of others are dropped first. */
export async function saveBackupNote(root: string, serverId: string, snapshotId: string, note: string, existing?: readonly string[], original?: string): Promise<void> {
  const { servers: notes, originals } = await readNotes(root, true);
  if (original) originals[serverId] = { [snapshotId]: original, ...originals[serverId] };
  const { [snapshotId]: _old, ...others } = notes[serverId] ?? {};
  const forServer = Object.entries({ ...others, ...(note ? { [snapshotId]: note.slice(0, 120) } : {}) }).filter(([id]) => !existing || existing.includes(id)).slice(-MAX_PER_SERVER);
  notes[serverId] = Object.fromEntries(forServer);
  await durableWriteJson(path.join(root, FILE), { version: 1, servers: notes, originals }, { ensureDir: true, space: 2 });
}

export async function deleteBackupNotesForServer(root: string, serverId: string): Promise<void> {
  const { servers: notes, originals } = await readNotes(root, true);
  if (!Object.hasOwn(notes, serverId) && !Object.hasOwn(originals, serverId)) return;
  delete notes[serverId]; delete originals[serverId];
  await durableWriteJson(path.join(root, FILE), { version: 1, servers: notes, originals }, { ensureDir: true, space: 2 });
}
