import { constants, createReadStream } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { lstat, open, readFile, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { ModWrites } from './mod-writes.js';
import { isModKind, isModName, listMods, modsDirectory, type ModEntry, type ModKind } from './mods.js';
import { detectModTarget, isGameVersion, isModLoader, isProjectKey, type ModLoader, type ModrinthClient, type ModTarget } from './modrinth.js';

export interface ModSource { provider: 'modrinth'; projectId: string; versionId: string; slug: string; title: string; versionNumber: string; sha512: string; loader: ModLoader; gameVersion: string }
export interface IndexedMod { kind: ModKind; name: string; source: ModSource }
export interface ModIndex { version: 1; target: ModTarget | null; mods: IndexedMod[] }
export const MOD_INDEX_FILE = 'seedhost-mods.json';
const LIMIT = 1024 * 1024;

function validateIndex(value: unknown): ModIndex {
  const v = value as ModIndex;
  if (!v || v.version !== 1 || !Array.isArray(v.mods) || v.mods.length > 2000 || v.target !== null && (!v.target || !isModLoader(v.target.loader) || !isGameVersion(v.target.gameVersion))) throw new Error('Invalid server mod index');
  const names = new Set<string>();
  for (const mod of v.mods) {
    const s = mod?.source;
    const key = `${mod?.kind}:${mod?.name?.toLowerCase()}`;
    if (!mod || !isModKind(mod.kind) || !isModName(mod.name) || names.has(key) || !s || s.provider !== 'modrinth' ||
        !isProjectKey(s.projectId) || !isProjectKey(s.versionId) || !isProjectKey(s.slug) || !isModLoader(s.loader) || !isGameVersion(s.gameVersion) ||
        typeof s.sha512 !== 'string' || !/^[a-f0-9]{128}$/.test(s.sha512) || typeof s.title !== 'string' || s.title.length > 120 || typeof s.versionNumber !== 'string' || s.versionNumber.length > 64) throw new Error('Invalid server mod provenance');
    names.add(key);
  }
  return v;
}

export async function readModIndex(serverDir: string): Promise<ModIndex> {
  let handle;
  try { handle = await open(path.join(serverDir, MOD_INDEX_FILE), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { version: 1, target: null, mods: [] };
    throw error;
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > LIMIT) throw new Error('Server mod index is not an ordinary bounded file');
    const data = Buffer.alloc(LIMIT + 1);
    let size = 0;
    while (size <= LIMIT) {
      const { bytesRead } = await handle.read(data, size, data.length - size, null);
      if (!bytesRead) break;
      size += bytesRead;
    }
    if (size > LIMIT) throw new Error('Server mod index is too large');
    const parsed = JSON.parse(data.subarray(0, size).toString('utf8')) as ModIndex;
    // A file recorded twice (same side, same name) is one mod: keep the first record rather than refusing the whole list.
    if (parsed && Array.isArray(parsed.mods)) {
      const seen = new Set<string>();
      parsed.mods = parsed.mods.filter((mod) => {
        const key = `${mod?.kind}:${typeof mod?.name === 'string' ? mod.name.toLowerCase() : ''}`;
        if (typeof mod?.name === 'string' && seen.has(key)) return false;
        seen.add(key); return true;
      });
    }
    return validateIndex(parsed);
  } finally { await handle.close(); }
}

/** An atomic, flushed index inside the server: snapshots and handoffs carry it without local profile changes. */
export async function writeModIndex(serverDir: string, index: ModIndex, beforePublish?: () => Promise<void>): Promise<void> {
  validateIndex(index);
  const text = JSON.stringify(index);
  if (Buffer.byteLength(text) > LIMIT) throw new Error('Server mod index is too large');
  const file = path.join(serverDir, MOD_INDEX_FILE);
  const stamp = async () => {
    const stat = await lstat(file, { bigint: true }).catch(error => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (!stat) return null;
    if (stat.isSymbolicLink() || !stat.isFile()) throw new Error('Server mod index must be an ordinary file');
    return fileStamp(stat);
  };
  const original = await stamp();
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    const handle = await open(temporary, 'wx', 0o644);
    let staged;
    try { await handle.writeFile(text); await handle.sync(); staged = await handle.stat({ bigint: true }); } finally { await handle.close(); }
    if (staged.size !== BigInt(Buffer.byteLength(text)) || await readFile(temporary, 'utf8') !== text) {
      throw new Error('The saved mod list failed verification. Check disk space and try again.');
    }
    if (await stamp() !== original) throw new Error('The mod list changed while saving. Check Mods and try again.');
    if (beforePublish) await beforePublish();
    try { await rename(temporary, file); }
    catch (error) {
      // A lost rename acknowledgement must not roll binaries back while leaving a new mod target.
      const published = await lstat(file, { bigint: true }).catch(() => null);
      if (!published || staged.dev !== published.dev || staged.ino !== published.ino ||
          await readModIndex(serverDir).then(value => JSON.stringify(value), () => null) !== text) throw error;
    }
    ModWrites.current.getStore()?.indexes.set(file, text);
  } catch (error) {
    // Once rename succeeds the staging path is gone; never turn a commit into a reported failure.
    await rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  }
}

export async function modTarget(serverDir: string, index?: ModIndex): Promise<ModTarget & { detected: boolean }> {
  const saved = index ?? await readModIndex(serverDir);
  return saved.target ? { ...saved.target, detected: false } : { ...await detectModTarget(serverDir), detected: true };
}

import type { BigIntStats } from 'node:fs';

export type ModVerificationCache = Map<string, { stamp: string; matches: boolean }>;
const fileStamp = (stat: BigIntStats) => [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');

/** Cache is for UI status only. Mutations omit it and always verify the complete file. */
export async function sourceMatches(serverDir: string, mod: IndexedMod, cache?: ModVerificationCache, loader?: ModLoader | null): Promise<boolean> {
  const directory = modsDirectory(serverDir, mod.kind, loader ?? mod.source.loader);
  const folder = await lstat(directory).catch(() => null);
  if (!folder?.isDirectory() || folder.isSymbolicLink()) return false;
  let handle;
  try { handle = await open(path.join(directory, mod.name), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)); }
  catch { return false; }
  try {
    const stat = await handle.stat({ bigint: true });
    if (!stat.isFile() || stat.size > BigInt(512 * 1024 ** 2)) return false;
    const key = `${path.join(directory, mod.name)}:${mod.source.sha512}`;
    const stamp = fileStamp(stat);
    const cached = cache?.get(key);
    if (cached?.stamp === stamp) return cached.matches;
    const hash = createHash('sha512');
    const chunk = Buffer.alloc(64 * 1024);
    let size = 0;
    for (;;) {
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, null);
      if (!bytesRead) break;
      size += bytesRead;
      if (size > stat.size) return false;
      hash.update(chunk.subarray(0, bytesRead));
    }
    const matches = BigInt(size) === stat.size && hash.digest('hex') === mod.source.sha512;
    if (fileStamp(await handle.stat({ bigint: true })) !== stamp) return false;
    if (cache) {
      if (cache.size >= 4000) cache.clear();
      cache.set(key, { stamp, matches });
    }
    return matches;
  } finally { await handle.close(); }
}

