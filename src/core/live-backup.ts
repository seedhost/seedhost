import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { durableWriteFile } from './atomic-fs.js';
import type { ServerProcess } from './launcher.js';
import { isServerId } from './saved-state.js';
import { isEphemeralServerFile } from './snapshots.js';

/*
 * Backups of a Minecraft server that keeps running. The server writes its world to disk and holds further saving until
 * the copy is done, the way server hosts do it. These backups stand beside the ones Stop makes: they never become the
 * world's current revision, so ownership and group hand-offs don't know them.
 */

export const LIVE_BACKUP_INTERVAL_MS = 2 * 60 * 60 * 1000;
const SAVE_TIMEOUT_MS = 3 * 60 * 1000;

/** baseId records which stopped revision was current while this save was taken.
 * Absent in old histories; null marks those superseded by a confirmed stopped backup. */
export interface LiveBackup { id: string; at: number; baseId?: string | null }
export interface LiveBackups { version: 1; servers: Record<string, { enabled: boolean; backups: LiveBackup[] }> }

const fileOf = (root: string) => path.join(root, 'live-backups.json');

/** Null when this profile has never had the file. A read error must never turn off protection for the existing copies. */
export async function readLiveBackups(root: string): Promise<LiveBackups | null> {
  const text = await readFile(fileOf(root), 'utf8').catch((error) => { if (error.code === 'ENOENT') return null; throw error; });
  if (text === null) return null;
  const servers: LiveBackups['servers'] = {};
  const file = JSON.parse(text) as LiveBackups;
  if (file?.version !== 1 || !file.servers || typeof file.servers !== 'object' || Array.isArray(file.servers)) throw new Error('Invalid live backup settings.');
  for (const [id, value] of Object.entries(file.servers)) {
    if (!isServerId(id) || !Array.isArray(value?.backups) || value.backups.length > 50 ||
        !value.backups.every(entry => /^[a-f0-9]{64}$/.test(entry?.id) && Number.isFinite(entry.at) &&
          (entry.baseId === undefined || entry.baseId === null || typeof entry.baseId === 'string' && /^[a-f0-9]{64}$/.test(entry.baseId)))) {
      throw new Error('Invalid live backup history.');
    }
    servers[id] = { enabled: value.enabled !== false, backups: value.backups };
  }
  return { version: 1, servers };
}

export async function writeLiveBackups(root: string, value: LiveBackups): Promise<void> {
  await durableWriteFile(fileOf(root), JSON.stringify(value), { mode: 0o600 });
}

/** The newest few, then the last one of each earlier day, so damage noticed a day later can still be undone. */
export function liveBackupsToKeep(backups: readonly LiveBackup[], count: number): LiveBackup[] {
  const newest = [...backups].sort((a, b) => b.at - a.at);
  const keep = newest.slice(0, Math.ceil(count / 2)), rest = newest.slice(keep.length);
  const days = new Set(keep.map((entry) => new Date(entry.at).toDateString()));
  for (const entry of rest) {
    const day = new Date(entry.at).toDateString();
    if (keep.length < count && !days.has(day)) { days.add(day); keep.push(entry); }
  }
  for (const entry of rest) if (keep.length < count && !keep.includes(entry)) keep.push(entry);
  return keep.sort((a, b) => b.at - a.at);
}

/** Beyond what every backup leaves out: the running server's own lock and its logs, which never stop changing. */
export function excludeWhileRunning(relativePath: string, size: number): boolean {
  const lower = relativePath.toLowerCase();
  return isEphemeralServerFile(relativePath, size) || lower.startsWith('logs/') || lower === 'session.lock' || lower.endsWith('/session.lock');
}

const interrupted = () => new Error('The backup was interrupted. The server and its earlier backups are fine.');

/** Runs `copy` while the server has its world on disk and isn't saving. Saving is always switched back on. */
export async function whileSavingIsPaused<T>(process: ServerProcess, signal: AbortSignal, copy: () => Promise<T>): Promise<T> {
  let alreadyOff = false, paused = false;
  try {
    await new Promise<void>((resolve, reject) => {
      const done = (finish: () => void) => {
        clearTimeout(timer);
        process.off('line', onLine);
        process.off('state', onState);
        signal.removeEventListener('abort', onAbort);
        finish();
      };
      const onLine = (line: string) => {
        // Only strip the leading logger fields. A chat message can quote a whole log
        // line, but it cannot acknowledge the flush or tell us to leave saving off.
        const prefix = /^\s*(?:\[[^\]\r\n]*\]\s*)+:?\s*/.exec(line);
        if (!prefix) return;
        const message = line.slice(prefix[0].length).replace(/^System chat: /, '').trim();
        if (/^Saved the (?:game|world)$/.test(message)) done(resolve);
        else if (/^Saving is already turned off$/i.test(message)) alreadyOff = true;
      };
      const onState = () => { if (process.state !== 'running') done(() => reject(interrupted())); };
      const onAbort = () => done(() => reject(interrupted()));
      const timer = setTimeout(() => done(() => reject(new Error('The server didn’t confirm that it saved the world, so no backup was made.'))), SAVE_TIMEOUT_MS);
      process.on('line', onLine);
      process.on('state', onState);
      signal.addEventListener('abort', onAbort, { once: true });
      if (signal.aborted) return onAbort();
      try {
        process.sendCommand('save-off');
        paused = true;
        process.sendCommand('save-all flush');
      } catch (error) { done(() => reject(error)); }
    });
    return await copy().catch((error) => { throw signal.aborted ? interrupted() : error; });
  } finally {
    if (paused && !alreadyOff && process.state === 'running') {
      try { process.sendCommand('save-on'); }
      catch (error) { throw new Error('Could not resume automatic world saving. Run save-on in the server console.', { cause: error }); }
    }
  }
}
