import { isDeepStrictEqual } from 'node:util';
/**
 * Optimize's I/O: reading this PC's hardware, measuring a server on a throwaway copy, and the Undo record that lets
 * Optimize be taken back byte for byte. Electron-free; the application decides when each runs.
 */
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { constants, createReadStream } from 'node:fs';
import { copyFile, cp, link, lstat, mkdir, mkdtemp, readdir, readFile, rename, rm, rmdir, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { availableParallelism, cpus, freemem, totalmem } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { ServerProcess } from './launcher.js';
import { withLaunchGuards } from './launch-guards.js';
import { ServerMetrics } from './server-metrics.js';
import { CLIENT_FILES_DIR, CLIENT_PACK_DIR, ordinaryDirectory, serverExtensionsDirName } from './mods.js';
import { matchesReceipt, type JarReceipt } from './mod-writes.js';
import { NO_HARD_LINK_CODES } from './atomic-fs.js';
import { MOD_INDEX_FILE, readModIndex } from './mod-index.js';
import { loadManifest } from './snapshots.js';
import { compareGameVersions } from './server-upgrade.js';
import { readPropertyValues } from './server-properties.js';
import { longestPause, parseSprintReport, type BenchmarkReading, type DiskKind, type OptimizeHardware } from './server-optimize.js';
import { windowsPowerShellPath } from './windows-probe.js';

import { readModJar, rangeSatisfies, type PlatformModMeta } from './mod-preflight.js';
import type { ModLoader, ModVersion, ModrinthClient } from './modrinth.js';

const run = promisify(execFile);

/** Game/loader matches alone miss conflicts declared only inside the jars. Resolve the graphics stack in order,
 * using the real mod versions (Modrinth version labels often start with the Minecraft version). No world writes. */
export function clientGraphicsLookup(client: ModrinthClient, root: string, installed: PlatformModMeta[]) {
  const known = [...installed];
  let pinnedSodium: ModVersion | undefined;
  const sodium = 'AANobbMI', iris = 'YL57xq9U', culling = '51shyZVL';
  const conflicts = (a: PlatformModMeta, b: PlatformModMeta) =>
    a.breaks.some(dep => dep.id === b.id && rangeSatisfies(b.version, dep) !== false) ||
    a.depends.some(dep => dep.id === b.id && rangeSatisfies(b.version, dep) === false);
  return { compatibleVersion: async (key: string, target: { loader: ModLoader; gameVersion: string }, title?: string) => {
    if (key === sodium && pinnedSodium) return pinnedSodium;
    let candidate = await client.compatibleVersion(key, target, title);
    const platform = target.loader;
    if (![iris, sodium, culling].includes(key) || (platform !== 'fabric' && platform !== 'quilt')) return candidate;
    const inspect = async (version: ModVersion) => {
      const staging = await mkdtemp(path.join(root, 'graphics-check-'));
      try {
        const meta = await readModJar(await client.download(version.file, staging), platform);
        if (!meta) throw new Error(`Couldn’t verify ${version.file.filename}.`);
        return meta;
      } finally { await rm(staging, { recursive: true, force: true }); }
    };
    let reason = '';
    for (let attempt = 0; attempt < 5; attempt++) {
      const meta = await inspect(candidate);
      const clash = known.find(other => conflicts(meta, other) || conflicts(other, meta));
      if (!clash) {
        const pin = key === iris && candidate.requiredProjects.find(dep => dep.projectId === sodium)?.versionId;
        if (pin && !known.some(mod => mod.id === 'sodium')) {
          const version = await client.version(pin);
          const library = await inspect(version);
          if (version.projectId !== sodium || library.id !== 'sodium' || conflicts(meta, library) || conflicts(library, meta) ||
              known.some(other => conflicts(library, other) || conflicts(other, library))) throw new Error('The required Sodium build conflicts with this pack.');
          pinnedSodium = version;
          known.push(library);
        }
        known.push(meta);
        return candidate;
      }
      reason = `${clash.name} ${clash.version}`;
      if (!candidate.published || attempt === 4) break;
      const cutoff = new Date(Date.parse(candidate.published) - 1).toISOString();
      try { candidate = await client.compatibleVersion(key, target, title, cutoff); }
      catch (error) { if (/has no version for/.test(String(error))) break; throw error; }
    }
    throw new Error(`No compatible ${title} build found for ${reason}.`);
  } };
}

// ---------------------------------------------------------------------------------------------- hardware

const diskCache = new Map<string, DiskKind>();

/** SSD or hard drive under `dir` (Windows: the physical disk of its drive letter; Linux: the block device). */
export async function detectDiskKind(dir: string): Promise<DiskKind> {
  try {
    if (process.platform === 'win32') {
      const letter = /^([A-Za-z]):/.exec(path.resolve(dir))?.[1]?.toUpperCase();
      if (!letter) return 'unknown';
      const cached = diskCache.get(letter);
      if (cached) return cached;
      const script = `$ErrorActionPreference='Stop';$n=(Get-Partition -DriveLetter ${letter}).DiskNumber;$d=Get-PhysicalDisk|Where-Object{$_.DeviceId -eq [string]$n}|Select-Object -First 1;[string]$d.MediaType+'|'+[string]$d.BusType`;
      const { stdout } = await run(windowsPowerShellPath(process.env.SystemRoot), ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true, timeout: 15000 });
      const [media, bus] = stdout.trim().split('|');
      const kind: DiskKind = /SSD|^4$/i.test(media ?? '') || /NVMe|^17$/i.test(bus ?? '') ? 'ssd' : /HDD|^3$/i.test(media ?? '') ? 'hdd' : 'unknown';
      diskCache.set(letter, kind);
      return kind;
    }
    if (process.platform === 'linux') {
      const { stdout } = await run('findmnt', ['-no', 'SOURCE', '-T', path.resolve(dir)], { timeout: 5000 });
      const device = path.basename(stdout.trim().split('[')[0]!);
      if (!/^[A-Za-z0-9_-]+$/.test(device)) return 'unknown';
      for (const candidate of [`/sys/class/block/${device}/queue/rotational`, `/sys/class/block/${device}/../queue/rotational`]) {
        const value = await readFile(candidate, 'utf8').catch(() => null);
        if (value !== null) return value.trim() === '0' ? 'ssd' : 'hdd';
      }
    }
  } catch { /* unknown */ }
  return 'unknown';
}

