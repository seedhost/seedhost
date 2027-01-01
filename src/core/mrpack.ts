import { sharingOn, seedBuild } from './voxy-sharing.js';
import { voxyPack } from './voxy-pack.js';
import { extraView } from './server-extras.js';
import { clientIssues, type ModPlatform } from './mod-preflight.js';
import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, readdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { durableWriteFile, renameRetryingWindowsLock } from './atomic-fs.js';
import { streamDownloadToFile } from './download-stream.js';
import { readServerIcon } from './server-icon.js';
import { readZip, writeZip, type ZipEntry } from './zip.js';
import { validateRelativePath } from './paths.js';
import { CLIENT_FILES_DIR, CLIENT_PACK_DIR, clientFiles, isModName, modsDirectory, playerMods } from './mods.js';
import { indexedMods, modTarget, readModIndex } from './mod-index.js';
import { isGameVersion, isPluginLoader, ModrinthClient, type ModLoader } from './modrinth.js';
import type { ServerLoader } from './server-setup.js';
import { compareFabricVersions, isLoaderVersion, minimumFabricLoader, readFabricModRequirements, readInstalledFabricLoader } from './fabric-loader.js';

/** Used only when nothing better is known (no readable loader, no mod naming a minimum). */
const FALLBACK_FABRIC_LOADER = '0.20.1';
/** The loader a client pack asks Modrinth App / Prism for: the one the server really runs, else what its mods need. */
async function clientPackFabricLoader(serverDir: string): Promise<string> {
  const installed = await readInstalledFabricLoader(serverDir).catch(() => null);
  if (installed?.version) return installed.version;
  return minimumFabricLoader(await readFabricModRequirements(serverDir).catch(() => [])) ?? FALLBACK_FABRIC_LOADER;
}

const ALLOWED_MRPACK_HOSTS = new Set([
  'cdn.modrinth.com',
  'github.com',
  'raw.githubusercontent.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com', // Where github.com sends release downloads.
  'gitlab.com',
  'edge.forgecdn.net',
  'mediafilez.forgecdn.net',
]);
const MAX_PACK_FILES = 1000;
const MAX_PACK_TOTAL_BYTES = 2 * 1024 ** 3;
const MAX_SINGLE_FILE_BYTES = 512 * 1024 ** 2;
const DOWNLOAD_CONCURRENCY = 6;

export interface MrpackFileEntry {
  path: string;
  hashes: { sha512?: string; sha1?: string };
  env: { client: 'required' | 'optional' | 'unsupported'; server: 'required' | 'optional' | 'unsupported' };
  downloads: string[];
  fileSize: number;
}

export interface ParsedMrpack {
  name: string;
  versionId: string;
  summary: string;
  gameVersion: string;
  loader: ServerLoader;
  loaderVersion: string | null;
  files: MrpackFileEntry[];
  serverFileCount: number;
  clientOnlyFileCount: number;
  totalDownloadBytes: number;
  overrideEntries: Array<{ targetPath: string; data: Buffer }>;
  /** `client-overrides/`: settings and packs for players only. */
  clientOverrideEntries: Array<{ targetPath: string; data: Buffer }>;
}

export interface MrpackInspection {
  name: string;
  versionId: string;
  summary: string;
  gameVersion: string;
  loader: ServerLoader;
  loaderVersion: string | null;
  serverFileCount: number;
  clientOnlyFileCount: number;
  overrideCount: number;
  totalDownloadBytes: number;
}

function normalizeEnv(value: unknown): 'required' | 'optional' | 'unsupported' {
  return value === 'required' || value === 'optional' || value === 'unsupported' ? value : 'required';
}

function safePackRelativePath(raw: unknown): string {
  if (typeof raw !== 'string' || !raw || raw.length > 512 || raw.includes('\\') || raw.startsWith('/')) {
    throw new Error(`Unsafe modpack path: ${String(raw)}`);
  }
  return validateRelativePath(raw);
}

