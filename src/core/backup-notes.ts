import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

/**
 * Names shown next to backups in Backups ("Before switching to Fabric 26.4"), kept in their own file beside the
 * app's other settings so an older app version, which doesn't know them, reads its own files unchanged.
 */
export type BackupNotes = Record<string, Record<string, string>>;
const FILE = 'backup-notes.json';
const MAX_PER_SERVER = 50;

export async function readBackupNotes(root: string): Promise<BackupNotes> { return readNotes(root, 'servers'); }
/** What SeedHost itself called a backup, kept when the owner renames it: clean-up protects some of them by this. */
export async function readOriginalBackupNotes(root: string): Promise<BackupNotes> {
  const [names, originals] = await Promise.all([readNotes(root, 'servers'), readNotes(root, 'originals')]);
  for (const [id, notes] of Object.entries(originals)) names[id] = { ...names[id], ...notes };
  return names;
}
async function readNotes(root: string, part: 'servers' | 'originals'): Promise<BackupNotes> {
  let raw: unknown;
  try { raw = JSON.parse(await readFile(path.join(root, FILE), 'utf8')); }
  catch { return {}; }
  const servers = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>)[part] : null;
  if (!servers || typeof servers !== 'object' || Array.isArray(servers)) return {};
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
  const [notes, originals] = await Promise.all([readBackupNotes(root), readNotes(root, 'originals')]);
  if (original) originals[serverId] = { [snapshotId]: original, ...originals[serverId] };
  const { [snapshotId]: _old, ...others } = notes[serverId] ?? {};
  const forServer = Object.entries({ ...others, ...(note ? { [snapshotId]: note.slice(0, 120) } : {}) }).filter(([id]) => !existing || existing.includes(id)).slice(-MAX_PER_SERVER);
  notes[serverId] = Object.fromEntries(forServer);
  await mkdir(root, { recursive: true });
  const temp = path.join(root, `${FILE}.${randomUUID()}.tmp`);
  await writeFile(temp, JSON.stringify({ version: 1, servers: notes, originals }, null, 2), { mode: 0o600 });
  await rename(temp, path.join(root, FILE));
}

export async function deleteBackupNotesForServer(root: string, serverId: string): Promise<void> {
  const notes = await readBackupNotes(root);
  if (!Object.prototype.hasOwnProperty.call(notes, serverId)) return;
  const originals = await readNotes(root, 'originals');
  delete notes[serverId]; delete originals[serverId];
  await mkdir(root, { recursive: true });
  const temp = path.join(root, `${FILE}.${randomUUID()}.tmp`);
  await writeFile(temp, JSON.stringify({ version: 1, servers: notes, originals }, null, 2), { mode: 0o600 });
  await rename(temp, path.join(root, FILE));
}