/** This PC's readings for the plan: CPU threads, total and free memory, the disk the world is on, and Java. */
export async function probeHardware(serverDir: string, javaMajor: number | null): Promise<OptimizeHardware> {
  const cores = typeof availableParallelism === 'function' ? availableParallelism() : cpus().length;
  return {
    logicalCores: cores > 0 ? cores : null,
    totalMiB: Math.floor(totalmem() / 1048576) || null,
    freeMiB: Math.floor(freemem() / 1048576) || null,
    disk: await detectDiskKind(serverDir),
    javaMajor,
    cpuModel: cpus()[0]?.model?.trim().slice(0, 120) ?? null,
  };
}

// ---------------------------------------------------------------------------------------------- what changed

/** The world folders (never read for Optimize's changes; never put back by Undo). */
export async function worldFolders(serverDir: string): Promise<Set<string>> {
  const level = readPropertyValues(await readFile(path.join(serverDir, 'server.properties'), 'utf8').catch(() => ''), ['level-name'])['level-name'] || 'world';
  const names = new Set([level, `${level}_nether`, `${level}_the_end`]);
  for (const entry of await readdir(serverDir, { withFileTypes: true }).catch(() => [])) {
    if (entry.isDirectory() && await lstat(path.join(serverDir, entry.name, 'level.dat')).then(() => true, () => false)) names.add(entry.name);
  }
  return names;
}

const SKIPPED_TOP = new Set(['logs', 'crash-reports', 'debug', '.seedhost-optimize', 'mods-turned-off']);
export type TreeStat = Map<string, { size: number; mtimeMs: number }>;

/** Size and time of every file except the world, logs and Optimize's own record. */
export async function statTree(serverDir: string): Promise<TreeStat> {
  const skip = new Set([...SKIPPED_TOP, ...await worldFolders(serverDir)]);
  const out: TreeStat = new Map();
  async function walk(sub: string): Promise<void> {
    for (const entry of await readdir(path.join(serverDir, sub), { withFileTypes: true })) {
      const rel = sub ? `${sub}/${entry.name}` : entry.name;
      if (!sub && skip.has(entry.name)) continue;
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) await walk(rel);
      else if (entry.isFile()) { const st = await lstat(path.join(serverDir, rel)); out.set(rel, { size: st.size, mtimeMs: st.mtimeMs }); }
    }
  }
  await walk('');
  return out;
}

export function changedPaths(before: TreeStat, after: TreeStat): string[] {
  const all = new Set([...before.keys(), ...after.keys()]);
  return [...all].filter(rel => {
    const a = before.get(rel), b = after.get(rel);
    return !a || !b || a.size !== b.size || a.mtimeMs !== b.mtimeMs;
  }).sort();
}

async function sha256File(file: string): Promise<string | null> {
  try {
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(file)) hash.update(chunk as Buffer);
    return hash.digest('hex');
  } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
}

/**
 * Put a shader pack and the settings that select it into the client pack's files: all of it, or nothing, because a pack
 * that is there without its settings looks finished. Settings the player already has stay as they are.
 */