function isReservedControlFile(relativePath: string): boolean {
  const lower = relativePath.toLowerCase();
  return lower === 'eula.txt'
    || lower === 'seedhost-mods.json'
    || lower === 'seedhost-mod-install.json'
    || lower === 'seedhost-bedrock.json'
    || lower === 'seedhost-voice.json'
    || lower === 'server.jar'
    || lower === 'fabric-server-launch.jar'
    || lower === 'quilt-server-launch.jar'
    || lower === 'quilt-server-launcher.properties'
    || lower === 'paper-server.jar'
    || lower === 'purpur-server.jar'
    || lower === 'libraries'
    || lower.startsWith('libraries/')
    || lower === 'seedhost-last-working'
    || lower.startsWith('seedhost-last-working/')
    || lower.startsWith('.seedhost-');
}

export function isAllowedMrpackUrl(url: URL, allowedTestOrigin?: string): boolean {
  if (allowedTestOrigin && url.origin === allowedTestOrigin) return true;
  return url.protocol === 'https:'
    && url.port === ''
    && !url.username
    && !url.password
    && ALLOWED_MRPACK_HOSTS.has(url.hostname);
}

async function assertSafeDestinationPath(serverDir: string, relativePath: string): Promise<void> {
  const parts = relativePath.split('/');
  let current = serverDir;
  for (let i = 0; i < parts.length - 1; i++) {
    current = path.join(current, parts[i]!);
    const st = await lstat(current).catch(() => null);
    if (st && (st.isSymbolicLink() || !st.isDirectory())) {
      throw new Error(`Refusing to write through non-directory or symlink: ${relativePath}`);
    }
  }
  const dest = path.join(current, parts[parts.length - 1]!);
  const existing = await lstat(dest).catch(() => null);
  if (existing && (existing.isSymbolicLink() || !existing.isFile())) {
    throw new Error(`Refusing to overwrite symlink or non-regular file: ${relativePath}`);
  }
}

function detectLoaderFromDeps(deps: Record<string, unknown>): { loader: ServerLoader; loaderVersion: string | null } {
  if (typeof deps['fabric-loader'] === 'string' && deps['fabric-loader']) return { loader: 'fabric', loaderVersion: deps['fabric-loader'] };
  if (typeof deps['neoforge'] === 'string' && deps['neoforge']) return { loader: 'neoforge', loaderVersion: deps['neoforge'] };
  if (typeof deps['forge'] === 'string' && deps['forge']) return { loader: 'forge', loaderVersion: deps['forge'] };
  if (typeof deps['quilt-loader'] === 'string' && deps['quilt-loader']) return { loader: 'quilt', loaderVersion: deps['quilt-loader'] };
  return { loader: 'vanilla', loaderVersion: null };
}