/**
 * Bring the mod list in line with the folders: jars that came with a modpack or were copied in by hand are looked up
 * on Modrinth by checksum and listed like any other, and records of jars that are gone are dropped. Without this,
 * nothing that depends on such a mod could be installed or updated. Files Modrinth doesn't know stay unlisted.
 */
export async function adoptInstalledMods(serverDir: string, client: Pick<ModrinthClient, 'versionsFromHashes' | 'projects'>): Promise<void> {
  const index = await readModIndex(serverDir);
  const target = await modTarget(serverDir, index);
  if (!target.loader || !target.gameVersion) return;
  const present = new Set<string>(), unlisted: Array<{ kind: ModKind; name: string; sha512: string }> = [];
  const listed = new Set(index.mods.map((mod) => `${mod.kind}:${mod.name.toLowerCase()}`));
  for (const kind of ['server', 'client'] as const) {
    for (const loader of new Set([target.loader, ...index.mods.filter((mod) => mod.kind === kind).map((mod) => mod.source.loader)])) {
      for (const entry of await listMods(serverDir, kind, loader)) {
        const key = `${kind}:${entry.name.toLowerCase()}`;
        if (present.has(key)) continue;
        present.add(key);
        if (listed.has(key) || loader !== target.loader || entry.size > 512 * 1024 ** 2 || !isModName(entry.name)) continue;
        const hash = createHash('sha512');
        for await (const chunk of createReadStream(path.join(modsDirectory(serverDir, kind, loader), entry.name))) hash.update(chunk as Buffer);
        unlisted.push({ kind, name: entry.name, sha512: hash.digest('hex') });
      }
    }
  }
  const mods = index.mods.filter((mod) => present.has(`${mod.kind}:${mod.name.toLowerCase()}`));
  const retained = mods.length;
  if (unlisted.length) {
    const found = await client.versionsFromHashes(unlisted.map((mod) => mod.sha512)).catch(() => ({} as Awaited<ReturnType<ModrinthClient['versionsFromHashes']>>));
    const ids = [...new Set(Object.values(found).map((version) => version.projectId))];
    const projects = new Map((ids.length ? await client.projects(ids).catch(() => []) : []).map((project) => [project.id, project]));
    for (const mod of unlisted) {
      const version = found[mod.sha512], project = version && projects.get(version.projectId);
      if (project) mods.push({ kind: mod.kind, name: mod.name, source: { provider: 'modrinth', projectId: project.id, versionId: version.id, slug: project.slug, title: project.title, versionNumber: version.versionNumber, sha512: mod.sha512, loader: target.loader, gameVersion: target.gameVersion } });
    }
  }
  if (mods.length === index.mods.length && mods.every((mod, i) => mod === index.mods[i])) return;
  // Identification is best effort. A late response cannot claim a replacement jar, reset
  // the loader or drop records from another operation. A later scan can retry safely.
  for (const mod of mods.slice(retained)) if (!await sourceMatches(serverDir, mod)) return;
  const current = await readModIndex(serverDir);
  const now = await modTarget(serverDir, current);
  if (JSON.stringify(current) !== JSON.stringify(index) || now.loader !== target.loader || now.gameVersion !== target.gameVersion) return;
  await writeModIndex(serverDir, { ...index, mods });
}

export async function indexedMods(serverDir: string, kind: ModKind, index: ModIndex, cache?: ModVerificationCache, loader?: ModLoader | null, includeRevision = false): Promise<ModEntry[]> {
  const effectiveLoader = loader ?? index.target?.loader ?? null;
  const entries = await listMods(serverDir, kind, effectiveLoader, includeRevision);
  for (const entry of entries) {
    const indexed = index.mods.find((mod) => mod.kind === kind && mod.name === entry.name);
    if (indexed && await sourceMatches(serverDir, indexed, cache, effectiveLoader)) entry.source = { ...indexed.source };
  }
  return entries;
}