export async function addShaderFiles(folder: string, source: string, filename: string, settings: ReadonlyArray<{ name: string; text: string }>, select?: () => Promise<void>, written?: Map<string, string | null>): Promise<void> {
  for (const sub of ['', 'shaderpacks', 'config']) await ordinaryDirectory(path.join(folder, sub), true);
  const added = new Map<string, JarReceipt>();
  const add = async (rel: string, hash: string, write: (temporary: string) => Promise<void>) => {
    const target = path.join(folder, ...rel.split('/'));
    if (await lstat(target).catch(error => { if (error.code !== 'ENOENT') throw error; return null; })) return false;
    const temp = `${target}.${randomUUID()}.tmp`;
    try {
      await write(temp);
      if (await sha256File(temp) !== hash) throw new Error(`Could not verify ${rel}. Check disk space and try again.`);
      let receipt = { ...await lstat(temp), hash };
      try { await link(temp, target); }
      catch (error) {
        if (!NO_HARD_LINK_CODES.has((error as NodeJS.ErrnoException).code ?? '')) throw error;
        await copyFile(temp, target, constants.COPYFILE_EXCL);
        receipt = { ...await lstat(target), hash };
      }
      added.set(target, receipt);
    } finally { await rm(temp, { force: true }).catch(() => undefined); }
    return true;
  };
  try {
    for (const { name, text } of settings) await add(name, createHash('sha256').update(text).digest('hex'), temp => writeFile(temp, text, { flag: 'wx' }));
    const hash = await sha256File(source);
    if (!hash) throw new Error('The downloaded shader pack is missing. Try again.');
    if (!await add(`shaderpacks/${filename}`, hash, temp => copyFile(source, temp, constants.COPYFILE_EXCL))) throw new Error(`${filename} is already in the client pack.`);
    for (const [file, receipt] of added) if (!await matchesReceipt(file, receipt)) throw new Error('The shader files changed. Check the client pack and try again.');
    await select?.();
    if (written) for (const [file, receipt] of added) written.set(file, receipt.hash);
  } catch (error) {
    for (const [file, receipt] of added) {
      if (await matchesReceipt(file, receipt).catch(() => false)) await rm(file, { force: true }).catch(() => undefined);
    }
    throw error;
  }
}

export const UNDO_DIR = '.seedhost-optimize';
// Older v1 records have no beforeHash. New records can verify the saved bytes again at Undo.
export interface WorldUndoFile { path: string; existed: boolean; afterHash: string | null; beforeHash?: string }
export interface WorldUndoRecord {
  version: 1;
  at: number;
  switchedToFabric: boolean;
  /** Projects Optimize added (for the mod list when it was changed by hand since). */
  modsAdded: string[];
  /** server.properties keys Optimize set: [before (null = absent), after]. */
  properties: Record<string, [string | null, string]>;
  /** The mod list's target before Optimize. */
  previousTarget: unknown;
  files: WorldUndoFile[];
  summary: string | null;
  loader?: string | null;
  gameVersion?: string | null;
  /** Which Optimize made it (see OPTIMIZE_LEVEL); absent: 1. */
  level?: number;
  /** Set by Undo, so one that was cut short can be finished: files are being put back / all of them are back. */
  phase?: 'undoing' | 'undone';
  /** With phase 'undone': what that Undo did, for the retry that finishes it. */
  result?: { restored: number; kept: string[] };
}
/** Raised when Optimize learns something that already optimized worlds should be offered too. */
export const OPTIMIZE_LEVEL = 3;

/** Files Undo can take back value by value, so an edit made by hand in between is kept. */
const BY_VALUE = new Set(['server.properties', 'seedhost-mods.json']);
const safeRel = (rel: string) => typeof rel === 'string' && rel.length > 0 && rel.length < 1024 && !rel.split('/').some(part => !part || part === '.' || part === '..') && !/[\\:\u0000]/.test(rel);

/**
 * Keep what Optimize is about to leave changed: each changed file's previous bytes (from the backup taken first, checked
 * against its hash) and the hash it has now. The record travels with the world, so any PC in a group can undo it;
 * it never holds a PC's own launch settings.
 */
export async function writeWorldUndo(serverDir: string, storeDir: string, backupId: string, changed: readonly string[], meta: Omit<WorldUndoRecord, 'version' | 'files'>, written?: ReadonlyMap<string, string | null>): Promise<WorldUndoRecord> {
  // Finish the replacement before setting aside the only working undo point.
  const current = path.join(serverDir, UNDO_DIR);
  const prior = await readWorldUndo(serverDir);
  const kept = path.join(serverDir, `${UNDO_DIR}-${randomUUID()}`);
  const stage = await mkdtemp(path.join(serverDir, `${UNDO_DIR}-new-`));
  try {
    const record = await prepareWorldUndo(serverDir, storeDir, backupId, changed, meta, prior, stage, written);
    const ready = await lstat(stage, { bigint: true });
    await checkUndoPoint(serverDir, prior);
    if (prior) await rename(current, kept);
    else await rmdir(current).catch(() => undefined); // an Undo stopped at its very last step leaves an empty folder
    try { await rename(stage, current); }
    catch (error) {
      // Distinguish a failed publication from a lost acknowledgement of a completed one.
      const published = await lstat(current, { bigint: true }).catch(() => null);
      if (!published || published.dev !== ready.dev || published.ino !== ready.ino ||
          JSON.stringify(await readWorldUndo(serverDir)) !== JSON.stringify(record)) throw error;
    }
    if (prior) await rm(kept, { recursive: true, force: true }).catch(() => undefined);
    return record;
  } catch (error) {
    if (prior && await lstat(current).then(() => false, err => err.code === 'ENOENT')) {
      try { await rename(kept, current); }
      catch { throw new Error(`Optimize failed. The previous Undo could not be put back; check ${kept}.`, { cause: error }); }
    }
    throw error;
  } finally { await rm(stage, { recursive: true, force: true }).catch(() => undefined); }
}