export async function parseMrpackArchive(mrpackPath: string): Promise<ParsedMrpack> {
  if (typeof mrpackPath !== 'string' || !path.isAbsolute(mrpackPath) || !/\.mrpack$/i.test(mrpackPath)) {
    throw new Error('Choose an absolute .mrpack file');
  }
  const entries = await readZip(mrpackPath, { maxEntries: 32_768, maxEntryBytes: 512 * 1024 ** 2, maxTotalBytes: 1024 ** 3, maxArchiveBytes: 512 * 1024 ** 2 });
  const indexEntry = entries.find((e) => e.name === 'modrinth.index.json');
  if (!indexEntry) throw new Error('Invalid .mrpack archive: missing modrinth.index.json');
  let rawIndex: Record<string, unknown>;
  try { rawIndex = JSON.parse(indexEntry.data.toString('utf8')) as Record<string, unknown>; }
  catch { throw new Error('Invalid .mrpack archive: malformed modrinth.index.json'); }
  if (!rawIndex || typeof rawIndex !== 'object' || rawIndex.formatVersion !== 1 || rawIndex.game !== 'minecraft') {
    throw new Error('Unsupported .mrpack format (expected Modrinth Minecraft formatVersion 1)');
  }
  const deps = rawIndex.dependencies as Record<string, unknown> | undefined;
  if (!deps || typeof deps !== 'object' || !isGameVersion(deps.minecraft)) {
    throw new Error('Modpack is missing a valid Minecraft version in dependencies');
  }
  const gameVersion = deps.minecraft;
  const { loader, loaderVersion } = detectLoaderFromDeps(deps);
  const name = typeof rawIndex.name === 'string' && rawIndex.name.trim() ? rawIndex.name.trim().slice(0, 80) : path.basename(mrpackPath, path.extname(mrpackPath)).slice(0, 80);
  const versionId = typeof rawIndex.versionId === 'string' ? rawIndex.versionId.slice(0, 64) : '1.0.0';
  const summary = typeof rawIndex.summary === 'string' ? rawIndex.summary.slice(0, 300) : '';

  if (!Array.isArray(rawIndex.files) || rawIndex.files.length > MAX_PACK_FILES) {
    throw new Error(`Modpack file list is missing or exceeds ${MAX_PACK_FILES} files`);
  }
  const files: MrpackFileEntry[] = [];
  let totalDownloadBytes = 0;
  let serverFileCount = 0;
  let clientOnlyFileCount = 0;
  for (const item of rawIndex.files) {
    if (!item || typeof item !== 'object') throw new Error('Invalid file entry in modrinth.index.json');
    const row = item as Record<string, unknown>;
    const filePath = safePackRelativePath(row.path);
    const hashesObj = (row.hashes && typeof row.hashes === 'object' ? row.hashes : {}) as Record<string, unknown>;
    const sha512 = typeof hashesObj.sha512 === 'string' && /^[a-f0-9]{128}$/.test(hashesObj.sha512) ? hashesObj.sha512 : undefined;
    const sha1 = typeof hashesObj.sha1 === 'string' && /^[a-f0-9]{40}$/.test(hashesObj.sha1) ? hashesObj.sha1 : undefined;
    if (!sha512 && !sha1) throw new Error(`Modpack file ${filePath} is missing a verifiable SHA-512 or SHA-1 checksum`);
    const fileSize = Number(row.fileSize);
    if (!Number.isSafeInteger(fileSize) || fileSize < 1 || fileSize > MAX_SINGLE_FILE_BYTES) {
      throw new Error(`Modpack file ${filePath} has an unsupported file size`);
    }
    const downloads = Array.isArray(row.downloads) ? row.downloads.filter((u): u is string => typeof u === 'string' && u.length <= 2048) : [];
    if (!downloads.length) throw new Error(`Modpack file ${filePath} has no download URLs`);
    const envObj = (row.env && typeof row.env === 'object' ? row.env : {}) as Record<string, unknown>;
    const env = { client: normalizeEnv(envObj.client), server: normalizeEnv(envObj.server) };
    if (env.server !== 'unsupported') {
      serverFileCount++;
      totalDownloadBytes += fileSize;
    } else if (env.client !== 'unsupported') {
      clientOnlyFileCount++;
      totalDownloadBytes += fileSize;
    }
    if (totalDownloadBytes > MAX_PACK_TOTAL_BYTES) throw new Error('Modpack exceeds the 2 GiB total download safety cap');
    files.push({ path: filePath, hashes: { ...(sha512 ? { sha512 } : {}), ...(sha1 ? { sha1 } : {}) }, env, downloads, fileSize });
  }

  const overrideMap = new Map<string, Buffer>();
  for (const prefix of ['overrides/', 'server-overrides/'] as const) {
    for (const entry of entries) {
      if (!entry.name.startsWith(prefix)) continue;
      const rel = entry.name.slice(prefix.length);
      if (!rel) continue;
      const safeRel = safePackRelativePath(rel);
      if (isReservedControlFile(safeRel)) continue;
      overrideMap.set(safeRel, entry.data);
    }
  }
  const overrideEntries = [...overrideMap.entries()].map(([targetPath, data]) => ({ targetPath, data }));
  const clientOverrideEntries = entries.filter((entry) => entry.name.startsWith('client-overrides/') && entry.name !== 'client-overrides/')
    .map((entry) => ({ targetPath: safePackRelativePath(entry.name.slice('client-overrides/'.length)), data: entry.data }));
  return { name, versionId, summary, gameVersion, loader, loaderVersion, files, serverFileCount, clientOnlyFileCount, totalDownloadBytes, overrideEntries, clientOverrideEntries };
}

export async function inspectMrpack(mrpackPath: string): Promise<MrpackInspection> {
  const parsed = await parseMrpackArchive(mrpackPath);
  return {
    name: parsed.name,
    versionId: parsed.versionId,
    summary: parsed.summary,
    gameVersion: parsed.gameVersion,
    loader: parsed.loader,
    loaderVersion: parsed.loaderVersion,
    serverFileCount: parsed.serverFileCount,
    clientOnlyFileCount: parsed.clientOnlyFileCount,
    overrideCount: parsed.overrideEntries.length,
    totalDownloadBytes: parsed.totalDownloadBytes,
  };
}

async function downloadVerifiedMrpackFile(
  entry: MrpackFileEntry,
  serverDir: string,
  destinationRelativePath: string,
  destination: string,
  allowedTestOrigin?: string,
  signal?: AbortSignal,
): Promise<void> {
  let lastError: unknown = new Error(`No allowed download URL for ${entry.path}`);
  const hashAlgorithms: Array<'sha512' | 'sha1'> = [];
  if (entry.hashes.sha512) hashAlgorithms.push('sha512');
  if (entry.hashes.sha1) hashAlgorithms.push('sha1');

  for (const rawUrl of entry.downloads) {
    if (signal?.aborted) throw signal.reason ?? new Error('Download cancelled');
    let url: URL;
    try { url = new URL(rawUrl); } catch { continue; }
    if (!isAllowedMrpackUrl(url, allowedTestOrigin)) {
      continue;
    }
    let temp: string | null = null;
    try {
      await assertSafeDestinationPath(serverDir, destinationRelativePath);
      if (signal?.aborted) throw signal.reason ?? new Error('Download cancelled');
      await mkdir(path.dirname(destination), { recursive: true });
      if (signal?.aborted) throw signal.reason ?? new Error('Download cancelled');
      temp = `${destination}.${randomUUID()}.tmp`;
      const result = await streamDownloadToFile(url, temp, {
        // Published packs list sizes that are a few bytes off; the checksum decides whether this is the right file.
        maxBytes: MAX_SINGLE_FILE_BYTES,
        stallMs: 30_000,
        retries: 2,
        signal,
        headers: { 'user-agent': 'SeedHost/0.7.0 (github.com/seedhost/seedhost)' },
        redirect: 'manual',
        maxRedirects: 5,
        hashAlgorithms,
        mode: 0o644,
        sync: true,
        validateUrl: (candidate, hop) => {
          if (!isAllowedMrpackUrl(candidate, allowedTestOrigin)) {
            throw new Error(`Disallowed ${hop ? 'redirect ' : ''}host ${candidate.hostname} for ${entry.path}`);
          }
        },
      });
      if (signal?.aborted) throw signal.reason ?? new Error('Download cancelled');
      if ((entry.hashes.sha512 && result.hashes.sha512 !== entry.hashes.sha512)
          || (entry.hashes.sha1 && result.hashes.sha1 !== entry.hashes.sha1)) {
        throw new Error(`Checksum mismatch for ${entry.path}`);
      }
      await assertSafeDestinationPath(serverDir, destinationRelativePath);
      if (signal?.aborted) throw signal.reason ?? new Error('Download cancelled');
      await renameRetryingWindowsLock(temp, destination);
      temp = null;
      return;
    } catch (err) {
      if (temp) await rm(temp, { force: true }).catch(() => undefined);
      if (signal?.aborted) throw signal.reason ?? err;
      lastError = err;
    }
  }
  throw new Error(`Failed to download ${entry.path}: ${lastError instanceof Error ? lastError.message : String(lastError)}`);
}