async function prepareWorldUndo(serverDir: string, storeDir: string, backupId: string, changed: readonly string[], meta: Omit<WorldUndoRecord, 'version' | 'files'>, prior: WorldUndoRecord | null, dir: string, written?: ReadonlyMap<string, string | null>): Promise<WorldUndoRecord> {
  const manifest = await loadManifest(storeDir, backupId);
  const inBackup = new Map(manifest.files.map(file => [file.path, file]));
  // Optimizing again keeps the first "before": one Undo takes back everything Optimize ever did here.
  // An Undo that already put everything back leaves nothing to carry over.
  const earlier = prior && prior.phase !== 'undone' && prior.loader === meta.loader && prior.gameVersion === meta.gameVersion ? prior : null;
  await mkdir(path.join(dir, 'before'));
  const files: WorldUndoFile[] = [];
  // Fingerprint what we put there, not what a player might already have written over it.
  const appliedHash = (rel: string) => written?.has(rel) ? written.get(rel)! : sha256File(path.join(serverDir, ...rel.split('/')));
  const again = new Map((earlier?.files ?? []).map(file => [file.path, file]));
  for (const rel of new Set([...changed, ...again.keys()])) {
    if (!safeRel(rel)) throw new Error('Unsafe path in Optimize’s change list');
    const previous = inBackup.get(rel), first = again.get(rel);
    const untouched = first && (previous?.hash ?? null) === first.afterHash;
    // The first Optimize's original stays the one to go back to, unless this Optimize changed a file that was edited by
    // hand since. Undo can take its own values back out of an edited BY_VALUE file: no hash sends it down that path.
    const changedAgain = first && changed.includes(rel);
    if (first && (untouched || BY_VALUE.has(rel) || !changedAgain)) {
      if (first.existed) {
        const target = path.join(dir, 'before', ...rel.split('/'));
        await mkdir(path.dirname(target), { recursive: true });
        const original = path.join(serverDir, UNDO_DIR, 'before', ...rel.split('/'));
        const expected = first.beforeHash ?? await sha256File(original);
        await copyFile(original, target);
        if (!expected || await sha256File(target) !== expected) throw new Error(`The saved original of ${rel} is damaged. Optimize was stopped.`);
      }
      // A file outside this run's writes may have been edited after its backup.
      // Only a new Optimize write can supersede our previous receipt.
      files.push(changedAgain ? { ...first, afterHash: untouched ? await appliedHash(rel) : null } : first);
      continue;
    }
    if (previous) {
      const target = path.join(dir, 'before', ...rel.split('/'));
      await mkdir(path.dirname(target), { recursive: true });
      await copyFile(path.join(storeDir, 'objects', previous.hash), target);
      if (await sha256File(target) !== previous.hash) throw new Error(`The backup copy of ${rel} doesn’t match; Optimize was stopped before changing it.`);
    }
    files.push({ path: rel, existed: Boolean(previous), ...(previous ? { beforeHash: previous.hash } : {}), afterHash: await appliedHash(rel) });
  }
  const properties = { ...meta.properties };
  for (const [key, [from, to]] of Object.entries(earlier?.properties ?? {})) {
    const now = properties[key];
    if (!now) properties[key] = [from, to]; else if (now[0] === to) properties[key] = [from, now[1]];
  }
  const record: WorldUndoRecord = { version: 1, files, ...meta, properties, level: OPTIMIZE_LEVEL,
    modsAdded: [...new Set([...(earlier?.modsAdded ?? []), ...meta.modsAdded])],
    ...(earlier?.switchedToFabric ? { switchedToFabric: true, previousTarget: earlier.previousTarget } : {}) };
  const file = path.join(dir, 'undo.json'), text = JSON.stringify(record, null, 2);
  await writeFile(file, text, 'utf8');
  if (await readFile(file, 'utf8') !== text) throw new Error('Could not verify the new Undo record. Check disk space and try again.');
  return record;
}