export async function populateServerDirFromMrpack(
  parsed: ParsedMrpack,
  serverDir: string,
  options: { testOrigin?: string } = {},
): Promise<{ serverFiles: number; clientMods: number; overridesApplied: number }> {
  const tasks: Array<{ entry: MrpackFileEntry; relativePath: string; destination: string; kind: 'server' | 'client' | 'client-file' }> = [];
  for (const entry of parsed.files) {
    if (isReservedControlFile(entry.path)) continue;
    if (entry.env.server !== 'unsupported') {
      tasks.push({ entry, relativePath: entry.path, destination: path.join(serverDir, ...entry.path.split('/')), kind: 'server' });
    } else if (entry.env.client !== 'unsupported') {
      const relativePath = clientOnlyPath(entry.path);
      tasks.push({ entry, relativePath, destination: path.join(serverDir, ...relativePath.split('/')), kind: relativePath.startsWith(CLIENT_PACK_DIR + '/') ? 'client' : 'client-file' });
    }
  }

  const cancel = new AbortController();
  let cursor = 0;
  let firstError: unknown;
  const workers = Array.from({ length: Math.min(DOWNLOAD_CONCURRENCY, Math.max(1, tasks.length)) }, async () => {
    while (!cancel.signal.aborted) {
      const index = cursor++;
      if (index >= tasks.length) return;
      const task = tasks[index]!;
      try {
        await downloadVerifiedMrpackFile(task.entry, serverDir, task.relativePath, task.destination, options.testOrigin, cancel.signal);
      } catch (err) {
        if (!firstError) {
          firstError = err;
          cancel.abort(err);
        }
        return;
      }
    }
  });
  await Promise.allSettled(workers);
  if (firstError) throw firstError;

  let overridesApplied = 0;
  for (const override of parsed.overrideEntries) {
    if (isReservedControlFile(override.targetPath)) continue;
    await assertSafeDestinationPath(serverDir, override.targetPath);
    const dest = path.join(serverDir, ...override.targetPath.split('/'));
    await durableWriteFile(dest, override.data, { mode: 0o644, ensureDir: true, dirSync: false });
    overridesApplied++;
  }
  for (const override of parsed.clientOverrideEntries) {
    const relativePath = clientOnlyPath(override.targetPath);
    await assertSafeDestinationPath(serverDir, relativePath);
    await durableWriteFile(path.join(serverDir, ...relativePath.split('/')), override.data, { mode: 0o644, ensureDir: true, dirSync: false });
  }

  const serverFiles = tasks.filter((t) => t.kind === 'server').length;
  const clientMods = tasks.filter((t) => t.kind === 'client').length;
  return { serverFiles, clientMods, overridesApplied };
}

/** Where a file only players need is kept: mods with the client mods, everything else beside them, as in their game folder. */
function clientOnlyPath(relativePath: string): string {
  const base = path.posix.basename(relativePath);
  return relativePath === `mods/${base}` && isModName(base) ? `${CLIENT_PACK_DIR}/${base}` : `${CLIENT_FILES_DIR}/${relativePath}`;
}