async function optionalRecord(file: string): Promise<string | null> {
  try { return await readFile(file, 'utf8'); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
}

export async function readWorldUndo(serverDir: string): Promise<WorldUndoRecord | null> {
  const text = await optionalRecord(path.join(serverDir, UNDO_DIR, 'undo.json'));
  if (text === null) return null;
  const record = JSON.parse(text) as WorldUndoRecord;
  if (record?.version !== 1 || !Array.isArray(record.files) || record.files.some(file => !safeRel(file.path))) throw new Error('Optimize’s undo record is damaged; restore the “Before optimizing” backup instead.');
  return record;
}

async function checkUndoPoint(serverDir: string, record: WorldUndoRecord | null): Promise<void> {
  if (JSON.stringify(await readWorldUndo(serverDir)) !== JSON.stringify(record)) {
    throw new Error('The saved Undo changed. Review the current settings and try again.');
  }
}

/** Apply a reviewed setting through the same verified publication as Undo. */
export async function writeOptimizedSetting(file: string, original: string | null, text: string) {
  const digest = (value: string) => createHash('sha256').update(value).digest('hex');
  await atomicWrite(file, text, original === null ? null : digest(original), undefined, 'Optimize');
  return digest(text);
}

async function atomicWrite(file: string, data: Buffer | string, expected?: string | null, check?: () => Promise<void>, operation = 'Undo'): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  const temporary = `${file}.seedhost-${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, data, { flag: 'wx' });
    const hash = createHash('sha256').update(data).digest('hex');
    const receipt = { ...await lstat(temporary), hash };
    if (await sha256File(temporary) !== hash) {
      throw new Error(`Could not verify ${path.basename(file)}. Check disk space and try again.`);
    }
    await check?.();
    if (expected !== undefined && await sha256File(file) !== expected) {
      throw new Error(`${path.basename(file)} changed during ${operation}. Review the file and try again.`);
    }
    try { await rename(temporary, file); }
    catch (error) {
      // A confirmed new selection must not cause its own pack to be rolled back.
      if (!await matchesReceipt(file, receipt).catch(() => false)) throw error;
    }
  } finally { await rm(temporary, { force: true }).catch(() => undefined); }
}

/** A summary is optional. Never sacrifice the rollback record for display text. */
export async function saveUndoSummary(serverDir: string, expected: WorldUndoRecord, summary: string | null) {
  const check = () => checkUndoPoint(serverDir, expected);
  await check();
  if (expected.summary === summary) return true;
  try {
    const text = JSON.stringify({ ...expected, summary }, null, 2);
    await atomicWrite(path.join(serverDir, UNDO_DIR, 'undo.json'), text, undefined, check);
    return true;
  } catch {
    // Continue with the PC record only if the verified world Undo is still intact.
    await check();
    return false;
  }
}

async function removeEmptyParents(serverDir: string, rel: string): Promise<void> {
  const parts = rel.split('/').slice(0, -1);
  while (parts.length) {
    const dir = path.join(serverDir, ...parts);
    if ((await readdir(dir).catch(() => ['x'])).length) return;
    await rmdir(dir).catch(() => undefined);
    parts.pop();
  }
}

/**
 * True when an Undo that was cut short explains why the world no longer has the loader Optimize gave it. Without the
 * recorded phase, the same mod list means the version was changed since, and Undo must refuse. It never explains
 * another Minecraft version: neither Optimize nor Undo changes that.
 */
export function undoWasInterrupted(record: WorldUndoRecord, target: unknown): boolean {
  return !!record.phase && record.switchedToFabric
    && isDeepStrictEqual(target ?? null, record.previousTarget ?? null);
}

/**
 * Put back every file Optimize changed. A file still exactly as Optimize left it gets its previous bytes back (or is
 * removed when Optimize added it). One changed since: server.properties gets back only the values Optimize set and
 * still has; the mod list drops only Optimize's mods; anything else is kept as it is now and listed.
 */
export async function undoWorld(serverDir: string, record: WorldUndoRecord, patchProperties: (text: string, patch: Record<string, string>) => string, finish?: () => Promise<void>): Promise<{ restored: number; kept: string[] }> {
  // `finish` puts this PC's launch settings back. The record goes last, so stopping anywhere leaves something to retry.
  const complete = async () => {
    await finish?.();
    await rm(path.join(serverDir, UNDO_DIR, 'before'), { recursive: true, force: true });
    await rm(path.join(serverDir, UNDO_DIR), { recursive: true, force: true });
  };
  if (record.phase === 'undone') {
    await complete();
    return record.result ?? { restored: record.files.length, kept: [] };
  }
  let restored = 0;
  const kept: string[] = [];
  const before = (rel: string) => path.join(serverDir, UNDO_DIR, 'before', ...rel.split('/'));
  // Verify all originals before the first mutation. Missing or damaged originals used to
  // leave earlier files already reverted or silently write bad bytes into the world.
  const damaged = (rel: string) => new Error(`The saved original of ${rel} is missing or damaged. Restore the “Before optimizing” backup instead.`);
  for (const file of record.files) if (file.existed) {
    const hash = await sha256File(before(file.path));
    if (!hash || (file.beforeHash !== undefined && file.beforeHash !== hash)) throw damaged(file.path);
  }
  // The safety snapshot and original verification may take time. Do not consume a
  // replacement Undo point or change a different target, even under the same world ID.
  const revision = async (file: string) => {
    const info = await lstat(file, { bigint: true }).catch(e => { if (e.code !== 'ENOENT') throw e; return null; });
    return info && [info.dev, info.ino, info.size, info.ctimeNs, info.mtimeNs].join(':');
  };
  const point = path.join(serverDir, UNDO_DIR, 'undo.json'), list = path.join(serverDir, MOD_INDEX_FILE);
  let undoStamp = await revision(point);
  const listStamp = await revision(list);
  const checkCurrent = async () => {
    if (await revision(point) !== undoStamp || await revision(list) !== listStamp) {
      throw new Error('The saved Undo or mod list changed. Review the current settings and try again.');
    }
  };
  const mark = async (phase: 'undoing' | 'undone') => {
    const next = { ...record, phase, ...(phase === 'undone' ? { result: { restored, kept } } : {}) };
    await atomicWrite(point, JSON.stringify(next, null, 2), undefined, () => checkUndoPoint(serverDir, record));
    record = next;
    undoStamp = await revision(point);
  };
  await checkUndoPoint(serverDir, record);
  const { target } = await readModIndex(serverDir);
  if (target && !undoWasInterrupted(record, target) && ((record.loader && target.loader !== record.loader) || (record.gameVersion && target.gameVersion !== record.gameVersion))) {
    throw new Error('The version or loader changed during Undo. Nothing was changed.');
  }
  if (!record.phase) await mark('undoing');
  // Resolve jars first. An updated build or an extra client/server copy has the same project ID
  // but belongs to the player, so remove metadata only for files Undo actually takes away.
  const removed = new Set<string>();
  const files = [...record.files].sort((a, b) => Number(a.path === MOD_INDEX_FILE) - Number(b.path === MOD_INDEX_FILE));
  for (const file of files) {
    const target = path.join(serverDir, ...file.path.split('/'));
    const now = await sha256File(target);
    if (now === file.afterHash) {
      if (file.existed) {
        const bytes = await readFile(before(file.path));
        if (file.beforeHash && createHash('sha256').update(bytes).digest('hex') !== file.beforeHash) throw damaged(file.path);
        await atomicWrite(target, bytes, now, checkCurrent);
      } else {
        if (now !== null) {
          await checkCurrent();
          if (await sha256File(target) !== now) throw new Error(`${file.path} changed during Undo. Check the file and try again.`);
          await rm(target, { force: true });
          await removeEmptyParents(serverDir, file.path);
        }
        removed.add(file.path);
      }
      restored++;
      continue;
    }
    // Already put back by an Undo that was interrupted before it could finish.
    if (now !== null && file.existed && now === file.beforeHash && file.path !== MOD_INDEX_FILE) { restored++; continue; }
    if (now === null) {
      if (!file.existed) { removed.add(file.path); restored++; }
      else kept.push(file.path);
      continue;
    }
    if (file.path === 'server.properties') {
      const text = await readFile(target, 'utf8');
      const current = readPropertyValues(text, Object.keys(record.properties));
      const patch: Record<string, string> = {};
      for (const [key, [from, to]] of Object.entries(record.properties)) if (current[key] === to && from !== null) patch[key] = from;
      const absent = Object.entries(record.properties).filter(([key, [from, to]]) => from === null && current[key] === to).map(([key]) => key);
      let next = Object.keys(patch).length ? patchProperties(text, patch) : text;
      if (absent.length) next = next.split(/(?<=\r\n|\n)/).filter(line => !absent.some(key => new RegExp(`^${key.replace(/[.-]/g, '\\$&')}\\s*[=:]`).test(line))).join('');
      if (next !== text) await atomicWrite(target, next, now, checkCurrent);
      restored++;
      continue;
    }
    if (file.path === MOD_INDEX_FILE) {
      const index = await readModIndex(serverDir);
      const added = new Set(record.modsAdded);
      const mods = index.mods.filter(mod => {
        const folder = mod.kind === 'client' ? CLIENT_PACK_DIR : serverExtensionsDirName(mod.source.loader);
        return !added.has(mod.source.projectId) || !removed.has(`${folder}/${mod.name}`);
      });
      const next = { ...index, mods, ...(record.switchedToFabric ? { target: record.previousTarget } : {}) };
      await atomicWrite(target, JSON.stringify(next), now, checkCurrent);
      restored++;
      continue;
    }
    kept.push(file.path);
  }
  if (record.switchedToFabric) await rm(path.join(serverDir, '.fabric'), { recursive: true, force: true }).catch(() => undefined);
  await mark('undone');
  await complete();
  return { restored, kept };
}

// ---------------------------------------------------------------------------------------------- this PC's record

export interface PcOptimizeRecord {
  version: 1;
  at: number;
  serverId: string;
  previousProfile: { executable: string; args: string[]; startTimeoutSeconds: number; stopTimeoutSeconds: number };
  appliedArgs: string[];
  summary: string | null;
  before: BenchmarkReading | null;
  after: BenchmarkReading | null;
  level?: number;
  loader?: string | null;
  gameVersion?: string | null;
}
const pcRecordFile = (root: string, serverId: string) => path.join(root, 'optimize', `${serverId}.json`);
export async function readPcRecord(root: string, serverId: string): Promise<PcOptimizeRecord | null> {
  const text = await optionalRecord(pcRecordFile(root, serverId));
  if (text === null) return null;
  const record = JSON.parse(text) as PcOptimizeRecord;
  if (record?.version !== 1 || record.serverId !== serverId || !Array.isArray(record.previousProfile?.args) || !Array.isArray(record.appliedArgs)) {
    throw new Error('The saved Optimize settings for this PC are damaged or belong to another world.');
  }
  return record;
}
export async function writePcRecord(root: string, record: PcOptimizeRecord): Promise<void> {
  await atomicWrite(pcRecordFile(root, record.serverId), JSON.stringify(record, null, 2));
}
export async function removePcRecord(root: string, serverId: string): Promise<void> {
  await rm(pcRecordFile(root, serverId), { force: true });
}

// ---------------------------------------------------------------------------------------------- benchmark

/** A free loopback TCP port picked by the OS (never a fixed Minecraft port). */
export async function freeLoopbackPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', () => resolve()); });
  const port = (server.address() as { port: number }).port;
  await new Promise<void>(resolve => server.close(() => resolve()));
  return port;
}

function setProperties(text: string, values: Record<string, string>): string {
  const keys = Object.keys(values);
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text.split(/\r\n|\n|\r/).filter(line => !keys.some(key => new RegExp(`^\\s*${key.replace(/[.-]/g, '\\$&')}\\s*[=:]`).test(line)));
  while (lines.at(-1) === '') lines.pop();
  return [...lines, ...keys.map(key => `${key}=${values[key]}`)].join(eol) + eol;
}

const BEDROCK_BRIDGE = /geyser|floodgate/i;
export const BENCHMARK_LEVEL = 'seedhost-benchmark';
export const SPRINT_SINCE = '1.20.3';

export interface BenchmarkOptions {
  serverDir: string;
  scratchParent: string;
  executable: string;
  args: readonly string[];
  gameVersion: string | null;
  startTimeoutMs: number;
  stopTimeoutMs: number;
  /** Server output, for the log. */
  onLine?: (line: string) => void;
  /** Tests: look at the copy before it is removed. */
  beforeCleanup?: (copyDir: string) => Promise<void>;
  sampleMemoryMiB?: (pid: number) => Promise<number | null>;
  mobs?: number;
  /** Tests: measure the prepared copy some other way (the copy is still made and removed). */
  runServer?: (copyDir: string) => Promise<BenchmarkReading>;
}

/**
 * Measure a server the same way before and after Optimize: a copy of its files (mods, configs, launch files) on a
 * fresh test world with a fixed seed, on a free loopback port, so the real world, its port and its players are never
 * touched. Reports the time to "Done", the average milliseconds per tick of a `/tick sprint` while chunks generate and
 * a herd of mobs moves (Minecraft 1.20.3+), and the Java process's memory at the end. The copy is always removed.
 */
export async function runBenchmark(options: BenchmarkOptions): Promise<BenchmarkReading & { tps: number | null }> {
  const copy = path.join(options.scratchParent, `seedhost-benchmark-${randomUUID()}`);
  const worlds = await worldFolders(options.serverDir);
  const source = path.resolve(options.serverDir);
  let process_: ServerProcess | null = null;
  try {
    await cp(source, copy, {
      recursive: true, errorOnExist: false, force: true, verbatimSymlinks: true,
      filter: (from: string) => {
        const rel = path.relative(source, from).split(path.sep);
        if (!rel[0]) return true;
        if (rel.length === 1 ? SKIPPED_TOP.has(rel[0]) || worlds.has(rel[0]) : false) return false;
        if ((rel[0] === 'mods' || rel[0] === 'plugins') && BEDROCK_BRIDGE.test(rel.at(-1)!)) return false;
        return true;
      },
    });
    const propertiesFile = path.join(copy, 'server.properties');
    const port = await freeLoopbackPort();
    await writeFile(propertiesFile, setProperties(await readFile(propertiesFile, 'utf8').catch(() => ''), {
      'level-name': BENCHMARK_LEVEL, 'level-seed': 'seedhost', 'server-port': String(port), 'server-ip': '127.0.0.1',
      'enable-rcon': 'false', 'enable-query': 'false', 'management-server-enabled': 'false', 'white-list': 'false',
    }));
    if (options.runServer) return { ...await options.runServer(copy), tps: null };
    const lines: string[] = [];
    const waiters = new Set<{ test: (line: string) => boolean; resolve: (line: string) => void }>();
    const measurable = Boolean(options.gameVersion && compareGameVersions(options.gameVersion, SPRINT_SINCE) >= 0);
    // Java's own record of every moment it stopped the whole server (these Minecraft versions bring Java 17 or newer).
    const pauses = 'seedhost-pauses.log', launch = await withLaunchGuards(copy, options.args);
    const server = new ServerProcess({ executable: options.executable, args: measurable && /^javaw?(?:\.exe)?$/i.test(path.basename(options.executable)) ? [`-Xlog:safepoint:file=${pauses}`, ...launch] : launch, cwd: copy, startTimeoutMs: options.startTimeoutMs, stopTimeoutMs: options.stopTimeoutMs });
    process_ = server;
    server.on('line', (line: string) => {
      options.onLine?.(line);
      lines.push(line); if (lines.length > 200) lines.shift();
      for (const waiter of [...waiters]) if (waiter.test(line)) { waiters.delete(waiter); waiter.resolve(line); }
    });
    const waitFor = (test: (line: string) => boolean, timeoutMs: number) => new Promise<string | null>(resolve => {
      const waiter = { test, resolve: (line: string) => { clearTimeout(timer); resolve(line); } };
      const timer = setTimeout(() => { waiters.delete(waiter); resolve(null); }, timeoutMs);
      waiters.add(waiter);
    });
    const started = performance.now();
    await server.start();
    const startSeconds = Math.round((performance.now() - started) / 100) / 10;
    let mspt: number | null = null, tps: number | null = null, pauseMs: number | null = null;
    const sample = options.sampleMemoryMiB ?? (async (pid: number) => (await new ServerMetrics().sample(pid)).memoryMiB);
    if (measurable) {
      const send = (command: string) => server.sendCommand(command);
      const mobs = options.mobs ?? 200;
      send('forceload add -64 -64 63 63');
      await delay(1000);
      for (let i = 0; i < mobs; i++) send(`summon minecraft:${i % 4 === 0 ? 'villager' : i % 2 ? 'cow' : 'sheep'} 0 300 0 {NoGravity:1b}`);
      send('spreadplayers 0 0 2 56 false @e[type=!minecraft:player]');
      send('execute as @e[type=!minecraft:player] run data merge entity @s {NoGravity:0b}');
      const sprint = async (ticks: number) => {
        const report = waitFor(line => parseSprintReport(line) !== null, 240000);
        send(`tick sprint ${ticks}`);
        return parseSprintReport((await report) ?? '');
      };
      await sprint(200); // warm-up: the JIT, the mobs settling, the first chunks
      const quiet = (await readFile(path.join(copy, pauses), 'utf8').catch(() => '')).length;
      send('forceload add 256 256 383 383'); // new chunks to generate during the measured run
      const measured = await sprint(600);
      if (measured) { mspt = measured.mspt; tps = measured.tps; }
      pauseMs = longestPause((await readFile(path.join(copy, pauses), 'utf8').catch(() => '')).slice(quiet));
    } else {
      await delay(5000);
    }
    const memoryMiB = server.pid !== undefined ? await sample(server.pid).catch(() => null) : null;
    await server.stop().catch(async () => { await server.forceStop().catch(() => undefined); });
    process_ = null;
    return { startSeconds, mspt, tps, memoryMiB, pauseMs };
  } finally {
    if (process_) await process_.forceStop().catch(() => undefined);
    await options.beforeCleanup?.(copy).catch(() => undefined);
    for (let attempt = 0; attempt < 10; attempt++) {
      try { await rm(copy, { recursive: true, force: true }); break; }
      catch { await delay(500); }
    }
  }
}

/** Re-optimize only a complete, byte-identical set installed by SeedHost, not an imported shader. */
export async function legacyShader(serverDir:string, mod:'iris'|'oculus'):Promise<string[]|null> {
  const folder=path.join(serverDir,CLIENT_FILES_DIR);
  for(const name of ['', 'shaderpacks','config'])if(!await ordinaryDirectory(path.join(folder,name),false))return null;
  const names=await readdir(path.join(folder,'shaderpacks'));
  const zip=names.find(n=>/^MakeUp[-_a-z0-9.]*\.zip$/i.test(n));
  if(!zip || names.length!==2 || !names.includes(zip+'.txt'))return null;
  const undo=await readWorldUndo(serverDir);
  const files=[`shaderpacks/${zip}`,`shaderpacks/${zip}.txt`,`config/${mod}.properties`];
  for(const name of files){
    const proof=undo?.files.find(f=>f.path===`${CLIENT_FILES_DIR}/${name}`);
    const target=path.join(folder,name);
    if(!proof?.afterHash || proof.existed!==false || !(await lstat(target).catch(()=>null))?.isFile() || await sha256File(target)!==proof.afterHash)return null;
  }
  return files;
}

export async function replaceLegacyShader(serverDir:string, mod:'iris'|'oculus', source:string, filename:string, settings:Array<{name:string;text:string}>, written?:Map<string, string | null>) {
  const files=await legacyShader(serverDir,mod);
  if(!files)throw new Error('Shader settings changed. Kept your current shader.');
  const folder=path.join(serverDir,CLIENT_FILES_DIR);
  const config=settings.find(s=>s.name===files[2]);
  if(!config)throw new Error('Missing shader selection');
  // Only switch if the original files still match the receipt after the new pack was copied.
  const undo = await readWorldUndo(serverDir);
  const expected = (name: string) => undo?.files.find(file => file.path === `${CLIENT_FILES_DIR}/${name}`)?.afterHash;
  const check = async (name: string) => {
    if (!expected(name) || await sha256File(path.join(folder, name)) !== expected(name)) {
      throw new Error('Shader settings changed. Check the client pack before trying again.');
    }
  };
  await addShaderFiles(folder, source, filename, settings.filter(s => s !== config), () =>
    atomicWrite(path.join(folder, config.name), config.text, undefined, async () => {
      await checkUndoPoint(serverDir, undo);
      for (const name of files) await check(name);
    }), written);
  written?.set(path.join(folder, config.name), createHash('sha256').update(config.text).digest('hex'));
  for (const name of files.slice(0, 2)) {
    await check(name);
    const old = path.join(folder, name);
    await rm(old);
    written?.set(old, null);
  }
}