async function fileHashes(filePath: string): Promise<{ sha1: string; sha256: string; sha512: string; size: number }> {
  const st = await lstat(filePath);
  if (!st.isFile() || st.isSymbolicLink()) throw new Error(`Mod file is not an ordinary file: ${filePath}`);
  const handle = await open(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  const sha1 = createHash('sha1');
  const sha256 = createHash('sha256');
  const sha512 = createHash('sha512');
  let size = 0;
  try {
    const buf = Buffer.alloc(64 * 1024);
    for (;;) {
      const { bytesRead } = await handle.read(buf, 0, buf.length, null);
      if (!bytesRead) break;
      const slice = buf.subarray(0, bytesRead);
      size += bytesRead;
      sha1.update(slice);
      sha256.update(slice);
      sha512.update(slice);
    }
  } finally {
    await handle.close();
  }
  return { sha1: sha1.digest('hex'), sha256: sha256.digest('hex'), sha512: sha512.digest('hex'), size };
}

async function listDirNames(directory: string): Promise<string[]> {
  try {
    return (await readdir(directory, { withFileTypes: true })).filter((e) => e.isDirectory()).map((e) => e.name);
  } catch {
    return [];
  }
}

async function detectInstalledQuiltLoader(serverDir: string): Promise<string | null> {
  const dirs = await listDirNames(path.join(serverDir, 'libraries', 'org', 'quiltmc', 'quilt-loader'));
  const valid = dirs.filter(isLoaderVersion).sort(compareFabricVersions);
  return valid.at(-1) ?? null;
}

async function detectInstalledNeoForgeVersion(serverDir: string): Promise<string | null> {
  const dirs = await listDirNames(path.join(serverDir, 'libraries', 'net', 'neoforged', 'neoforge'));
  const valid = dirs.filter(isLoaderVersion).sort(compareFabricVersions);
  if (valid.length) return valid.at(-1)!;
  const legacyDirs = await listDirNames(path.join(serverDir, 'libraries', 'net', 'neoforged', 'forge'));
  const legacyVersions = legacyDirs
    .map((dir) => {
      const dash = dir.indexOf('-');
      return dash > 0 ? dir.slice(dash + 1) : dir;
    })
    .filter(isLoaderVersion)
    .sort(compareFabricVersions);
  return legacyVersions.at(-1) ?? null;
}

async function detectInstalledForgeVersion(serverDir: string, gameVersion: string): Promise<string | null> {
  const dirs = await listDirNames(path.join(serverDir, 'libraries', 'net', 'minecraftforge', 'forge'));
  const matching = dirs.filter((d) => d.startsWith(`${gameVersion}-`));
  const pool = matching.length ? matching : dirs;
  const versions = pool
    .map((dir) => {
      const dash = dir.indexOf('-');
      return dash > 0 ? dir.slice(dash + 1) : dir;
    })
    .filter(isLoaderVersion)
    .sort(compareFabricVersions);
  if (versions.length) return versions.at(-1)!;
  const rootFiles = await readdir(serverDir).catch(() => [] as string[]);
  for (const name of rootFiles) {
    const match = /^forge-\d+\.\d+(?:\.\d+)?-([0-9A-Za-z._+-]+?)(?:-universal)?\.jar$/i.exec(name);
    if (match && !/installer/i.test(name) && isLoaderVersion(match[1])) return match[1]!;
  }
  return null;
}

type PackMod = { name: string; filePath: string; clientOnly?: boolean; clientSide: 'required' | 'optional' | 'unsupported'; versionId?: string };
/** What a player's game needs for this world: its mods (with whether players need each), other files, and the loader. */
export interface ClientPackContents { loader: ModLoader | null; gameVersion: string; dependencies: Record<string, string>; loaderVersion: string | null; mods: PackMod[]; files: Array<{ name: string; path: string }> }

export async function packProblems(pack: ClientPackContents, strict = false, deferredLoaders?: ReadonlySet<string>): Promise<string[]> {
  if (!pack.loader || isPluginLoader(pack.loader)) return [];
  return clientIssues(pack.mods.filter(m => m.clientSide !== 'unsupported'), pack.loader as ModPlatform, pack.gameVersion, pack.loaderVersion, strict, deferredLoaders);
}

export async function clientPackContents(serverDir: string, client?: ModrinthClient, options: { /** For a copy that already exists: "no mods" is an answer, "couldn't ask Modrinth" is an error. */ cache?: string; update?: boolean; inspectOnly?: boolean } = {}): Promise<ClientPackContents> {
  const index = await readModIndex(serverDir);
  const detected = await modTarget(serverDir, index);
  if (isPluginLoader(detected.loader)) {
    throw new Error('Paper/Purpur servers use server-side plugins; players do not need a client modpack');
  }
  const loader: ModLoader | null = detected.loader;
  const gameVersion = detected.gameVersion ?? '1.21.1';

  const clientEntries = await indexedMods(serverDir, 'client', index, undefined, loader);
  const serverEntries = await indexedMods(serverDir, 'server', index, undefined, loader);
  // Collect unique jars: client-pack entries take precedence over server entries of the same filename.
  const combined = new Map<string, { name: string; filePath: string; versionId?: string; projectId?: string }>();
  for (const entry of serverEntries) {
    combined.set(entry.name.toLowerCase(), { name: entry.name, filePath: path.join(modsDirectory(serverDir, 'server', loader), entry.name), versionId: entry.source?.versionId, projectId: entry.source?.projectId });
  }
  for (const entry of clientEntries) {
    // No project id: a mod the owner put in the client pack stays required, whatever Modrinth says.
    combined.set(entry.name.toLowerCase(), { name: entry.name, filePath: path.join(modsDirectory(serverDir, 'client', loader), entry.name), versionId: entry.source?.versionId });
  }
  const sent = new Set(playerMods([...combined.values()]));
  for (const [key, mod] of combined) if (!sent.has(mod)) combined.delete(key);
  if (!combined.size && !options.update) {
    throw new Error('There are no client or server mods to export into a .mrpack');
  }
  // What Modrinth says players need.
  const projectIds = [...combined.values()].flatMap((mod) => mod.projectId ?? []);
  const sides = client && projectIds.length ? await client.clientSides(projectIds).catch((error) => { if (options.update) throw error; return null; }) : null;

  const dependencies: Record<string, string> = { minecraft: gameVersion };
  let loaderVersion: string | null = null;
  if (loader === 'fabric') dependencies['fabric-loader'] = loaderVersion = await clientPackFabricLoader(serverDir);
  else if (loader === 'quilt') dependencies['quilt-loader'] = loaderVersion = await detectInstalledQuiltLoader(serverDir) ?? '0.26.4';
  else if (loader === 'neoforge') {
    dependencies['neoforge'] = loaderVersion = await detectInstalledNeoForgeVersion(serverDir)
      ?? (gameVersion.startsWith('1.') ? `${gameVersion.slice(2)}.0` : `${gameVersion}.0`);
  } else if (loader === 'forge') {
    dependencies['forge'] = loaderVersion = await detectInstalledForgeVersion(serverDir, gameVersion) ?? gameVersion;
  }
  const pack: ClientPackContents = { loader, gameVersion, dependencies, loaderVersion, files: (await clientFiles(serverDir)).filter(file => file.name.toLowerCase() !== 'config/seedhost-pack.json'),
    mods: [...combined.values()].map((mod) => ({ name: mod.name, filePath: mod.filePath, versionId: mod.versionId, clientSide: (mod.projectId && sides?.get(mod.projectId)) || 'required' })) };
  if (options.cache && client && loader === 'fabric' && seedBuild(gameVersion) && (await extraView(serverDir, 'terrain', loader)).enabled) await voxyPack(pack, client, options.cache, await sharingOn(serverDir));
  if (!options.inspectOnly) {
    const [problem] = await packProblems(pack, Boolean(options.cache));
    if (problem) throw new Error(`Client pack not ready: ${problem}`);
  }
  return pack;
}

/**
 * Export a Modrinth v1 `.mrpack` directly importable by Modrinth App / Prism Launcher.
 * Combines client-pack mods plus client-compatible server mods; Modrinth-verified jars with resolved CDN URLs
 * go into `modrinth.index.json` while custom/offline jars embed cleanly under `overrides/mods/`.
 */
export async function exportClientMrpack(
  serverDir: string,
  destination: string,
  options: { cache?: string; prepared?: ClientPackContents; serverName: string; packName?: string; client?: ModrinthClient; /** Small files for this PC's own instance, by path in the game folder. */ extra?: Array<{ name: string; data: Buffer }> } = { serverName: 'SeedHost Pack' },
): Promise<{ mods: number; remoteMods: number; overrideMods: number; bytes: number }> {
  if (typeof destination !== 'string' || !path.isAbsolute(destination) || !/\.mrpack$/i.test(destination)) {
    throw new Error('Choose an absolute destination ending in .mrpack');
  }
  const server = path.resolve(serverDir), target = path.resolve(destination);
  const relative = path.relative(server, target);
  if (!relative.startsWith('..') && !path.isAbsolute(relative)) {
    throw new Error('Save the .mrpack outside the server folder');
  }
  const { mods, files, dependencies } = options.prepared ?? await clientPackContents(serverDir, options.client, { cache: options.cache });

  const indexFiles: Array<{ path: string; hashes: { sha1: string; sha512: string }; env: { client: string; server: string }; downloads: string[]; fileSize: number }> = [];
  const zipEntries: ZipEntry[] = [];
  let remoteMods = 0;
  let overrideMods = 0;

  for (const mod of mods) {
    const hashes = await fileHashes(mod.filePath);
    const { clientSide } = mod;
    let remoteUrl: string | null = null;
    if (options.client && mod.versionId) {
      try {
        const version = await options.client.version(mod.versionId);
        if (version.file.sha512 === hashes.sha512) remoteUrl = version.file.url;
      } catch { /* fall back to override */ }
    }
    if (remoteUrl) {
      indexFiles.push({
        path: `mods/${mod.name}`,
        hashes: { sha1: hashes.sha1, sha512: hashes.sha512 },
        env: { client: clientSide, server: 'optional' },
        downloads: [remoteUrl],
        fileSize: hashes.size,
      });
      remoteMods++;
    } else {
      // The lookup can take time. Embed only the bytes we matched, not a later replacement.
      zipEntries.push({
        name: `${clientSide === 'unsupported' ? 'server-overrides' : mod.clientOnly ? 'client-overrides' : 'overrides'}/mods/${mod.name}`,
        file: mod.filePath, expected: { hash: hashes.sha256, size: hashes.size },
      });
      overrideMods++;
    }
  }

  // For a launcher handoff the extra list already includes the pack's first supplied list.
  // Leave ordinary sharing untouched, and keep rejecting other duplicate archive paths.
  const mergedList = options.extra?.some(file => file.name.toLowerCase() === 'servers.dat')
    ? files.find(file => file.name.toLowerCase() === 'servers.dat') : undefined;
  for (const file of files) {
    if (file !== mergedList) zipEntries.push({ name: `client-overrides/${file.name}`, file: file.path });
  }
  for (const file of options.extra ?? []) zipEntries.push({ name: `client-overrides/${file.name}`, data: file.data });
  // Modrinth App shows this as the instance's picture.
  const icon = await readServerIcon(server);
  if (icon && !files.some((file) => file.name.toLowerCase() === 'icon.png')) zipEntries.push({ name: 'client-overrides/icon.png', data: icon });

  const mrpackIndex = {
    formatVersion: 1,
    game: 'minecraft',
    versionId: new Date().toISOString().slice(0, 10),
    name: options.packName ?? `${options.serverName.slice(0, 64)} (Client Pack)`,
    summary: `Exported by SeedHost for ${options.serverName}. Import directly in Modrinth App or Prism Launcher.`,
    files: indexFiles,
    dependencies,
  };
  zipEntries.unshift({ name: 'modrinth.index.json', data: Buffer.from(JSON.stringify(mrpackIndex, null, 2)) });
  const { bytes } = await writeZip(target, zipEntries);
  return { mods: mods.length, remoteMods, overrideMods, bytes };
}
